import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { EMPTY_WORDS, decodeFrame, decodeTelemetry } from "./frame.decoder.ts";

void describe("decodeFrame", () => {
  void it("decodes header, cursors, splits, completed regions, and RGBA pixels", () => {
    const pixelA = 0xff1e_140a;
    const pixelB = 0xff3c_3228;
    const raw = new Uint32Array([7, 2, 1, 1, 1, 1, 1, 0, 1, 0, 1, 1, 0, 0, 1, 1, pixelA, pixelB]);

    const decoded = decodeFrame(raw.buffer);

    assert.equal(decoded.renderId_, 7);
    assert.equal(decoded.width_, 2);
    assert.equal(decoded.height_, 1);
    assert.deepEqual([...decoded.cursors_], [1, 0]);
    assert.deepEqual([...decoded.splits_], [1, 0, 1, 1]);
    assert.deepEqual([...decoded.completed_], [0, 0, 1, 1]);
    assert.deepEqual([...decoded.pixels_], [pixelA, pixelB]);
    assert.notEqual(decoded.cursors_.buffer, raw.buffer);
    assert.notEqual(decoded.splits_.buffer, raw.buffer);
    assert.notEqual(decoded.completed_.buffer, raw.buffer);
    assert.equal(decoded.pixels_.buffer, raw.buffer);
  });

  void it("reuses EMPTY_WORDS for idle frames with zero cursors, splits, and completed regions", () => {
    const raw = new Uint32Array([12, 1, 1, 0, 0, 0, 0xff00_0000]);
    const decoded = decodeFrame(raw.buffer);

    assert.equal(decoded.renderId_, 12);
    assert.equal(decoded.cursors_, EMPTY_WORDS);
    assert.equal(decoded.splits_, EMPTY_WORDS);
    assert.equal(decoded.completed_, EMPTY_WORDS);
    assert.deepEqual([...decoded.pixels_], [0xff00_0000]);
  });

  void it("asserts wire-protocol frame layout invariants", () => {
    assert.throws(() => decodeFrame(new ArrayBuffer(22)));
    assert.throws(() => decodeFrame(new Uint32Array([1, 2, 2, 0, 0]).buffer));
    assert.throws(() => decodeFrame(new Uint32Array([1, 2, 2, 1, 0, 0, 5, 5, 0, 0, 0]).buffer));
  });
});

void describe("decodeTelemetry", () => {
  void it("decodes a telemetry-only prefix and reports where pixels would start", () => {
    const raw = new Uint32Array([3, 4, 2, 1, 0, 1, 5, 6, 0, 0, 2, 2]);

    const decoded = decodeTelemetry(raw);

    assert.equal(decoded.renderId_, 3);
    assert.equal(decoded.width_, 4);
    assert.equal(decoded.height_, 2);
    assert.deepEqual([...decoded.cursors_], [5, 6]);
    assert.equal(decoded.splits_, EMPTY_WORDS);
    assert.deepEqual([...decoded.completed_], [0, 0, 2, 2]);
    assert.equal(decoded.pixelOffset_, raw.length);
  });
});
