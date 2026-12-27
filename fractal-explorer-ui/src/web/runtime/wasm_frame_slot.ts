import { assert } from "../../core_protocol/assert.ts";
import {
  ACTIVE_WORKER_WORDS,
  OVERLAY_RECT_WORDS,
  TILE_HEADER_WORDS,
} from "../../core_worker/frame_api.ts";
import { EMPTY_WORDS, type FrameProgress } from "../../core_worker/frame_decoder.ts";
import { type FramePresenter } from "../../core_worker/frame_presenter.ts";
import {
  FRAME_SLOT_COMPLETED_BYTE_OFFSET_WORD,
  FRAME_SLOT_CONTROL_ACKED_SEQ_INDEX,
  FRAME_SLOT_CONTROL_STATE_INDEX,
  FRAME_SLOT_EMPTY,
  FRAME_SLOT_PIXELS_BYTE_OFFSET_WORD,
  FRAME_SLOT_READY,
  FRAME_SLOT_READING,
  FRAME_SLOT_SPLITS_BYTE_OFFSET_WORD,
  FRAME_SLOT_STRIDE_PIXELS_WORD,
  FRAME_SLOT_WORKERS_BYTE_OFFSET_WORD,
} from "./wasm_abi_api.ts";
import { type LinearMemoryViews } from "./wasm_memory.ts";

export interface FrameSlotPointers {
  readonly controlPtr: number;
  readonly headerPtr: number;
  readonly tilesPtr: number;
}

export class WasmFrameSlot {
  readonly #views: LinearMemoryViews;
  readonly #controlWord: number;
  readonly #headerWord: number;
  readonly #tilesWord: number;
  readonly #notifyDoorbell: () => void;

  constructor(views: LinearMemoryViews, pointers: FrameSlotPointers, notifyDoorbell: () => void) {
    this.#views = views;
    this.#controlWord = pointers.controlPtr >>> 2;
    this.#headerWord = pointers.headerPtr >>> 2;
    this.#tilesWord = pointers.tilesPtr >>> 2;
    this.#notifyDoorbell = notifyDoorbell;
  }

  public consumeInto(presenter: FramePresenter): FrameProgress | undefined {
    const control = this.#views.u32();
    const stateIndex = this.#controlWord + FRAME_SLOT_CONTROL_STATE_INDEX;
    if (
      Atomics.compareExchange(control, stateIndex, FRAME_SLOT_READY, FRAME_SLOT_READING)
      !== FRAME_SLOT_READY
    ) {
      return undefined;
    }
    try {
      return this.#blitActiveSlot(presenter);
    } finally {
      Atomics.store(this.#views.u32(), stateIndex, FRAME_SLOT_EMPTY);
      this.#notifyDoorbell();
    }
  }

  public acknowledge(frameSeq: number): void {
    Atomics.store(
      this.#views.u32(),
      this.#controlWord + FRAME_SLOT_CONTROL_ACKED_SEQ_INDEX,
      frameSeq,
    );
    this.#notifyDoorbell();
  }

  #blitActiveSlot(presenter: FramePresenter): FrameProgress {
    const u32 = this.#views.u32();
    const headerWord = this.#headerWord;
    const frameSeq = readWord(u32, headerWord);
    const renderId = readWord(u32, headerWord + 1);
    const acknowledgedSeq = readWord(u32, headerWord + 2);
    const completedPasses = readWord(u32, headerWord + 4);
    const enabledPasses = readWord(u32, headerWord + 5);
    const width = readWord(u32, headerWord + 6);
    const height = readWord(u32, headerWord + 7);
    const workerCount = readWord(u32, headerWord + 8);
    const splitCount = readWord(u32, headerWord + 9);
    const completedCount = readWord(u32, headerWord + 10);
    const tileCount = readWord(u32, headerWord + 11);
    const pixelsByteOffset = readWord(u32, headerWord + FRAME_SLOT_PIXELS_BYTE_OFFSET_WORD);
    const stridePixels = readWord(u32, headerWord + FRAME_SLOT_STRIDE_PIXELS_WORD);
    const workersByteOffset = readWord(u32, headerWord + FRAME_SLOT_WORKERS_BYTE_OFFSET_WORD);
    const splitsByteOffset = readWord(u32, headerWord + FRAME_SLOT_SPLITS_BYTE_OFFSET_WORD);
    const completedByteOffset = readWord(u32, headerWord + FRAME_SLOT_COMPLETED_BYTE_OFFSET_WORD);

    const workers = copyOptionalSlice(
      u32,
      workersByteOffset >>> 2,
      workerCount * ACTIVE_WORKER_WORDS,
    );
    const splits = copyOptionalSlice(u32, splitsByteOffset >>> 2, splitCount * OVERLAY_RECT_WORDS);
    const completed = copyOptionalSlice(
      u32,
      completedByteOffset >>> 2,
      completedCount * OVERLAY_RECT_WORDS,
    );
    const tiles = u32.subarray(this.#tilesWord, this.#tilesWord + tileCount * TILE_HEADER_WORDS);

    presenter.applyStridedFrame({
      frameSeq,
      renderId,
      width,
      height,
      pixels: u32,
      pixelsWordOffset: pixelsByteOffset >>> 2,
      stridePixels,
      tiles,
      tileCount,
      workers,
      splits,
      completed,
    });

    return { renderId, acknowledgedSeq, completedPasses, enabledPasses };
  }
}

function readWord(words: Uint32Array, index: number): number {
  const value = words[index];
  assert(value !== undefined, "Shared frame slot word index out of bounds");
  return value;
}

function copyOptionalSlice(words: Uint32Array, start: number, count: number): Uint32Array {
  if (count === 0) {
    return EMPTY_WORDS;
  }
  assert(
    start > 0 && start + count <= words.length,
    "SharedFrameSlot telemetry slice offset exceeds linear memory",
  );
  return words.slice(start, start + count);
}
