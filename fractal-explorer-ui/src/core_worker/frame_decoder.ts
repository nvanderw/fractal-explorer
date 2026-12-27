import { assert } from "../core_protocol/assert.ts";
import {
  ACTIVE_WORKER_WORDS,
  FRAME_ACK_WORDS,
  FRAME_HEADER_WORDS,
  FRAME_POSE_OFFSET_WORDS,
  OVERLAY_RECT_WORDS,
  TILE_HEADER_WORDS,
} from "./frame_api.ts";

const POSE_WORD_COUNT = 8;
const POSE_BYTE_LENGTH = 4 * Float64Array.BYTES_PER_ELEMENT;
const FRAME_ACK_BYTE_LENGTH = FRAME_ACK_WORDS * Uint32Array.BYTES_PER_ELEMENT;
const MAX_U32 = 0xffff_ffff;

export const ACTIVE_WORKER_OFFSET: {
  readonly packed: 0;
  readonly taskId: 1;
  readonly cursorX: 2;
  readonly cursorY: 3;
  readonly boundsX: 4;
  readonly boundsY: 5;
  readonly boundsWidth: 6;
  readonly boundsHeight: 7;
} = {
  packed: 0,
  taskId: 1,
  cursorX: 2,
  cursorY: 3,
  boundsX: 4,
  boundsY: 5,
  boundsWidth: 6,
  boundsHeight: 7,
};

export const OVERLAY_RECT_OFFSET: {
  readonly packed: 0;
  readonly x: 1;
  readonly y: 2;
  readonly width: 3;
  readonly height: 4;
} = {
  packed: 0,
  x: 1,
  y: 2,
  width: 3,
  height: 4,
};

export const EMPTY_WORDS: Uint32Array = new Uint32Array(0);
const EMPTY_TILES: readonly DecodedTile[] = [];

export interface ViewportPose {
  readonly centerX: number;
  readonly centerY: number;
  readonly scaleInv: number;
  readonly rotation: number;
}

export interface DecodedTile {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint32Array;
}

export interface FrameTelemetry {
  readonly renderId: number;
  readonly workers: Uint32Array;
  readonly splits: Uint32Array;
  readonly completed: Uint32Array;
}

export interface FrameSettlementState {
  readonly acknowledgedSeq: number;
  readonly completedPasses: number;
  readonly enabledPasses: number;
}

export interface FrameProgress extends FrameSettlementState {
  readonly renderId: number;
}

export interface DecodedFrame extends FrameTelemetry, FrameProgress {
  readonly frameSeq: number;
  readonly passIndex: number;
  readonly width: number;
  readonly height: number;
  readonly viewportPose: ViewportPose;
  readonly tiles: readonly DecodedTile[];
}

export function decodeFrame(data: ArrayBuffer): DecodedFrame {
  assert(
    data.byteLength % Uint32Array.BYTES_PER_ELEMENT === 0,
    "Frame buffer must be 4-byte aligned",
  );
  const words = new Uint32Array(data);
  assert(words.length >= FRAME_HEADER_WORDS, "Frame buffer shorter than header");

  const frameSeq = readTelemetryWord(words, 0);
  const renderId = readTelemetryWord(words, 1);
  const acknowledgedSeq = readTelemetryWord(words, 2);
  const passIndex = readTelemetryWord(words, 3);
  const completedPasses = readTelemetryWord(words, 4);
  const enabledPasses = readTelemetryWord(words, 5);
  const width = readTelemetryWord(words, 6);
  const height = readTelemetryWord(words, 7);
  const workerCount = readTelemetryWord(words, 8);
  const splitCount = readTelemetryWord(words, 9);
  const completedCount = readTelemetryWord(words, 10);
  const tileCount = readTelemetryWord(words, 11);
  assert(width > 0 && height > 0, "Frame dimensions must be positive");
  assert(
    (completedPasses & ~enabledPasses) === 0,
    "Frame completedPasses must be a subset of enabledPasses",
  );

  const viewportPose = decodeViewportPoseFromWords(words, FRAME_POSE_OFFSET_WORDS);
  const splitOffset = FRAME_HEADER_WORDS + workerCount * ACTIVE_WORKER_WORDS;
  const completedOffset = splitOffset + splitCount * OVERLAY_RECT_WORDS;
  const tileOffset = completedOffset + completedCount * OVERLAY_RECT_WORDS;
  assert(tileOffset <= words.length, "Frame telemetry exceeds payload length");

  const tiles = decodeTiles(words, tileOffset, tileCount, width, height);

  return {
    frameSeq,
    renderId,
    acknowledgedSeq,
    passIndex,
    completedPasses,
    enabledPasses,
    width,
    height,
    viewportPose,
    workers: sliceWords(words, FRAME_HEADER_WORDS, splitOffset),
    splits: sliceWords(words, splitOffset, completedOffset),
    completed: sliceWords(words, completedOffset, tileOffset),
    tiles,
  };
}

export function isFrameSettled(frame: FrameSettlementState, expectedSeq: number): boolean {
  return frame.acknowledgedSeq === expectedSeq && frame.completedPasses === frame.enabledPasses;
}

export function encodeFrameAck(frameSeq: number): ArrayBuffer {
  assert(
    Number.isInteger(frameSeq) && frameSeq >= 0 && frameSeq <= MAX_U32,
    "FrameAck sequence number must be an unsigned 32-bit integer",
  );
  const buffer = new ArrayBuffer(FRAME_ACK_BYTE_LENGTH);
  new DataView(buffer).setUint32(0, frameSeq, true);
  return buffer;
}

export function readTelemetryWord(words: Uint32Array, index: number): number {
  const value = words[index];
  assert(value !== undefined, "Telemetry word index out of bounds");
  return value;
}

export function unpackWorkerId(packed: number): number {
  return packed & 0xffff;
}

export function unpackPassIndex(packed: number): number {
  return packed >>> 16;
}

function decodeViewportPoseFromWords(words: Uint32Array, wordOffset: number): ViewportPose {
  assert(wordOffset + POSE_WORD_COUNT <= words.length, "ViewportPose word slice out of bounds");
  const byteOffset = words.byteOffset + wordOffset * Uint32Array.BYTES_PER_ELEMENT;
  const view = new DataView(words.buffer, byteOffset, POSE_BYTE_LENGTH);
  const centerX = view.getFloat64(0, true);
  const centerY = view.getFloat64(8, true);
  const scaleInv = view.getFloat64(16, true);
  const rotation = view.getFloat64(24, true);
  assert(
    Number.isFinite(centerX)
      && Number.isFinite(centerY)
      && Number.isFinite(scaleInv)
      && scaleInv > 0
      && Number.isFinite(rotation),
    "Frame viewportPose must contain finite coordinates, positive scaleInv, and finite rotation",
  );
  return { centerX, centerY, scaleInv, rotation };
}

function decodeTiles(
  words: Uint32Array,
  startOffset: number,
  tileCount: number,
  frameWidth: number,
  frameHeight: number,
): readonly DecodedTile[] {
  if (tileCount === 0) {
    assert(startOffset === words.length, "Frame payload has trailing words after zero tiles");
    return EMPTY_TILES;
  }

  const tiles: DecodedTile[] = [];
  let cursor = startOffset;
  for (let i = 0; i < tileCount; i += 1) {
    assert(cursor + TILE_HEADER_WORDS <= words.length, "Truncated dirty-tile header");
    const x = readTelemetryWord(words, cursor);
    const y = readTelemetryWord(words, cursor + 1);
    const width = readTelemetryWord(words, cursor + 2);
    const height = readTelemetryWord(words, cursor + 3);
    assert(
      width > 0 && height > 0 && x + width <= frameWidth && y + height <= frameHeight,
      "Dirty-tile bounds fall outside frame dimensions",
    );
    const pixelStart = cursor + TILE_HEADER_WORDS;
    const pixelEnd = pixelStart + width * height;
    assert(pixelEnd <= words.length, "Truncated dirty-tile pixel payload");
    tiles.push({
      x,
      y,
      width,
      height,
      pixels: words.subarray(pixelStart, pixelEnd),
    });
    cursor = pixelEnd;
  }
  assert(cursor === words.length, "Frame payload length does not match header and tile dimensions");
  return tiles;
}

function sliceWords(words: Uint32Array, start: number, end: number): Uint32Array {
  return start === end ? EMPTY_WORDS : words.slice(start, end);
}
