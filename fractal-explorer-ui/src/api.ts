import * as Fractal from "./fractal.types.ts";
import * as Message from "./message.types.ts";
import * as Strategy from "./strategy.types.ts";

export interface Resize {
  readonly type: typeof Message.RESIZE;
  readonly width: number;
  readonly height: number;
}

export interface Pan {
  readonly type: typeof Message.PAN;
  readonly dx: number;
  readonly dy: number;
}

export interface Zoom {
  readonly type: typeof Message.ZOOM;
  readonly x: number;
  readonly y: number;
  readonly delta: number;
}

export type FractalDescriptor =
  | { readonly fractal: typeof Fractal.JULIA; readonly cx: number; readonly cy: number }
  | { readonly fractal: typeof Fractal.MANDELBROT };

export type FractalSettings = {
  readonly type: typeof Message.FRACTAL_SETTINGS;
} & FractalDescriptor;

export interface RenderSettings {
  readonly type: typeof Message.RENDER_SETTINGS;
  readonly maxIterations: number;
  readonly strategy: Strategy.RenderStrategyType;
  readonly passMask: number;
}

export interface ColorStep {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly steps: number;
}

export interface ColorSettings {
  readonly type: typeof Message.COLOR_SETTINGS;
  readonly palette: readonly ColorStep[];
}

export interface ThreadSettings {
  readonly type: typeof Message.THREAD_SETTINGS;
  readonly threadCount: number;
}

export interface ResetView {
  readonly type: typeof Message.RESET_VIEW;
}

export interface IndicatorSettings {
  readonly type: typeof Message.INDICATOR_SETTINGS;
  readonly renderIndicator: boolean;
  readonly splitIndicator: boolean;
  readonly completionIndicator: boolean;
}

export interface OverlayResize {
  readonly type: typeof Message.OVERLAY_RESIZE;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
}

export type ClientMessage =
  | Resize
  | Pan
  | Zoom
  | FractalSettings
  | RenderSettings
  | ColorSettings
  | ThreadSettings
  | ResetView;

export interface Init {
  readonly type: typeof Message.INIT;
  readonly fractalCanvas: OffscreenCanvas;
  readonly overlayCanvas: OffscreenCanvas;
  readonly pixelRatio: number;
}

export type WorkerMessage = Init | IndicatorSettings | OverlayResize | ClientMessage;

export interface ThreadConfig {
  readonly maxThreads: number;
  readonly threadCount: number;
}

export interface ServerInit {
  readonly type: typeof Message.SERVER_INIT;
  readonly threads: ThreadConfig;
  readonly fractal: FractalDescriptor;
  readonly maxIterations: number;
  readonly strategy: Strategy.RenderStrategyType;
  readonly passMask: number;
  readonly palette: readonly ColorStep[];
}

export type ServerMessage = ServerInit;

/** Instance of the Rust `Backend` exported by the wasm module (JSON commands in, shared-memory frames out). */
export interface WasmBackend {
  initJson(): string;
  send(messageJson: string): void;
  pause(): void;
  pollFrame(): boolean;
  telemetryPtr(): number;
  telemetryLen(): number;
  pixelsPtr(): number;
}

export interface WasmInitOptions {
  /* oxlint-disable-next-line project/identifier-case */
  readonly module_or_path?: unknown;
  readonly memory?: WebAssembly.Memory;
}

export interface WasmExports {
  readonly memory: WebAssembly.Memory;
}

/** The subset of the generated wasm-bindgen module the UI relies on. */
export interface WasmModule {
  readonly default: (options?: WasmInitOptions) => Promise<WasmExports>;
  /* oxlint-disable-next-line project/identifier-case */
  readonly Backend: new (maxThreads: number) => WasmBackend;
  readonly workerEntry: (job: number) => void;
}

export interface ServiceWorkerFetchEvent {
  readonly request: Request;
  readonly respondWith: (response: Promise<Response>) => void;
}

/** The slice of `ServiceWorkerGlobalScope` the cross-origin-isolation worker uses. */
export interface ServiceWorkerScope {
  readonly skipWaiting: () => Promise<void>;
  readonly clients: { readonly claim: () => Promise<void> };
  readonly addEventListener: (type: string, listener: (event: never) => void) => void;
}

/** Sent to each Rust-requested thread worker so it joins the shared wasm memory and runs its job. */
export interface ThreadStart {
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
  readonly job: number;
}
