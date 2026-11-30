"""Unit tests for the declarative CI compiler, change detector, gate, and AGENTS.md check."""

import io
import json
import os
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tools.ci import agents_md, config, detect, gate, generator


COMPOSITE_JOB_TARGETS: dict[str, tuple[str, ...]] = {
  "build-release": ("build-ui", "check-embed", "build-server-release"),
  "build-static-site": ("install-wasm-toolchain", "build-wasm", "build-static-site"),
}

MAKEFILE_VAR_RE = re.compile(r"\$\(([A-Za-z0-9_]+)\)")


def _expand_makefile_vars(expr: str, variables: dict[str, str]) -> str:
  expanded = expr
  while True:
    updated = MAKEFILE_VAR_RE.sub(lambda m: variables.get(m.group(1), m.group(0)), expanded)
    if updated == expanded:
      break
    expanded = updated
  return expanded.lstrip("/").strip()


def _parse_makefile_recipes(makefile_text: str) -> dict[str, tuple[str, ...]]:
  joined = re.sub(r"\\\n[ \t]*", " ", makefile_text)
  variables: dict[str, str] = {}
  recipes: dict[str, list[str]] = {}
  current_target: str | None = None

  for raw_line in joined.splitlines():
    stripped = raw_line.strip()
    if not stripped or stripped.startswith("#"):
      continue
    if raw_line.startswith("\t"):
      if current_target is not None:
        recipes[current_target].append(stripped)
      continue
    current_target = None
    if ":=" in raw_line:
      key, val = raw_line.split(":=", 1)
      variables[key.strip()] = val.strip()
    elif ":" in raw_line and not raw_line.startswith("."):
      target_name = raw_line.split(":", 1)[0].strip()
      recipes[target_name] = []
      current_target = target_name

  variables.update({"SYSTEM_PYTHON": "python", "VENV_BIN_DIR": "", "EXE_EXT": ""})
  return {target: tuple(_expand_makefile_vars(cmd, variables) for cmd in cmds) for target, cmds in recipes.items()}


def _write_minimal_repo(root: Path, ci_toml_body: str) -> Path:
  (root / ".github" / "actions" / "setup-node").mkdir(parents=True, exist_ok=True)
  (root / ".github" / "workflows").mkdir(parents=True, exist_ok=True)
  (root / "src").mkdir(parents=True, exist_ok=True)
  (root / "package.json").write_text("{}\n", encoding="utf-8")
  (root / ".github" / "actions" / "setup-node" / "action.yaml").write_text("name: node\n", encoding="utf-8")
  (root / ".github" / "workflows" / "ci.yaml").write_text("", encoding="utf-8")
  cfg_path = root / ".github" / "ci.toml"
  cfg_path.write_text(ci_toml_body, encoding="utf-8")
  return cfg_path


MINIMAL_TOML_HEADER = """
name = "Test CI"
always_trigger_paths = [".github/ci.toml", ".github/workflows/ci.yaml"]

[env]
NODE_VERSION = "26"

[toolchains.node]
name = "Setup Node"
uses = "./.github/actions/setup-node"

[path_groups]
node = ["package.json"]

[[matrix_os]]
name = "ubuntu"
os = "ubuntu-latest"
"""


class TestCiPackage(unittest.TestCase):
  def test_live_ci_config_workflow_sync_and_makefile_command_parity(self) -> None:
    live_cfg = config.load_config()
    self.assertIsNone(generator.check_or_write_workflow(check_only=True))
    self.assertIsNone(agents_md.check_agents_md())

    rendered_yaml = generator.render_workflow(live_cfg)
    self.assertIn("fetch-depth: ${{ github.event_name != 'pull_request' && 1 || 0 }}", rendered_yaml)
    self.assertIn("  ci-gate:\n", rendered_yaml)
    self.assertIn("\n    if: always()\n    steps:\n      - name: 🛒 Checkout repo\n", rendered_yaml)

    makefile_recipes = _parse_makefile_recipes((config.REPO_ROOT / "Makefile").read_text(encoding="utf-8"))
    for job in live_cfg.jobs:
      targets = COMPOSITE_JOB_TARGETS.get(job.id, (job.id,))
      expected_run = tuple(cmd for target in targets for cmd in makefile_recipes[target])
      self.assertEqual(job.run, expected_run, f"Makefile command drift for CI job '{job.id}'")

  def test_config_rejects_cycles_unknown_deps_unused_items_and_missing_paths(self) -> None:
    with tempfile.TemporaryDirectory() as tmp:
      root = Path(tmp)
      cycle_cfg = _write_minimal_repo(
        root,
        MINIMAL_TOML_HEADER
        + """
[[jobs]]
id = "a"
emoji = "🅰️"
toolchains = ["node"]
needs = ["b"]
paths = ["@node"]
step_name = "Run A"
run = ["echo a"]

[[jobs]]
id = "b"
emoji = "🅱️"
toolchains = ["node"]
needs = ["a"]
paths = ["src/**"]
step_name = "Run B"
run = ["echo b"]
""",
      )
      with self.assertRaisesRegex(ValueError, "Cycle detected"):
        config.load_config(cycle_cfg, root)

      unused_group_cfg = _write_minimal_repo(
        root,
        MINIMAL_TOML_HEADER
        + """
[[jobs]]
id = "a"
emoji = "🅰️"
toolchains = ["node"]
paths = ["src/**"]
step_name = "Run A"
run = ["echo a"]
""",
      )
      with self.assertRaisesRegex(ValueError, "Unused path_groups"):
        config.load_config(unused_group_cfg, root)

      unused_tc_cfg = _write_minimal_repo(
        root,
        MINIMAL_TOML_HEADER
        + """
[toolchains.extra]
name = "Unused"
uses = "actions/checkout@v7"

[[jobs]]
id = "a"
emoji = "🅰️"
toolchains = ["node"]
paths = ["@node"]
step_name = "Run A"
run = ["echo a"]
""",
      )
      with self.assertRaisesRegex(ValueError, "Unused toolchains"):
        config.load_config(unused_tc_cfg, root)

      missing_action_cfg = _write_minimal_repo(
        root,
        MINIMAL_TOML_HEADER
        + """
[toolchains.broken]
name = "Broken"
uses = "./.github/actions/missing-action"

[[jobs]]
id = "a"
emoji = "🅰️"
toolchains = ["node", "broken"]
paths = ["@node"]
step_name = "Run A"
run = ["echo a"]
""",
      )
      with self.assertRaisesRegex(ValueError, "missing-action"):
        config.load_config(missing_action_cfg, root)

      missing_file_cfg = _write_minimal_repo(
        root,
        MINIMAL_TOML_HEADER
        + """
[[jobs]]
id = "a"
emoji = "🅰️"
toolchains = ["node"]
paths = ["@node", "does-not-exist.json"]
step_name = "Run A"
run = ["echo a"]
""",
      )
      with self.assertRaisesRegex(ValueError, "does not exist"):
        config.load_config(missing_file_cfg, root)

      unknown_dep_cfg = _write_minimal_repo(
        root,
        MINIMAL_TOML_HEADER
        + """
[[jobs]]
id = "a"
emoji = "🅰️"
toolchains = ["node"]
needs = ["missing-job"]
paths = ["@node"]
step_name = "Run A"
run = ["echo a"]
""",
      )
      with self.assertRaisesRegex(ValueError, "depends on unknown job"):
        config.load_config(unknown_dep_cfg, root)

      unsupported_glob_cfg = _write_minimal_repo(
        root,
        MINIMAL_TOML_HEADER
        + """
[[jobs]]
id = "a"
emoji = "🅰️"
toolchains = ["node"]
paths = ["@node", "src/*.{ts,js}"]
step_name = "Run A"
run = ["echo a"]
""",
      )
      with self.assertRaisesRegex(ValueError, "Unsupported glob syntax"):
        config.load_config(unsupported_glob_cfg, root)

      non_canonical_cfg = _write_minimal_repo(
        root,
        MINIMAL_TOML_HEADER
        + """
[[jobs]]
id = "a"
emoji = "🅰️"
toolchains = ["node"]
paths = ["./package.json"]
step_name = "Run A"
run = ["echo a"]
""",
      )
      with self.assertRaisesRegex(ValueError, "Non-canonical CI path"):
        config.load_config(non_canonical_cfg, root)

    dumped = generator.dump_yaml(
      {
        "colon": "Check lint: oxlint",
        "items": [generator.FlowMap({"label": "a, b", "os": "ubuntu-latest"})],
      }
    )
    self.assertIn('colon: "Check lint: oxlint"', dumped)
    self.assertIn('  - { label: "a, b", os: ubuntu-latest }', dumped)

  def test_change_detection_modes(self) -> None:
    live_cfg = config.load_config()
    push_plan = detect.evaluate_changes(live_cfg, "push", ())
    self.assertTrue(all(item.run for item in push_plan.decisions))

    infra_plan = detect.evaluate_changes(live_cfg, "pull_request", (".github/ci.toml",))
    self.assertTrue(all(item.run for item in infra_plan.decisions))

    rust_only_plan = detect.evaluate_changes(live_cfg, "pull_request", ("fractal_explorer/src/main.rs",))
    scheduled = {item.job.id for item in rust_only_plan.decisions if item.run}
    self.assertEqual(
      scheduled,
      {
        "check-spelling",
        "check-format-rust",
        "check-lint-rust",
        "check-lint-wasm",
        "check-tests-rust",
        "build-release",
        "build-static-site",
      },
    )
    summary = detect.render_detection_summary(rust_only_plan)
    self.assertIn("**7 / 21**", summary)
    self.assertIn("`fractal_explorer/src/main.rs`", summary)

    with patch.object(detect.subprocess, "check_output", return_value="old/a.ts\0new/a.ts\0") as mock_git:
      diff_paths = detect.collect_pr_changed_files(config.REPO_ROOT, "main")
    self.assertEqual(diff_paths, ("new/a.ts", "old/a.ts"))
    self.assertIn("--no-renames", mock_git.call_args.args[0])

    with self.assertRaisesRegex(ValueError, "Invalid GITHUB_BASE_REF"):
      detect.collect_pr_changed_files(config.REPO_ROOT, "--evil-flag")

  def test_gate_evaluates_success_skips_and_non_leaf_or_upstream_failures(self) -> None:
    live_cfg = config.load_config()
    outputs = {job.id: ("true" if job.id == "check-format-oxfmt" else "false") for job in live_cfg.jobs}

    passing_needs: dict[str, object] = {
      "determine-which-jobs": {"result": "success", "outputs": outputs},
      **{job.id: {"result": "success" if job.id == "check-format-oxfmt" else "skipped"} for job in live_cfg.jobs},
    }
    pass_report = gate.evaluate_gate(live_cfg, passing_needs)
    self.assertTrue(pass_report.passed)
    self.assertIn("✅ All Checks Passed", gate.render_gate_summary(pass_report))

    non_leaf_fail_needs: dict[str, object] = {
      "determine-which-jobs": {"result": "success", "outputs": outputs},
      **{job.id: {"result": "failure" if job.id == "check-format-oxfmt" else "skipped"} for job in live_cfg.jobs},
    }
    fail_report = gate.evaluate_gate(live_cfg, non_leaf_fail_needs)
    self.assertFalse(fail_report.passed)
    self.assertIn("❌ CI Gate Failed", gate.render_gate_summary(fail_report))

    blocked_outputs = dict(outputs, **{"check-lint-ts": "true"})
    blocked_needs: dict[str, object] = {
      **non_leaf_fail_needs,
      "determine-which-jobs": {"result": "success", "outputs": blocked_outputs},
    }
    blocked_report = gate.evaluate_gate(live_cfg, blocked_needs)
    self.assertFalse(blocked_report.passed)
    lint_row = next(row for row in blocked_report.rows if row.job.id == "check-lint-ts")
    self.assertIn("Blocked", lint_row.badge)

    cancelled_needs: dict[str, object] = {
      **passing_needs,
      "check-format-oxfmt": {"result": "cancelled"},
    }
    cancelled_report = gate.evaluate_gate(live_cfg, cancelled_needs)
    self.assertFalse(cancelled_report.passed)
    oxfmt_row = next(row for row in cancelled_report.rows if row.job.id == "check-format-oxfmt")
    self.assertIn("Cancelled", oxfmt_row.badge)

    det_fail_report = gate.evaluate_gate(live_cfg, {"determine-which-jobs": {"result": "failure", "outputs": {}}})
    self.assertFalse(det_fail_report.passed)
    self.assertIn("| — | 🚫 Blocked", gate.render_gate_summary(det_fail_report))

  def test_cli_entrypoints_write_github_outputs_and_summaries(self) -> None:
    with tempfile.TemporaryDirectory() as tmp:
      tmp_dir = Path(tmp)
      out_file = tmp_dir / "output.txt"
      sum_file = tmp_dir / "summary.md"
      env = {
        "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_OUTPUT": str(out_file),
        "GITHUB_STEP_SUMMARY": str(sum_file),
      }
      with patch.dict(os.environ, env, clear=False), patch("sys.stdout", io.StringIO()):
        detect.main()
      self.assertIn("check-spelling=true\n", out_file.read_text(encoding="utf-8"))
      self.assertIn("## 🔮 CI Change Detection", sum_file.read_text(encoding="utf-8"))

      live_cfg = config.load_config()
      gate_sum = tmp_dir / "gate_summary.md"
      needs_payload = {
        "determine-which-jobs": {"result": "success", "outputs": {job.id: "false" for job in live_cfg.jobs}},
        **{job.id: {"result": "skipped"} for job in live_cfg.jobs},
      }
      gate_env = {"NEEDS_JSON": json.dumps(needs_payload), "GITHUB_STEP_SUMMARY": str(gate_sum)}
      with patch.dict(os.environ, gate_env, clear=False), patch("sys.stdout", io.StringIO()):
        gate.main()
      self.assertIn("✅ All Checks Passed", gate_sum.read_text(encoding="utf-8"))

  def test_agents_md_checks_lf_and_hard_byte_cap(self) -> None:
    with tempfile.TemporaryDirectory() as tmp:
      path = Path(tmp) / "AGENTS.md"
      self.assertIsNotNone(agents_md.check_agents_md(path))

      path.write_bytes(b"# AGENTS.md\nclean\n")
      self.assertIsNone(agents_md.check_agents_md(path))

      path.write_bytes(b"# AGENTS.md\r\ncrlf\r\n")
      self.assertIn("CRLF", agents_md.check_agents_md(path) or "")

      path.write_bytes(b"a" * agents_md.AGENTS_MD_HARD_LIMIT_BYTES)
      self.assertIn("22000", agents_md.check_agents_md(path) or "")
