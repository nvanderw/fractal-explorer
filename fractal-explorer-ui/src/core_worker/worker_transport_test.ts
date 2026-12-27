import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  FRACTAL_MANDELBROT,
  RENDER_STRATEGY_SCANLINE,
  SERVER_INIT,
  type ServerMessage,
} from "../core_protocol/protocol_api.ts";
import { OVERLAY_COLOR_MONOCHROME } from "../core_protocol/transport_api.ts";
import {
  WORKER_CLIENT_MESSAGE,
  WORKER_INDICATOR_SETTINGS,
  WORKER_INIT,
  WORKER_OVERLAY_RESIZE,
  WORKER_RENDER_ACTIVITY,
  type WorkerMessage,
} from "./worker_api.ts";
import {
  PassTracker,
  parseCompletedPass,
  parseServerMessage,
  parseWorkerRenderActivity,
  readServerMessage,
  readWorkerMessage,
} from "./worker_transport.ts";

void describe("worker_transport boundary helpers", () => {
  void it("narrows ServerMessage JSON strings and MessageEvent payloads", () => {
    const sampleServer: ServerMessage = {
      type: SERVER_INIT,
      threads: { maxThreads: 8, threadCount: 6 },
      fractal: { fractal: FRACTAL_MANDELBROT },
      maxIterations: 50_000,
      strategy: RENDER_STRATEGY_SCANLINE,
      passMask: 511,
      palette: [{ r: 1, g: 2, b: 3, steps: 64 }],
    };
    assert.deepEqual(parseServerMessage(JSON.stringify(sampleServer)), sampleServer);
    assert.deepEqual(
      readServerMessage({ data: sampleServer } as MessageEvent<unknown>),
      sampleServer,
    );

    const sampleWorker: WorkerMessage = {
      type: WORKER_INDICATOR_SETTINGS,
      highContrast: false,
      renderIndicator: true,
      cursorTrails: false,
      activeRegions: false,
      splitIndicator: false,
      completionIndicator: true,
      colorMode: OVERLAY_COLOR_MONOCHROME,
      fadeDurationMs: 550,
    };
    assert.deepEqual(
      readWorkerMessage({ data: sampleWorker } as MessageEvent<unknown>),
      sampleWorker,
    );
  });

  void it("parses shared WORKER_RENDER_ACTIVITY payloads and rejects disjoint tags and malformed values", () => {
    assert.deepEqual(parseWorkerRenderActivity({ type: WORKER_RENDER_ACTIVITY, active: true }), {
      type: WORKER_RENDER_ACTIVITY,
      active: true,
    });
    assert.deepEqual(parseWorkerRenderActivity({ type: WORKER_RENDER_ACTIVITY, active: false }), {
      type: WORKER_RENDER_ACTIVITY,
      active: false,
    });

    for (const disjointTag of [
      WORKER_INIT,
      WORKER_OVERLAY_RESIZE,
      WORKER_INDICATOR_SETTINGS,
      WORKER_CLIENT_MESSAGE,
      10,
      12,
      SERVER_INIT,
    ]) {
      assert.equal(parseWorkerRenderActivity({ type: disjointTag, active: true }), undefined);
    }

    for (const malformed of [
      undefined,
      "4",
      4,
      {},
      { type: WORKER_RENDER_ACTIVITY },
      { type: WORKER_RENDER_ACTIVITY, active: 1 },
      { type: WORKER_RENDER_ACTIVITY, active: "true" },
    ]) {
      assert.equal(parseWorkerRenderActivity(malformed), undefined);
    }
  });
});

void it("reports only new full-resolution or final passes of the latest command", () => {
  const tracker = new PassTracker();
  const take = (bits: number, seq = 8, mask = 0b1010_0001) =>
    tracker.take(
      { renderId: 1, acknowledgedSeq: seq, completedPasses: bits, enabledPasses: mask },
      8,
    );
  assert.equal(take(1), undefined);
  assert.equal(take(161, 7), undefined);
  assert.equal(parseCompletedPass(take(33)), 5);
  assert.equal(take(33), undefined);
  assert.equal(parseCompletedPass(take(161)), 7);
  assert.equal(take(161), undefined);
  assert.equal(
    parseCompletedPass(
      tracker.take({ renderId: 2, acknowledgedSeq: 9, completedPasses: 4, enabledPasses: 4 }, 9),
    ),
    2,
  );
  for (const pass of [-1, 12, 1.2, "5"])
    assert.equal(parseCompletedPass({ type: 5, pass }), undefined);
});

void it("does not repeat bells on no-op acknowledgements or suppress new renders", () => {
  const tracker = new PassTracker();
  const frame = { renderId: 1, acknowledgedSeq: 1, completedPasses: 32, enabledPasses: 32 };
  assert.equal(tracker.take(frame, 1)?.pass, 5);
  const reset = { ...frame, acknowledgedSeq: 2 };
  assert.equal(tracker.take(reset, 2), undefined);
  assert.equal(tracker.take({ ...reset, renderId: 2 }, 2)?.pass, 5);
  tracker.reset();
  assert.equal(tracker.take({ ...reset, renderId: 2 }, 2)?.pass, 5);
});
