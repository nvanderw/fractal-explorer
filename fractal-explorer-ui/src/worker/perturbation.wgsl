// Perturbation-theory escape time. Rust computes one high-precision reference orbit per render; each invocation iterates a tiny
// f32 delta against it, so zoom depth is bounded by f32 range rather than f32 precision. Mirrors `perturbed_escape_time`.

struct Band {
  rect_width: u32,
  rect_height: u32,
  step: u32,
  samples: u32,
  row_start: u32,
  band_rows: u32,
  image_x: u32,
  image_y: u32,
  max_iterations: u32,
  palette_len: u32,
  orbit_len: u32,
  fractal: u32,
  sample_shift: u32,
  analytic_interior: u32,
  scale: f32,
  half_step: f32,
  sub_step: f32,
  sub_start: f32,
  center_x: f32,
  center_y: f32,
  center_re: f32,
  center_im: f32,
  julia_re: f32,
  julia_im: f32,
}

struct Pick {
  sx: u32,
  sy: u32,
}

@group(0) @binding(0) var<uniform> band: Band;
@group(0) @binding(1) var<storage, read> orbit: array<vec2<f32>>;
@group(0) @binding(2) var<storage, read> palette: array<u32>;
@group(0) @binding(3) var<storage, read_write> sums: array<u32>;
@group(0) @binding(4) var<storage, read_write> pixels: array<u32>;
@group(1) @binding(0) var<uniform> pick: Pick;

const INTERIOR: u32 = 0xff000000u;

fn multiply(a: vec2<f32>, b: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x);
}

// The main cardioid and period-2 bulb never escape; skipping them avoids running the full iteration budget.
fn in_known_interior(c: vec2<f32>) -> bool {
  let y_sq = c.y * c.y;
  let shifted = c.x - 0.25;
  let q = shifted * shifted + y_sq;
  return q * (q + shifted) < 0.25 * y_sq || (c.x + 1.0) * (c.x + 1.0) + y_sq < 0.0625;
}

fn mandelbrot_iterations(delta_c: vec2<f32>) -> u32 {
  if (band.analytic_interior == 1u && in_known_interior(vec2<f32>(band.center_re, band.center_im) + delta_c)) {
    return band.max_iterations;
  }
  let last = band.orbit_len - 1u;
  var index = 1u;
  var delta = delta_c;
  var iterations = 0u;
  loop {
    let z = orbit[index] + delta;
    let norm = dot(z, z);
    if (norm >= 4.0 || iterations == band.max_iterations) {
      break;
    }
    iterations += 1u;
    // Rebase onto Z_0 = 0 when the pixel's orbit passes closer to the critical point than its delta, or the reference ends.
    if (index == last || norm < dot(delta, delta)) {
      delta = z;
      index = 0u;
    }
    delta = 2.0 * multiply(orbit[index], delta) + multiply(delta, delta) + delta_c;
    index += 1u;
  }
  return iterations;
}

// Julia sets have no rebase target, so once the reference orbit ends the pixel continues with plain f32 iteration.
fn julia_iterations(delta_z: vec2<f32>) -> u32 {
  let c = vec2<f32>(band.julia_re, band.julia_im);
  let last = band.orbit_len - 1u;
  var index = 0u;
  var delta = delta_z;
  var direct = false;
  var z = vec2<f32>(0.0, 0.0);
  var iterations = 0u;
  loop {
    if (!direct) {
      z = orbit[index] + delta;
    }
    let norm = dot(z, z);
    if (norm >= 4.0 || iterations == band.max_iterations) {
      break;
    }
    iterations += 1u;
    if (!direct && index == last) {
      direct = true;
    }
    if (direct) {
      z = multiply(z, z) + c;
      continue;
    }
    delta = 2.0 * multiply(orbit[index], delta) + multiply(delta, delta);
    index += 1u;
  }
  return iterations;
}

fn color_of(iterations: u32) -> u32 {
  if (iterations == band.max_iterations) {
    return INTERIOR;
  }
  return palette[iterations % band.palette_len];
}

fn cell_count_x() -> u32 {
  return (band.rect_width + band.step - 1u) / band.step;
}

fn cell_count_y() -> u32 {
  return (band.band_rows + band.step - 1u) / band.step;
}

// Offset of this sub-sample from the reference center, in the complex plane. Integer pixel distances stay exact in f32.
fn sample_offset(cell: vec2<u32>) -> vec2<f32> {
  let corner = vec2<u32>(cell.x * band.step, band.row_start + cell.y * band.step);
  let from_center = vec2<f32>(
    f32(band.image_x + corner.x) - band.center_x,
    f32(band.image_y + corner.y) - band.center_y,
  );
  let within = vec2<f32>(band.half_step + band.sub_start + f32(pick.sx) * band.sub_step,
                         band.half_step + band.sub_start + f32(pick.sy) * band.sub_step);
  return (from_center + within) * band.scale;
}

@compute @workgroup_size(8, 8, 1)
fn accumulate(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= cell_count_x() || id.y >= cell_count_y()) {
    return;
  }
  let offset = sample_offset(id.xy);
  var iterations: u32;
  if (band.fractal == 0u) {
    iterations = mandelbrot_iterations(offset);
  } else {
    iterations = julia_iterations(offset);
  }
  let color = color_of(iterations);
  let base = 3u * (id.y * cell_count_x() + id.x);
  sums[base] += color & 0xffu;
  sums[base + 1u] += (color >> 8u) & 0xffu;
  sums[base + 2u] += (color >> 16u) & 0xffu;
}

@compute @workgroup_size(8, 8, 1)
fn resolve(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= cell_count_x() || id.y >= cell_count_y()) {
    return;
  }
  let base = 3u * (id.y * cell_count_x() + id.x);
  let r = sums[base] >> band.sample_shift;
  let g = sums[base + 1u] >> band.sample_shift;
  let b = sums[base + 2u] >> band.sample_shift;
  let packed = r | (g << 8u) | (b << 16u) | INTERIOR;

  for (var dy = 0u; dy < band.step; dy += 1u) {
    let row = id.y * band.step + dy;
    for (var dx = 0u; dx < band.step; dx += 1u) {
      let column = id.x * band.step + dx;
      if (row < band.band_rows && column < band.rect_width) {
        pixels[row * band.rect_width + column] = packed;
      }
    }
  }
}
