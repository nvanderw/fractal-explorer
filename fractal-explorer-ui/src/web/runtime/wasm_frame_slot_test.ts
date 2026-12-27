import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ACTIVE_WORKER_WORDS, OVERLAY_RECT_WORDS } from "../../core_worker/frame_api.ts";
import { type FramePresenter, type StridedFrameUpdate } from "../../core_worker/frame_presenter.ts";
import {
  FRAME_SLOT_COMPLETED_BYTE_OFFSET_WORD,
  FRAME_SLOT_CONTROL_ACKED_SEQ_INDEX,
  FRAME_SLOT_CONTROL_STATE_INDEX,
  FRAME_SLOT_EMPTY,
  FRAME_SLOT_PIXELS_BYTE_OFFSET_WORD,
  FRAME_SLOT_READY,
  FRAME_SLOT_SPLITS_BYTE_OFFSET_WORD,
  FRAME_SLOT_STRIDE_PIXELS_WORD,
  FRAME_SLOT_WORKERS_BYTE_OFFSET_WORD,
} from "./wasm_abi_api.ts";
import { WasmFrameSlot } from "./wasm_frame_slot.ts";
import { LinearMemoryViews } from "./wasm_memory.ts";

void describe("WasmFrameSlot", () => {
  void it("copies non-empty dynamic worker, split, and completed slices from shared linear memory", () => {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
    const views = new LinearMemoryViews(memory);
    const controlPtr = 64;
    const headerPtr = 128;
    const tilesPtr = 256;
    const workersPtr = 512;
    const splitsPtr = 640;
    const completedPtr = 768;
    const pixelsPtr = 1_024;

    const u32 = new Uint32Array(memory.buffer);
    const workerWords = [((5 << 16) | 2) >>> 0, 11, 3, 2, 0, 0, 4, 4];
    const splitWords = [((5 << 16) | 2) >>> 0, 0, 0, 2, 4];
    const completedWords = [((5 << 16) | 1) >>> 0, 2, 0, 2, 4];
    assert.equal(workerWords.length, ACTIVE_WORKER_WORDS);
    assert.equal(splitWords.length, OVERLAY_RECT_WORDS);
    assert.equal(completedWords.length, OVERLAY_RECT_WORDS);

    u32.set(workerWords, workersPtr >>> 2);
    u32.set(splitWords, splitsPtr >>> 2);
    u32.set(completedWords, completedPtr >>> 2);
    u32.set([0, 0, 4, 4], tilesPtr >>> 2);
    u32.fill(0xff11_2233, pixelsPtr >>> 2, (pixelsPtr >>> 2) + 16);

    const headerWord = headerPtr >>> 2;
    u32.set([9, 3, 4, 5, 0b11111, 0b111111, 4, 4, 1, 1, 1, 1], headerWord);
    u32[headerWord + FRAME_SLOT_PIXELS_BYTE_OFFSET_WORD] = pixelsPtr;
    u32[headerWord + FRAME_SLOT_STRIDE_PIXELS_WORD] = 4;
    u32[headerWord + FRAME_SLOT_WORKERS_BYTE_OFFSET_WORD] = workersPtr;
    u32[headerWord + FRAME_SLOT_SPLITS_BYTE_OFFSET_WORD] = splitsPtr;
    u32[headerWord + FRAME_SLOT_COMPLETED_BYTE_OFFSET_WORD] = completedPtr;
    Atomics.store(u32, (controlPtr >>> 2) + FRAME_SLOT_CONTROL_STATE_INDEX, FRAME_SLOT_READY);

    let doorbellCount = 0;
    const slot = new WasmFrameSlot(views, { controlPtr, headerPtr, tilesPtr }, () => {
      doorbellCount += 1;
    });

    const applied: StridedFrameUpdate[] = [];
    const fakePresenter = {
      applyStridedFrame: (input: StridedFrameUpdate): void => {
        applied.push(input);
      },
    } as unknown as FramePresenter;

    const metadata = slot.consumeInto(fakePresenter);
    assert.deepEqual(metadata, {
      renderId: 3,
      acknowledgedSeq: 4,
      completedPasses: 0b11111,
      enabledPasses: 0b111111,
    });
    assert.equal(doorbellCount, 1);
    assert.equal(
      Atomics.load(u32, (controlPtr >>> 2) + FRAME_SLOT_CONTROL_STATE_INDEX),
      FRAME_SLOT_EMPTY,
    );
    assert.equal(applied.length, 1);
    const frame = applied[0];
    assert.ok(frame);
    assert.equal(frame.frameSeq, 9);
    assert.equal(frame.renderId, 3);
    assert.equal(frame.width, 4);
    assert.equal(frame.height, 4);
    assert.equal(frame.tileCount, 1);
    assert.deepEqual([...frame.workers], workerWords);
    assert.deepEqual([...frame.splits], splitWords);
    assert.deepEqual([...frame.completed], completedWords);

    // Copied telemetry slices must be detached from SharedArrayBuffer mutations after EMPTY.
    u32.fill(0, workersPtr >>> 2, (workersPtr >>> 2) + ACTIVE_WORKER_WORDS);
    assert.deepEqual([...frame.workers], workerWords);

    slot.acknowledge(9);
    assert.equal(Atomics.load(u32, (controlPtr >>> 2) + FRAME_SLOT_CONTROL_ACKED_SEQ_INDEX), 9);
    assert.equal(doorbellCount, 2);
  });

  void it("rejects out-of-bounds dynamic telemetry offsets and restores EMPTY state on failure", () => {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const views = new LinearMemoryViews(memory);
    const controlPtr = 64;
    const headerPtr = 128;
    const tilesPtr = 256;
    const u32 = new Uint32Array(memory.buffer);
    const headerWord = headerPtr >>> 2;
    u32.set([1, 1, 1, 5, 32, 32, 4, 4, 1, 0, 0, 0], headerWord);
    u32[headerWord + FRAME_SLOT_PIXELS_BYTE_OFFSET_WORD] = 1_024;
    u32[headerWord + FRAME_SLOT_STRIDE_PIXELS_WORD] = 4;
    // Out-of-bounds byte offset past the 64 KiB single page.
    u32[headerWord + FRAME_SLOT_WORKERS_BYTE_OFFSET_WORD] = memory.buffer.byteLength;
    Atomics.store(u32, (controlPtr >>> 2) + FRAME_SLOT_CONTROL_STATE_INDEX, FRAME_SLOT_READY);

    let doorbellCount = 0;
    const slot = new WasmFrameSlot(views, { controlPtr, headerPtr, tilesPtr }, () => {
      doorbellCount += 1;
    });
    const fakePresenter = {
      applyStridedFrame: (): void => {},
    } as unknown as FramePresenter;

    assert.throws(() => slot.consumeInto(fakePresenter), /telemetry slice offset exceeds/u);
    assert.equal(
      Atomics.load(u32, (controlPtr >>> 2) + FRAME_SLOT_CONTROL_STATE_INDEX),
      FRAME_SLOT_EMPTY,
    );
    assert.equal(doorbellCount, 1);
  });
});
