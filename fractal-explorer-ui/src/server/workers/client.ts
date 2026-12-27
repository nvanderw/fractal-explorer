import { assert } from "../../core_protocol/assert.ts";
import {
  CLIENT_RESIZE,
  type ClientEnvelope,
  type ServerInit,
  WEBSOCKET_CLOSE_SUPERSEDED,
} from "../../core_protocol/protocol_api.ts";
import { decodeFrame, encodeFrameAck, isFrameSettled } from "../../core_worker/frame_decoder.ts";
import { FramePresenter } from "../../core_worker/frame_presenter.ts";
import {
  WORKER_CLIENT_MESSAGE,
  WORKER_INDICATOR_SETTINGS,
  WORKER_INIT,
  WORKER_OVERLAY_RESIZE,
  WORKER_RENDER_ACTIVITY,
} from "../../core_worker/worker_api.ts";
import {
  PassTracker,
  parseServerMessage,
  readWorkerMessage,
} from "../../core_worker/worker_transport.ts";
import {
  CONNECTION_DISCONNECTED,
  CONNECTION_RECONNECTING,
  CONNECTION_SUPERSEDED,
  SERVER_CONNECTION_STATUS,
  SERVER_WORKER_RECONNECT,
  SERVER_WORKER_VISIBILITY,
  type ServerConnectionState,
  type ServerWorkerIncomingMessage,
  type ServerWorkerOutgoingMessage,
  type ServerWorkerReconnect,
  type ServerWorkerVisibility,
} from "./client_api.ts";

interface ViewportDimensions {
  readonly width: number;
  readonly height: number;
}

const RECONNECT_BASE_DELAY_MS = 500;
const RECONNECT_MAX_DELAY_MS = 8_000;
const MAX_AUTO_RETRIES = 5;

export interface ClientWebSocket {
  binaryType: string;
  readonly readyState: number;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
    options?: AddEventListenerOptions,
  ): void;
  addEventListener(
    type: "close",
    listener: (event: CloseEvent) => void,
    options?: AddEventListenerOptions,
  ): void;
  close(): void;
  send(data: string | ArrayBuffer): void;
}

export interface FractalClientDeps {
  readonly postMessage: (message: ServerWorkerOutgoingMessage) => void;
  readonly createWebSocket: (url: string) => ClientWebSocket;
  readonly scheduleRaf: (callback: (now: number) => void) => void;
  readonly scheduleTimeout: (callback: () => void, delayMs: number) => number;
  readonly cancelTimeout: (id: number) => void;
  readonly buildSocketUrl: () => string;
}

declare const hasBandtableAssets: boolean;

export class FractalClientSession {
  readonly #passes =
    typeof hasBandtableAssets !== "undefined" && hasBandtableAssets ? new PassTracker() : undefined;

  readonly #deps: FractalClientDeps;

  readonly #renderFrame = (now: number): void => {
    this.#onAnimationFrame(now);
  };

  #presenter: FramePresenter | undefined = undefined;
  #socket: ClientWebSocket | undefined = undefined;
  #socketAbort: AbortController | undefined = undefined;
  #pendingAckSocket: ClientWebSocket | undefined = undefined;
  #lastViewportSize: ViewportDimensions | undefined = undefined;
  #retryTimer: number | undefined = undefined;
  #rafScheduled = false;
  #renderActive = false;
  #lastSubmittedSeq = 0;
  #visible = true;
  #superseded = false;
  #retryAttempt = 0;

  constructor(deps: FractalClientDeps) {
    this.#deps = deps;
  }

  public handleEvent(event: MessageEvent<unknown>): void {
    this.#handleWorkerMessage(event);
  }

  public handleMessage(message: ServerWorkerIncomingMessage): void {
    switch (message.type) {
      case WORKER_INIT: {
        this.#init(message.fractalCanvas, message.overlayCanvas, message.pixelRatio);
        break;
      }
      case WORKER_OVERLAY_RESIZE: {
        assert(this.#presenter, "OVERLAY_RESIZE called before initialization");
        if (this.#presenter.resizeOverlay(message.width, message.height, message.pixelRatio)) {
          this.#ensureRaf();
        }
        break;
      }
      case WORKER_INDICATOR_SETTINGS: {
        assert(this.#presenter, "INDICATOR_SETTINGS called before initialization");
        this.#presenter.setIndicators(message);
        this.#ensureRaf();
        break;
      }
      case WORKER_CLIENT_MESSAGE: {
        this.#handleClientEnvelope(message.payload);
        break;
      }
      case SERVER_WORKER_RECONNECT: {
        this.#handleReconnectRequest(message.force);
        break;
      }
      case SERVER_WORKER_VISIBILITY: {
        this.#handleVisibilityChange(message.visible);
        break;
      }
    }
  }

  #handleWorkerMessage(event: MessageEvent<unknown>): void {
    const control = parseControlMessage(event.data);
    if (control) {
      this.handleMessage(control);
      return;
    }
    this.handleMessage(readWorkerMessage(event));
  }

  #init(fractalCanvas: OffscreenCanvas, overlayCanvas: OffscreenCanvas, pixelRatio: number): void {
    this.#clearRetryTimer();
    this.#teardownSocket();
    this.#presenter = new FramePresenter({
      fractalCanvas,
      overlayCanvas,
      pixelRatio,
      onFramePainted: (frameSeq: number): void => {
        this.#sendFrameAck(frameSeq);
      },
    });
    this.#lastViewportSize = undefined;
    this.#lastSubmittedSeq = 0;
    this.#setRenderActive(false);
    this.#superseded = false;
    this.#retryAttempt = 0;
    this.#connect();
  }

  #handleClientEnvelope(payload: ClientEnvelope): void {
    assert(this.#presenter, "CLIENT_MESSAGE called before initialization");
    if (payload.command.type === CLIENT_RESIZE) {
      this.#lastViewportSize = {
        width: payload.command.width,
        height: payload.command.height,
      };
      if (this.#presenter.resizeFractal(payload.command.width, payload.command.height)) {
        this.#ensureRaf();
      }
    }
    this.#sendClientEnvelope(payload);
  }

  #handleVisibilityChange(visible: boolean): void {
    const wasHidden = !this.#visible;
    this.#visible = visible;
    if (!visible) {
      this.#clearRetryTimer();
      return;
    }
    this.#handleReconnectRequest(wasHidden);
  }

  #handleReconnectRequest(force: boolean): void {
    if (!this.#presenter || this.#socket) {
      return;
    }
    if (!force && (this.#superseded || !this.#visible)) {
      return;
    }
    this.#superseded = false;
    this.#retryAttempt = 0;
    this.#clearRetryTimer();
    this.#postStatus(CONNECTION_RECONNECTING);
    this.#connect();
  }

  #connect(): void {
    if (this.#socket || !this.#presenter) {
      return;
    }
    this.#clearRetryTimer();
    const socketAbort = new AbortController();
    this.#socketAbort = socketAbort;

    const webSocket = this.#deps.createWebSocket(this.#deps.buildSocketUrl());
    webSocket.binaryType = "arraybuffer";
    webSocket.addEventListener(
      "message",
      event => {
        this.#handleSocketMessage(webSocket, event);
      },
      { signal: socketAbort.signal },
    );
    webSocket.addEventListener(
      "close",
      event => {
        this.#handleSocketClose(webSocket, event);
      },
      { signal: socketAbort.signal },
    );
    this.#socket = webSocket;
  }

  #handleSocketMessage(socket: ClientWebSocket, event: MessageEvent<unknown>): void {
    if (socket !== this.#socket) {
      return;
    }
    if (typeof event.data === "string") {
      this.#handleServerInit(parseServerMessage(event.data));
      return;
    }
    if (!(event.data instanceof ArrayBuffer)) {
      throw new TypeError("Expected binary ArrayBuffer frame on WebSocket");
    }
    assert(this.#presenter, "handleSocketMessage called before initialization");
    const frame = decodeFrame(event.data);
    this.#pendingAckSocket = socket;
    this.#presenter.applyFrame(frame);
    const checkpoint = this.#passes?.take(frame, this.#lastSubmittedSeq);
    if (checkpoint) this.#deps.postMessage(checkpoint);
    this.#setRenderActive(!isFrameSettled(frame, this.#lastSubmittedSeq));
    this.#ensureRaf();
  }

  #handleServerInit(message: ServerInit): void {
    this.#superseded = false;
    this.#retryAttempt = 0;
    this.#lastSubmittedSeq = 0;
    this.#passes?.reset();
    this.#clearRetryTimer();
    this.#deps.postMessage(message);
    // On reconnect, immediately replay cached viewport dimensions with seq 0 (aligning with
    // FrameState::begin_session's acknowledged_seq = 0 baseline) without a main-thread round-trip.
    if (this.#lastViewportSize) {
      const replay: ClientEnvelope = {
        seq: 0,
        command: {
          type: CLIENT_RESIZE,
          width: this.#lastViewportSize.width,
          height: this.#lastViewportSize.height,
        },
      };
      this.#sendClientEnvelope(replay);
    }
  }

  #handleSocketClose(socket: ClientWebSocket, event: CloseEvent): void {
    if (socket !== this.#socket) {
      return;
    }
    assert(this.#presenter, "handleSocketClose called before initialization");
    this.#teardownSocket();
    this.#setRenderActive(false);
    this.#presenter.clearOverlay();
    this.#ensureRaf();

    if (event.code === WEBSOCKET_CLOSE_SUPERSEDED) {
      this.#superseded = true;
      this.#retryAttempt = 0;
      this.#clearRetryTimer();
      this.#postStatus(CONNECTION_SUPERSEDED);
      return;
    }

    this.#superseded = false;
    if (this.#retryAttempt >= MAX_AUTO_RETRIES) {
      this.#postStatus(CONNECTION_DISCONNECTED);
      return;
    }
    if (!this.#visible) {
      this.#postStatus(CONNECTION_DISCONNECTED);
      return;
    }

    const delayMs = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_BASE_DELAY_MS * 2 ** this.#retryAttempt,
    );
    this.#retryAttempt += 1;
    this.#postStatus(CONNECTION_RECONNECTING);
    this.#retryTimer = this.#deps.scheduleTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#visible && !this.#socket && !this.#superseded) {
        this.#connect();
      }
    }, delayMs);
  }

  #teardownSocket(): void {
    this.#socketAbort?.abort();
    this.#socketAbort = undefined;
    this.#pendingAckSocket = undefined;
    const active = this.#socket;
    this.#socket = undefined;
    active?.close();
  }

  #clearRetryTimer(): void {
    if (this.#retryTimer !== undefined) {
      this.#deps.cancelTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }
  }

  #postStatus(status: ServerConnectionState): void {
    const message: ServerWorkerOutgoingMessage = { type: SERVER_CONNECTION_STATUS, status };
    this.#deps.postMessage(message);
  }

  #onAnimationFrame(now: number): void {
    this.#rafScheduled = false;
    if (this.#presenter?.paint(now)) {
      this.#ensureRaf();
    }
  }

  #ensureRaf(): void {
    if (this.#rafScheduled) {
      return;
    }
    this.#rafScheduled = true;
    this.#deps.scheduleRaf(this.#renderFrame);
  }

  #sendFrameAck(frameSeq: number): void {
    const socket = this.#socket;
    if (socket && socket === this.#pendingAckSocket && socket.readyState === WebSocket.OPEN) {
      this.#pendingAckSocket = undefined;
      socket.send(encodeFrameAck(frameSeq));
    }
  }

  #sendClientEnvelope(envelope: ClientEnvelope): void {
    const socket = this.#socket;
    if (socket?.readyState === WebSocket.OPEN) {
      this.#lastSubmittedSeq = envelope.seq;
      this.#setRenderActive(true);
      socket.send(JSON.stringify(envelope));
    }
  }

  #setRenderActive(active: boolean): void {
    if (this.#renderActive === active) {
      return;
    }
    this.#renderActive = active;
    const message: ServerWorkerOutgoingMessage = { type: WORKER_RENDER_ACTIVITY, active };
    this.#deps.postMessage(message);
  }
}

function parseControlMessage(
  data: unknown,
): ServerWorkerReconnect | ServerWorkerVisibility | undefined {
  if (typeof data !== "object" || !data || !("type" in data)) {
    return undefined;
  }
  if (data.type === SERVER_WORKER_RECONNECT) {
    const force = readBooleanField(data, "force");
    return force === undefined ? undefined : { type: SERVER_WORKER_RECONNECT, force };
  }
  if (data.type === SERVER_WORKER_VISIBILITY) {
    const visible = readBooleanField(data, "visible");
    return visible === undefined ? undefined : { type: SERVER_WORKER_VISIBILITY, visible };
  }
  return undefined;
}

function readBooleanField(record: object, key: string): boolean | undefined {
  const value: unknown = Reflect.get(record, key);
  return typeof value === "boolean" ? value : undefined;
}

function isDedicatedWorkerScope(
  scope: typeof globalThis,
): scope is DedicatedWorkerGlobalScope & typeof globalThis {
  return "postMessage" in scope && !("window" in scope) && !("skipWaiting" in scope);
}

if (isDedicatedWorkerScope(globalThis)) {
  const scope = globalThis;
  const session = new FractalClientSession({
    postMessage: message => {
      scope.postMessage(message);
    },
    createWebSocket: url => new WebSocket(url),
    scheduleRaf: callback => {
      scope.requestAnimationFrame(callback);
    },
    scheduleTimeout: (callback, delayMs) => scope.setTimeout(callback, delayMs),
    cancelTimeout: id => {
      scope.clearTimeout(id);
    },
    buildSocketUrl: () => {
      const websocketScheme = scope.location.protocol === "https:" ? "wss" : "ws";
      return `${websocketScheme}://${scope.location.host}/ws/stream_fractal`;
    },
  });
  scope.addEventListener("message", (event: MessageEvent<unknown>) => {
    session.handleEvent(event);
  });
}
