import { HAS_PADS, PadController } from "../core_dom/audio/pads.ts";
import { mountExplorerUi } from "../core_dom/explorer_ui.ts";
import { createActionStatusPill } from "../core_dom/status_pill_dom.ts";
import { getDevicePixelRatio, getInitialCanvasSize } from "../core_dom/viewport.ts";
import { createWakeLockController } from "../core_dom/wake_lock.ts";
import { AppStateStore, createInitialAppState } from "../core_protocol/app_state.ts";
import { assert } from "../core_protocol/assert.ts";
import { WORKER_INIT, type WorkerMessage } from "../core_worker/worker_api.ts";
import { createWorkerRenderTransport } from "../core_worker/worker_render_transport.ts";
import { parseWorkerRenderActivity, readServerMessage } from "../core_worker/worker_transport.ts";
import {
  ServerConnectionController,
  createReconnectMessage,
  createVisibilityMessage,
  parseConnectionStatus,
} from "./connection_controller.ts";

const viewportStage = document.querySelector<HTMLDivElement>("#viewport-stage");
const fractalCanvas = document.querySelector<HTMLCanvasElement>("#fractal-canvas");
const overlayCanvas = document.querySelector<HTMLCanvasElement>("#overlay-canvas");
const settingsPane = document.querySelector<HTMLDivElement>("#settings-pane");
assert(
  viewportStage && fractalCanvas && overlayCanvas && settingsPane,
  "Required canvas elements not found",
);

const initialPixelRatio = getDevicePixelRatio();
const { width: initialWidth, height: initialHeight } = getInitialCanvasSize(initialPixelRatio);
fractalCanvas.width = initialWidth;
fractalCanvas.height = initialHeight;
overlayCanvas.width = initialWidth;
overlayCanvas.height = initialHeight;

const offscreenFractal = fractalCanvas.transferControlToOffscreen();
const offscreenOverlay = overlayCanvas.transferControlToOffscreen();

const worker = new Worker(new URL("workers/client.ts", import.meta.url), { type: "module" });
const transport = createWorkerRenderTransport(worker);
const wakeLock = createWakeLockController();
const pads = HAS_PADS ? new PadController() : undefined;
let store: AppStateStore | undefined = undefined;

const connectionPill = createActionStatusPill(() => {
  connectionController.handleActionClick();
});
settingsPane.before(connectionPill.element);

const connectionController = new ServerConnectionController({
  postReconnect: force => {
    worker.postMessage(createReconnectMessage(force));
  },
  postVisibility: visible => {
    worker.postMessage(createVisibilityMessage(visible));
  },
  scheduleTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  cancelTimeout: id => {
    globalThis.clearTimeout(id);
  },
  pill: connectionPill,
});

worker.addEventListener("message", (event: MessageEvent<unknown>) => {
  const activityMessage = parseWorkerRenderActivity(event.data);
  if (activityMessage) {
    wakeLock.setActive(activityMessage.active);
    pads?.setRendering(activityMessage.active);
    return;
  }
  const statusMessage = parseConnectionStatus(event.data);
  if (statusMessage) {
    connectionController.applyStatus(statusMessage.status);
    return;
  }
  const message = readServerMessage(event);
  connectionController.handleConnected();
  if (store === undefined) {
    store = new AppStateStore(createInitialAppState(message));
    mountExplorerUi({ pads, store, transport, viewportStage });
    return;
  }
  store.applyServerInit(message);
});

document.addEventListener("visibilitychange", () => {
  connectionController.handleVisibilityChange(document.visibilityState !== "hidden");
});

globalThis.addEventListener("focus", () => {
  connectionController.handleFocus();
});

globalThis.addEventListener("online", () => {
  connectionController.handleOnline();
});

// Synchronize initial visibility before WORKER_INIT so background-opened tabs start with
// #visible = false instead of assuming foreground focus.
connectionController.handleVisibilityChange(document.visibilityState !== "hidden");

const initMessage: WorkerMessage = {
  type: WORKER_INIT,
  fractalCanvas: offscreenFractal,
  overlayCanvas: offscreenOverlay,
  pixelRatio: initialPixelRatio,
};
worker.postMessage(initMessage, [offscreenFractal, offscreenOverlay]);
