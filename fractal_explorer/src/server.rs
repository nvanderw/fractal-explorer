mod api;
#[cfg(not(target_arch = "wasm32"))]
mod assets;
mod frame_encoder;
mod session;

#[cfg(test)]
pub use api::RenderStrategyDescriptor;
pub use api::{ClientMessage, ServerMessage};
#[cfg(not(target_arch = "wasm32"))]
pub use assets::static_handler;
#[cfg(not(target_arch = "wasm32"))]
pub use frame_encoder::encode_frame;
#[cfg(target_arch = "wasm32")]
pub use frame_encoder::encode_telemetry;
pub use session::{ClientSize, handle_client_message};
