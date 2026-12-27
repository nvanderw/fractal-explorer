import { type ClientEnvelope } from "../core_protocol/protocol_api.ts";
import { type IndicatorSettings, type OverlayResize } from "../core_protocol/transport_api.ts";

export const WORKER_INIT = 0;
export const WORKER_OVERLAY_RESIZE = 1;
export const WORKER_INDICATOR_SETTINGS = 2;
export const WORKER_CLIENT_MESSAGE = 3;
export const WORKER_RENDER_ACTIVITY = 4;

export const WORKER_PASS_COMPLETE = 5;

export interface WorkerPassComplete {
  readonly type: typeof WORKER_PASS_COMPLETE;
  readonly pass: number;
}

export interface WorkerInit {
  readonly type: typeof WORKER_INIT;
  readonly fractalCanvas: OffscreenCanvas;
  readonly overlayCanvas: OffscreenCanvas;
  readonly pixelRatio: number;
}

export interface WorkerOverlayResize extends OverlayResize {
  readonly type: typeof WORKER_OVERLAY_RESIZE;
}

export interface WorkerIndicatorSettings extends IndicatorSettings {
  readonly type: typeof WORKER_INDICATOR_SETTINGS;
}

export interface WorkerClientEnvelope {
  readonly type: typeof WORKER_CLIENT_MESSAGE;
  readonly payload: ClientEnvelope;
}

export interface WorkerRenderActivity {
  readonly type: typeof WORKER_RENDER_ACTIVITY;
  readonly active: boolean;
}

export type WorkerMessage =
  | WorkerInit
  | WorkerOverlayResize
  | WorkerIndicatorSettings
  | WorkerClientEnvelope;
