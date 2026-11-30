import { type ServerMessage, type WorkerMessage } from "./api.ts";
import { assert } from "./assert.ts";
import { ensureCrossOriginIsolation } from "./isolation.ts";
import { initializeKeyboardController } from "./keyboard.controller.ts";
import * as Message from "./message.types.ts";
import { initializeMouseController } from "./mouse.controller.ts";
import { initializeSettingsController } from "./settings/controller.ts";
import { Viewport, getDevicePixelRatio, getInitialCanvasSize } from "./viewport.ts";

await ensureCrossOriginIsolation();

const fractalCanvas = document.querySelector<HTMLCanvasElement>("#fractal-canvas");
const overlayCanvas = document.querySelector<HTMLCanvasElement>("#overlay-canvas");
assert(fractalCanvas && overlayCanvas, "Required canvas elements not found");

const initialPixelRatio = getDevicePixelRatio();
const [initialWidth, initialHeight] = getInitialCanvasSize(initialPixelRatio);
fractalCanvas.width = initialWidth;
fractalCanvas.height = initialHeight;
overlayCanvas.width = initialWidth;
overlayCanvas.height = initialHeight;

const offscreenFractal = fractalCanvas.transferControlToOffscreen();
const offscreenOverlay = overlayCanvas.transferControlToOffscreen();

const worker = new Worker(new URL("worker/client.worker.ts", import.meta.url), { type: "module" });

let initialized = false;

worker.addEventListener("message", (event: MessageEvent) => {
  const message = event.data as ServerMessage;
  assert(!initialized, "Received duplicate SERVER_INIT handshake");
  initialized = true;
  const viewport = new Viewport(worker);
  initializeMouseController(worker, fractalCanvas, viewport);
  initializeKeyboardController(worker);
  initializeSettingsController(worker, viewport, message);
});

const initMessage: WorkerMessage = {
  type: Message.INIT,
  fractalCanvas: offscreenFractal,
  overlayCanvas: offscreenOverlay,
  pixelRatio: initialPixelRatio,
};
worker.postMessage(initMessage, [offscreenFractal, offscreenOverlay]);
