//! `WebAssembly` build of the renderer: the browser spawns the threads, and Rust owns all scheduling and work stealing.
#![cfg(target_arch = "wasm32")]

mod cartesian_space;
mod fractals;
mod palette;
mod render;
mod safe_image;
mod server;
mod thread_worker;
mod wasm_api;
mod wasm_threads;
