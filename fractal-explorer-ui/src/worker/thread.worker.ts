import * as generated from "fractal-wasm";

import { type ThreadStart, type WasmModule } from "../api.ts";

const wasm = generated as unknown as WasmModule;

async function runThread(start: ThreadStart): Promise<void> {
  /* oxlint-disable-next-line project/identifier-case */
  await wasm.default({ module_or_path: start.module, memory: start.memory });
  // Blocks this worker for the lifetime of the Rust thread.
  wasm.workerEntry(start.job);
}

globalThis.addEventListener("message", (event: MessageEvent) => {
  void runThread(event.data as ThreadStart);
});
