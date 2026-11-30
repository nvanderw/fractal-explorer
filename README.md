# Fractal Explorer

A multithreaded Mandelbrot and Julia set explorer with a Rust + Axum rendering server and a zero-dependency TypeScript web UI.

## Overview

`fractal_explorer` renders escape-time fractals across a bounded worker pool and streams progressive RGBA frames over a local
`WebSocket` (`127.0.0.1:3000`) to an `OffscreenCanvas` inside a Web Worker:

- **Configurable 12-pass progressive refinement:** Supports `64x64`, `16x16`, `8x8`, `4x4`, and `2x2` subsampling
  (`1/4096`–`1/4`) plus `1x1` through `64x64` supersampling (`1x`–`4096x`), defaulting to `1/4096`–`64x` with opt-in `256x`,
  `1024x`, and `4096x`.
- **Lock-free parallel rendering & work stealing:** Partitions `SafeImage` (plain `u32` pixels, no atomics) into disjoint
  rectangular views and dynamically splits the active worker with the most remaining samples.
- **GPU-assisted rendering:** In the static build, WebGPU is one more work-stealing worker. An `f64` reference orbit is
  computed in Rust and the GPU iterates `f32` perturbation deltas against it, so deep zooms stay accurate. Toggle it under
  Settings, Render, "Use GPU".
- **Runs as a static site too:** The same Rust renderer compiles to shared-memory `WebAssembly`. The browser only starts the
  worker threads; scheduling and work stealing stay in Rust.
- **Unbounded zoom depth:** The viewport center is arbitrary-precision and the pixel size an extended-range float, so there is
  no zoom limit. Views finer than `f64` resolves render by perturbation against an exact reference orbit; the reference orbit
  costs about 20 ms at `1e-30`, 180 ms at `1e-450`, and seconds past `1e-1000` per restart.
- **Fast interior detection & skipping:** Combines analytical Mandelbrot cardioid/period-2 bulb checks and Brent's cycle
  detection with selectable render strategies (`Flood Fill (Breadth-First)`, `Flood Fill (Depth-First)`,
  `Mariani-Silver (Quadtree)`, and `Scanline`).
- **Responsive browser frontend:** Uses Pointer Events with pointer capture for panning, cursor-centered wheel zooming,
  optional native HiDPI (`devicePixelRatio`) rendering, and live settings for fractal parameters, thread count, iterations, UI
  theme, and cyclic RGB color palettes.

## Prerequisites

- **Rust:** Stable toolchain plus `nightly` `rustfmt` (`rustup toolchain install nightly --component rustfmt`)
- **Node.js (>= 22.18 / 26 LTS) & npm:** For Vite UI bundling and native TypeScript frontend/HTML/CSS/spelling linters
- **Static site only:** Nightly Rust with `rust-src` and the `wasm32-unknown-unknown` target plus `wasm-bindgen-cli`
  (`make install-wasm-toolchain`). On Windows this runs inside WSL2.
- **Python 3.15+:** For process launchers and Python/TOML/Markdown tooling (`.venv` is created automatically by `make`)
- **GNU Make:** Entry point for building, running, formatting, and verification

## Quick Start

```sh
# Build the embedded production binary and open http://127.0.0.1:3000 in your browser
make run-server-release

# Run the debug Rust backend alongside the Vite dev server with HMR (http://127.0.0.1:5173)
make run-server-dev
```

To ship the whole app as a static site (UI and wasm renderer, no server), then serve `target/ui-static` from any static host:

```sh
make install-wasm-toolchain   # once: nightly, rust-src, wasm32 target, wasm-bindgen-cli
make build-static-site        # wasm renderer + glue + Vite bundle in target/ui-static
make run-static-dev           # or: Vite dev server with the required isolation headers
```

Wasm threads need `SharedArrayBuffer`, which requires a cross-origin-isolated page. The static build ships
`coi-service-worker.js`, which adds the headers on first load (it reloads once), so hosts that cannot set
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` still work.

## Controls

- **Pan:** Primary-button drag (or touch drag) on the canvas.
- **Zoom:** Scroll wheel over the canvas (zooms centered on the pointer).
- **Reset View (`↺`, `R`, or `Home`):** Recenter and reset the viewport to its default bounds.
- **Settings (`⚙`):**
  - **General:** Panel theme (opacity, background/text colors) and display (native HiDPI pixel toggle).
  - **Fractal:** Switch between Mandelbrot and Julia (`cx`, `cy`).
  - **Render:** Strategy (`Flood Fill (Breadth-First)`, `Flood Fill (Depth-First)`, `Mariani-Silver (Quadtree)`, or
    `Scanline`), maximum iterations (`1` to `1,000,000`), per-pass sampling toggles (`1/4096` through `4096x`), and active
    worker thread count.
  - **Overlay:** Render, work-stealing split, and section completion indicator toggles.
  - **Colors:** Add, edit, or remove cyclic RGB color stops and per-stop interpolation steps.

## Make Targets

| Target                        | Description                                                                        |
| :---------------------------- | :--------------------------------------------------------------------------------- |
| `make run-server-release`     | Build the UI + release Rust binary with embedded assets and launch in browser      |
| `make run-server-dev`         | Build the debug Rust binary, start Vite with HMR, and launch in browser            |
| `make build-server-release`   | Compile the production UI bundle and release Rust server binary                    |
| `make build-server-dev`       | Compile the debug Rust server binary                                               |
| `make build-static-site`      | Build the wasm renderer and the complete static site into `target/ui-static`       |
| `make build-wasm`             | Build only the wasm renderer and its JS glue (`fractal-explorer-ui/src/generated`) |
| `make run-static-dev`         | Build the wasm renderer and serve the static site with Vite                        |
| `make install-wasm-toolchain` | Install nightly Rust, `rust-src`, the wasm target, and `wasm-bindgen-cli`          |
| `make install`                | Install Node.js (`npm install`) and Python (`.venv`) dev dependencies              |
| `make check`                  | Run all CI sync, spelling, formatting, type, lint, test, and `embed-assets` gates  |
| `make check-embed`            | Build the production UI bundle and verify Rust `embed-assets` lints and unit tests |
| `make fix`                    | Regenerate `ci.yaml` and auto-format/fix code, configs, HTML, CSS, and Markdown    |
| `make clean`                  | Remove Rust, Vite (`target/ui-dist`), and TypeScript build artifacts               |
| `make clean-all`              | Run `make clean` and remove `.venv` and `node_modules`                             |

## Repository Layout

- `fractal_explorer/` — Rust backend. The `fractal_explorer` binary is the `axum` HTTP/WebSocket server; the `fractal_wasm`
  library (`wasm32` only) exports the same renderer to the browser. Both share `CartesianSpace`, `fractals`, `Palette`,
  `SafeImage`, `ThreadWorker`, the progressive `Renderer`, and the wire DTOs.
- `fractal-explorer-ui/` — TypeScript + CSS frontend (`OffscreenCanvas` Web Worker, binary `decodeFrame`, `OverlayRenderer`,
  `Viewport`, `mouse.controller.ts`, `keyboard.controller.ts`, and tabbed settings UI).
- `tools/ci/` — Declarative CI workflow compiler (`.github/ci.toml` -> `.github/workflows/ci.yaml`), PR change detector, and
  terminal gate evaluator.
- `tools/wasm/` — Builds the wasm renderer (nightly `-Zbuild-std`, `wasm-bindgen`, optional `wasm-opt`); uses WSL on Windows.
- `tools/launcher/` — Standard-library Python supervisors for `dev` and `release` server lifecycle management.
- `tools/linters/` — Custom `oxlint` (`project/*`) and `html-validate` (`strict-html/*`) rules and unit tests.
