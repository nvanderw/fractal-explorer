//! A concurrent fractal explorer backend server.
//!
//! This application renders fractals using a custom thread pool and streams the frames to a web client via `WebSockets`. It
//! supports interactive panning and zooming.

mod bigfixed;
mod cartesian_space;
mod float_exp;
mod fractals;
mod palette;
mod render;
mod safe_image;
mod server;
mod thread_worker;

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::IntoResponse;
use axum::routing::get;
use futures::sink::SinkExt;
use futures::stream::{SplitSink, SplitStream, StreamExt};

use self::render::RenderHandle;
use self::server::{ClientMessage, ClientSize, ServerMessage, encode_frame, handle_client_message, static_handler};

const DEFAULT_MAX_THREADS: usize = 8;
const MAX_THREADS_CAP: usize = 128;
const FRAME_INTERVAL: Duration = Duration::from_millis(33);

#[derive(Debug)]
struct AppState {
  renderer: RenderHandle,
  active_client_id: AtomicU64,
}

impl AppState {
  fn next_client_id(&self) -> u64 {
    self.active_client_id.fetch_add(1, Ordering::SeqCst) + 1
  }

  fn is_active_client(&self, client_id: u64) -> bool {
    self.active_client_id.load(Ordering::SeqCst) == client_id
  }

  fn pause_if_active(&self, client_id: u64) {
    if self.is_active_client(client_id) {
      self.renderer.pause();
    }
  }
}

#[tokio::main]
async fn main() {
  let max_threads = thread::available_parallelism().map_or(DEFAULT_MAX_THREADS, |n| n.get().min(MAX_THREADS_CAP));
  let app_state = Arc::new(AppState { renderer: RenderHandle::new(max_threads, false), active_client_id: AtomicU64::new(0) });

  let app = Router::new().route("/ws/stream_fractal", get(ws_handler)).fallback(static_handler).with_state(app_state);

  let addr = "127.0.0.1:3000";
  let listener = tokio::net::TcpListener::bind(addr).await.expect("failed to bind TCP listener");

  println!("Listening on http://{addr}");

  axum::serve(listener, app).await.expect("failed to serve server");
}

async fn ws_handler(ws_upgrade: WebSocketUpgrade, State(app_state): State<Arc<AppState>>) -> impl IntoResponse {
  println!("Connecting to /ws/stream_fractal ...");
  let client_id = app_state.next_client_id();

  ws_upgrade.on_upgrade(move |socket| async move {
    stream_fractal(socket, &app_state, client_id).await;
    println!("Disconnecting from /ws/stream_fractal");
  })
}

async fn stream_fractal(socket: WebSocket, app_state: &AppState, client_id: u64) {
  let (mut sender, receiver) = socket.split();

  let init_message = ServerMessage::from(app_state.renderer.config());
  let init_json = serde_json::to_string(&init_message).expect("failed to serialize server init message");
  if let Err(e) = sender.send(Message::Text(init_json.into())).await {
    eprintln!("Error sending init message: {e}");
  } else {
    let client_size = ClientSize::default();
    tokio::select! {
      () = handle_incoming_messages(receiver, app_state, client_id, &client_size) => {},
      () = send_frames(sender, app_state, client_id, &client_size) => {},
    }
  }

  app_state.pause_if_active(client_id);
}

async fn handle_incoming_messages(
  mut receiver: SplitStream<WebSocket>,
  app_state: &AppState,
  client_id: u64,
  client_size: &ClientSize,
) {
  while let Some(message) = receiver.next().await {
    if !app_state.is_active_client(client_id) {
      break;
    }
    match message {
      Ok(Message::Text(text)) => match serde_json::from_str::<ClientMessage>(&text) {
        Ok(client_message) => handle_client_message(&app_state.renderer, client_size, client_message),
        Err(e) => eprintln!("Error parsing message: {e}"),
      },
      Ok(Message::Close(_)) => break,
      Err(e) => {
        eprintln!("Error receiving message: {e}");
        break;
      }
      _ => {}
    }
  }
}

async fn send_frames(
  mut sender: SplitSink<WebSocket, Message>,
  app_state: &AppState,
  client_id: u64,
  client_size: &ClientSize,
) {
  let mut interval = tokio::time::interval(FRAME_INTERVAL);
  interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
  let mut last_idle_render_id = None;

  loop {
    let _ = interval.tick().await;
    if !app_state.is_active_client(client_id) {
      break;
    }

    let Some(expected_size) = client_size.load() else {
      continue;
    };
    let Some(snapshot) = app_state.renderer.snapshot_frame(expected_size, &mut last_idle_render_id) else {
      continue;
    };

    let frame_data = encode_frame(&snapshot);
    if let Err(e) = sender.send(Message::Binary(frame_data.into())).await {
      eprintln!("Error sending message: {e}");
      break;
    }
  }
}

#[cfg(test)]
mod tests {
  use std::time::Instant;

  use super::*;
  use crate::cartesian_space::Size;
  use crate::render::PassMask;
  use crate::server::RenderStrategyDescriptor;

  #[test]
  fn test_client_message_updates_client_size_and_session_handoff_preserves_new_client() {
    let app_state = AppState { renderer: RenderHandle::new(2, false), active_client_id: AtomicU64::new(2) };
    let client_size = ClientSize::default();
    assert_eq!(client_size.load(), None);

    handle_client_message(&app_state.renderer, &client_size, ClientMessage::Resize { width: 4, height: 4 });
    handle_client_message(&app_state.renderer, &client_size, ClientMessage::ThreadSettings { thread_count: 1 });
    handle_client_message(
      &app_state.renderer,
      &client_size,
      ClientMessage::RenderSettings {
        max_iterations: 64,
        strategy: RenderStrategyDescriptor::FloodFillDepthFirst,
        pass_mask: PassMask::DEFAULT.bits(),
      },
    );
    assert_eq!(client_size.load(), Some(Size::new(4, 4)));

    app_state.pause_if_active(1);

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut last_idle = None;
    let mut completed = false;
    while Instant::now() < deadline {
      if app_state.renderer.snapshot_frame(Size::new(4, 4), &mut last_idle).is_some() && last_idle.is_some() {
        completed = true;
        break;
      }
      thread::sleep(Duration::from_millis(2));
    }
    assert!(completed);
    assert_eq!(app_state.renderer.config().max_iterations, 64);
    assert_eq!(app_state.renderer.config().thread_count(), 1);
  }
}
