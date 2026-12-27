# Fractal Explorer

A multithreaded Mandelbrot and Julia set explorer with a Rust + Axum rendering server and a
zero-dependency TypeScript web UI.

## Overview

`fractal_explorer` renders escape-time fractals across a bounded worker pool and streams progressive
RGBA frames over a local `WebSocket` (`127.0.0.1:3000`, falling back to a free loopback port when
occupied) to an `OffscreenCanvas` inside a Web Worker:

- **Configurable 12-pass progressive refinement:** Supports `64x64`, `16x16`, `8x8`, `4x4`, and
  `2x2` subsampling (`1/4096`–`1/4`) plus `1x1` through `64x64` supersampling (`1x`–`4096x`),
  defaulting to `1/4096`–`64x` with opt-in `256x`, `1024x`, and `4096x`.
- **Lock-free parallel rendering & work stealing:** Partitions `SafeImage` (`Box<[AtomicU32]>`) into
  disjoint rectangular views and dynamically splits the active worker with the most remaining
  samples.
- **Fast interior detection & skipping:** Combines analytical Mandelbrot cardioid/period-2 bulb
  checks and Brent's cycle detection with selectable render strategies
  (`Flood Fill (Breadth-First)`, `Flood Fill (Depth-First)`, `Mariani-Silver (Quadtree)`, and
  `Scanline`).
- **Responsive browser frontend:** Uses Pointer Events with pointer capture for panning, `Ctrl+Drag`
  center-anchored rotation, two-finger pinch pan/zoom/rotation, `Shift+Drag` marquee zoom,
  double-click / touch double-tap (`2x` in) and `Alt+dblclick` / two-finger single-tap (`0.5x` out)
  zoom, cursor-centered scroll-wheel and touchpad-pinch zooming, keyboard navigation (`Arrows`,
  `+`/`-`, `[`/`]`, `R`/`Home`, `?` shortcuts modal), optional native HiDPI (`devicePixelRatio`)
  rendering, and live settings for fractal selection (with per-fractal canonical default views, an
  inline live Mandelbrot $c$-map, and decimal Julia inputs), thread count, iterations, UI theme, and
  cyclic RGB color palettes.

## Prerequisites

- **Polyglot toolchain via [`mise`](https://mise.jdx.dev/) (recommended):** `mise trust` and
  `mise install --locked` install the exact `X.Y.Z`-pinned `node`, `python` (`3.15+`), `uv`, `just`
  (`>= 1.57.0`), `cargo-deny`, and `cargo-nextest` versions declared in [`mise.toml`](mise.toml) and
  [`mise.lock`](mise.lock) across Linux (`x64`/`arm64`), macOS (`arm64`), and Windows (`x64`),
  followed by `just install` to sync locked npm, `.venv` (`uv.lock`), `cargo-deny`, and Cargo
  crates:
  - **Windows `PATH` note (`winget install jdx.mise`):** Prepend `%LOCALAPPDATA%\mise\shims` (and
    the WinGet `mise` binary folder) **above** `%LOCALAPPDATA%\Microsoft\WindowsApps` in your
    Windows User `PATH` so non-interactive IDE tasks, `PreToolUse` hooks, and agent shells resolve
    `mise`-managed tools directly alongside interactive PowerShell `mise activate pwsh`.
- **Rust (`rustup`):** Exact-pinned stable Rust (`clippy` + `wasm32-unknown-unknown`, auto-selected
  from [`rust-toolchain.toml`](rust-toolchain.toml)) plus the pinned nightly `rustfmt` toolchain
  declared in [`.github/ci.toml`](.github/ci.toml) (`RUST_NIGHTLY_TOOLCHAIN`; install with
  `--component rustfmt`, and add `--component miri,rust-src --target wasm32-unknown-unknown` for
  `just check-deep`).
- **Git blame setup (optional):** Run `git config blame.ignoreRevsFile .git-blame-ignore-revs` so
  local `git blame` and editor blame annotations skip repository-wide formatting sweeps (matching
  GitHub's web UI).

## Quick Start

```sh
# Build the standalone embedded binary and launch it directly in your default browser
just run

# Run the debug Rust backend alongside the Vite dev server with HMR (http://127.0.0.1:5173)
just run-dev

# Build and preview the static WebAssembly browser PWA (http://127.0.0.1:4173)
just page

# Run the debug WebAssembly browser PWA with Vite HMR (http://127.0.0.1:5174)
just page-dev

# Forward CLI flags to launch recipes (for example --port 8080 or --no-open)
just run --port 8080
just run-dev --no-open
just page --no-open
```

## Standalone Binary & CLI Options

Prebuilt releases (and binaries built via `just build-server-release`) embed the production UI and
run without Node.js or Python:

```sh
# Launch on 127.0.0.1:3000 (or an automatic free loopback port), open the default browser, reuse an
# already-running instance via single-instance handoff, and exit >= 20 s after the last tab closes
./fractal_explorer

# Bind strictly to a specific loopback port (skips single-instance handoff)
./fractal_explorer --port 8080

# Stay running without opening a browser or exiting on idle (useful for headless or supervised runs)
./fractal_explorer --no-open

# Print stamped release version or CLI usage
./fractal_explorer --version
./fractal_explorer --help
```

### Desktop OS Security Prompts

Prebuilt release binaries are currently unsigned, so your operating system may prompt on first
launch:

- **macOS 15+ (Sequoia and later):** After attempting to open `fractal_explorer` the first time,
  open **System Settings -> Privacy & Security** and click **Open Anyway**, or remove the download
  quarantine attribute in Terminal:

  ```sh
  xattr -dr com.apple.quarantine /path/to/fractal_explorer
  ```

- **Windows (Microsoft Defender SmartScreen):** When SmartScreen displays _"Windows protected your
  PC"_, click **More info** and then **Run anyway**.

## Controls

- **Pan:** Primary-button drag, one-finger touch drag, or `Arrow` keys.
- **Zoom:** Scroll wheel or touchpad pinch over the canvas (cursor-centered), double-click / touch
  double-tap (`2x` in) or `Alt+dblclick` / two-finger single-tap (`0.5x` out), `Shift+Drag` marquee
  zoom (`Escape` to cancel), `+`/`-` keys, or two-finger pinch on touchscreens.
- **Rotate:** `Ctrl+Drag` around the canvas center, two-finger twist on touchscreens (simultaneous
  pan, zoom, and rotation), or `[`/`]` keys.
- **Reset View (`↺`, `R`, or `Home`):** Recenter and reset zoom and rotation to the active fractal's
  canonical default view.
- **Shortcuts (`?`):** Toggle the keyboard and gesture shortcuts cheat-sheet modal (`Escape` cancels
  an active marquee or closes an open dialog/panel).
- **Settings (`⚙`):**
  - **General:** Panel theme (opacity, background/text colors) and display (native HiDPI pixel
    toggle).
  - **Fractal:** Switch between Mandelbrot and Julia (automatically resetting to the new fractal's
    default view); when Julia is active, drag or use `Arrow` / `Shift+Arrow` keys on the inline live
    Mandelbrot $c$-map or type decimal `cx`/`cy` coordinates while preserving the current camera
    pose.
  - **Render:** Strategy (`Flood Fill (Breadth-First)`, `Flood Fill (Depth-First)`,
    `Mariani-Silver (Quadtree)`, or `Scanline`), maximum iterations (`1` to `1,000,000`), per-pass
    sampling toggles (`1/4096` through `4096x`), and active worker thread count.
  - **Overlay:** Color Mode (`Monochrome`, `By Thread`, `By Pass`), High Contrast (adds a strictly
    inward `1 CSS px` dark inner border on boxes and dark backdrops behind trails and cursor rings),
    render cursor, active worker regions, cursor trails, work-stealing splits, and section
    completion toggles (all off by default, rendered as crisp `1 CSS px` overlays), and Fade
    Duration (`0–4000 ms`).
  - **Colors:** Add, edit, or remove cyclic RGB color stops and per-stop interpolation steps.

### Optional live sound

In **Settings → General**, turn on **Ambient pads** and adjust **Volume**. Zoom in and out to blend
the upper voices over a sustained fifth. Movement and rendering keep the pads sounding. A soft FM
bell marks a completed sampling pass at full resolution or finer, or the final pass of a coarse
render. Five pitches share the room, with at most one strike per second. When the image settles, the
voices fade and the stereo Church reverb rings out. Switching tabs suspends the synth. Sound starts
off on each page load.

Both UI builds look for Bandtable `web-v0.1.0` in the sibling `../bandtable/web/dist` directory.
Alternatively, set `BANDTABLE_DIST` to the release's `dist` directory before building. Vite checks
the two asset hashes and bundles `bandtable.wasm` and `worklet.js` locally. The resulting demo
includes the private synth. Set `BANDTABLE_DIST` to an empty string to omit it. Builds without the
sibling directory or an explicit path omit sound automatically. Use localhost or HTTPS for
AudioWorklet playback.

## Just Recipes

| Recipe                                 | Description                                                                                                                                                        |
| :------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `just run` / `just run-server-release` | Build the UI + release Rust binary with embedded assets and launch (`*args` forwarded to `fractal_explorer`)                                                       |
| `just run-dev` / `just run-server-dev` | Build the debug Rust binary, start Vite with HMR, and launch (`*args` forwarded, including `--no-open`)                                                            |
| `just page` / `just run-page-release`  | Build release Wasm + GitHub Pages bundle and preview locally (`*args` forwarded, including `--no-open` and `--no-coi`)                                             |
| `just page-dev` / `just run-page-dev`  | Build debug Wasm binaries and start the browser PWA Vite HMR dev server (`*args` forwarded)                                                                        |
| `just build-server-release`            | Compile the production UI bundle and release Rust server binary                                                                                                    |
| `just build-server-dev`                | Compile the debug Rust server binary                                                                                                                               |
| `just build-page-release`              | Compile release dual-mode Wasm binaries and build the production GitHub Pages bundle (`target/web-dist`)                                                           |
| `just build-page-dev`                  | Compile debug dual-mode Wasm binaries staged into `target/wasm-stage` for Vite HMR                                                                                 |
| `just install`                         | Install locked Node.js, Python (`.venv` via `uv sync --locked`), `cargo-deny` DB, and Cargo crate deps                                                             |
| `just check`                           | Run incremental content-addressed DAG checks across CI sync, spelling, format, `S0`, types, lints, `cargo-deny`, tests, and embed (`--all`, `--explain`, `-j N`)   |
| `just check-tarski`                    | Compile, `clippy`-lint, `rustdoc`-check, nextest + `--doc` test, and build the isolated Stratum `S0` `tarski` verifier                                             |
| `just check-architecture`              | Run `tarski` repository topology, file/directory budgets, `*_api.ts` contract parity, and `proof-ref:` verification                                                |
| `just check-thresholds`                | Reject lint-ceiling relaxations or reintroduced rule waivers on changes touching Stratum `S1`                                                                      |
| `just metrics`                         | Report non-blocking Git co-change, stem-count, `> 500`-line `S1` radar, surface, waiver, and bundle telemetry                                                      |
| `just check-deep`                      | Run incremental parallel Tier-2 Miri checks, release numerical oracles, and `release-symbols` FMA audits (`--all`, `--explain`, `-j N`)                            |
| `just check-mutants`                   | Run Tier-3 diff-scoped `cargo-mutants` audit against `origin/main` across all changed Rust workspaces (`Cargo.toml` and `tools/tarski/Cargo.toml`)                 |
| `just check-mutants-tarski`            | Run Tier-3 diff-scoped `cargo-mutants` audit against `origin/main` scoped to `tools/tarski/Cargo.toml`                                                             |
| `just check-embed`                     | Build the production UI bundle, run the bundle smoke test, and verify Rust `embed-assets`                                                                          |
| `just package-vsix`                    | Compile the zero-dependency VS Code LSP client and assemble `target/vscode-tarski/vscode-tarski-<version>.vsix`                                                    |
| `just install-vsix`                    | Compile, verify, and install `vscode-tarski-<version>.vsix` into the local VS Code-compatible editor (`*args` forwarded)                                           |
| `just fix`                             | Incrementally regenerate `*_api.ts` contracts and `ci.yaml`, and auto-fix/format `S0` rules, code, configs, HTML, CSS, and Markdown (`--all`, `--explain`, `-j N`) |
| `just clean`                           | Remove Rust, Vite (`target/ui-dist`), and TypeScript build artifacts                                                                                               |
| `just clean-all`                       | Run `just clean` and remove `.cache`, `.venv`, and `node_modules` via `.venv`-safe `tools/tasks/clean.py`                                                          |

## Repository Layout

- `crates/` — Five-crate Rust workspace:
  - `fractal_core/` — Zero-dependency core primitives (`CartesianSpace`, `Palette`, `SafeImage` with
    atomic `64x64` dirty-tile bitmasks and `DirtyTileBatch`, and `TaskControl`).
  - `fractal_engine/` — Pure escape-time kernels (`fractals`: `Mandelbrot`, `Julia`, unified
    scalar/scalar-FMA + runtime-dispatched AVX2+FMA / NEON / `wasm32` `simd128` SIMD) and
    runtime-agnostic progressive rendering (`render`: `RenderCoordinator` work-stealing & command
    coalescing, `PackedCellGrid`, `RenderTask`, `YieldBudget`).
  - `fractal_state/` — `serde` + `serde_json` wire DTOs (`wire`: `SequencedClientCommand`,
    `ClientCommand`, `ServerMessage`), fallible input validation, `64x64` dirty-tile + binary
    `FrameAck` `frame_codec`, standalone release benchmark `examples/bench_render.rs`, and static
    Mandelbrot map PNG generator `examples/generate_mandelbrot_map/`.
  - `fractal_server/` — Native `fractal_explorer` binary (`axum` HTTP/WebSocket server, localhost
    auth/CSP, `ThreadWorker` pool, `RenderHandle`, `rAF` `FrameAck` back-pressure, and embedded
    production UI).
  - `fractal_wasm/` — Zero-dependency WebAssembly compute host (`cdylib` + `rlib`, `pub mod abi`,
    dynamic `1/32` linear-memory pixel governor, lock-free SPSC command ring, `1x` `4 B/px`
    shared-memory `SafeImage` dirty-tile descriptor slot, futex-parked Compute Worker pool, and
    single-threaded `YieldBudget` cooperative fallback).
- `docs/` — Plain-English polyglot style guides (`docs/style/01_architecture_and_strata.md` through
  `05_python_and_tooling.md`) and deductive IEEE-754, escape-time kernel, and lock-free concurrency
  proofs (`docs/proofs/math_01_ieee754_and_kernels.md`,
  `docs/proofs/concurrency_01_atomics_and_tiles.md`).
- `fractal-explorer-ui/` — Composite TypeScript + CSS frontend (`core_protocol` state store &
  `ExplorerCommands`, `core_dom` modular `styles/`, `hud/` surface coordinator & `?` shortcuts
  modal, `input/`, `safe_url.ts`, and `settings/` with inline `julia_map/`, `core_worker`
  `FramePresenter` / `OverlayRenderer`, WebSocket host `src/server/`, and GitHub Pages WebAssembly
  PWA `src/web/` with `./sw.js` cross-origin isolation bootstrap and 3-role / single cooperative
  worker runtime).
- `project.toml` & `tarski.toml` — Declarative project manifest (`[topology]`, single-authority
  `[[targets]]` Target-DAG, `[[contracts]]`, `[launcher]`, `[release]`, `[review]`, `[wasm]`) paired
  with `100%`-portable Stratum `S0` framework lint policy and `S1` complexity thresholds.
- `tools/ci/` — Declarative Target-DAG CI compiler (`project.toml` + `.github/ci.toml` +
  `.github/ci-workflows.toml` -> static per-OS `.github/workflows/ci.yaml` and
  `.github/workflows/cache-warm.yaml` with `setup-tarski` / `TARSKI_BIN` binary handoff), PR
  reverse-dependency change detector, terminal gate evaluator, `CWD`-safe Git subprocess boundary
  (`git_cli.py`), declarative JSON/TOML boundary decoders (`decoders.py`), multi-OS release
  planner/packager (`release/`), and co-located `pytest`/`Hypothesis` `*_test.py` suites.
- `tools/tasks/` — Cross-OS workspace task runners: content-addressed incremental Target-DAG runner
  for `just check` and `just fix` (`check/`), dual-target WebAssembly builder (`build_wasm.py`),
  `.venv`-safe cleanup helper (`clean.py`), diff-scoped `cargo-mutants` runner (`mutants.py`), and
  deterministic Python `zipfile` `.vsix` packager (`package_vsix.py`) with co-located `*_test.py`
  suites.
- `tools/dictionaries/` — Global domain spelling dictionaries (`fractals-and-math.txt`,
  `systems-and-languages.txt`, `tooling-and-ci.txt`) verified by `tarski` and `.cspell.json`.
- `tools/launcher/` — Standard-library Python supervisor for local server and page lifecycle
  management (`dev.py` for `fractal_explorer` + Vite, `page.py` for browser PWA preview/HMR,
  supporting `--no-open` / `--help`).
- `tools/tarski/` — Isolated Stratum `S0` Rust static verifier, auto-fixer (`tarski fix`), and
  JSON-RPC 2.0 Language Server (`tarski lsp`) (`project.toml` + `tarski.toml`) enforcing strata
  isolation, acyclic Rust `mod` graphs, `<= 800`-line / `<= 46,080`-byte `file-budget`,
  `config-sorted`, `doc-command-parity`, deterministic Stepdown outlines, native CSS / strict-HTML /
  `oxc_ast` TypeScript / `ruff_python_parser` Python 3.15 AST hygiene,
  signature/assertion/comment/test/suppression hygiene, bidirectional `<id>#<slug>`
  `proof-symbol-parity` + clickable `DocumentLink`s, PR anti-ratchet thresholds, symbol tables, DTO
  contracts, `review-loop` Rust/TS/Python AST digests, and evolutionary repository metrics.
- `tools/vscode-tarski/` — Zero-dependency TypeScript VS Code extension launching an isolated shadow
  copy of the prebuilt `tarski lsp` binary for live diagnostics, Quick Fixes, `source.fixAll.tarski`
  on save, and clickable `proof-ref:` theorem links.
- [`docs/plans/roadmap.md`](docs/plans/roadmap.md) — Sequenced 10-phase engineering and product
  roadmap across workspace crates, `wasm32` GitHub Pages, dirty-tile + frame-ack streaming,
  `Oklab`/3D shading, BLA deep-zoom perturbation, Forward-Mode AD formula compilation, and
  co-located WebGPU acceleration.
- [`docs/plans/backlog.md`](docs/plans/backlog.md) — Unscheduled feature ideas, UX explorations, and
  agentic workflow concepts parked outside the active milestone sequence.
