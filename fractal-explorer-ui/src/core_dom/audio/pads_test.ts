import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PadEnvelope } from "./pads.ts";

void describe("Pad envelope", () => {
  void it("swells through a long render, leaves room for the decay and sleeps", () => {
    const mix = new PadEnvelope();
    mix.setRendering(true, 0);
    assert.equal(mix.sample(0)?.level, 0);
    assert.equal(mix.sample(0.9)?.level, 0.5);
    assert.equal(mix.sample(45)?.level, 1);
    mix.setRendering(false, 45);
    assert.equal(mix.sample(47)?.level, 1);
    assert.equal(mix.sample(49.5)?.level, 0.5);
    assert.equal(mix.sample(52)?.level, 0);
    assert.equal(mix.sample(56)?.level, 0);
    assert.equal(mix.sample(57), undefined);
    mix.move(0, 57);
    assert.equal(mix.sample(57.9)?.level.toFixed(2), "0.50");
  });

  void it("reverses a fade without a new attack and bounds rapid zoom changes", () => {
    const mix = new PadEnvelope();
    const fading = mix.sample(4);
    assert.ok(fading);
    assert.equal(fading.level, 0.6);
    for (let i = 0; i < 100; i++) mix.move(0.7, 4);
    const rising = mix.sample(4.05);
    assert.ok(rising && rising.level > fading.level && rising.level < 0.65);
    assert.ok(rising.color > 0 && rising.color < 0.12);
    mix.move(-5, 4.05);
    const reverse = mix.sample(4.5);
    assert.ok(reverse && reverse.color < 0);
    assert.equal(mix.sample(16.1), undefined);
  });
});
