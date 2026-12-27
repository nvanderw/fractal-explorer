import { type ServerInit } from "../../core_protocol/protocol_api.ts";
import {
  type WorkerInit,
  type WorkerMessage,
  type WorkerPassComplete,
  type WorkerRenderActivity,
} from "../../core_worker/worker_api.ts";

export const WEB_WORKER_BOOT = 10;
export const WEB_WORKER_SHUTDOWN = 11;
export const WEB_HOST_READY = 12;
export const WEB_AUX_BOOT = 13;
export const WEB_SPAWN_COMPUTE_WORKERS = 14;

export const WEB_MODE_THREADED = 0;
export const WEB_MODE_SINGLE = 1;

export const COOP_SLICE_BUDGET_MICROS = 8_000;

export const WASM_THREADED_URL = "./fractal_wasm_threaded.wasm";
export const WASM_SINGLE_URL = "./fractal_wasm_single.wasm";

export type WebWorkerMode = typeof WEB_MODE_THREADED | typeof WEB_MODE_SINGLE;

export interface WorkerMemorySlab {
  readonly stackTop: number;
  readonly tlsPtr: number;
}

export interface WebThreadedBootMessage {
  readonly type: typeof WEB_WORKER_BOOT;
  readonly mode: typeof WEB_MODE_THREADED;
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
  readonly maxPages: number;
  readonly maxThreads: number;
  readonly fractalCanvas: OffscreenCanvas;
  readonly overlayCanvas: OffscreenCanvas;
  readonly pixelRatio: number;
}

export interface WebSingleBootMessage {
  readonly type: typeof WEB_WORKER_BOOT;
  readonly mode: typeof WEB_MODE_SINGLE;
  readonly module: WebAssembly.Module;
  readonly fractalCanvas: OffscreenCanvas;
  readonly overlayCanvas: OffscreenCanvas;
  readonly pixelRatio: number;
}

export type WebWorkerBootMessage = WebThreadedBootMessage | WebSingleBootMessage;

export interface WebWorkerShutdownMessage {
  readonly type: typeof WEB_WORKER_SHUTDOWN;
}

export interface WebHostReadyMessage {
  readonly type: typeof WEB_HOST_READY;
  readonly init: ServerInit;
  readonly maxPixels: number;
  readonly coordinatorSlab?: WorkerMemorySlab | undefined;
  readonly computeSlabs: readonly WorkerMemorySlab[];
}

export interface WebAuxBootMessage {
  readonly type: typeof WEB_AUX_BOOT;
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
  readonly stackTop: number;
  readonly tlsPtr: number;
  readonly workerId: number;
}

export interface WebSpawnComputeWorkersMessage {
  readonly type: typeof WEB_SPAWN_COMPUTE_WORKERS;
  readonly startWorkerId: number;
  readonly slabs: readonly WorkerMemorySlab[];
}

export type PresenterOutgoingMessage =
  | WebHostReadyMessage
  | WebSpawnComputeWorkersMessage
  | WorkerPassComplete
  | WorkerRenderActivity;

export type PresenterIncomingMessage =
  | Exclude<WorkerMessage, WorkerInit>
  | WebWorkerBootMessage
  | WebWorkerShutdownMessage;
