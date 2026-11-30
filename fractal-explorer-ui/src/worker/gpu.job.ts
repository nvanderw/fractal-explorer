import * as Gpu from "../gpu.types.ts";

// Below this pixel scale the f32 center sum is too coarse for the analytic cardioid and bulb shortcut.
const ANALYTIC_INTERIOR_MIN_SCALE = 1e-6;

export interface PassSpec {
  readonly index_: number;
  readonly step_: number;
  readonly samples_: number;
}

export interface JobSpec {
  readonly imageWord_: number;
  readonly imageWidth_: number;
  readonly rectX_: number;
  readonly rectY_: number;
  readonly rectWidth_: number;
  readonly rectHeight_: number;
  readonly startRow_: number;
  readonly maxIterations_: number;
  readonly fractal_: number;
  readonly scale_: number;
  readonly centerPixelX_: number;
  readonly centerPixelY_: number;
  readonly centerRe_: number;
  readonly centerIm_: number;
  readonly juliaRe_: number;
  readonly juliaIm_: number;
  readonly paletteWord_: number;
  readonly paletteLen_: number;
  readonly orbitWord_: number;
  readonly orbitLen_: number;
  readonly passes_: readonly PassSpec[];
}

export interface BandSpec {
  readonly pass_: PassSpec;
  readonly row_: number;
  readonly rows_: number;
}

function readPasses(params: Float64Array): PassSpec[] {
  const count = params[Gpu.PARAM_PASS_COUNT] ?? 0;
  const passes: PassSpec[] = [];
  for (let pass = 0; pass < count; pass += 1) {
    const at = Gpu.PARAM_PASSES_START + pass * Gpu.PARAM_WORDS_PER_PASS;
    passes.push({ index_: params[at] ?? 0, step_: params[at + 1] ?? 1, samples_: params[at + 2] ?? 1 });
  }
  return passes;
}

/** Decodes the parameter block Rust lays out; pointers become indices into the 32-bit word view of wasm memory. */
export function parseJob(params: Float64Array): JobSpec {
  const at = (index: number): number => params[index] ?? 0;
  const word = (index: number): number => at(index) / Uint32Array.BYTES_PER_ELEMENT;
  return {
    imageWord_: word(Gpu.PARAM_IMAGE_PTR),
    imageWidth_: at(Gpu.PARAM_IMAGE_WIDTH),
    rectX_: at(Gpu.PARAM_RECT_X),
    rectY_: at(Gpu.PARAM_RECT_Y),
    rectWidth_: at(Gpu.PARAM_RECT_WIDTH),
    rectHeight_: at(Gpu.PARAM_RECT_HEIGHT),
    startRow_: at(Gpu.PARAM_START_ROW),
    maxIterations_: at(Gpu.PARAM_MAX_ITERATIONS),
    fractal_: at(Gpu.PARAM_FRACTAL),
    scale_: at(Gpu.PARAM_SCALE),
    centerPixelX_: at(Gpu.PARAM_CENTER_PIXEL_X),
    centerPixelY_: at(Gpu.PARAM_CENTER_PIXEL_Y),
    centerRe_: at(Gpu.PARAM_CENTER_RE),
    centerIm_: at(Gpu.PARAM_CENTER_IM),
    juliaRe_: at(Gpu.PARAM_JULIA_RE),
    juliaIm_: at(Gpu.PARAM_JULIA_IM),
    paletteWord_: word(Gpu.PARAM_PALETTE_PTR),
    paletteLen_: at(Gpu.PARAM_PALETTE_LEN),
    orbitWord_: word(Gpu.PARAM_ORBIT_PTR),
    orbitLen_: at(Gpu.PARAM_ORBIT_LEN),
    passes_: readPasses(params),
  };
}

/** Packs the shader's `Band` uniform (14 u32 then 10 f32, matching the WGSL struct field order). */
export function packBand(job: JobSpec, band: BandSpec): ArrayBuffer {
  const { pass_: pass } = band;
  const buffer = new ArrayBuffer(Gpu.BAND_UNIFORM_BYTES);
  const view = new DataView(buffer);
  const subStep = 1 / pass.samples_;
  const analyticInterior = job.fractal_ !== Gpu.FRACTAL_JULIA && job.scale_ >= ANALYTIC_INTERIOR_MIN_SCALE;

  const words = [
    job.rectWidth_,
    job.rectHeight_,
    pass.step_,
    pass.samples_,
    band.row_,
    band.rows_,
    job.rectX_,
    job.rectY_,
    job.maxIterations_,
    job.paletteLen_,
    job.orbitLen_,
    job.fractal_,
    Math.log2(pass.samples_) * 2,
    analyticInterior ? 1 : 0,
  ];
  const reals = [
    job.scale_,
    pass.step_ * 0.5,
    subStep,
    subStep * 0.5 - 0.5,
    job.centerPixelX_,
    job.centerPixelY_,
    job.centerRe_,
    job.centerIm_,
    job.juliaRe_,
    job.juliaIm_,
  ];
  for (const [position, value] of words.entries()) {
    view.setUint32(position * Uint32Array.BYTES_PER_ELEMENT, value, true);
  }
  for (const [position, value] of reals.entries()) {
    view.setFloat32((words.length + position) * Float32Array.BYTES_PER_ELEMENT, value, true);
  }
  return buffer;
}

/** Fills the dynamic-offset table that gives each dispatch its sub-sample coordinates, one 256-byte slot per sample. */
export function packPicks(samples: number): Uint32Array<ArrayBuffer> {
  const slotWords = Gpu.PICK_STRIDE_BYTES / Uint32Array.BYTES_PER_ELEMENT;
  const picks = new Uint32Array(samples * samples * slotWords);
  for (let pick = 0; pick < samples * samples; pick += 1) {
    picks[pick * slotWords] = pick % samples;
    picks[pick * slotWords + 1] = Math.floor(pick / samples);
  }
  return picks;
}

/** Scales `current` toward `targetMs` without ever shrinking below one cell row or growing past `maxRows`. */
export function adaptRows(current: number, elapsedMs: number, targetMs: number, limits: readonly [number, number]): number {
  const [minRows, maxRows] = limits;
  const ratio = Math.min(2, Math.max(0.5, targetMs / Math.max(elapsedMs, 1)));
  return Math.min(maxRows, Math.max(minRows, Math.round(current * ratio)));
}
