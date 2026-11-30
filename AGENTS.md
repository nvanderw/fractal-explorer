# AGENTS.md

## Engineering Philosophy & Non-Negotiable Principles

Act as a **Systems-Minded Numerical Graphics Engineer**. Every architectural, algorithmic, and stylistic choice is governed by
four non-negotiable engineering laws:

### 1. Performance & Mechanical Sympathy Are Paramount

- **Separate control plane from hot paths:** Escape-time loops, supersampling, pixel writes, frame encoding/decoding, and
  worker scheduling are hot paths. Perform allocations (`Vec`, `Arc`, `HashMap`, `String`), mutex locks, divisions (`1.0 / x`),
  JSON parsing, and formula parsing/differentiation/bytecode compilation once per command, pass, or row—**never** per pixel or
  sample.
- **Keep inner loops scalar, branch-light, and division-free:** Hold iteration state in registers (`x`, `y`, `x_sq`, `y_sq`);
  reuse `x_sq` and `y_sq` across bailout (`x_sq + y_sq < 4.0`) and updates (`x_sq - y_sq + c.x`); compute `2xy` as `xy + xy`;
  hoist row-invariant `cy`; pre-compute `scale_inv` for `f64::mul_add`; average power-of-two supersample sums via bit-shifts
  (`r_sum >> sample_shift`); and color iterations via `O(1)` slice indexing into `Arc<Palette>`.
- **Preserve lock-free concurrency and work stealing:** Partition pixel buffers spatially via disjoint `SafeImageView` regions,
  encapsulate `TaskControl` atomics (`Ordering::Relaxed`), keep `ThreadWorker` channels bounded to capacity `1`, steal work by
  splitting the active worker (`can_split_above`) with the largest `samples_remaining`, and coalesce burst commands while
  draining cancelled workers.
- **Maintain zero-overhead client delivery:** Pack pixels as `u32::from_le_bytes([r, g, b, 255])` matching `ImageData`
  `Uint32Array` byte order, reuse `EMPTY_WORDS` when cursor/split counts are zero, render on `OffscreenCanvas` inside
  `src/worker/client.worker.ts` with `requestAnimationFrame` coalescing, and preserve Terser `_*` mangling and `pure_funcs`
  stripping.
- **Numerical & compiler/VM roadmap contracts:**
  - Keep VM bailout checks NaN-safe (`!(norm_sq < bailout_sq)`) and use strict IEEE-754 `*` and `+` by default (`0-ULP` parity
    with `eval_ast` and native kernels), gating `mul_add` FMA behind explicit `OptFlags { fuse_fma: bool }`.
  - Enable `FloodFill`/`MarianiSilver` interior skipping **if and only if** post-differentiation AST analysis proves a
    bivariate polynomial in `(z, c)` with `deg_z >= 2` and infinity bailout; fall back to `Scanline` for meromorphic,
    non-analytic, or transcendental formulas.
  - Use single-reference dynamic perturbation rebasing (`|z| < |delta|` rebase to `Z_0`) when AST analysis proves a unique
    critical point, reserving multi-reference passes for multi-critical ASTs.
- **Pixel memory is deliberately unsafe (`safe_image.rs`, ironic name kept):** `SafeImage` is plain `u32` memory with no
  atomics (wasm atomics are seq-cst: ~17x slower stores). Workers write disjoint `SafeImageView` regions; readers tolerate
  stale pixels. `unsafe` is allowed only in `safe_image.rs` and `wasm_threads.rs`, each via `#[expect(unsafe_code, reason)]`
  with a `// SAFETY:` comment per block (`undocumented_unsafe_blocks`)—never crate-wide, never `#[allow]`.

### 2. Relentless Simplification, SLAP, & Zero Dependency Bloat

- **Zero new dependencies by default:** Do **not** add Cargo crates, npm packages, or Python libraries unless explicitly asked.
  The UI has **zero** runtime dependencies, Python uses only the standard library, and Rust uses explicit `tokio`/`axum`
  features (`clippy::cargo` denies duplicate crate versions unless allowlisted in `.clippy.toml`).
- **Solve concrete problems, never hypothetical ones:** Avoid speculative traits, registries, event buses, or framework
  abstractions. Flatten control flow with early-return/`continue`/`break`/`let ... else` guards for preconditions and no-ops
  (keeping `if ... else` for post-branch invariants, value expressions, and symmetric splits), place state mutations as methods
  on the owning struct, shrink state surfaces, and delete dead code outright.
- **Two-tier Composed Method (SLAP) vs. flat scalar kernels:** Decompose control-plane orchestrators, constructors, and
  DOM/wire handlers to a single level of abstraction within `.clippy.toml` (`<= 80` lines, cognitive complexity `<= 15`, `<= 5`
  args, type complexity `<= 150`), `.oxlintrc.json` (`<= 65` lines, modified complexity `<= 10`, depth `<= 3`, `<= 5` params),
  and `.ruff.toml` (`<= 45` statements, complexity `<= 10`, `<= 5` args/returns). **Never** split inner per-pixel, supersample,
  perturbation, or VM loops into non-inlined helpers that spill FP registers or slow debug builds.
- **Module granularity & fan-out:** Target `4..9` cohesive files per directory at depth `<= 3` (never create UI `index.ts`
  barrels), and split files `> 350–500` LoC only along cohesive boundaries that widen **zero** private fields.

### 3. Strict Unidirectional Layering

- **Rust wire/HTTP boundary vs. domain core:** Quarantine `axum`, `serde`, wire tags, asset serving, and binary frame packing
  in `server/` (`api.rs`, `assets.rs`, `frame_encoder.rs`) and `main.rs`, converting DTOs via `From`. Domain (`fractals`,
  `render`) and foundational (`cartesian_space`, `palette`, `safe_image`, `thread_worker`) modules **never** depend upward or
  import `server`, `axum`, or `serde`.
- **GPU worker (WebGPU, wasm only):** the GPU is worker slot `workers.len()` in `Renderer`; Rust owns splits, stealing, and
  cancel (`render/gpu.rs`, `GpuLink`), while `gpu.runner.ts` only dispatches row bands of `perturbation.wgsl`. The GPU path is
  f32 deltas against an f64 reference orbit, so it is visually close, never 0-ULP: tests assert tolerance, not equality.
- **Unbounded zoom:** `CartesianSpace` holds a `BigFixed` center and a `FloatExp` scale, so depth has no cap (no zoom-in floor,
  no `f64` precision guard). Views under `1e-12` per pixel (`is_deep`) iterate deltas against one `BigFixed` reference orbit
  (`deep_escape_time`, CPU) and the GPU does the same down to `1e-30`. Deep kernels have no cycle or interior skipping.
- **Static site (wasm threads):** `src/lib.rs` (wasm32-only `cdylib`) re-declares the shared domain and `server/` wire modules;
  only `wasm_api.rs` (wasm-bindgen exports) and `wasm_threads.rs` (JS thread hook) are wasm-specific. Rust owns scheduling and
  work stealing; JS only starts workers (`thread.worker.ts`). `thread_worker::spawn_thread` is the sole thread seam.
  Native-only deps stay under `cfg(not(target_arch = "wasm32"))`. UI backends (`websocket`/`wasm.backend.ts`) share
  `backend.ts`.
- **UI & Web Worker separation:**
  - `index.html` defines only static shell landmarks; `style.css` owns layout, `:focus-visible`, and `:root` `--color-*` vars.
  - `settings/ui.utils.ts` owns **all** `document.createElement` calls (`eslint/no-restricted-properties`); raw HTML sinks
    (`innerHTML`, `outerHTML`, `insertAdjacentHTML`) are banned.
  - `src/worker/` (`client.worker.ts`, `frame.decoder.ts`, `overlay.renderer.ts`) owns the `WebSocket`, frame decoding, and
    `OffscreenCanvas` rendering (`document` and `window` globals banned).
  - `src/api.ts` and `src/*.types.ts` own pure contracts (`src/api.ts` has **zero** runtime executable code); `viewport.ts`,
    `mouse.controller.ts`, `keyboard.controller.ts`, `settings/controller.ts`, and `settings/*.settings.ts` own main-thread UI
    state and `WorkerMessage` dispatch.

### 4. Invariants by Construction & Reachability-Driven Enforcement

- **Core Engineering Axiom:** If a situation **cannot** occur in real execution, do **not** write production code or synthetic
  tests to anticipate or tolerate it. If a situation **can** occur in real execution, handle it cleanly once at a single
  boundary.
- **Enforce invariants at construction, fail fast internally, trust the loopback client:** Keep struct fields private when
  maintaining invariants (`CartesianSpace`, `Palette`, `SafeImage`, `TaskControl`). Express internal and wire preconditions
  with `assert!(...)` / `.expect("lowercase reason")` / `unreachable!("reason")` in Rust and `assert(condition, "message")` in
  TS. Because the server binds strictly to `127.0.0.1` and talks exclusively to its embedded frontend (`serde_json` guarantees
  finite wire numbers):
  - Normalize, clamp, and deduplicate user events **once** at the UI source (`Viewport`, `mouse.controller.ts`,
    `keyboard.controller.ts`, `ui.utils.ts`); on the server, deduplicate only reachable cross-reconnect no-ops (`SetSize`, zero
    `Pan`, `ResetView`).
  - Guard **only** reachable OS, browser, hardware, or `f64`-precision states (`0`-pixel minimized windows in `Viewport`,
    `thread_count` vs. `max_threads`, empty-`Palette` white fallback, and fast wheel `deltaY`)—never speculative `.is_finite()`
    checks, `f64::MAX` zoom-out overflow, or anti-DoS upper caps.
- **Always-on deterministic verification & unweakened gates:** Keep `100%` of unit, property, differential, and deep-zoom
  oracle tests deterministic and always-on in `make check` (`< 2.0 s` debug `cargo test`, zero `#[ignore]`). Never relax
  linter/compiler configs, add broad suppressions, or pad `.cspell.json` with abbreviations.

---

## Fast Workflow, Review Gate, & Context Discipline

Always use `Makefile` targets (on Windows PowerShell, chain with `; if ($LastExitCode -eq 0) { ... }`, never `&&`):

- **Format & full gate (mandatory before finishing):** `make fix`, then `make check` (spelling, formatters, `basedpyright`/
  `tsc`, CSS/HTML/TS/Markdown/Python/Rust/TOML linters, Rust + UI + linter + Python unit tests, and `check-embed`).
- **Targeted fast checks:** `make check-lint-rust`, `make check-tests-rust`, `make check-embed`, `make check-types-ts`,
  `make check-lint-ts`, `make check-lint-css`, `make check-lint-html`, `make check-tests-ui`, `make check-tests-linters`,
  `make check-types-python`, `make check-lint-python`, `make check-tests-python`, `make check-ci`, `make check-spelling`,
  `make check-lint-markdown`, `make check-lint-toml`. Keep `.github/ci.toml` `paths` aligned when adding files (`make fix`
  regenerates `.github/workflows/ci.yaml`).
- **Static site:** `make install-wasm-toolchain` once, then `make build-static-site` (nightly; runs in WSL on Windows).
- **Builds vs. launchers:** Use `make build-server-dev` or `make build-server-release` (`make check-embed` if a running binary
  locks `fractal_explorer.exe`). Never run `make run-server-dev` / `make run-server-release` expecting synchronous exit.
- **Fresh-context review gate (`.agents/skills/review-loop/`):** Required after `make check` on concurrency, numerical/VM,
  wire-protocol, custom-linter, or `>= 4`-file changes (and explicit user review requests), up to 2 rounds; small `<= 3`-file
  UI/docs/cleanup edits may finish directly on `make check`. Verify `reachability` on every `auto_fix` finding against the Core
  Engineering Axiom and present genuine `needs_decision` trade-offs via `ask_question` with `(Recommended)` first.
- **Context-window budget:** Offload multi-file audits to `research` subagents or `run_workflow`. Keep `AGENTS.md` strictly LF
  (`\n`, zero `\r`) below `15,000` bytes (`< 22,000` hard cap), pushing domain procedures into `.agents/skills/`.

---

## Strict Coding & Style Standards

### All Files

- **Line width & spelling:** Maximum **127 characters** per line (`make fix`). Use complete words in `.cspell.json`; scope
  genuine technical terms under `languageSettings` wrapped in `/* cSpell:disable */ ... /* cSpell:enable */`.
- **Comments:** Explain only non-obvious math or invariants. Never restate signatures, narrate obvious code/tests, add
  `# Panics` on obvious `assert!`, or reference prior/historical behavior.

### Rust (`fractal_explorer/`)

- **Modules & idioms:** Rust 2024 (`cargo +nightly fmt`). **Never create `mod.rs` files**—place `foo.rs` alongside
  `foo/bar.rs`, keep child `mod` declarations private, and re-export minimal facades via `pub use`. Use `let`-chains,
  **struct-style enum variants (`Variant { field: Type }`)** (never tuple variants), `const fn` on pure constructors/getters,
  `test_`-prefixed `#[test]` functions, and alphabetical `#[derive(Clone, Copy, Debug, Eq, PartialEq)]`.
- **Strict lints & safety (`Cargo.toml`):** `unsafe_code = "deny"` (see the `unsafe` budget below), plus `clippy::all`,
  `pedantic`, `nursery`, and `cargo` under `-D warnings`. Widen numbers via `From` (`f64::from(x)`—never `as`); reserve `as`
  strictly for bounded narrowing paired with a narrow `#[expect(clippy::cast_possible_truncation, reason = "...")]` (`#[allow]`
  is denied), preferring `div_ceil`, `try_from`, `saturating_*`, or `wrapping_*`. Never call `.unwrap()`, `dbg!`, `todo!`, or
  `unimplemented!`—use `.expect("lowercase invariant")` and bind ignored results with `let _ = ...`.

### TypeScript, HTML, & CSS (`fractal-explorer-ui/`, `tools/linters/`)

- **Terser property mangling & `src/api.ts` boundary (CRITICAL RELEASE INVARIANT):**
  - `vite.config.ts` mangles **every property ending in `_`** (`regex: /_$/`), enforced by `project/mangling-underscore`:
  - **Wire/Worker interfaces MUST live in `src/api.ts`**, using `readonly` fields, **zero** trailing underscores, and **zero**
    runtime value statements so WebSocket JSON keys (`ClientMessage`, `ServerMessage`) and `WorkerMessage` payloads survive
    Terser unmangled.
  - **Everywhere else in UI production code (`src/**/*.ts` excluding `api.ts` and `*.test.ts`):** Every class/type property,
    method, and accessor **must** end with `_` (`worker_`, `state_`, `sendColorSettings_()`). Return tuples from internal
    helpers and forbid `static` class members (use module-scope constants).
- **Module, type, & `assert` rules (`.oxlintrc.json`, `tsconfig.base.json`):**
  - Only `.ts` files (`project/no-js-files`), explicit `.ts` extensions on relative imports, inline `type` specifiers
    (`import { type WorkerMessage } from "./api.ts"`), and `erasableSyntaxOnly` (zero `enum`s via `project/no-ts-enum`,
    `namespace`s, or constructor parameter properties—use string constants in `*.types.ts` and explicit class fields).
  - **Never put side effects inside `assert(...)`** (`project/no-side-effect-assert`): Terser `pure_funcs: ["assert"]` strips
    the entire call in production builds; bind to a `const` variable first. In `*.test.ts`, use `node:assert/strict` and prefix
    `node:test` calls with `void describe(...)` / `void it(...)`.
  - Use explicit `public`/`private` + `readonly` modifiers, explicit `: void`/return types, exhaustive `switch` statements,
    `undefined` over `null`, bracket access on index signatures (`button.dataset["tabTarget"]`), arrow listener fields,
    explicit `const message: WorkerMessage = ...` before `postMessage`, and zero `console.*` calls.
  - Naming (`project/identifier-case`, `unicorn/filename-case`): `kebab-case` filenames, `strictCamelCase` variables/functions
    (`_`-prefixed unused params), `PascalCase` types/classes, and `UPPER_CASE` top-level primitive `const`s.
- **HTML & CSS (`.htmlvalidate.json`, `.stylelintrc.json`):** `kebab-case` IDs/classes, explicit `type="button"` on `<button>`,
  `aria-label` on icon-only controls, `<main>` landmark, no inline `<script>`/`<style>`/`on*`, and `strict-html/attr-sorted`
  attribute order (`class`, `id`, `name`, `src`, `for`, `type`, `rel`, `href`, `value`, `title`, `alt`, `role`, then ASCII
  alphabetical). Follow `stylelint-config-recess-order` and only touch `.style` in TS for dynamic user colors/gradients or
  `:root` custom properties.

### Python, TOML, & Markdown

- **Python (`.ruff.toml`, `pyrightconfig.json`, `.agents/pyrightconfig.json`):** Python 3.15+ standard-library-only,
  `basedpyright` `strict`, docstrings on public items (`D`), full type annotations (`ANN`), `logging`/`sys.stdout.write` over
  `print()` (`T20`), and `pathlib` over `os.path` (`PTH`).
- **TOML & Markdown (`.tombi.toml`, `.rumdl.toml`):** Schema-validated TOML (`tombi`); single `#` heading (`MD041`), explicit
  language tags on fenced code blocks (`MD040`), and `<= 127` characters per line (`MD013`).
