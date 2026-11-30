import * as generated from "fractal-wasm";

import { type ClientMessage, type ServerMessage, type ThreadStart, type WasmModule } from "../api.ts";
import { type Backend, type BackendSink } from "./backend.ts";
import { decodeTelemetry } from "./frame.decoder.ts";

const FRAME_INTERVAL_MS = 33;
const FALLBACK_THREADS = 4;

const wasm = generated as unknown as WasmModule;

/** Rust calls this global to start a thread; the new worker joins the shared memory and runs the Rust job. */
function spawnWorker(name: string, job: number, module: WebAssembly.Module, memory: WebAssembly.Memory): void {
  const worker = new Worker(new URL("./thread.worker.ts", import.meta.url), { type: "module", name });
  const message: ThreadStart = { module, memory, job };
  worker.postMessage(message);
}

export async function startWasmBackend(sink: BackendSink): Promise<Backend> {
  Reflect.set(globalThis, "spawn_worker", spawnWorker);
  const exports = await wasm.default();
  const backend = new wasm.Backend(globalThis.navigator.hardwareConcurrency || FALLBACK_THREADS);
  sink.onInit_(JSON.parse(backend.initJson()) as ServerMessage);

  globalThis.setInterval(() => {
    if (!backend.pollFrame()) return;
    const buffer = exports.memory.buffer;
    const telemetry = decodeTelemetry(new Uint32Array(buffer, backend.telemetryPtr(), backend.telemetryLen()));
    const pixels = new Uint32Array(buffer, backend.pixelsPtr(), telemetry.width_ * telemetry.height_);
    sink.onFrame_({ ...telemetry, pixels_: pixels });
  }, FRAME_INTERVAL_MS);

  return {
    send_: (message: ClientMessage): void => {
      backend.send(JSON.stringify(message));
    },
  };
}
