use super::super::pass::{PASSES, PassMask};
use super::sampler::{Interrupt, PassSampler, StepOutcome, TaskContext};
use crate::cartesian_space::Point;
use crate::safe_image::SafeImageView;

#[derive(Debug)]
pub struct ScanlineWork {
  image: SafeImageView,
  start: Point<u32>,
  pass_index: usize,
}

impl ScanlineWork {
  pub const fn new(image: SafeImageView, start: Point<u32>, pass_index: usize) -> Self {
    Self { image, start, pass_index }
  }

  pub const fn image(&self) -> &SafeImageView {
    &self.image
  }

  pub const fn pass_index(&self) -> usize {
    self.pass_index
  }

  pub const fn start_row(&self) -> u32 {
    self.start.y
  }

  pub fn count_remaining_samples(&self, passes: PassMask) -> u64 {
    let size = self.image.bounds().size;
    PASSES[self.pass_index].samples_remaining(self.start, size)
      + passes.iter_after(self.pass_index).map(|(_, p)| p.samples_remaining(Point::new(0, 0), size)).sum::<u64>()
  }

  pub fn run(self, ctx: TaskContext<'_>) -> StepOutcome<Self> {
    let passes = ctx.config.passes;
    for (pass_index, pass) in passes.iter_from(self.pass_index) {
      let sampler = PassSampler::new(ctx, &self.image, pass);
      let start = if pass_index == self.pass_index { self.start } else { Point::new(0, 0) };
      if let Err((interrupt, current_pixel)) = self.run_pass(&sampler, pass.step, start) {
        return match interrupt {
          Interrupt::Cancel => StepOutcome::Cancelled,
          Interrupt::Split => {
            let (left, right) = Self::new(self.image, current_pixel, pass_index).split(passes);
            StepOutcome::Split { left, right }
          }
        };
      }
    }

    StepOutcome::Complete
  }

  fn run_pass(&self, sampler: &PassSampler<'_>, step: u32, start: Point<u32>) -> Result<(), (Interrupt, Point<u32>)> {
    let size = self.image.bounds().size;
    let step_usize = step as usize;

    for y in (start.y..size.height).step_by(step_usize) {
      let row = sampler.prepare_row(y);
      let start_x = if y == start.y { start.x } else { 0 };
      for x in (start_x..size.width).step_by(step_usize) {
        let view_pixel = Point::new(x, y);
        if let Err(interrupt) = sampler.sample_row_pixel(view_pixel, row) {
          return Err((interrupt, view_pixel));
        }
      }
    }

    Ok(())
  }

  pub fn split(mut self, passes: PassMask) -> (Self, Option<Self>) {
    if self.pass_index == passes.last_pass() {
      if self.start.y > 0 {
        self.image = self.image.discard_top_rows(self.start.y);
        self.start.y = 0;
      }
      if self.image.bounds().size.height <= PASSES[self.pass_index].step && self.start.x > 0 {
        self.image = self.image.discard_left_columns(self.start.x);
        self.start.x = 0;
      }
    }

    if self.image.bounds().size.area() <= 1 {
      return (self, None);
    }

    let (left, right) =
      if self.image.is_landscape() { self.split_vertically(passes) } else { self.split_horizontally(passes) };
    (left, Some(right))
  }

  fn split_vertically(self, passes: PassMask) -> (Self, Self) {
    let Self { image, start: Point { x, y }, pass_index } = self;
    let step = PASSES[pass_index].step;
    let (left, right) = image.split_vertically();
    let width = left.bounds().size.width;
    let height = left.bounds().size.height;

    if x < width {
      (Self::new(left, Point::new(x, y), pass_index), Self::new(right, Point::new(0, y), pass_index))
    } else {
      let next_y = y.saturating_add(step);
      let left_work = if next_y < height {
        Self::new(left, Point::new(0, next_y), pass_index)
      } else {
        let next_pass = passes.next_pass(pass_index).expect("final pass trims completed prefix before splitting");
        Self::new(left, Point::new(0, 0), next_pass)
      };
      (left_work, Self::new(right, Point::new(x - width, y), pass_index))
    }
  }

  fn split_horizontally(self, passes: PassMask) -> (Self, Self) {
    let Self { image, start: Point { x, y }, pass_index } = self;
    let (top, bottom) = image.split_horizontally();
    let height = top.bounds().size.height;

    if y < height {
      (Self::new(top, Point::new(x, y), pass_index), Self::new(bottom, Point::new(0, 0), pass_index))
    } else {
      let next_pass = passes.next_pass(pass_index).expect("final pass trims completed prefix before splitting");
      (Self::new(top, Point::new(0, 0), next_pass), Self::new(bottom, Point::new(x, y - height), pass_index))
    }
  }
}

#[cfg(test)]
mod tests {
  use std::sync::Arc;

  use super::*;
  use crate::cartesian_space::{Point, Rect, Size};
  use crate::safe_image::SafeImage;

  const DEFAULT_FINAL_PASS: usize = PassMask::DEFAULT.last_pass();

  fn check_work(work: &ScanlineWork, bounds: Rect<u32>, start: Point<u32>, pass_index: usize) {
    assert_eq!(work.image.bounds(), bounds);
    assert_eq!(work.start, start);
    assert_eq!(work.pass_index, pass_index);
  }

  #[test]
  fn test_split_horizontal() {
    let image = Arc::new(SafeImage::new(Size::new(10, 20)));
    let work = ScanlineWork::new(image.as_view(), Point::new(4, 4), 5);

    let (top, bottom) = work.split(PassMask::DEFAULT);
    let bottom = bottom.expect("expected split");

    check_work(&top, Rect::new(Point::new(0, 0), Size::new(10, 10)), Point::new(4, 4), 5);
    check_work(&bottom, Rect::new(Point::new(0, 10), Size::new(10, 10)), Point::new(0, 0), 5);
  }

  #[test]
  fn test_split_vertical() {
    let image = Arc::new(SafeImage::new(Size::new(20, 10)));
    let work = ScanlineWork::new(image.as_view(), Point::new(9, 9), 5);

    let (left, right) = work.split(PassMask::DEFAULT);
    let right = right.expect("expected split");

    check_work(&left, Rect::new(Point::new(0, 0), Size::new(10, 10)), Point::new(9, 9), 5);
    check_work(&right, Rect::new(Point::new(10, 0), Size::new(10, 10)), Point::new(0, 9), 5);
  }

  #[test]
  fn test_split_horizontal_top_half_complete() {
    let image = Arc::new(SafeImage::new(Size::new(10, 20)));
    let work = ScanlineWork::new(image.as_view(), Point::new(0, 10), 5);

    let (top, bottom) = work.split(PassMask::DEFAULT);
    let bottom = bottom.expect("expected split");

    check_work(&top, Rect::new(Point::new(0, 0), Size::new(10, 10)), Point::new(0, 0), 6);
    check_work(&bottom, Rect::new(Point::new(0, 10), Size::new(10, 10)), Point::new(0, 0), 5);
  }

  #[test]
  fn test_split_vertical_row_almost_complete_unit_step() {
    let image = Arc::new(SafeImage::new(Size::new(20, 10)));
    let work = ScanlineWork::new(image.as_view(), Point::new(19, 1), 5);

    let (left, right) = work.split(PassMask::DEFAULT);
    let right = right.expect("expected split");

    check_work(&left, Rect::new(Point::new(0, 0), Size::new(10, 10)), Point::new(0, 2), 5);
    check_work(&right, Rect::new(Point::new(10, 0), Size::new(10, 10)), Point::new(9, 1), 5);
  }

  #[test]
  fn test_split_vertical_subsampling_advances_by_pass_step() {
    let image = Arc::new(SafeImage::new(Size::new(64, 32)));
    let work = ScanlineWork::new(image.as_view(), Point::new(48, 0), 1);

    let (left, right) = work.split(PassMask::DEFAULT);
    let right = right.expect("expected split");

    check_work(&left, Rect::new(Point::new(0, 0), Size::new(32, 32)), Point::new(0, 16), 1);
    check_work(&right, Rect::new(Point::new(32, 0), Size::new(32, 32)), Point::new(16, 0), 1);
  }

  #[test]
  fn test_split_vertical_last_row_completes_pass() {
    let image = Arc::new(SafeImage::new(Size::new(20, 10)));
    let work = ScanlineWork::new(image.as_view(), Point::new(15, 9), 7);

    let (left, right) = work.split(PassMask::DEFAULT);
    let right = right.expect("expected split");

    check_work(&left, Rect::new(Point::new(0, 0), Size::new(10, 10)), Point::new(0, 0), 8);
    check_work(&right, Rect::new(Point::new(10, 0), Size::new(10, 10)), Point::new(5, 9), 7);
    assert!(left.count_remaining_samples(PassMask::DEFAULT) > 0);
    assert!(right.count_remaining_samples(PassMask::DEFAULT) > 0);
  }

  #[test]
  fn test_split_horizontal_final_pass_top_half_complete() {
    let image = Arc::new(SafeImage::new(Size::new(10, 20)));
    let work = ScanlineWork::new(image.as_view(), Point::new(0, 10), DEFAULT_FINAL_PASS);
    let samples_remaining = work.count_remaining_samples(PassMask::DEFAULT);

    let (top, bottom) = work.split(PassMask::DEFAULT);
    let bottom = bottom.expect("expected split");

    check_work(&top, Rect::new(Point::new(0, 10), Size::new(5, 10)), Point::new(0, 0), DEFAULT_FINAL_PASS);
    check_work(&bottom, Rect::new(Point::new(5, 10), Size::new(5, 10)), Point::new(0, 0), DEFAULT_FINAL_PASS);
    assert_eq!(
      samples_remaining,
      top.count_remaining_samples(PassMask::DEFAULT) + bottom.count_remaining_samples(PassMask::DEFAULT)
    );
  }

  #[test]
  fn test_split_vertical_final_pass_top_row_complete() {
    let image = Arc::new(SafeImage::new(Size::new(20, 10)));
    let work = ScanlineWork::new(image.as_view(), Point::new(1, 1), DEFAULT_FINAL_PASS);
    let samples_remaining = work.count_remaining_samples(PassMask::DEFAULT);

    let (left, right) = work.split(PassMask::DEFAULT);
    let right = right.expect("expected split");

    check_work(&left, Rect::new(Point::new(0, 1), Size::new(10, 9)), Point::new(1, 0), DEFAULT_FINAL_PASS);
    check_work(&right, Rect::new(Point::new(10, 1), Size::new(10, 9)), Point::new(0, 0), DEFAULT_FINAL_PASS);
    assert_eq!(
      samples_remaining,
      left.count_remaining_samples(PassMask::DEFAULT) + right.count_remaining_samples(PassMask::DEFAULT)
    );
  }

  #[test]
  fn test_split_horizontal_final_pass_two_pixels_remaining() {
    let image = Arc::new(SafeImage::new(Size::new(10, 10)));
    let work = ScanlineWork::new(image.as_view(), Point::new(8, 9), DEFAULT_FINAL_PASS);
    let samples_remaining = work.count_remaining_samples(PassMask::DEFAULT);

    let (left, right) = work.split(PassMask::DEFAULT);
    let right = right.expect("expected split");

    check_work(&left, Rect::new(Point::new(8, 9), Size::new(1, 1)), Point::new(0, 0), DEFAULT_FINAL_PASS);
    check_work(&right, Rect::new(Point::new(9, 9), Size::new(1, 1)), Point::new(0, 0), DEFAULT_FINAL_PASS);
    assert_eq!(
      samples_remaining,
      left.count_remaining_samples(PassMask::DEFAULT) + right.count_remaining_samples(PassMask::DEFAULT)
    );
  }

  #[test]
  fn test_split_coarse_final_pass_and_sparse_pass_mask() {
    let coarse_only = PassMask::new(1 << 3);
    let image = Arc::new(SafeImage::new(Size::new(20, 4)));
    let work = ScanlineWork::new(image.as_view(), Point::new(12, 0), 3);
    let samples_remaining = work.count_remaining_samples(coarse_only);

    let (left, right) = work.split(coarse_only);
    let right = right.expect("expected split");
    check_work(&left, Rect::new(Point::new(12, 0), Size::new(4, 4)), Point::new(0, 0), 3);
    check_work(&right, Rect::new(Point::new(16, 0), Size::new(4, 4)), Point::new(0, 0), 3);
    assert_eq!(samples_remaining, left.count_remaining_samples(coarse_only) + right.count_remaining_samples(coarse_only));

    let sparse = PassMask::new((1 << 5) | (1 << 11));
    let sparse_image = Arc::new(SafeImage::new(Size::new(10, 20)));
    let (top, bottom) = ScanlineWork::new(sparse_image.as_view(), Point::new(0, 10), 5).split(sparse);
    let bottom = bottom.expect("expected split");
    check_work(&top, Rect::new(Point::new(0, 0), Size::new(10, 10)), Point::new(0, 0), 11);
    check_work(&bottom, Rect::new(Point::new(0, 10), Size::new(10, 10)), Point::new(0, 0), 5);
  }

  #[test]
  fn test_split_single_pixel() {
    let image = Arc::new(SafeImage::new(Size::new(1, 1)));
    let work = ScanlineWork::new(image.as_view(), Point::new(0, 0), 0);
    let samples_remaining = work.count_remaining_samples(PassMask::DEFAULT);

    let (left, right) = work.split(PassMask::DEFAULT);

    check_work(&left, Rect::new(Point::new(0, 0), Size::new(1, 1)), Point::new(0, 0), 0);
    assert!(right.is_none());
    assert_eq!(samples_remaining, left.count_remaining_samples(PassMask::DEFAULT));
  }

  #[test]
  fn test_split_samples_remaining_conserved() {
    let image = Arc::new(SafeImage::new(Size::new(100, 100)));
    let work = ScanlineWork::new(image.as_view(), Point::new(0, 0), 0);
    let initial_samples = work.count_remaining_samples(PassMask::DEFAULT);

    let (left, right) = work.split(PassMask::DEFAULT);
    let right = right.expect("expected split");

    // The number of samples can increase slightly after a split due to division rounding.
    assert!(
      left.count_remaining_samples(PassMask::DEFAULT) + right.count_remaining_samples(PassMask::DEFAULT) >= initial_samples
    );
  }
}
