#![cfg_attr(not(any(test, target_arch = "wasm32")), expect(dead_code, reason = "only the browser (wasm) consumes GPU jobs"))]
//! The GPU as one more work-stealing worker. Rust owns every scheduling decision; the browser only runs WebGPU dispatches for
//! the row bands of a [`GpuJob`], polls [`GpuJob::interrupt`] between bands, and reports back through [`GpuLink`].

use std::sync::{Arc, Mutex, mpsc};

use super::config::RenderConfig;
use super::pass::{PASSES, PassMask};
use super::renderer::Message;
use super::task::{Interrupt, RenderResult, RenderWork, TaskControl};
use crate::cartesian_space::{CartesianSpace, Point, Size};
use crate::fractals::{Fractal, ReferenceOrbit};
use crate::safe_image::SafeImageView;

/// Indices into the flat `f64` parameter block read by the browser (`gpu.types.ts` mirrors them).
pub mod param {
  pub const IMAGE_PTR: usize = 0;
  pub const IMAGE_WIDTH: usize = 1;
  pub const RECT_X: usize = 2;
  pub const RECT_Y: usize = 3;
  pub const RECT_WIDTH: usize = 4;
  pub const RECT_HEIGHT: usize = 5;
  pub const START_ROW: usize = 6;
  pub const MAX_ITERATIONS: usize = 7;
  pub const FRACTAL: usize = 8;
  pub const SCALE: usize = 9;
  pub const CENTER_PIXEL_X: usize = 10;
  pub const CENTER_PIXEL_Y: usize = 11;
  pub const CENTER_RE: usize = 12;
  pub const CENTER_IM: usize = 13;
  pub const JULIA_RE: usize = 14;
  pub const JULIA_IM: usize = 15;
  pub const PALETTE_PTR: usize = 16;
  pub const PALETTE_LEN: usize = 17;
  pub const ORBIT_PTR: usize = 18;
  pub const ORBIT_LEN: usize = 19;
  pub const PASS_COUNT: usize = 20;
  /// Triples of `[pass index, step, samples]` follow, one per remaining pass.
  pub const PASSES_START: usize = 21;
}

pub const OUTCOME_COMPLETE: u32 = 0;
pub const OUTCOME_CANCELLED: u32 = 1;
pub const OUTCOME_STOPPED: u32 = 2;

pub const INTERRUPT_NONE: u32 = 0;
pub const INTERRUPT_SPLIT: u32 = 1;
pub const INTERRUPT_CANCEL: u32 = 2;

/// Smallest pixel size f32 deltas can resolve; deeper views stay on the CPU.
pub const MIN_SCALE: f64 = 1e-30;

/// Per-render state shared by every GPU job: the f64 reference orbit, palette, and the pixel-to-plane mapping.
#[derive(Debug)]
pub struct GpuScene {
  fractal: Fractal,
  max_iterations: u32,
  passes: PassMask,
  palette: Vec<u32>,
  orbit: Vec<f32>,
  center_pixel: Point<f64>,
  center: Point<f64>,
  scale_inv: f64,
}

impl GpuScene {
  pub fn new(config: &RenderConfig, space: &CartesianSpace, orbit: &ReferenceOrbit, image_size: Size<u32>) -> Self {
    let center_pixel = Point::new(f64::from(image_size.width) / 2.0, f64::from(image_size.height) / 2.0);
    let center = Point::new(space.center().x.to_f64(), space.center().y.to_f64());
    Self {
      fractal: config.fractal,
      max_iterations: config.max_iterations,
      passes: config.passes,
      palette: config.palette.packed_colors(),
      orbit: orbit.to_f32(),
      center_pixel,
      center,
      scale_inv: space.scale_inv(),
    }
  }
}

#[derive(Debug)]
pub struct GpuJob {
  scene: Arc<GpuScene>,
  image: SafeImageView,
  pass_index: usize,
  start_row: u32,
  control: Arc<TaskControl>,
}

impl GpuJob {
  pub fn new(scene: Arc<GpuScene>, work: &RenderWork, control: Arc<TaskControl>) -> Self {
    let (pass_index, start_row) = work.restart_point();
    Self { scene, image: work.image().clone(), pass_index, start_row, control }
  }

  pub fn interrupt(&self) -> u32 {
    match self.control.check_interrupt() {
      Ok(()) => INTERRUPT_NONE,
      Err(Interrupt::Split) => INTERRUPT_SPLIT,
      Err(Interrupt::Cancel) => INTERRUPT_CANCEL,
    }
  }

  /// Accounts for a finished band of `rows` pixel rows starting at `row` of `pass_index`, and moves the progress cursor.
  pub fn report_band(&self, pass_index: usize, row: u32, rows: u32) {
    let pass = PASSES[pass_index];
    let bounds = self.image.bounds();
    let cells = u64::from(bounds.size.width.div_ceil(pass.step)) * u64::from(rows.div_ceil(pass.step));
    self.control.subtract_samples(cells * pass.samples_per_pixel());
    self.control.set_current_pixel(Point::new(bounds.origin.x + bounds.size.width / 2, bounds.origin.y + row + rows / 2));
  }

  /// Fills `out` with the parameter block laid out by [`param`].
  #[expect(clippy::cast_precision_loss, reason = "addresses and 32-bit counts are exact in f64")]
  pub fn write_params(&self, out: &mut Vec<f64>) {
    let (scene, bounds, image) = (&*self.scene, self.image.bounds(), self.image.image());
    let (fractal, julia) = match scene.fractal {
      Fractal::Mandelbrot => (0.0, Point::new(0.0, 0.0)),
      Fractal::Julia { julia } => (1.0, julia.c),
    };
    out.clear();
    out.resize(param::PASSES_START, 0.0);
    out[param::IMAGE_PTR] = image.as_ptr().addr() as f64;
    out[param::IMAGE_WIDTH] = f64::from(image.size().width);
    out[param::RECT_X] = f64::from(bounds.origin.x);
    out[param::RECT_Y] = f64::from(bounds.origin.y);
    out[param::RECT_WIDTH] = f64::from(bounds.size.width);
    out[param::RECT_HEIGHT] = f64::from(bounds.size.height);
    out[param::START_ROW] = f64::from(self.start_row);
    out[param::MAX_ITERATIONS] = f64::from(scene.max_iterations);
    out[param::FRACTAL] = fractal;
    out[param::SCALE] = scene.scale_inv;
    out[param::CENTER_PIXEL_X] = scene.center_pixel.x;
    out[param::CENTER_PIXEL_Y] = scene.center_pixel.y;
    out[param::CENTER_RE] = scene.center.x;
    out[param::CENTER_IM] = scene.center.y;
    out[param::JULIA_RE] = julia.x;
    out[param::JULIA_IM] = julia.y;
    out[param::PALETTE_PTR] = scene.palette.as_ptr().addr() as f64;
    out[param::PALETTE_LEN] = scene.palette.len() as f64;
    out[param::ORBIT_PTR] = scene.orbit.as_ptr().addr() as f64;
    out[param::ORBIT_LEN] = (scene.orbit.len() / 2) as f64;
    let passes: Vec<_> = scene.passes.iter_from(self.pass_index).collect();
    out[param::PASS_COUNT] = passes.len() as f64;
    for (index, pass) in passes {
      out.extend([index as f64, f64::from(pass.step), f64::from(pass.samples)]);
    }
  }

  fn into_result(self, outcome: u32, pass_index: usize, row: u32) -> RenderResult {
    match outcome {
      OUTCOME_COMPLETE => RenderResult::Complete,
      OUTCOME_CANCELLED => RenderResult::Cancelled,
      OUTCOME_STOPPED => RenderResult::scanline_split(self.image, row, pass_index, self.scene.passes),
      _ => unreachable!("the browser reports only the three outcomes"),
    }
  }
}

/// Hands jobs to the browser and carries its results back into the renderer's message loop.
#[derive(Debug)]
pub struct GpuLink {
  worker_id: usize,
  sender: mpsc::Sender<Message>,
  pending: Mutex<Option<GpuJob>>,
}

impl GpuLink {
  pub const fn new(worker_id: usize, sender: mpsc::Sender<Message>) -> Self {
    Self { worker_id, sender, pending: Mutex::new(None) }
  }

  pub fn submit(&self, job: GpuJob) {
    let previous = self.pending.lock().expect("failed to lock gpu job slot").replace(job);
    assert!(previous.is_none(), "gpu worker received a job while busy");
  }

  pub fn take(&self) -> Option<GpuJob> {
    self.pending.lock().expect("failed to lock gpu job slot").take()
  }

  pub fn finish(&self, job: GpuJob, outcome: u32, pass_index: usize, row: u32) {
    let result = job.into_result(outcome, pass_index, row);
    self
      .sender
      .send(Message::WorkerAvailable { worker_id: self.worker_id, result })
      .expect("failed to send gpu result to the renderer");
  }
}

#[cfg(test)]
mod tests {
  use std::sync::Arc;
  use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
  use std::thread;
  use std::time::{Duration, Instant};

  use super::*;
  use crate::cartesian_space::Rect;
  use crate::palette::Rgb;
  use crate::render::{RenderHandle, RenderStrategy};
  use crate::safe_image::SafeImage;

  const MARKER: Rgb = Rgb::new(1, 2, 3);

  fn scene() -> Arc<GpuScene> {
    let size = Size::new(32, 16);
    let space = CartesianSpace::new(size, Rect::new(Point::new(-2.0, -2.0), Size::new(4.0, 4.0)));
    let config = RenderConfig::new(2);
    let orbit = ReferenceOrbit::shallow(config.fractal, Point::new(0.0, 0.0), config.max_iterations);
    Arc::new(GpuScene::new(&config, &space, &orbit, size))
  }

  fn job(scene: &Arc<GpuScene>, size: Size<u32>) -> GpuJob {
    let image = Arc::new(SafeImage::new(size));
    let work = RenderWork::new(image.as_view(), RenderStrategy::Scanline, PassMask::DEFAULT);
    let control = Arc::new(TaskControl::new(work.count_remaining_samples(PassMask::DEFAULT), true));
    GpuJob::new(Arc::clone(scene), &work, control)
  }

  #[test]
  fn test_params_layout_describes_image_scene_and_remaining_passes() {
    let scene = scene();
    let job = job(&scene, Size::new(32, 16));
    let mut params = Vec::new();
    job.write_params(&mut params);

    assert_eq!(params[param::IMAGE_WIDTH], 32.0);
    assert_eq!((params[param::RECT_X], params[param::RECT_Y]), (0.0, 0.0));
    assert_eq!((params[param::RECT_WIDTH], params[param::RECT_HEIGHT]), (32.0, 16.0));
    assert_eq!((params[param::START_ROW], params[param::FRACTAL]), (0.0, 0.0));
    assert_eq!(params[param::CENTER_PIXEL_X], 16.0);
    assert_eq!(params[param::PALETTE_LEN], 256.0);
    assert!(params[param::ORBIT_LEN] > 1.0);

    let pass_count = params[param::PASS_COUNT];
    assert_eq!(pass_count, 9.0);
    assert_eq!(params.len(), param::PASSES_START + 3 * 9);
    assert_eq!(&params[param::PASSES_START..param::PASSES_START + 3], &[0.0, 64.0, 1.0]);
    assert_eq!(&params[params.len() - 3..], &[8.0, 1.0, 8.0]);
  }

  #[test]
  fn test_report_band_subtracts_exactly_the_samples_of_the_band_cells() {
    let scene = scene();
    let job = job(&scene, Size::new(32, 16));
    let before = job.control.samples_remaining();

    job.report_band(5, 0, 4);
    assert_eq!(before - job.control.samples_remaining(), 32 * 4);
    assert_eq!(job.control.current_pixel(), Some(Point::new(16, 2)));

    job.report_band(3, 8, 8);
    assert_eq!(before - job.control.samples_remaining(), 32 * 4 + 8 * 2);
  }

  #[test]
  fn test_link_hands_one_job_to_the_browser_and_returns_the_result_to_the_renderer() {
    let (sender, receiver) = mpsc::channel();
    let link = GpuLink::new(3, sender);
    assert!(link.take().is_none());

    let scene = scene();
    link.submit(job(&scene, Size::new(32, 16)));
    let taken = link.take().expect("pending job");
    assert!(link.take().is_none());
    assert_eq!(taken.interrupt(), INTERRUPT_NONE);

    link.finish(taken, OUTCOME_COMPLETE, 0, 0);
    let Message::WorkerAvailable { worker_id, result } = receiver.recv().expect("result message") else {
      panic!("expected a worker result")
    };
    assert_eq!(worker_id, 3);
    assert!(matches!(result, RenderResult::Complete));
  }

  #[test]
  fn test_stopped_job_splits_like_a_scanline_task_resuming_at_the_stop_row() {
    let scene = scene();
    let job = job(&scene, Size::new(32, 16));
    let result = job.into_result(OUTCOME_STOPPED, 5, 4);
    let RenderResult::Split { split } = result else { panic!("expected a split") };
    let (pass_index, row) = split.left_work.restart_point();
    assert_eq!((pass_index, row), (5, 4));
    assert!(split.right_work.is_some());
  }

  /// Stands in for the browser: paints each row of a job with `MARKER`, honouring split and cancel requests between rows.
  fn run_fake_gpu(link: &GpuLink, stop: &AtomicBool, jobs: &AtomicUsize) {
    while !stop.load(Ordering::Relaxed) {
      let Some(job) = link.take() else {
        thread::sleep(Duration::from_millis(1));
        continue;
      };
      let _ = jobs.fetch_add(1, Ordering::Relaxed);
      let (bounds, pass_index, start_row) = (job.image.bounds(), job.pass_index, job.start_row);
      let mut outcome = (OUTCOME_COMPLETE, 0, 0);
      for row in start_row..bounds.size.height {
        let interrupt = job.interrupt();
        if interrupt == INTERRUPT_CANCEL {
          outcome = (OUTCOME_CANCELLED, 0, 0);
          break;
        }
        if interrupt == INTERRUPT_SPLIT && row > start_row {
          outcome = (OUTCOME_STOPPED, pass_index, row);
          break;
        }
        job.image.fill_rect(Rect::new(Point::new(0, row), Size::new(bounds.size.width, 1)), MARKER);
        thread::sleep(Duration::from_millis(1));
      }
      link.finish(job, outcome.0, outcome.1, outcome.2);
    }
  }

  /// Polls until a finished frame of `size` satisfies `accept`.
  fn wait_for_frame(handle: &RenderHandle, size: Size<u32>, accept: impl Fn(&[u32]) -> bool) -> Vec<u32> {
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut last_idle = None;
    while Instant::now() < deadline {
      if let Some(snapshot) = handle.snapshot_frame(size, &mut last_idle)
        && snapshot.cursors.is_empty()
        && last_idle.is_some()
      {
        let pixels: Vec<u32> = snapshot.image.pixels().collect();
        if accept(&pixels) {
          return pixels;
        }
      }
      thread::sleep(Duration::from_millis(2));
    }
    panic!("no finished frame satisfied the condition within the timeout");
  }

  #[test]
  fn test_gpu_worker_takes_a_share_steals_splits_and_survives_a_restart() {
    let handle = RenderHandle::new(2, true);
    handle.set_thread_count(1);
    handle.set_render_settings(48, RenderStrategy::Scanline, PassMask::DEFAULT);
    let link = handle.gpu_link().expect("gpu link exists when a gpu is available");
    let (stop, jobs) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicUsize::new(0)));
    let gpu = {
      let (stop, jobs) = (Arc::clone(&stop), Arc::clone(&jobs));
      thread::spawn(move || run_fake_gpu(&link, &stop, &jobs))
    };

    let first = Size::new(24, 16);
    handle.set_size(first);
    let pixels = wait_for_frame(&handle, first, |pixels| pixels.iter().all(|&pixel| pixel != 0));
    assert!(pixels.contains(&MARKER.to_u32()), "the gpu painted part of the frame");

    let second = Size::new(20, 12);
    handle.set_size(second);
    let _ = wait_for_frame(&handle, second, |pixels| pixels.iter().all(|&pixel| pixel != 0));

    handle.set_gpu_enabled(false);
    let _ = wait_for_frame(&handle, second, |pixels| !pixels.contains(&MARKER.to_u32()));
    let jobs_after_disable = jobs.load(Ordering::Relaxed);
    thread::sleep(Duration::from_millis(50));
    assert_eq!(jobs.load(Ordering::Relaxed), jobs_after_disable, "a disabled gpu receives no work");

    stop.store(true, Ordering::Relaxed);
    gpu.join().expect("fake gpu thread");
    assert!(jobs.load(Ordering::Relaxed) >= 2);
  }
}
