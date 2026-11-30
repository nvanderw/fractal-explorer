import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as Gpu from "../gpu.types.ts";
import { adaptRows, packBand, packPicks, parseJob } from "./gpu.job.ts";

function makeParams(passes: readonly (readonly [number, number, number])[]): Float64Array {
  const params = new Float64Array(Gpu.PARAM_PASSES_START + passes.length * Gpu.PARAM_WORDS_PER_PASS);
  params[Gpu.PARAM_IMAGE_PTR] = 4096;
  params[Gpu.PARAM_IMAGE_WIDTH] = 640;
  params[Gpu.PARAM_RECT_X] = 10;
  params[Gpu.PARAM_RECT_WIDTH] = 320;
  params[Gpu.PARAM_RECT_HEIGHT] = 200;
  params[Gpu.PARAM_MAX_ITERATIONS] = 500;
  params[Gpu.PARAM_SCALE] = 0.5;
  params[Gpu.PARAM_PALETTE_LEN] = 256;
  params[Gpu.PARAM_ORBIT_LEN] = 42;
  params[Gpu.PARAM_PASS_COUNT] = passes.length;
  for (const [position, [index, step, samples]] of passes.entries()) {
    const at = Gpu.PARAM_PASSES_START + position * Gpu.PARAM_WORDS_PER_PASS;
    params.set([index, step, samples], at);
  }
  return params;
}

void describe("parseJob", () => {
  void it("turns byte pointers into word indices and reads every remaining pass", () => {
    const job = parseJob(
      makeParams([
        [3, 4, 1],
        [8, 1, 8],
      ]),
    );

    assert.equal(job.imageWord_, 1024);
    assert.equal(job.imageWidth_, 640);
    assert.equal(job.rectWidth_, 320);
    assert.equal(job.orbitLen_, 42);
    assert.deepEqual(job.passes_, [
      { index_: 3, step_: 4, samples_: 1 },
      { index_: 8, step_: 1, samples_: 8 },
    ]);
  });
});

void describe("packBand", () => {
  void it("packs the band uniform with the sub-sample geometry of the pass", () => {
    const job = parseJob(makeParams([[8, 1, 8]]));
    const [pass] = job.passes_;
    assert.ok(pass);

    const view = new DataView(packBand(job, { pass_: pass, row_: 16, rows_: 8 }));

    assert.equal(view.byteLength, Gpu.BAND_UNIFORM_BYTES);
    assert.equal(view.getUint32(0, true), 320);
    assert.equal(view.getUint32(4 * 3, true), 8);
    assert.equal(view.getUint32(4 * 4, true), 16);
    assert.equal(view.getUint32(4 * 12, true), 6);
    assert.equal(view.getUint32(4 * 13, true), 1);
    assert.equal(view.getFloat32(4 * 14, true), 0.5);
    assert.equal(view.getFloat32(4 * 15, true), 0.5);
    assert.equal(view.getFloat32(4 * 16, true), 0.125);
    assert.equal(view.getFloat32(4 * 17, true), -0.4375);
  });

  void it("enables the analytic interior shortcut only for shallow Mandelbrot views", () => {
    const shallow = parseJob(makeParams([[0, 64, 1]]));
    const [pass] = shallow.passes_;
    assert.ok(pass);
    const band = { pass_: pass, row_: 0, rows_: 64 };

    assert.equal(new DataView(packBand(shallow, band)).getUint32(4 * 13, true), 1);
    assert.equal(new DataView(packBand({ ...shallow, scale_: 1e-9 }, band)).getUint32(4 * 13, true), 0);
    assert.equal(new DataView(packBand({ ...shallow, fractal_: Gpu.FRACTAL_JULIA }, band)).getUint32(4 * 13, true), 0);
  });
});

void describe("packPicks", () => {
  void it("assigns each dispatch a row-major sub-sample coordinate in its own aligned slot", () => {
    const picks = packPicks(2);
    const slotWords = Gpu.PICK_STRIDE_BYTES / 4;

    assert.equal(picks.length, 4 * slotWords);
    assert.deepEqual([...picks.subarray(0, 2)], [0, 0]);
    assert.deepEqual([...picks.subarray(slotWords, slotWords + 2)], [1, 0]);
    assert.deepEqual([...picks.subarray(3 * slotWords, 3 * slotWords + 2)], [1, 1]);
  });
});

void describe("adaptRows", () => {
  void it("moves toward the time target by at most a factor of two and stays within limits", () => {
    assert.equal(adaptRows(16, 10, 100, [1, 1000]), 32);
    assert.equal(adaptRows(16, 1000, 100, [1, 1000]), 8);
    assert.equal(adaptRows(16, 100, 100, [1, 1000]), 16);
    assert.equal(adaptRows(1, 1000, 100, [1, 1000]), 1);
    assert.equal(adaptRows(900, 1, 100, [1, 1000]), 1000);
  });
});
