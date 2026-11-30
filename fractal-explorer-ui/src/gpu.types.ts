// Indices into the flat f64 parameter block Rust writes for each GPU job (`render/gpu.rs` `param` module mirrors them).
export const PARAM_IMAGE_PTR = 0;
export const PARAM_IMAGE_WIDTH = 1;
export const PARAM_RECT_X = 2;
export const PARAM_RECT_Y = 3;
export const PARAM_RECT_WIDTH = 4;
export const PARAM_RECT_HEIGHT = 5;
export const PARAM_START_ROW = 6;
export const PARAM_MAX_ITERATIONS = 7;
export const PARAM_FRACTAL = 8;
export const PARAM_SCALE = 9;
export const PARAM_CENTER_PIXEL_X = 10;
export const PARAM_CENTER_PIXEL_Y = 11;
export const PARAM_CENTER_RE = 12;
export const PARAM_CENTER_IM = 13;
export const PARAM_JULIA_RE = 14;
export const PARAM_JULIA_IM = 15;
export const PARAM_PALETTE_PTR = 16;
export const PARAM_PALETTE_LEN = 17;
export const PARAM_ORBIT_PTR = 18;
export const PARAM_ORBIT_LEN = 19;
export const PARAM_PASS_COUNT = 20;
export const PARAM_PASSES_START = 21;
export const PARAM_WORDS_PER_PASS = 3;

export const FRACTAL_JULIA = 1;

export const OUTCOME_COMPLETE = 0;
export const OUTCOME_CANCELLED = 1;
export const OUTCOME_STOPPED = 2;

export const INTERRUPT_SPLIT = 1;
export const INTERRUPT_CANCEL = 2;

// GPUBufferUsage / GPUMapMode values fixed by the WebGPU specification.
export const USAGE_MAP_READ = 1;
export const USAGE_COPY_SRC = 4;
export const USAGE_COPY_DST = 8;
export const USAGE_UNIFORM = 64;
export const USAGE_STORAGE = 128;
export const MAP_MODE_READ = 1;

export const WORKGROUP_SIZE = 8;
export const BAND_UNIFORM_BYTES = 96;
export const PICK_STRIDE_BYTES = 256;
