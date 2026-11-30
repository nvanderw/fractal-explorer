use crate::bigfixed::BigFixed;
use crate::float_exp::FloatExp;

const MIN_ZOOM_FACTOR: f64 = -0.5;
const MAX_ZOOM_FACTOR: f64 = 0.5;
// Below this pixel size `f64` positions lose sub-pixel accuracy, so renderers switch to perturbation against the exact center.
const SHALLOW_MIN_SCALE: f64 = 1e-12;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Point<T> {
  pub x: T,
  pub y: T,
}

impl<T> Point<T> {
  pub const fn new(x: T, y: T) -> Self {
    Self { x, y }
  }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Size<T> {
  pub width: T,
  pub height: T,
}

impl<T> Size<T> {
  pub const fn new(width: T, height: T) -> Self {
    Self { width, height }
  }
}

impl Size<u32> {
  pub fn area(self) -> u64 {
    u64::from(self.width) * u64::from(self.height)
  }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Rect<T> {
  pub origin: Point<T>,
  pub size: Size<T>,
}

impl<T> Rect<T> {
  pub const fn new(origin: Point<T>, size: Size<T>) -> Self {
    Self { origin, size }
  }
}

/// Manages the affine transformation from pixel coordinates to a bounded area within a continuous Cartesian domain (ℝ²).
///
/// The viewport center is an arbitrary-precision number and the pixel size an extended-range float, so zoom depth is bounded
/// only by memory. Preserves square pixels across aspect ratios.
#[derive(Clone, Debug, PartialEq)]
pub struct CartesianSpace {
  image_size: Size<u32>,
  center: Point<BigFixed>,
  scale: FloatExp,
  // `f64` view of the fields above for shallow rendering; refreshed by every mutation.
  origin: Point<f64>,
  scale_f64: f64,
}

impl CartesianSpace {
  /// Creates a new `CartesianSpace`, expanding `bounds` to match the aspect ratio of `image_size`.
  pub fn new(image_size: Size<u32>, bounds: Rect<f64>) -> Self {
    assert!(image_size.width > 0 && image_size.height > 0, "image dimensions must be non-zero");
    Self::from_bounds(image_size, bounds)
  }

  /// Plane units per pixel as an `f64`; zero once the true scale falls below the f64 range, which only happens when
  /// [`Self::is_deep`].
  pub const fn scale_inv(&self) -> f64 {
    self.scale_f64
  }

  pub const fn scale(&self) -> FloatExp {
    self.scale
  }

  pub const fn center(&self) -> &Point<BigFixed> {
    &self.center
  }

  /// Whether pixels are too small for `f64` plane coordinates to tell apart.
  pub fn is_deep(&self) -> bool {
    self.scale_f64 < SHALLOW_MIN_SCALE
  }

  pub const fn transform_x(&self, image_x: f64) -> f64 {
    image_x.mul_add(self.scale_f64, self.origin.x)
  }

  pub const fn transform_y(&self, image_y: f64) -> f64 {
    image_y.mul_add(self.scale_f64, self.origin.y)
  }

  /// Resets the Cartesian viewport to `bounds`, expanding to match the current image aspect ratio.
  pub fn set_bounds(&mut self, bounds: Rect<f64>) {
    *self = Self::from_bounds(self.image_size, bounds);
  }

  /// Updates the target image dimensions while preserving the Cartesian viewport center, area, and square pixels.
  pub fn set_image_size(&mut self, image_size: Size<u32>) {
    assert!(image_size.width > 0 && image_size.height > 0, "image dimensions must be non-zero");
    if self.image_size == image_size {
      return;
    }
    let old_pixels = f64::from(self.image_size.width) * f64::from(self.image_size.height);
    let new_pixels = f64::from(image_size.width) * f64::from(image_size.height);
    self.scale = self.scale.mul_f64((old_pixels / new_pixels).sqrt());
    self.image_size = image_size;
    self.refresh();
  }

  pub fn translate(&mut self, offset: Point<f64>) {
    self.center.x.add_float_exp(self.scale.mul_f64(offset.x));
    self.center.y.add_float_exp(self.scale.mul_f64(offset.y));
    self.refresh();
  }

  /// Zooms centered on a specific pixel coordinate.
  ///
  /// Linearly scales pixel size (`new_scale = old_scale * (1.0 - zoom_factor)`), clamping `zoom_factor` to `[-0.5, 0.5]` per
  /// step so fast scroll-wheel bursts never invert bounds. There is no depth limit.
  pub fn zoom(&mut self, center: Point<f64>, zoom_factor: f64) {
    let clamped_factor = zoom_factor.clamp(MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR);
    let anchor = Point::new(
      f64::from(self.image_size.width).mul_add(-0.5, center.x),
      f64::from(self.image_size.height).mul_add(-0.5, center.y),
    );
    self.center.x.add_float_exp(self.scale.mul_f64(anchor.x * clamped_factor));
    self.center.y.add_float_exp(self.scale.mul_f64(anchor.y * clamped_factor));
    self.scale = self.scale.mul_f64(1.0 - clamped_factor);
    self.refresh();
  }

  fn from_bounds(image_size: Size<u32>, bounds: Rect<f64>) -> Self {
    assert!(bounds.size.width > 0.0 && bounds.size.height > 0.0, "cartesian bounds dimensions must be positive");
    let center = Point::new(bounds.size.width.mul_add(0.5, bounds.origin.x), bounds.size.height.mul_add(0.5, bounds.origin.y));
    let scale = (bounds.size.width / f64::from(image_size.width)).max(bounds.size.height / f64::from(image_size.height));
    let scale = FloatExp::from_f64(scale);
    let limbs = Self::required_limbs(scale);
    let mut space = Self {
      image_size,
      center: Point::new(BigFixed::from_f64(center.x, limbs), BigFixed::from_f64(center.y, limbs)),
      scale,
      origin: Point::new(0.0, 0.0),
      scale_f64: 0.0,
    };
    space.refresh();
    space
  }

  /// Fractional limbs that keep the center resolvable to well below one pixel.
  fn required_limbs(scale: FloatExp) -> usize {
    BigFixed::fraction_limbs_for(u32::try_from(-scale.exponent()).unwrap_or(0))
  }

  /// Recomputes the cached `f64` view and widens the center so it can still resolve single pixels.
  fn refresh(&mut self) {
    let limbs = Self::required_limbs(self.scale);
    self.center.x.ensure_precision(limbs);
    self.center.y.ensure_precision(limbs);
    self.scale_f64 = self.scale.to_f64();
    self.origin = Point::new(
      (-0.5 * f64::from(self.image_size.width)).mul_add(self.scale_f64, self.center.x.to_f64()),
      (-0.5 * f64::from(self.image_size.height)).mul_add(self.scale_f64, self.center.y.to_f64()),
    );
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  const INITIAL_BOUNDS: Rect<f64> = Rect::new(Point::new(-2.0, -2.0), Size::new(4.0, 4.0));

  #[test]
  fn test_size_area_does_not_overflow_u32() {
    let size = Size::new(65_536, 65_537);
    assert_eq!(size.area(), 4_295_032_832);
  }

  #[test]
  #[should_panic(expected = "image dimensions must be non-zero")]
  fn test_zero_image_size_panics_at_construction() {
    let _ = CartesianSpace::new(Size::new(0, 600), INITIAL_BOUNDS);
  }

  #[test]
  fn test_extreme_zoom_factors_clamp_without_inverting() {
    let mut space = CartesianSpace::new(Size::new(800, 600), INITIAL_BOUNDS);
    let start = space.scale().to_f64();

    space.zoom(Point::new(400.0, 300.0), 1.0);
    assert!(start.mul_add(-0.5, space.scale().to_f64()).abs() < 1e-12);

    space.zoom(Point::new(400.0, 300.0), 5.0);
    assert!(space.scale().to_f64() > 0.0);

    space.zoom(Point::new(400.0, 300.0), -5.0);
    assert!(space.scale().to_f64() > start * 0.25);
  }

  #[test]
  fn test_zoom_has_no_depth_limit_and_keeps_the_anchor_pixel_fixed() {
    let mut space = CartesianSpace::new(Size::new(1_920, 1_080), Rect::new(Point::new(-0.85, 0.0), Size::new(0.2, 0.2)));
    let anchor = Point::new(1_200.0, 300.0);
    let anchor_before = (space.transform_x(anchor.x), space.transform_y(anchor.y));

    for _ in 0..20 {
      space.zoom(anchor, 0.5);
    }
    assert!((space.transform_x(anchor.x) - anchor_before.0).abs() < 1e-9);

    for _ in 0..1_200 {
      space.zoom(anchor, 0.5);
    }
    assert!(space.is_deep());
    assert!(space.scale().exponent() < -1_200, "scale is far below f64 range");
    assert_eq!(space.scale_inv(), 0.0);
    assert!(space.center().x.fraction_limbs() > 15, "center precision grows with depth");
  }

  #[test]
  fn test_panning_at_extreme_depth_moves_the_center_exactly_and_reverses() {
    let mut space = CartesianSpace::new(Size::new(800, 600), INITIAL_BOUNDS);
    for _ in 0..200 {
      space.zoom(Point::new(400.0, 300.0), 0.5);
    }
    let before = space.clone();

    space.translate(Point::new(7.0, -3.0));
    assert_ne!(space.center().x, before.center().x);

    space.translate(Point::new(-7.0, 3.0));
    assert_eq!(space, before);
  }

  #[test]
  fn test_resize_at_depth_preserves_center_and_area() {
    let mut space = CartesianSpace::new(Size::new(800, 600), INITIAL_BOUNDS);
    for _ in 0..100 {
      space.zoom(Point::new(100.0, 100.0), 0.5);
    }
    let center = space.center().clone();
    let area = space.scale().to_f64().powi(2) * 800.0 * 600.0;

    space.set_image_size(Size::new(300, 900));
    assert_eq!(space.center(), &center);
    let resized_area = space.scale().to_f64().powi(2) * 300.0 * 900.0;
    assert!((resized_area / area - 1.0).abs() < 1e-9);
  }

  #[test]
  fn test_translate_and_set_bounds_round_trip() {
    let initial = CartesianSpace::new(Size::new(800, 600), INITIAL_BOUNDS);
    let mut moved = initial.clone();

    moved.translate(Point::new(100.0, -50.0));
    assert!(moved.transform_x(0.0) > initial.transform_x(0.0));
    assert!(moved.transform_y(0.0) < initial.transform_y(0.0));

    moved.set_bounds(INITIAL_BOUNDS);
    assert_eq!(moved, initial);
  }

  #[test]
  fn test_resize_round_trip_preserves_center_area_and_bounds() {
    let mut space = CartesianSpace::new(Size::new(800, 600), INITIAL_BOUNDS);
    let initial_left = space.transform_x(0.0);
    let initial_right = space.transform_x(800.0);
    let initial_top = space.transform_y(0.0);
    let initial_bottom = space.transform_y(600.0);
    let initial_area = (initial_right - initial_left) * (initial_bottom - initial_top);

    space.set_image_size(Size::new(300, 900));
    let portrait_area =
      (space.transform_x(300.0) - space.transform_x(0.0)) * (space.transform_y(900.0) - space.transform_y(0.0));
    assert!((portrait_area - initial_area).abs() < 1e-12);
    assert!(space.transform_x(150.0).abs() < 1e-12);
    assert!(space.transform_y(450.0).abs() < 1e-12);

    space.set_image_size(Size::new(800, 600));
    assert!((space.transform_x(0.0) - initial_left).abs() < 1e-12);
    assert!((space.transform_x(800.0) - initial_right).abs() < 1e-12);
    assert!((space.transform_y(0.0) - initial_top).abs() < 1e-12);
    assert!((space.transform_y(600.0) - initial_bottom).abs() < 1e-12);
  }
}
