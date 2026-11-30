use std::sync::Arc;

use wasm_bindgen::prelude::*;

use crate::render::RenderHandle;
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
}

#[wasm_bindgen]
impl Backend {
  #[wasm_bindgen(constructor)]
  pub fn new(max_threads: usize) -> Self {
    Self {
      renderer: RenderHandle::new(max_threads),
      client_size: ClientSize::default(),
      last_idle_render_id: None,
      telemetry: Vec::new(),
      image: None,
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
}
