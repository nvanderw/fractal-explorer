import { type AppStateStore } from "../../core_protocol/app_state.ts";
import { CLIENT_TRANSFORM_VIEW, type ClientMessage } from "../../core_protocol/protocol_api.ts";
import { toSafeUrl } from "../safe_url.ts";
import { type PadMessage } from "./bandtable_api.ts";
import { CheckpointBells, mixChord, startChord } from "./harmony.ts";

declare const hasBandtableAssets: boolean;
export const HAS_PADS: boolean = typeof hasBandtableAssets !== "undefined" && hasBandtableAssets;

const DIRECTORY = "./assets/bandtable-0.1.0/";
const TICK_MS = 50;
const ATTACK_SECONDS = 1.8;
const HOLD_SECONDS = 2;
const RELEASE_SECONDS = 5;
const TAIL_SECONDS = 5;

// Time is measured on the audio clock, which pauses along with the worklet.
export class PadEnvelope {
  #rendering = false;
  #lastMotion = 0;
  #lastTick = 0;
  #target = 0;
  #color = 0;
  #level = 0;

  public setRendering(active: boolean, now: number): void {
    this.#rendering = active;
    this.move(0, now);
  }

  public move(zoom: number, now: number): void {
    // Limit the queued change so even a long pinch settles promptly.
    this.#target =
      this.#color + Math.max(-Math.PI, Math.min(Math.PI, this.#target - this.#color + zoom));
    this.#lastMotion = now;
  }

  public sample(now: number): { readonly level: number; readonly color: number } | undefined {
    const elapsed = this.#rendering ? 0 : now - this.#lastMotion;
    const delta = now - this.#lastTick;
    this.#lastTick = now;
    const fall = Math.min(delta, Math.max(0, elapsed - HOLD_SECONDS));
    this.#level = Math.max(
      0,
      Math.min(1, this.#level + (delta - fall) / ATTACK_SECONDS) - fall / RELEASE_SECONDS,
    );
    this.#color += (this.#target - this.#color) * (1 - Math.exp(-delta * 0.7));
    if (elapsed >= HOLD_SECONDS + RELEASE_SECONDS + TAIL_SECONDS) return undefined;
    return { level: this.#level, color: this.#color };
  }
}

export class PadController {
  #session: PadSession | undefined = undefined;
  #foreground: AppStateStore | undefined = undefined;
  #rendering = false;

  public bind(store: AppStateStore): () => void {
    let listeners: AbortController | undefined;

    const sync = (): void => {
      listeners?.abort();
      this.#stop("fade");
      if (store.getSnapshot().pads === "on") {
        listeners = new AbortController();
        this.#listen(store, listeners.signal);
      }
    };

    sync();
    const unsubscribe = store.subscribe((next, previous) => {
      if (next.pads !== previous.pads) sync();
      if (next.padVolume !== previous.padVolume) this.#session?.setVolume(next.padVolume);
    });
    return (): void => {
      unsubscribe();
      listeners?.abort();
      this.#stop("immediate");
    };
  }

  public setRendering(active: boolean): void {
    this.#rendering = active;
    if (active) this.#start();
    this.#session?.setRendering(active);
  }

  public checkpoint(pass: number): void {
    this.#session?.checkpoint(pass);
  }

  public navigate(message: ClientMessage): void {
    if (message.type === CLIENT_TRANSFORM_VIEW) {
      this.#start();
      this.#session?.move(message.anchored?.logScale ?? 0);
    }
  }

  #listen(store: AppStateStore, signal: AbortSignal): void {
    let resume = true;

    const hide = (): void => {
      if (!this.#foreground) return;
      resume = this.#session?.active ?? false;
      this.#stop("immediate");
    };

    const show = (): void => {
      if (document.hidden || this.#foreground) return;
      this.#foreground = store;
      if (resume || this.#rendering) this.#start();
    };

    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) hide();
        else show();
      },
      { signal },
    );
    globalThis.addEventListener("pagehide", hide, { signal });
    globalThis.addEventListener("pageshow", show, { signal });
    // Mobile tab switchers can take focus before the page becomes hidden.
    if (navigator.maxTouchPoints > 0) {
      globalThis.addEventListener("blur", hide, { signal });
      globalThis.addEventListener("focus", show, { signal });
      document.addEventListener("touchend", show, { signal, passive: true });
    }
    show();
  }

  #stop(mode: "fade" | "immediate"): void {
    this.#foreground = undefined;
    this.#session?.dispose(mode);
    this.#session = undefined;
  }

  #start(): void {
    const store = this.#foreground;
    if (!store || this.#session) return;
    const initial = store.getSnapshot();

    const fail = (): void => {
      store.setPads("unavailable");
    };

    try {
      const session = new PadSession(fail);
      this.#session = session;
      session.setVolume(store.getSnapshot().padVolume);
      session.setRendering(this.#rendering);
      void session.start().catch(() => {
        if (this.#session === session) fail();
      });
    } catch {
      // Wait until all views have seen the enabling commit before rolling it back.
      globalThis.queueMicrotask(() => {
        if (store.getSnapshot() === initial) fail();
      });
    }
  }
}

class PadSession {
  readonly #bells = new CheckpointBells();
  readonly #mix = new PadEnvelope();
  readonly #context = new AudioContext();
  readonly #output = this.#context.createGain();
  readonly #abort = new AbortController();
  readonly #fail: () => void;
  #node: AudioWorkletNode | undefined = undefined;
  #timer: number | undefined = undefined;
  #volume = 0;

  constructor(fail: () => void) {
    this.#fail = fail;
  }

  public async start(): Promise<void> {
    const context = this.#context;
    const { signal } = this.#abort;
    requestPlayback(signal);
    // Resume inside the enabling gesture, even if loading the synth takes a while.
    this.#setRunning(true);
    document.addEventListener(
      "touchend",
      () => {
        // Safari can interrupt an active context without stopping our mix timer.
        if (!document.hidden && this.active && context.state !== "running") {
          this.#setRunning(true);
        }
      },
      { signal, passive: true, capture: true },
    );
    const [, module] = await Promise.all([
      context.audioWorklet.addModule(toSafeUrl(DIRECTORY + "worklet.js")),
      loadModule(signal),
    ]);
    if (signal.aborted) return;
    const node = new AudioWorkletNode(context, "bandtable", {
      numberOfInputs: 0,
      outputChannelCount: [2],
      processorOptions: { module, sampleRate: context.sampleRate },
    });
    this.#node = node;
    node.addEventListener("processorerror", this.#fail, { signal });
    node.connect(this.#output).connect(context.destination);
    startChord(message => {
      node.port.postMessage(message);
    });
    if (document.hidden) this.#sleep();
    else this.move(0);
  }

  public get active(): boolean {
    return !this.#node || this.#timer !== undefined;
  }

  public setVolume(percent: number): void {
    this.#volume = percent * 0.01;
    if (this.#timer !== undefined) {
      this.#output.gain.setTargetAtTime(this.#volume, this.#context.currentTime, 0.04);
    }
  }

  public setRendering(active: boolean): void {
    this.#mix.setRendering(active, this.#context.currentTime);
    this.#wake();
  }

  public checkpoint(pass: number): void {
    if (!this.#node || document.hidden || this.#volume === 0) return;
    this.#bells.checkpoint(pass, this.#context.currentTime);
  }

  public move(zoom: number): void {
    this.#bells.cancelPending();
    this.#mix.move(zoom, this.#context.currentTime);
    this.#wake();
  }

  public dispose(mode: "fade" | "immediate"): void {
    this.#clearTimer();
    this.#node?.port.close();
    const context = this.#context;
    const gain = this.#output.gain;
    if (mode === "immediate") {
      // A hidden page may freeze before a fade timer runs. Cut the output before
      // releasing the playback session and never reuse an interrupted worklet.
      gain.cancelScheduledValues(context.currentTime);
      gain.setValueAtTime(0, context.currentTime);
      this.#output.disconnect();
      this.#node?.disconnect();
      this.#abort.abort();
      void context.close();
      return;
    }
    this.#abort.abort();
    gain.setTargetAtTime(0, context.currentTime, 0.012);
    globalThis.setTimeout(() => {
      void context.close();
    }, 90);
  }

  #wake(): void {
    if (!this.#node || document.hidden || this.#timer !== undefined) return;
    // Suspension freezes the synth mid-chord, including any ringing reflections.
    const now = this.#context.currentTime;
    const gain = this.#output.gain;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(0, now);
    gain.setTargetAtTime(this.#volume, now, 0.32);
    this.#setRunning(true);
    const port = this.#node.port;
    this.#timer = globalThis.setInterval(() => {
      this.#update(port);
    }, TICK_MS);
  }

  #update(port: MessagePort): void {
    const now = this.#context.currentTime;
    const mix = this.#mix.sample(now);
    if (!mix) {
      this.#sleep();
      return;
    }

    // Fade the voices before the reverb so its tail rings out.
    const send = (message: PadMessage): void => {
      port.postMessage(message);
    };

    mixChord(send, mix.color, now, mix.level);
    this.#bells.update(send, now);
  }

  #sleep(): void {
    this.#bells.cancelPending();
    this.#clearTimer();
    this.#setRunning(false);
  }

  #setRunning(running: boolean): void {
    const context = this.#context;
    const change = running ? context.resume() : context.suspend();
    void change.catch(() => {
      if (!this.#abort.signal.aborted) this.#fail();
    });
  }

  #clearTimer(): void {
    globalThis.clearInterval(this.#timer);
    this.#timer = undefined;
  }
}

function requestPlayback(signal: AbortSignal): void {
  if (!("audioSession" in navigator)) return;
  const session = navigator.audioSession;
  if (!session || typeof session !== "object" || !("type" in session) || session.type !== "auto")
    return;
  session.type = "playback";
  signal.addEventListener("abort", () => {
    if (session.type === "playback") session.type = "auto";
  });
}

async function loadModule(signal: AbortSignal): Promise<WebAssembly.Module> {
  const response = await globalThis.fetch(toSafeUrl(DIRECTORY + "bandtable.wasm"), { signal });
  if (!response.ok) throw new Error("Could not load the pad synthesizer");
  return WebAssembly.compile(await response.arrayBuffer());
}
