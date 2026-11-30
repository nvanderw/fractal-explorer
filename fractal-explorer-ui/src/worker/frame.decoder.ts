import { assert } from "../assert.ts";

const FRAME_HEADER_WORDS = 6;
export const CURSOR_WORDS = 2;
export const SPLIT_WORDS = 4;
export const COMPLETED_WORDS = 4;
export const EMPTY_WORDS = new Uint32Array(0);

export interface FrameTelemetry {
  readonly renderId_: number;
  readonly cursors_: Uint32Array;
  readonly splits_: Uint32Array;
  readonly completed_: Uint32Array;
}

export interface DecodedTelemetry extends FrameTelemetry {
  readonly width_: number;
  readonly height_: number;
  readonly pixelOffset_: number;
}

export interface DecodedFrame extends FrameTelemetry {
  readonly width_: number;
  readonly height_: number;
  readonly pixels_: Uint32Array;
}

function sliceWords(words: Uint32Array, start: number, end: number): Uint32Array {
  return start === end ? EMPTY_WORDS : words.slice(start, end);
}

/** Decodes the telemetry prefix; `pixelOffset_` is the word index where pixels would start. */
export function decodeTelemetry(words: Uint32Array): DecodedTelemetry {
  const [renderId, width, height, cursorCount, splitCount, completedCount] = words;
  assert(
    renderId !== undefined
      && width !== undefined
      && height !== undefined
      && cursorCount !== undefined
      && splitCount !== undefined
      && completedCount !== undefined,
    "Frame buffer shorter than header",
  );

  const splitOffset = FRAME_HEADER_WORDS + cursorCount * CURSOR_WORDS;
  const completedOffset = splitOffset + splitCount * SPLIT_WORDS;
  const pixelOffset = completedOffset + completedCount * COMPLETED_WORDS;
  assert(width > 0 && height > 0 && pixelOffset <= words.length, "Frame telemetry does not match header counts");

  return {
    renderId_: renderId,
    width_: width,
    height_: height,
    pixelOffset_: pixelOffset,
    cursors_: sliceWords(words, FRAME_HEADER_WORDS, splitOffset),
    splits_: sliceWords(words, splitOffset, completedOffset),
    completed_: sliceWords(words, completedOffset, pixelOffset),
  };
}

export function decodeFrame(data: ArrayBuffer): DecodedFrame {
  assert(data.byteLength % Uint32Array.BYTES_PER_ELEMENT === 0, "Frame buffer must be 4-byte aligned");
  const words = new Uint32Array(data);
  const telemetry = decodeTelemetry(words);
  assert(
    telemetry.pixelOffset_ + telemetry.width_ * telemetry.height_ === words.length,
    "Frame payload length does not match header dimensions",
  );

  return {
    renderId_: telemetry.renderId_,
    width_: telemetry.width_,
    height_: telemetry.height_,
    cursors_: telemetry.cursors_,
    splits_: telemetry.splits_,
    completed_: telemetry.completed_,
    pixels_: words.subarray(telemetry.pixelOffset_),
  };
}
