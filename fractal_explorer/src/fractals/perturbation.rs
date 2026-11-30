//! Perturbation theory for views too deep for direct `f64` iteration. One reference orbit is computed per render at the
//! viewport center (in arbitrary precision when needed); every pixel then iterates only its tiny difference from that orbit.
//! `deep_escape_time` serves the CPU, and `perturbed_escape_time` is the executable spec the f32 WGSL kernel mirrors.

use super::Fractal;
use crate::bigfixed::BigFixed;
use crate::cartesian_space::Point;
use crate::float_exp::{FloatExp, scale_by_power_of_two};

/// Deltas are renormalized once their magnitude leaves `[2^-500, 2^500]`, far from `f64` overflow or underflow.
const RENORMALIZE_ABOVE: f64 = 3.273_390_607_896_142e150;
const RENORMALIZE_BELOW: f64 = 3.054_936_363_499_605e-151;

#[expect(clippy::cast_possible_truncation, reason = "orbit points are bounded by the escape radius, so f32 keeps ~7 digits")]
const fn narrow(value: f64) -> f32 {
  value as f32
}

/// Interleaved `[re, im]` pairs of `Z_0, Z_1, ...` up to and including the first point outside the escape radius.
///
/// The Mandelbrot orbit uses the viewport center as `c` (`Z_0 = 0`); the Julia orbit starts at the center with its own `c`.
#[derive(Clone, Debug, PartialEq)]
pub struct ReferenceOrbit {
  points: Vec<f64>,
}

impl ReferenceOrbit {
  /// Orbit of an `f64` center, for views where `f64` positions still resolve single pixels.
  #[expect(
    clippy::suboptimal_flops,
    reason = "non-fused arithmetic keeps the orbit bit-identical to the CPU kernel's rounding"
  )]
  pub fn shallow(fractal: Fractal, center: Point<f64>, max_iterations: u32) -> Self {
    let ((mut x, mut y), c) = match fractal {
      Fractal::Mandelbrot => ((0.0, 0.0), center),
      Fractal::Julia { julia } => ((center.x, center.y), julia.c),
    };
    let length = usize::try_from(max_iterations).expect("iteration count fits in usize") + 1;
    let mut points = Vec::with_capacity(2 * length);
    for _ in 0..length {
      points.extend([x, y]);
      if x * x + y * y >= 4.0 {
        break;
      }
      (x, y) = (x * x - y * y + c.x, (x * y).mul_add(2.0, c.y));
    }
    Self { points }
  }

  /// Orbit of an arbitrary-precision center, computed with exact fixed-point arithmetic.
  pub fn deep(fractal: Fractal, center: &Point<BigFixed>, max_iterations: u32) -> Self {
    let limbs = center.x.fraction_limbs();
    let (mut x, mut y, cx, cy) = match fractal {
      Fractal::Mandelbrot => (BigFixed::zero(limbs), BigFixed::zero(limbs), center.x.clone(), center.y.clone()),
      Fractal::Julia { julia } => {
        (center.x.clone(), center.y.clone(), BigFixed::from_f64(julia.c.x, limbs), BigFixed::from_f64(julia.c.y, limbs))
      }
    };
    let length = usize::try_from(max_iterations).expect("iteration count fits in usize") + 1;
    let mut points = Vec::with_capacity(2 * length);
    for _ in 0..length {
      let (fx, fy) = (x.to_f64(), y.to_f64());
      points.extend([fx, fy]);
      if fx.mul_add(fx, fy * fy) >= 4.0 {
        break;
      }
      let product = x.mul(&y);
      let next_x = x.square().sub(&y.square()).add(&cx);
      let next_y = product.add(&product).add(&cy);
      (x, y) = (next_x, next_y);
    }
    Self { points }
  }

  pub fn points(&self) -> &[f64] {
    &self.points
  }

  /// Number of orbit points (`Z_0 ..= Z_last`).
  pub const fn len(&self) -> usize {
    self.points.len() / 2
  }

  pub fn to_f32(&self) -> Vec<f32> {
    self.points.iter().map(|&value| narrow(value)).collect()
  }
}

/// Escape time of one pixel of a deep view by iterating its difference from `orbit`.
///
/// `offset` is the pixel's displacement from the reference center as `mantissa * 2^exponent`; the delta is carried as an `f64`
/// plus a separate power of two that is re-centered whenever the delta drifts out of range, so it can span any depth.
/// Mandelbrot deltas rebase onto `Z_0 = 0` when `|z| < |delta|` or the orbit ends; Julia has no rebase target, so it continues
/// with plain `f64` iteration once the orbit ends.
#[expect(clippy::suboptimal_flops, reason = "non-fused arithmetic keeps rounding identical across kernels")]
pub fn deep_escape_time(
  orbit: &ReferenceOrbit,
  fractal: &Fractal,
  offset: [f64; 2],
  exponent: i32,
  max_iterations: u32,
) -> u32 {
  let points = orbit.points();
  let last = orbit.len() - 1;
  let (mandelbrot, julia_c) = match fractal {
    Fractal::Mandelbrot => (true, Point::new(0.0, 0.0)),
    Fractal::Julia { julia } => (false, julia.c),
  };
  let offset_c = if mandelbrot { offset } else { [0.0, 0.0] };

  let [mut dr, mut di] = offset;
  let [mut cr, mut ci] = offset_c;
  let mut shift = exponent;
  let mut power = scale_by_power_of_two(1.0, shift);
  let mut index = usize::from(mandelbrot);
  let mut direct: Option<(f64, f64)> = None;
  let mut iterations = 0;

  loop {
    let (ar, ai) = (dr * power, di * power);
    let (zr, zi) = direct.unwrap_or_else(|| (points[2 * index] + ar, points[2 * index + 1] + ai));
    let norm = zr * zr + zi * zi;
    if norm >= 4.0 || iterations == max_iterations {
      return iterations;
    }
    iterations += 1;

    if let Some((x, y)) = direct {
      direct = Some((x * x - y * y + julia_c.x, (x * y).mul_add(2.0, julia_c.y)));
      continue;
    }
    if index == last || (mandelbrot && norm < ar * ar + ai * ai) {
      if !mandelbrot {
        direct = Some((zr, zi));
        continue;
      }
      (dr, di, shift, power, index) = (zr, zi, 0, 1.0, 0);
      (cr, ci) = (scale_by_power_of_two(offset_c[0], exponent), scale_by_power_of_two(offset_c[1], exponent));
    }

    let (rr, ri) = (points[2 * index], points[2 * index + 1]);
    let (next_r, next_i) =
      (2.0 * (rr * dr - ri * di) + power * (dr * dr - di * di) + cr, 2.0 * (rr * di + ri * dr) + power * (2.0 * dr * di) + ci);
    (dr, di) = (next_r, next_i);
    index += 1;

    let magnitude = dr.abs().max(di.abs());
    if magnitude > RENORMALIZE_ABOVE || (magnitude < RENORMALIZE_BELOW && magnitude > 0.0) {
      let step = FloatExp::from_f64(magnitude).exponent();
      (dr, di) = (scale_by_power_of_two(dr, -step), scale_by_power_of_two(di, -step));
      shift += step;
      power = scale_by_power_of_two(1.0, shift);
      (cr, ci) = (scale_by_power_of_two(offset_c[0], exponent - shift), scale_by_power_of_two(offset_c[1], exponent - shift));
    }
  }
}

#[cfg(test)]
#[derive(Clone, Copy)]
struct Complex {
  re: f32,
  im: f32,
}

#[cfg(test)]
#[expect(clippy::suboptimal_flops, reason = "the oracle mirrors the shader's non-fused f32 arithmetic")]
impl Complex {
  const fn new(re: f32, im: f32) -> Self {
    Self { re, im }
  }

  fn add(self, other: Self) -> Self {
    Self::new(self.re + other.re, self.im + other.im)
  }

  fn mul(self, other: Self) -> Self {
    Self::new(self.re * other.re - self.im * other.im, self.re * other.im + self.im * other.re)
  }

  fn norm_sq(self) -> f32 {
    self.re * self.re + self.im * self.im
  }
}

/// f32 delta iteration against `orbit`, rebasing Mandelbrot deltas to `Z_0 = 0` whenever `|z| < |delta|` or the orbit ends.
///
/// `offset` is the pixel's displacement from the reference center in the complex plane. Julia has no rebase target, so it
/// falls back to direct f32 iteration once the reference orbit runs out.
#[cfg(test)]
pub fn perturbed_escape_time(fractal: Fractal, orbit: &[f32], offset: Point<f32>, max_iterations: u32) -> u32 {
  let reference = |index: usize| Complex::new(orbit[2 * index], orbit[2 * index + 1]);
  let last = orbit.len() / 2 - 1;
  let offset = Complex::new(offset.x, offset.y);
  #[expect(clippy::cast_possible_truncation, reason = "test oracle mirrors the shader's f32 constant")]
  let julia_c = match fractal {
    Fractal::Mandelbrot => Complex::new(0.0, 0.0),
    Fractal::Julia { julia } => Complex::new(julia.c.x as f32, julia.c.y as f32),
  };
  let (mut index, mut delta, delta_c) = match fractal {
    Fractal::Mandelbrot => (1, offset, offset),
    Fractal::Julia { .. } => (0, offset, Complex::new(0.0, 0.0)),
  };
  let mut direct: Option<Complex> = None;
  let mut iterations = 0;

  loop {
    let z = direct.unwrap_or_else(|| reference(index).add(delta));
    if z.norm_sq() >= 4.0 || iterations == max_iterations {
      return iterations;
    }
    iterations += 1;

    if direct.is_none() {
      let exhausted = index == last;
      match fractal {
        Fractal::Mandelbrot if exhausted || z.norm_sq() < delta.norm_sq() => (delta, index) = (z, 0),
        Fractal::Julia { .. } if exhausted => direct = Some(z),
        _ => {}
      }
    }
    if let Some(z) = direct {
      direct = Some(z.mul(z).add(julia_c));
      continue;
    }
    delta = reference(index).mul(delta).mul(Complex::new(2.0, 0.0)).add(delta.mul(delta)).add(delta_c);
    index += 1;
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::fractals::Julia;

  const MAX_ITERATIONS: u32 = 4_000;
  const DEEP_MAX_ITERATIONS: u32 = 2_000;

  // f32 rounding makes chaotic boundary pixels with counts in the hundreds drift, so agreement is judged to within 10%.
  fn agreement(fractal: Fractal, center: Point<f64>, pixel_size: f64) -> (usize, usize) {
    let orbit = ReferenceOrbit::shallow(fractal, center, MAX_ITERATIONS).to_f32();
    let (mut close, mut total) = (0, 0);
    for row in -12..12 {
      for column in -12..12 {
        let offset = Point::new(
          f64::from(column).mul_add(pixel_size, pixel_size / 3.0),
          f64::from(row).mul_add(pixel_size, pixel_size / 7.0),
        );
        let truth = fractal.escape_time(Point::new(center.x + offset.x, center.y + offset.y), MAX_ITERATIONS);
        #[expect(clippy::cast_possible_truncation, reason = "test offsets are tiny and exactly what the shader receives")]
        let approx = perturbed_escape_time(fractal, &orbit, Point::new(offset.x as f32, offset.y as f32), MAX_ITERATIONS);
        total += 1;
        close += usize::from(truth.abs_diff(approx) <= 2 + truth / 10);
      }
    }
    (close, total)
  }

  /// Ground truth: plain iteration of `z <- z^2 + c` in exact fixed-point arithmetic.
  fn exact_mandelbrot_escape_time(c: &Point<BigFixed>, max_iterations: u32) -> u32 {
    let (mut x, mut y) = (c.x.clone(), c.y.clone());
    let mut iterations = 0;
    while iterations < max_iterations {
      let (fx, fy) = (x.to_f64(), y.to_f64());
      if fx.mul_add(fx, fy * fy) >= 4.0 {
        break;
      }
      let product = x.mul(&y);
      (x, y) = (x.square().sub(&y.square()).add(&c.x), product.add(&product).add(&c.y));
      iterations += 1;
    }
    iterations
  }

  fn deep_agreement(center: Point<f64>, exponent: i32, half_grid: i32, max_iterations: u32) -> (usize, usize, u32) {
    let limbs = BigFixed::fraction_limbs_for(u32::try_from(-exponent).expect("negative exponent")) + 1;
    let center = Point::new(BigFixed::from_f64(center.x, limbs), BigFixed::from_f64(center.y, limbs));
    let orbit = ReferenceOrbit::deep(Fractal::Mandelbrot, &center, max_iterations);
    let (mut close, mut total, mut deepest) = (0, 0, 0);
    for row in -half_grid..half_grid {
      for column in -half_grid..half_grid {
        let (dx, dy) = (f64::from(column) + 0.37, f64::from(row) + 0.61);
        let mut c = center.clone();
        c.x.add_scaled(dx, i64::from(exponent));
        c.y.add_scaled(dy, i64::from(exponent));
        let truth = exact_mandelbrot_escape_time(&c, max_iterations);
        let approx = deep_escape_time(&orbit, &Fractal::Mandelbrot, [dx, dy], exponent, max_iterations);
        deepest = deepest.max(truth.min(max_iterations - 1));
        total += 1;
        close += usize::from(truth.abs_diff(approx) <= 2 + truth / 10);
      }
    }
    (close, total, deepest)
  }

  #[test]
  fn test_reference_orbit_stops_at_escape_or_cap() {
    let escaping = ReferenceOrbit::shallow(Fractal::Mandelbrot, Point::new(0.5, 0.5), 1_000);
    assert_eq!(escaping.len(), 6);
    assert_eq!(&escaping.points()[..4], &[0.0, 0.0, 0.5, 0.5]);

    let bounded = ReferenceOrbit::shallow(Fractal::Mandelbrot, Point::new(0.0, 0.0), 100);
    assert_eq!(bounded.len(), 101);
  }

  #[test]
  fn test_exact_orbit_matches_the_f64_orbit_where_f64_is_exact() {
    for fractal in [Fractal::Mandelbrot, Fractal::Julia { julia: Julia { c: Point::new(-0.8, 0.156) } }] {
      let center = Point::new(0.3, -0.2);
      let exact =
        ReferenceOrbit::deep(fractal, &Point::new(BigFixed::from_f64(center.x, 4), BigFixed::from_f64(center.y, 4)), 200);
      let approximate = ReferenceOrbit::shallow(fractal, center, 200);
      assert_eq!(exact.len(), approximate.len());
      for (a, b) in exact.points().iter().zip(approximate.points()) {
        assert!((a - b).abs() < 1e-9, "{a} vs {b}");
      }
    }
  }

  #[test]
  fn test_mandelbrot_perturbation_matches_f64_from_shallow_to_deep_zoom() {
    let seahorse = Point::new(-0.743_643_887_037_151, 0.131_825_904_205_330);
    for pixel_size in [1e-3, 1e-6, 1e-9, 1e-12] {
      let (close, total) = agreement(Fractal::Mandelbrot, seahorse, pixel_size);
      assert!(close * 100 >= total * 90, "pixel size {pixel_size}: {close}/{total} pixels agree");
    }
  }

  #[test]
  fn test_mandelbrot_perturbation_handles_exterior_and_interior_references() {
    for center in [Point::new(0.3, 0.6), Point::new(-0.1, 0.1), Point::new(-1.25, 0.02)] {
      let (close, total) = agreement(Fractal::Mandelbrot, center, 1e-5);
      assert!(close * 100 >= total * 90, "center {center:?}: {close}/{total} pixels agree");
    }
  }

  #[test]
  fn test_julia_perturbation_matches_f64() {
    let fractal = Fractal::Julia { julia: Julia { c: Point::new(-0.8, 0.156) } };
    for pixel_size in [1e-3, 1e-6, 1e-9] {
      let (close, total) = agreement(fractal, Point::new(0.1, 0.2), pixel_size);
      assert!(close * 100 >= total * 90, "pixel size {pixel_size}: {close}/{total} pixels agree");
    }
  }

  #[test]
  fn test_deep_kernel_matches_exact_arithmetic_with_a_bounded_reference() {
    // `i` is a Misiurewicz point: its orbit is bounded but its neighbors escape after counts that grow with depth.
    for exponent in [-50, -120, -400] {
      let (close, total, deepest) = deep_agreement(Point::new(0.0, 1.0), exponent, 4, DEEP_MAX_ITERATIONS);
      assert!(deepest > 20, "exponent {exponent}: test view is not interesting (deepest {deepest})");
      assert!(close * 100 >= total * 90, "exponent {exponent}: {close}/{total} pixels agree");
    }
  }

  #[test]
  fn test_deep_kernel_matches_exact_arithmetic_when_the_reference_escapes_early() {
    // 1 + 2^-40 above the Misiurewicz point: the reference escapes after a few dozen steps, so pixels must rebase at its end.
    for exponent in [-120, -400] {
      let (close, total, deepest) = deep_agreement(Point::new(0.0, 1.0 + 2.0_f64.powi(-40)), exponent, 4, DEEP_MAX_ITERATIONS);
      assert!(deepest > 20, "exponent {exponent}: test view is not interesting (deepest {deepest})");
      assert!(close * 100 >= total * 90, "exponent {exponent}: {close}/{total} pixels agree");
    }
  }

  #[test]
  fn test_deep_kernel_works_beyond_the_f64_exponent_range() {
    // 2^-1500 and 2^-3000 are about 1e-451 and 1e-903: pixel sizes `f64` cannot even represent.
    for exponent in [-1_500, -3_000] {
      let (close, total, deepest) = deep_agreement(Point::new(0.0, 1.0), exponent, 1, 3_000);
      assert!(deepest > 500, "exponent {exponent}: test view is not interesting (deepest {deepest})");
      assert!(close * 100 >= total * 90, "exponent {exponent}: {close}/{total} pixels agree");
    }
  }
}
