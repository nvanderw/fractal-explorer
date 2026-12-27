import { assert } from "../../core_protocol/assert.ts";
import {
  CLIENT_RESIZE,
  CLIENT_THREAD_SETTINGS,
  type ClientEnvelope,
} from "../../core_protocol/protocol_api.ts";
import { isFrameSettled } from "../../core_worker/frame_decoder.ts";
import { FramePresenter } from "../../core_worker/frame_presenter.ts";
import {
  WORKER_CLIENT_MESSAGE,
  WORKER_INDICATOR_SETTINGS,
  WORKER_OVERLAY_RESIZE,
  WORKER_RENDER_ACTIVITY,
  type WorkerRenderActivity,
} from "../../core_worker/worker_api.ts";
import { PassTracker } from "../../core_worker/worker_transport.ts";
import { COOP_STEP_PUBLISHED_BIT, COOP_STEP_RUNNING_BIT } from "../runtime/wasm_abi_api.ts";
import { WasmFrameSlot } from "../runtime/wasm_frame_slot.ts";
import {
  LinearMemoryViews,
  WasmCommandRing,
  type WasmCommonExports,
  type WasmMemoryFactory,
  type WasmSingleExports,
  type WasmThreadedExports,
  allocateWorkerSlab,
  extractSingleExports,
  extractThreadedExports,
  initPrimaryWorkerTls,
  negotiateWasmMemory,
  readServerInitJson,
} from "../runtime/wasm_memory.ts";
import {
  COOP_SLICE_BUDGET_MICROS,
  type PresenterIncomingMessage,
  type PresenterOutgoingMessage,
  WEB_HOST_READY,
  WEB_MODE_THREADED,
  WEB_SPAWN_COMPUTE_WORKERS,
  WEB_WORKER_BOOT,
  WEB_WORKER_SHUTDOWN,
  type WebHostReadyMessage,
  type WebSpawnComputeWorkersMessage,
  type WebWorkerBootMessage,
  type WorkerMemorySlab,
} from "../runtime/web_worker_api.ts";

interface PresenterRuntime {
  readonly presenter: FramePresenter;
  readonly commandRing: WasmCommandRing;
  readonly frameSlot: WasmFrameSlot;
  readonly commonExports: WasmCommonExports;
  readonly singleExports: WasmSingleExports | undefined;
  readonly threadedExports: WasmThreadedExports | undefined;
  readonly maxThreads: number;
  readonly isThreaded: boolean;
}

interface BoundWasmExports {
  readonly commonExports: WasmCommonExports;
  readonly singleExports: WasmSingleExports | undefined;
  readonly threadedExports: WasmThreadedExports | undefined;
}

interface BootContext {
  readonly memory: WebAssembly.Memory;
  readonly maxPages: number;
  readonly maxThreads: number;
  readonly isThreaded: boolean;
}

declare const hasBandtableAssets: boolean;

export class WebPresenterSession {
  readonly #passes =
    typeof hasBandtableAssets !== "undefined" && hasBandtableAssets ? new PassTracker() : undefined;

  readonly #postMessage: (message: PresenterOutgoingMessage) => void;
  readonly #scheduleRaf: (callback: (now: number) => void) => void;
  readonly #createSingleMemory: WasmMemoryFactory | undefined;
  readonly #pendingCommands: ClientEnvelope[] = [];

  readonly #tickHandler = (now: number): void => {
    this.#onAnimationFrame(now);
  };

  #runtime: PresenterRuntime | undefined = undefined;
  #allocatedComputeWorkers = 0;
  #rafScheduled = false;
  #renderActive = false;
  #lastReportedRenderActive = false;
  #lastSubmittedSeq = 0;
  #shutdown = false;

  constructor(
    postMessage: (message: PresenterOutgoingMessage) => void,
    scheduleRaf: (callback: (now: number) => void) => void = callback => {
      globalThis.requestAnimationFrame(callback);
    },
    createSingleMemory?: WasmMemoryFactory,
  ) {
    this.#postMessage = postMessage;
    this.#scheduleRaf = scheduleRaf;
    this.#createSingleMemory = createSingleMemory;
  }

  public handleMessage(message: PresenterIncomingMessage): void {
    switch (message.type) {
      case WEB_WORKER_BOOT: {
        void this.#boot(message);
        break;
      }
      case WEB_WORKER_SHUTDOWN: {
        this.#renderActive = false;
        this.#syncRenderActivity();
        this.#shutdown = true;
        this.#runtime?.commonExports.requestShutdown();
        break;
      }
      case WORKER_OVERLAY_RESIZE: {
        assert(this.#runtime, "OVERLAY_RESIZE called before initialization");
        if (
          this.#runtime.presenter.resizeOverlay(message.width, message.height, message.pixelRatio)
        ) {
          this.#ensureRaf();
        }
        break;
      }
      case WORKER_INDICATOR_SETTINGS: {
        assert(this.#runtime, "INDICATOR_SETTINGS called before initialization");
        this.#runtime.presenter.setIndicators(message);
        this.#ensureRaf();
        break;
      }
      case WORKER_CLIENT_MESSAGE: {
        assert(this.#runtime, "CLIENT_MESSAGE called before initialization");
        this.#handleClientEnvelope(this.#runtime, message.payload);
        break;
      }
    }
  }

  async #boot(message: WebWorkerBootMessage): Promise<void> {
    const bootContext = this.#resolveBootContext(message);
    const imports: WebAssembly.Imports = bootContext.isThreaded
      ? { env: { memory: bootContext.memory } }
      : {
          env: {
            memory: bootContext.memory,
            nowMicros: (): number => globalThis.performance.now() * 1_000,
          },
        };
    const instance = await WebAssembly.instantiate(message.module, imports);
    if (this.#shutdown) {
      return;
    }
    const bound = bindWasmExports(instance.exports, bootContext.isThreaded);
    this.#initializeRuntime(message, bound, bootContext);
  }

  #resolveBootContext(message: WebWorkerBootMessage): BootContext {
    if (message.mode === WEB_MODE_THREADED) {
      return {
        memory: message.memory,
        maxPages: message.maxPages,
        maxThreads: message.maxThreads,
        isThreaded: true,
      };
    }
    const negotiated = negotiateWasmMemory(false, this.#createSingleMemory);
    return {
      memory: negotiated.memory,
      maxPages: negotiated.maxPages,
      maxThreads: 1,
      isThreaded: false,
    };
  }

  #initializeRuntime(
    message: WebWorkerBootMessage,
    bound: BoundWasmExports,
    boot: BootContext,
  ): void {
    const { commonExports, singleExports, threadedExports } = bound;
    if (threadedExports) {
      initPrimaryWorkerTls(threadedExports);
    }
    const initialized = commonExports.initRuntime(boot.maxThreads, boot.maxPages);
    assert(initialized === 1, "Wasm initRuntime failed");

    const views = new LinearMemoryViews(boot.memory);
    const commandRing = createCommandRing(views, commonExports, boot.isThreaded);
    const frameSlot = new WasmFrameSlot(
      views,
      {
        controlPtr: commonExports.frameSlotControlPtr(),
        headerPtr: commonExports.frameSlotHeaderPtr(),
        tilesPtr: commonExports.frameSlotTilesPtr(),
      },
      () => {
        commandRing.notifyDoorbell();
      },
    );

    const serverInit = readServerInitJson(views, commonExports);
    const maxPixels = commonExports.governedMaxPixels(boot.maxPages);
    const coordinatorSlab = threadedExports ? allocateWorkerSlab(threadedExports) : undefined;
    const initialWorkers = serverInit.threads.threadCount;
    assert(
      initialWorkers >= 1 && initialWorkers <= serverInit.threads.maxThreads,
      "ServerInit threadCount out of bounds",
    );
    const computeSlabs = threadedExports
      ? allocateComputeSlabs(threadedExports, initialWorkers)
      : [];
    this.#allocatedComputeWorkers = computeSlabs.length;

    const presenter = new FramePresenter({
      fractalCanvas: message.fractalCanvas,
      overlayCanvas: message.overlayCanvas,
      pixelRatio: message.pixelRatio,
      onFramePainted: frameSeq => {
        this.#acknowledgeFrame(frameSeq);
      },
    });
    this.#runtime = {
      presenter,
      commandRing,
      frameSlot,
      commonExports,
      singleExports,
      threadedExports,
      maxThreads: serverInit.threads.maxThreads,
      isThreaded: boot.isThreaded,
    };

    const ready: WebHostReadyMessage = {
      type: WEB_HOST_READY,
      init: serverInit,
      maxPixels,
      coordinatorSlab,
      computeSlabs,
    };
    this.#postMessage(ready);
  }

  #handleClientEnvelope(runtime: PresenterRuntime, envelope: ClientEnvelope): void {
    if (this.#shutdown) {
      return;
    }
    if (envelope.command.type === CLIENT_RESIZE) {
      runtime.presenter.resizeFractal(envelope.command.width, envelope.command.height);
    } else if (envelope.command.type === CLIENT_THREAD_SETTINGS) {
      this.#ensureComputeWorkersAllocated(runtime, envelope.command.threadCount);
    }
    this.#lastSubmittedSeq = envelope.seq;
    this.#pendingCommands.push(envelope);
    this.#flushCommandQueue(runtime);
    this.#renderActive = true;
    this.#syncRenderActivity();
    this.#ensureRaf();
  }

  #ensureComputeWorkersAllocated(runtime: PresenterRuntime, requestedThreads: number): void {
    const { threadedExports, maxThreads } = runtime;
    if (!threadedExports) {
      return;
    }
    assert(Number.isFinite(requestedThreads), "requestedThreads must be finite");
    const target = Math.min(maxThreads, Math.max(1, Math.trunc(requestedThreads)));
    if (target <= this.#allocatedComputeWorkers) {
      return;
    }
    const startWorkerId = this.#allocatedComputeWorkers;
    const slabs = allocateComputeSlabs(threadedExports, target - startWorkerId);
    this.#allocatedComputeWorkers = target;
    const spawnMessage: WebSpawnComputeWorkersMessage = {
      type: WEB_SPAWN_COMPUTE_WORKERS,
      startWorkerId,
      slabs,
    };
    this.#postMessage(spawnMessage);
  }

  #onAnimationFrame(now: number): void {
    this.#rafScheduled = false;
    const runtime = this.#runtime;
    if (this.#shutdown || !runtime) {
      return;
    }
    this.#flushCommandQueue(runtime);

    if (runtime.isThreaded) {
      this.#consumeSharedFrameSlot(runtime);
    } else {
      this.#stepCooperative(runtime);
    }

    const keepAnimating = runtime.presenter.paint(now);
    this.#syncRenderActivity();

    if (this.#shouldKeepPolling(runtime, keepAnimating)) {
      this.#ensureRaf();
    }
  }

  #flushCommandQueue(runtime: PresenterRuntime): void {
    while (this.#pendingCommands.length > 0) {
      const next = this.#pendingCommands[0];
      if (!next || !runtime.commandRing.tryEnqueue(next)) {
        break;
      }
      this.#pendingCommands.shift();
    }
  }

  #stepCooperative(runtime: PresenterRuntime): void {
    const single = runtime.singleExports;
    assert(single, "Single-threaded runtime must bind cooperative exports");
    // Consume any frame flushed earlier by ackCooperativeFrame before running more compute.
    this.#consumeSharedFrameSlot(runtime);
    const outcome = single.stepCooperativeSlice(COOP_SLICE_BUDGET_MICROS);
    if ((outcome & COOP_STEP_PUBLISHED_BIT) !== 0) {
      this.#consumeSharedFrameSlot(runtime);
    }
    this.#renderActive =
      (outcome & COOP_STEP_RUNNING_BIT) !== 0 || this.#pendingCommands.length > 0;
  }

  #consumeSharedFrameSlot(runtime: PresenterRuntime): void {
    const consumed = runtime.frameSlot.consumeInto(runtime.presenter);
    if (!consumed) return;
    const checkpoint = this.#passes?.take(consumed, this.#lastSubmittedSeq);
    if (checkpoint) this.#postMessage(checkpoint);
    if (runtime.isThreaded) {
      this.#renderActive =
        !isFrameSettled(consumed, this.#lastSubmittedSeq)
        || this.#pendingCommands.length > 0
        || runtime.commandRing.hasPending();
    }
  }

  #acknowledgeFrame(frameSeq: number): void {
    const runtime = this.#runtime;
    assert(runtime, "acknowledgeFrame called before initialization");
    if (runtime.isThreaded) {
      runtime.frameSlot.acknowledge(frameSeq);
      return;
    }
    const single = runtime.singleExports;
    assert(single, "Single-threaded runtime must bind cooperative exports");
    if (single.ackCooperativeFrame(frameSeq) === 1) {
      this.#renderActive = true;
    }
  }

  #syncRenderActivity(): void {
    if (this.#renderActive === this.#lastReportedRenderActive) {
      return;
    }
    this.#lastReportedRenderActive = this.#renderActive;
    const message: WorkerRenderActivity = {
      type: WORKER_RENDER_ACTIVITY,
      active: this.#renderActive,
    };
    this.#postMessage(message);
  }

  #shouldKeepPolling(runtime: PresenterRuntime, keepAnimating: boolean): boolean {
    return (
      keepAnimating
      || this.#pendingCommands.length > 0
      || this.#renderActive
      || (runtime.isThreaded && runtime.commandRing.hasPending())
    );
  }

  #ensureRaf(): void {
    if (this.#rafScheduled || this.#shutdown) {
      return;
    }
    this.#rafScheduled = true;
    this.#scheduleRaf(this.#tickHandler);
  }
}

function bindWasmExports(exports: WebAssembly.Exports, isThreaded: boolean): BoundWasmExports {
  if (isThreaded) {
    const threaded = extractThreadedExports(exports);
    return { commonExports: threaded, singleExports: undefined, threadedExports: threaded };
  }
  const single = extractSingleExports(exports);
  return { commonExports: single, singleExports: single, threadedExports: undefined };
}

function createCommandRing(
  views: LinearMemoryViews,
  commonExports: WasmCommonExports,
  shared: boolean,
): WasmCommandRing {
  return new WasmCommandRing(views, {
    headerPtr: commonExports.commandRingHeaderPtr(),
    lengthsPtr: commonExports.commandRingLengthsPtr(),
    bytesPtr: commonExports.commandRingBytesPtr(),
    doorbellPtr: commonExports.doorbellPtr(),
    capacity: commonExports.commandRingCapacity(),
    slotMaxBytes: commonExports.commandSlotMaxBytes(),
    shared,
  });
}

function allocateComputeSlabs(
  exports: WasmThreadedExports,
  count: number,
): readonly WorkerMemorySlab[] {
  const slabs: WorkerMemorySlab[] = [];
  for (let i = 0; i < count; i += 1) {
    slabs.push(allocateWorkerSlab(exports));
  }
  return slabs;
}

function isPresenterMessage(data: unknown): data is PresenterIncomingMessage {
  if (typeof data !== "object" || !data || !("type" in data) || typeof data.type !== "number") {
    return false;
  }
  return (
    data.type === WEB_WORKER_BOOT
    || data.type === WEB_WORKER_SHUTDOWN
    || data.type === WORKER_OVERLAY_RESIZE
    || data.type === WORKER_INDICATOR_SETTINGS
    || data.type === WORKER_CLIENT_MESSAGE
  );
}

function isDedicatedWorkerScope(
  scope: typeof globalThis,
): scope is DedicatedWorkerGlobalScope & typeof globalThis {
  return "postMessage" in scope && !("window" in scope) && !("skipWaiting" in scope);
}

if (isDedicatedWorkerScope(globalThis)) {
  const scope = globalThis;
  const session = new WebPresenterSession(message => {
    scope.postMessage(message);
  });
  scope.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (isPresenterMessage(event.data)) {
      session.handleMessage(event.data);
    }
  });
}
