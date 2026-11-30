use std::sync::{Arc, Mutex, mpsc};
use std::thread;

use super::config::{RenderConfig, RenderStrategy};
use super::frame::{FrameSnapshot, FrameState};
use super::gpu::GpuLink;
use super::pass::PassMask;
use super::renderer::{Command, Message, Renderer};
use crate::cartesian_space::{Point, Size};
use crate::fractals::Fractal;
use crate::palette::Palette;
use crate::thread_worker::spawn_thread;

#[derive(Debug)]
pub struct RenderHandle {
  frame_state: Arc<Mutex<FrameState>>,
  config: Arc<Mutex<RenderConfig>>,
  sender: mpsc::Sender<Message>,
  #[cfg_attr(not(any(test, target_arch = "wasm32")), expect(dead_code, reason = "only the browser (wasm) consumes GPU jobs"))]
  gpu_link: Option<Arc<GpuLink>>,
  join_handle: Option<thread::JoinHandle<()>>,
}

impl RenderHandle {
  pub fn new(max_threads: usize, gpu_available: bool) -> Self {
    let (sender, receiver) = mpsc::channel();
    let frame_state = Arc::new(Mutex::new(FrameState::new()));
    let render_config = RenderConfig::new(max_threads);
    let render_config = if gpu_available { render_config.with_gpu_available() } else { render_config };
    let workers = Renderer::spawn_workers(render_config.max_threads(), &sender);
    let gpu_link = gpu_available.then(|| Arc::new(GpuLink::new(workers.len(), sender.clone())));
    let config = Arc::new(Mutex::new(render_config));

    let state_clone = Arc::clone(&frame_state);
    let config_clone = Arc::clone(&config);

    let link_clone = gpu_link.clone();
    let join_handle = spawn_thread("Renderer", move || {
      Renderer::new(config_clone, state_clone, workers, link_clone, receiver).run();
    })
    .expect("failed to spawn Renderer thread");

    Self { frame_state, config, sender, gpu_link, join_handle }
  }

  #[cfg_attr(not(any(test, target_arch = "wasm32")), expect(dead_code, reason = "only the browser (wasm) consumes GPU jobs"))]
  /// The channel the browser uses to run GPU jobs; present only when the host reported a GPU.
  pub fn gpu_link(&self) -> Option<Arc<GpuLink>> {
    self.gpu_link.clone()
  }

  pub fn config(&self) -> RenderConfig {
    self.config.lock().expect("failed to lock render config").clone()
  }

  pub fn snapshot_frame(&self, expected_size: Size<u32>, last_idle_render_id: &mut Option<u32>) -> Option<FrameSnapshot> {
    self.frame_state.lock().expect("failed to lock frame state").snapshot(expected_size, last_idle_render_id)
  }

  pub fn pause(&self) {
    self.sender.send(Message::Pause).expect("failed to send pause command");
  }

  pub fn set_size(&self, size: Size<u32>) {
    self.send_render_command(Command::SetSize { size });
  }

  pub fn pan(&self, offset: Point<f64>) {
    self.send_render_command(Command::Pan { offset });
  }

  pub fn zoom(&self, center: Point<f64>, delta: f64) {
    self.send_render_command(Command::Zoom { center, delta });
  }

  pub fn reset_view(&self) {
    self.send_render_command(Command::ResetView);
  }

  pub fn set_fractal_settings(&self, fractal: Fractal) {
    self.update_config(|config| config.fractal = fractal);
  }

  pub fn set_render_settings(&self, max_iterations: u32, strategy: RenderStrategy, passes: PassMask) {
    self.update_config(|config| {
      config.max_iterations = max_iterations;
      config.strategy = strategy;
      config.passes = passes;
    });
  }

  pub fn set_color_settings(&self, palette: Palette) {
    let palette = Arc::new(palette);
    self.update_config(|config| config.palette = palette);
  }

  pub fn set_gpu_enabled(&self, enabled: bool) {
    self.update_config(|config| config.gpu_enabled = enabled);
  }

  pub fn set_thread_count(&self, thread_count: usize) {
    self.update_config(|config| config.set_thread_count(thread_count));
  }

  fn update_config(&self, mutate: impl FnOnce(&mut RenderConfig)) {
    mutate(&mut self.config.lock().expect("failed to lock render config"));
    self.send_render_command(Command::SyncConfig);
  }

  fn send_render_command(&self, command: Command) {
    self.sender.send(Message::Render { command }).expect("failed to send render command");
  }
}

impl Drop for RenderHandle {
  fn drop(&mut self) {
    let _ = self.sender.send(Message::Shutdown);
    if let Some(join_handle) = self.join_handle.take() {
      let _ = join_handle.join();
    }
  }
}

#[cfg(test)]
mod tests {
  use std::time::{Duration, Instant};

  use super::*;

  #[test]
  fn test_render_handle_completes_all_passes_with_work_stealing_and_drops_cleanly() {
    for strategy in [
      RenderStrategy::FloodFillBreadthFirst,
      RenderStrategy::FloodFillDepthFirst,
      RenderStrategy::MarianiSilver,
      RenderStrategy::Scanline,
    ] {
      let handle = RenderHandle::new(4, false);
      handle.set_thread_count(1);
      handle.set_render_settings(64, strategy, PassMask::DEFAULT);
      let target_size = Size::new(6, 4);
      handle.set_size(target_size);
      handle.set_thread_count(3);

      let deadline = Instant::now() + Duration::from_secs(5);
      let mut last_idle = None;
      let mut final_snapshot = None;

      while Instant::now() < deadline {
        if let Some(snapshot) = handle.snapshot_frame(target_size, &mut last_idle)
          && snapshot.cursors.is_empty()
          && last_idle.is_some()
        {
          final_snapshot = Some(snapshot);
          break;
        }
        thread::sleep(Duration::from_millis(2));
      }

      let snapshot = final_snapshot.expect("render completed within timeout");
      assert_eq!(snapshot.image.pixel_count(), 24);
      assert!(snapshot.image.pixels().all(|pixel| pixel != 0));
      assert!(handle.snapshot_frame(target_size, &mut last_idle).is_none());
    }
  }
}
