use std::sync::Arc;

use crate::cartesian_space::{CartesianSpace, Point};
use crate::fractals::{Fractal, ReferenceOrbit, deep_escape_time};

/// How render workers turn pixel coordinates into escape times for one render.
///
/// Shallow views map pixels straight to `f64` plane coordinates and iterate directly. Deep views are too fine for that, so a
/// pixel is only its offset (in pixels) from the viewport center, iterated as a tiny delta against one shared reference orbit.
#[derive(Clone, Debug)]
pub enum PixelView {
  Shallow { origin: Point<f64>, scale_inv: f64 },
  Deep { orbit: Arc<ReferenceOrbit>, center_pixel: Point<f64>, mantissa: f64, exponent: i32 },
}

impl PixelView {
  pub const fn shallow(space: &CartesianSpace) -> Self {
    Self::Shallow { origin: Point::new(space.transform_x(0.0), space.transform_y(0.0)), scale_inv: space.scale_inv() }
  }

  /// A view for `space`; `orbit` is only consulted (and must be present) when the space is deep.
  pub fn new(space: &CartesianSpace, image_width: u32, image_height: u32, orbit: Option<&Arc<ReferenceOrbit>>) -> Self {
    if !space.is_deep() {
      return Self::shallow(space);
    }
    Self::Deep {
      orbit: Arc::clone(orbit.expect("deep views need a reference orbit")),
      center_pixel: Point::new(f64::from(image_width) * 0.5, f64::from(image_height) * 0.5),
      mantissa: space.scale().mantissa(),
      exponent: space.scale().exponent(),
    }
  }

  /// Maps an image x coordinate to this view's axis value: a plane coordinate when shallow, a center offset when deep.
  #[inline]
  pub fn axis_x(&self, image_x: f64) -> f64 {
    match self {
      Self::Shallow { origin, scale_inv } => image_x.mul_add(*scale_inv, origin.x),
      Self::Deep { center_pixel, .. } => image_x - center_pixel.x,
    }
  }

  #[inline]
  pub fn axis_y(&self, image_y: f64) -> f64 {
    match self {
      Self::Shallow { origin, scale_inv } => image_y.mul_add(*scale_inv, origin.y),
      Self::Deep { center_pixel, .. } => image_y - center_pixel.y,
    }
  }

  #[inline]
  pub fn escape_time(&self, fractal: &Fractal, x: f64, y: f64, max_iterations: u32) -> u32 {
    match self {
      Self::Shallow { .. } => fractal.escape_time(Point::new(x, y), max_iterations),
      Self::Deep { orbit, mantissa, exponent, .. } => {
        deep_escape_time(orbit, fractal, [x * mantissa, y * mantissa], *exponent, max_iterations)
      }
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::cartesian_space::{Rect, Size};

  const BOUNDS: Rect<f64> = Rect::new(Point::new(-2.0, -2.0), Size::new(4.0, 4.0));

  #[test]
  fn test_shallow_view_reproduces_the_space_transform_exactly() {
    let space = CartesianSpace::new(Size::new(800, 600), BOUNDS);
    let view = PixelView::new(&space, 800, 600, None);
    for image_x in [0.0, 17.5, 799.5] {
      assert_eq!(view.axis_x(image_x), space.transform_x(image_x));
      assert_eq!(view.axis_y(image_x), space.transform_y(image_x));
    }
  }

  #[test]
  fn test_deep_view_offsets_are_relative_to_the_image_center() {
    let mut space = CartesianSpace::new(Size::new(800, 600), BOUNDS);
    for _ in 0..80 {
      space.zoom(Point::new(400.0, 300.0), 0.5);
    }
    assert!(space.is_deep());
    let orbit = Arc::new(ReferenceOrbit::deep(Fractal::Mandelbrot, space.center(), 100));
    let view = PixelView::new(&space, 800, 600, Some(&orbit));

    assert_eq!(view.axis_x(400.0), 0.0);
    assert_eq!(view.axis_y(310.0), 10.0);
    assert!(matches!(view, PixelView::Deep { .. }));
  }
}
