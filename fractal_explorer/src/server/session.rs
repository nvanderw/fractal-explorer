use std::sync::atomic::{AtomicU64, Ordering};

use super::ClientMessage;
use crate::cartesian_space::{Point, Size};
use crate::render::{PassMask, RenderHandle};

#[derive(Debug, Default)]
pub struct ClientSize {
  packed: AtomicU64,
}

impl ClientSize {
  #[expect(clippy::cast_possible_truncation, reason = "low 32 bits store packed height")]
  pub fn load(&self) -> Option<Size<u32>> {
    let raw = self.packed.load(Ordering::Acquire);
    if raw == 0 {
      return None;
    }
    Some(Size::new((raw >> 32) as u32, raw as u32))
  }

  pub fn store(&self, size: Size<u32>) {
    assert!(size.width > 0 && size.height > 0, "client resize dimensions must be non-zero");
    let raw = (u64::from(size.width) << 32) | u64::from(size.height);
    self.packed.store(raw, Ordering::Release);
  }
}

pub fn handle_client_message(renderer: &RenderHandle, client_size: &ClientSize, client_message: ClientMessage) {
  match client_message {
    ClientMessage::Resize { width, height } => {
      let size = Size { width, height };
      client_size.store(size);
      renderer.set_size(size);
    }
    ClientMessage::Pan { dx, dy } => renderer.pan(Point { x: dx, y: dy }),
    ClientMessage::Zoom { x, y, delta } => renderer.zoom(Point { x, y }, delta),
    ClientMessage::ResetView => renderer.reset_view(),
    ClientMessage::FractalSettings { fractal } => renderer.set_fractal_settings(fractal.into()),
    ClientMessage::RenderSettings { max_iterations, strategy, pass_mask } => {
      renderer.set_render_settings(max_iterations, strategy.into(), PassMask::new(pass_mask));
    }
    ClientMessage::ColorSettings { palette } => renderer.set_color_settings(palette.into()),
    ClientMessage::ThreadSettings { thread_count } => renderer.set_thread_count(thread_count),
    ClientMessage::GpuSettings { enabled } => renderer.set_gpu_enabled(enabled),
  }
}
