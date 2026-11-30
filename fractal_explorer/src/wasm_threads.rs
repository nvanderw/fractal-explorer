#![expect(unsafe_code, reason = "a boxed job crosses to the JS-created worker as a raw address")]

use wasm_bindgen::prelude::*;

type Job = Box<dyn FnOnce() + Send + 'static>;

#[wasm_bindgen]
extern "C" {
  fn spawn_worker(name: &str, job: usize, module: JsValue, memory: JsValue);
}

/// Asks JS to start a worker over the shared memory; it calls back into [`worker_entry`] with `job`.
pub fn spawn(name: &str, job: Job) {
  let job = Box::into_raw(Box::new(job));
  spawn_worker(name, job.expose_provenance(), wasm_bindgen::module(), wasm_bindgen::memory());
}

#[wasm_bindgen(js_name = workerEntry)]
pub fn worker_entry(job: usize) {
  // SAFETY: `job` is the address produced by `Box::into_raw` in `spawn`, and each worker is started exactly once.
  let job = unsafe { Box::from_raw(std::ptr::with_exposed_provenance_mut::<Job>(job)) };
  (*job)();
}
