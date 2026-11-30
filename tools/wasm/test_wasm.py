"""Unit tests for the tools.wasm build script generation."""

import unittest
from pathlib import Path

from tools.wasm.build import WASM_BINDGEN_VERSION, build_script, command, install_script


class TestWasmBuild(unittest.TestCase):
  def test_build_script_builds_then_generates_glue(self) -> None:
    script = build_script("/repo", lint=False)
    self.assertIn('cd "/repo"', script)
    self.assertLess(script.index("cargo +nightly build"), script.index("wasm-bindgen --target web"))
    self.assertIn("-Zbuild-std=std,panic_abort", script)
    self.assertNotIn("clippy", script)

  def test_lint_script_runs_clippy_without_glue(self) -> None:
    script = build_script("/repo", lint=True)
    self.assertIn("cargo +nightly clippy", script)
    self.assertNotIn("wasm-bindgen", script)

  def test_windows_command_goes_through_wsl(self) -> None:
    run = command(Path("C:/repo"), mode="build", windows=True)
    self.assertEqual(run[:5], ["wsl", "-e", "bash", "-lc", run[4]])
    self.assertIn("wslpath -a", run[4])
    self.assertEqual(command(Path("/repo"), mode="build", windows=False)[:2], ["bash", "-c"])

  def test_install_script_pins_the_cli_to_the_wasm_bindgen_crate(self) -> None:
    manifest = Path("fractal_explorer/Cargo.toml").read_text(encoding="utf-8")
    self.assertIn(f'wasm-bindgen = {{ version = "={WASM_BINDGEN_VERSION}" }}', manifest)
    self.assertIn(f"--version {WASM_BINDGEN_VERSION}", install_script())


if __name__ == "__main__":
  unittest.main()
