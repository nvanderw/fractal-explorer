use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};

use super::super::config::RenderConfig;
use super::super::pass::RenderPass;
use super::super::view::PixelView;
use crate::cartesian_space::{Point, Rect, Size};
use crate::palette::{Palette, Rgb};
use crate::safe_image::SafeImageView;

const NO_PIXEL: u64 = u64::MAX;
const INTERRUPT_NONE: u8 = 0;
const INTERRUPT_SPLIT: u8 = 1;
const INTERRUPT_CANCEL: u8 = 2;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Interrupt {
  Cancel,
  Split,
}

#[derive(Debug)]
pub enum StepOutcome<W> {
  Cancelled,
  Complete,
  Split { left: W, right: Option<W> },
}

#[derive(Debug)]
pub struct TaskControl {
  interrupt_flag: AtomicU8,
  samples_remaining: AtomicU64,
  can_split: bool,
  current_pixel: AtomicU64,
}

impl TaskControl {
  pub const fn new(samples_remaining: u64, can_split: bool) -> Self {
    Self {
      interrupt_flag: AtomicU8::new(INTERRUPT_NONE),
      samples_remaining: AtomicU64::new(samples_remaining),
      can_split,
      current_pixel: AtomicU64::new(NO_PIXEL),
    }
  }

  pub fn check_interrupt(&self) -> Result<(), Interrupt> {
    let flag = self.interrupt_flag.load(Ordering::Relaxed);
    if flag == INTERRUPT_NONE {
      return Ok(());
    }
    Err(if flag == INTERRUPT_CANCEL { Interrupt::Cancel } else { Interrupt::Split })
  }

  pub fn samples_remaining(&self) -> u64 {
    self.samples_remaining.load(Ordering::Relaxed)
  }

  pub fn subtract_samples(&self, count: u64) {
    let _ = self.samples_remaining.fetch_sub(count, Ordering::Relaxed);
  }

  pub fn is_splitting(&self) -> bool {
    self.interrupt_flag.load(Ordering::Relaxed) == INTERRUPT_SPLIT
  }

  pub fn can_split_above(&self, min_samples: u64) -> bool {
    self.can_split && self.interrupt_flag.load(Ordering::Relaxed) == INTERRUPT_NONE && self.samples_remaining() > min_samples
  }

  pub fn request_split(&self) {
    self.interrupt_flag.store(INTERRUPT_SPLIT, Ordering::Relaxed);
  }

  pub fn request_cancel(&self) {
    self.interrupt_flag.store(INTERRUPT_CANCEL, Ordering::Relaxed);
  }

  pub fn set_current_pixel(&self, pixel: Point<u32>) {
    let packed = (u64::from(pixel.x) << 32) | u64::from(pixel.y);
    self.current_pixel.store(packed, Ordering::Relaxed);
  }

  #[expect(clippy::cast_possible_truncation, reason = "low 32 bits store packed y coordinate")]
  pub fn current_pixel(&self) -> Option<Point<u32>> {
    let packed = self.current_pixel.load(Ordering::Relaxed);
    if packed == NO_PIXEL { None } else { Some(Point::new((packed >> 32) as u32, packed as u32)) }
  }
}

#[derive(Clone, Copy, Debug)]
pub struct TaskContext<'a> {
  pub config: &'a RenderConfig,
  pub view: &'a PixelView,
  pub control: &'a TaskControl,
}

#[derive(Clone, Copy, Debug)]
pub struct RowContext {
  render_y: f64,
  cy: f64,
  indicator_y: u32,
}

#[derive(Clone, Copy, Debug)]
pub struct PassSampler<'a> {
  config: &'a RenderConfig,
  view: &'a PixelView,
  control: &'a TaskControl,
  image: &'a SafeImageView,
  bounds: Rect<u32>,
  pass: RenderPass,
  half_step: f64,
  samples_per_pixel: u64,
  sample_shift: u32,
  sub_step: f64,
  sub_start_offset: f64,
}

impl<'a> PassSampler<'a> {
  pub fn new(ctx: TaskContext<'a>, image: &'a SafeImageView, pass: RenderPass) -> Self {
    assert!(pass.samples.is_power_of_two(), "pass samples must be a power of two");
    let sub_step = 1.0 / f64::from(pass.samples);
    Self {
      config: ctx.config,
      view: ctx.view,
      control: ctx.control,
      image,
      bounds: image.bounds(),
      pass,
      half_step: f64::from(pass.step) * 0.5,
      samples_per_pixel: pass.samples_per_pixel(),
      sample_shift: pass.samples.trailing_zeros() * 2,
      sub_step,
      sub_start_offset: sub_step.mul_add(0.5, -0.5),
    }
  }

  pub fn prepare_row(&self, view_y: u32) -> RowContext {
    let render_y = f64::from(self.bounds.origin.y + view_y) + self.half_step;
    let cy = self.view.axis_y(render_y);
    let indicator_y = self.bounds.origin.y + view_y + (self.bounds.size.height - view_y).min(self.pass.step) / 2;
    RowContext { render_y, cy, indicator_y }
  }

  pub fn sample_row_pixel(&self, view_pixel: Point<u32>, row: RowContext) -> Result<bool, Interrupt> {
    self.control.check_interrupt()?;

    let indicator_x = self.bounds.origin.x + view_pixel.x + (self.bounds.size.width - view_pixel.x).min(self.pass.step) / 2;
    self.control.set_current_pixel(Point::new(indicator_x, row.indicator_y));

    let render_x = f64::from(self.bounds.origin.x + view_pixel.x) + self.half_step;
    let (color, escaped) = if self.pass.samples == 1 {
      self.sample_single(render_x, row.cy)
    } else {
      self.supersample(Point::new(render_x, row.render_y))?
    };

    self.pass.draw_pixel(self.image, view_pixel, color);
    self.control.subtract_samples(self.samples_per_pixel);
    Ok(escaped)
  }

  pub fn evaluate_grid_cell(&self, grid_point: Point<u32>) -> Result<bool, Interrupt> {
    let view_pixel = Point::new(grid_point.x * self.pass.step, grid_point.y * self.pass.step);
    let row = self.prepare_row(view_pixel.y);
    self.sample_row_pixel(view_pixel, row)
  }

  pub fn fill_trapped_cell(&self, grid_point: Point<u32>) {
    self.pass.draw_pixel(
      self.image,
      Point::new(grid_point.x * self.pass.step, grid_point.y * self.pass.step),
      Palette::INTERIOR_COLOR,
    );
  }

  pub fn fill_trapped_interior(&self, inner_grid_rect: Rect<u32>) {
    let step = self.pass.step;
    self.image.fill_rect(
      Rect::new(
        Point::new(inner_grid_rect.origin.x * step, inner_grid_rect.origin.y * step),
        Size::new(inner_grid_rect.size.width * step, inner_grid_rect.size.height * step),
      ),
      Palette::INTERIOR_COLOR,
    );
    self.record_skipped_cells(inner_grid_rect.size.area());
  }

  pub fn record_skipped_cells(&self, skipped_cells: u64) {
    if skipped_cells > 0 {
      self.control.subtract_samples(skipped_cells * self.samples_per_pixel);
    }
  }

  fn sample_single(&self, render_x: f64, cy: f64) -> (Rgb, bool) {
    let iterations = self.view.escape_time(&self.config.fractal, self.view.axis_x(render_x), cy, self.config.max_iterations);
    let color = self.config.palette.get_color(iterations, self.config.max_iterations);
    (color, iterations < self.config.max_iterations)
  }

  #[expect(clippy::cast_possible_truncation, reason = "shifted channel sum is bounded to 0..=255")]
  fn supersample(&self, render_point: Point<f64>) -> Result<(Rgb, bool), Interrupt> {
    let factor = self.pass.samples;
    let (start_x, start_y) = (render_point.x + self.sub_start_offset, render_point.y + self.sub_start_offset);
    let (mut r_sum, mut g_sum, mut b_sum) = (0u32, 0u32, 0u32);
    let mut any_escaped = false;

    for sub_y in 0..factor {
      let cy = self.view.axis_y(f64::from(sub_y).mul_add(self.sub_step, start_y));
      for sub_x in 0..factor {
        self.control.check_interrupt()?;

        let cx = self.view.axis_x(f64::from(sub_x).mul_add(self.sub_step, start_x));
        let iterations = self.view.escape_time(&self.config.fractal, cx, cy, self.config.max_iterations);
        any_escaped |= iterations < self.config.max_iterations;
        let color = self.config.palette.get_color(iterations, self.config.max_iterations);
        (r_sum, g_sum, b_sum) = (r_sum + u32::from(color.r), g_sum + u32::from(color.g), b_sum + u32::from(color.b));
      }
    }

    let shift = self.sample_shift;
    Ok((Rgb::new((r_sum >> shift) as u8, (g_sum >> shift) as u8, (b_sum >> shift) as u8), any_escaped))
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn test_task_control_current_pixel_and_interrupt_transitions() {
    let control = TaskControl::new(100, true);
    assert_eq!(control.current_pixel(), None);
    assert_eq!(control.check_interrupt(), Ok(()));
    assert!(control.can_split_above(50));

    control.set_current_pixel(Point::new(0, 0));
    assert_eq!(control.current_pixel(), Some(Point::new(0, 0)));

    control.set_current_pixel(Point::new(3_840, 2_160));
    assert_eq!(control.current_pixel(), Some(Point::new(3_840, 2_160)));

    control.request_split();
    assert!(control.is_splitting());
    assert!(!control.can_split_above(50));
    assert_eq!(control.check_interrupt(), Err(Interrupt::Split));

    control.request_cancel();
    assert_eq!(control.check_interrupt(), Err(Interrupt::Cancel));
  }
}
