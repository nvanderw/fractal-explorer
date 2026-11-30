"""Build (or lint) the shared-memory wasm renderer and generate its wasm-bindgen glue for the UI.

Shared-memory threads need nightly Rust with ``-Zbuild-std``. On Windows the build runs inside WSL because Smart App Control
blocks freshly installed nightly toolchains there.
"""

import subprocess
import sys
from pathlib import Path
from typing import Final


TARGET: Final = "wasm32-unknown-unknown"
LIBRARY: Final = "fractal_wasm"
GLUE_DIR: Final = "fractal-explorer-ui/src/generated"
CARGO_FLAGS: Final = f"--release --lib --target {TARGET} -Zbuild-std=std,panic_abort"
OPTIMIZE_FLAGS: Final = "-O3 --all-features"
WASM_BINDGEN_VERSION: Final = "0.2.130"


def install_script() -> str:
  """Return the bash script that installs the nightly toolchain pieces and the wasm-bindgen CLI the build needs."""
  return (
    "set -euo pipefail\n"
    f"rustup toolchain install nightly --profile minimal -c rust-src -c clippy -t {TARGET}\n"
    f"cargo install wasm-bindgen-cli --version {WASM_BINDGEN_VERSION} --locked\n"
  )


def build_script(root: str, *, lint: bool) -> str:
  """Return the bash script that lints, or builds and post-processes, the wasm library from the repository root."""
  prelude = (
    f'set -euo pipefail\ncd "{root}"\nexport CARGO_TARGET_DIR="$HOME/.cache/fractal-target" CARGO_PROFILE_RELEASE_STRIP=none\n'
  )
  if lint:
    return f"{prelude}cargo +nightly clippy {CARGO_FLAGS} -- -D warnings\n"
  wasm = f"$CARGO_TARGET_DIR/{TARGET}/release/{LIBRARY}.wasm"
  glue = f"{GLUE_DIR}/{LIBRARY}_bg.wasm"
  return (
    f"{prelude}cargo +nightly build {CARGO_FLAGS}\n"
    f"wasm-bindgen --target web --out-dir {GLUE_DIR} {wasm}\n"
    f"if command -v wasm-opt >/dev/null; then wasm-opt {OPTIMIZE_FLAGS} -o {glue} {glue}; fi\n"
  )


def command(root: Path, *, mode: str, windows: bool) -> list[str]:
  """Return the process command for `mode` (build, lint or install), which goes through WSL on Windows."""
  shell_root = f"$(wslpath -a '{root}')" if windows else str(root)
  script = {
    "install": install_script(),
    "lint": build_script(shell_root, lint=True),
    "build": build_script(shell_root, lint=False),
  }[mode]
  return ["wsl", "-e", "bash", "-lc", script] if windows else ["bash", "-c", script]


def main(argv: list[str]) -> int:
  """Run the build, or ``--lint`` / ``--install``, and return the exit code."""
  mode = "lint" if "--lint" in argv else "install" if "--install" in argv else "build"
  run = command(Path.cwd(), mode=mode, windows=sys.platform == "win32")
  return subprocess.run(run, check=False).returncode  # noqa: S603


if __name__ == "__main__":
  sys.exit(main(sys.argv[1:]))
