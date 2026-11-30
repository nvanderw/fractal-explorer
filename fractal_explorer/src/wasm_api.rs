use std::sync::Arc;

use wasm_bindgen::prelude::*;

use crate::render::{GpuJob, GpuLink, RenderHandle};
use crate::safe_image::SafeImage;
use crate::server::{ClientMessage, ClientSize, ServerMessage, encode_telemetry, handle_client_message};

/// The whole backend as seen from the browser: JSON commands in, shared-memory frames out.
#[wasm_bindgen]
pub struct Backend {
  renderer: RenderHandle,
  client_size: ClientSize,
  last_idle_render_id: Option<u32>,
  telemetry: Vec<u32>,
  image: Option<Arc<SafeImage>>,
  gpu_link: Option<Arc<GpuLink>>,
  gpu_job: Option<GpuJob>,
  gpu_params: Vec<f64>,
}

#[wasm_bindgen]
impl Backend {
  #[wasm_bindgen(constructor)]
  pub fn new(max_threads: usize, gpu_available: bool) -> Self {
    let renderer = RenderHandle::new(max_threads, gpu_available);
    Self {
      gpu_link: renderer.gpu_link(),
      renderer,
      client_size: ClientSize::default(),
      last_idle_render_id: None,
      telemetry: Vec::new(),
      image: None,
      gpu_job: None,
      gpu_params: Vec::new(),
    }
  }

  #[wasm_bindgen(js_name = initJson)]
  pub fn init_json(&self) -> String {
    serde_json::to_string(&ServerMessage::from(self.renderer.config())).expect("server init serializes")
  }

  pub fn send(&self, message_json: &str) {
    let message = serde_json::from_str::<ClientMessage>(message_json).expect("ui sends valid client messages");
    handle_client_message(&self.renderer, &self.client_size, message);
  }

  /// Stops rendering; the next command restarts it (the page is hidden or closing).
  pub fn pause(&self) {
    self.renderer.pause();
  }

  /// Returns whether a new frame is available; read it through the pointer getters before the next poll.
  #[wasm_bindgen(js_name = pollFrame)]
  pub fn poll_frame(&mut self) -> bool {
    let Some(expected_size) = self.client_size.load() else {
      return false;
    };
    let Some(snapshot) = self.renderer.snapshot_frame(expected_size, &mut self.last_idle_render_id) else {
      return false;
    };
    encode_telemetry(&snapshot, &mut self.telemetry);
    self.image = Some(snapshot.image);
    true
  }

  #[wasm_bindgen(js_name = telemetryPtr)]
  pub fn telemetry_ptr(&self) -> usize {
    self.telemetry.as_ptr().addr()
  }

  #[wasm_bindgen(js_name = telemetryLen)]
  #[expect(clippy::missing_const_for_fn, reason = "wasm_bindgen exports cannot be const")]
  pub fn telemetry_len(&self) -> usize {
    self.telemetry.len()
  }

  #[wasm_bindgen(js_name = pixelsPtr)]
  pub fn pixels_ptr(&self) -> usize {
    self.image.as_ref().expect("a frame was polled").as_ptr().addr()
  }

  /// Claims the pending GPU job, if any, and lays out its parameters at [`Self::gpu_params_ptr`].
  #[wasm_bindgen(js_name = gpuTakeJob)]
  pub fn gpu_take_job(&mut self) -> bool {
    let Some(job) = self.gpu_link.as_ref().and_then(|link| link.take()) else {
      return false;
    };
    job.write_params(&mut self.gpu_params);
    self.gpu_job = Some(job);
    true
  }

  #[wasm_bindgen(js_name = gpuParamsPtr)]
  pub fn gpu_params_ptr(&self) -> usize {
    self.gpu_params.as_ptr().addr()
  }

  #[wasm_bindgen(js_name = gpuParamsLen)]
  #[expect(clippy::missing_const_for_fn, reason = "wasm_bindgen exports cannot be const")]
  pub fn gpu_params_len(&self) -> usize {
    self.gpu_params.len()
  }

  /// `0` keep going, `1` stop at the next band so the job can be split, `2` abandon the job.
  #[wasm_bindgen(js_name = gpuInterrupt)]
  pub fn gpu_interrupt(&self) -> u32 {
    self.running_gpu_job().interrupt()
  }

  #[wasm_bindgen(js_name = gpuReport)]
  pub fn gpu_report(&self, pass_index: usize, row: u32, rows: u32) {
    self.running_gpu_job().report_band(pass_index, row, rows);
  }

  /// Ends the running job: `outcome` is complete, cancelled, or stopped before `row` of `pass_index`.
  #[wasm_bindgen(js_name = gpuFinish)]
  pub fn gpu_finish(&mut self, outcome: u32, pass_index: usize, row: u32) {
    let job = self.gpu_job.take().expect("a gpu job is running");
    self.gpu_link.as_ref().expect("gpu jobs only exist when a gpu is available").finish(job, outcome, pass_index, row);
  }
}

impl Backend {
  const fn running_gpu_job(&self) -> &GpuJob {
    self.gpu_job.as_ref().expect("a gpu job is running")
  }
}
