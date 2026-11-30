# --- Configuration for make ---

# Suppress predefined rules
MAKEFLAGS += --no-builtin-rules
# Clear suffixes
.SUFFIXES:

# --- Files and Directories ---

## General

UI_ROOT_DIR := fractal-explorer-ui
LINTERS_ROOT_DIR := tools/linters

## node.js - npm

NODE_MODULES_DIR := node_modules
NODE_MANIFEST_FILES := \
	$(UI_ROOT_DIR)/package.json \
	package-lock.json \
	package.json \

UI_TSCONFIG_FILE := $(UI_ROOT_DIR)/tsconfig.json
UI_NODE_TSCONFIG_FILE := $(UI_ROOT_DIR)/tsconfig.node.json
LINTERS_TSCONFIG_FILE := $(LINTERS_ROOT_DIR)/tsconfig.json
ALL_TSCONFIG_FILES := $(UI_TSCONFIG_FILE) $(UI_NODE_TSCONFIG_FILE) $(LINTERS_TSCONFIG_FILE)

NODE_DEPENDENCIES_SENTINEL := $(NODE_MODULES_DIR)/.make.dependencies-installed

## python - venv

VENV_DIR := .venv

SYSTEM_PYTHON := python3
VENV_BIN_DIR := $(VENV_DIR)/bin
EXE_EXT :=
ifeq ($(OS),Windows_NT)
	SYSTEM_PYTHON := python
	VENV_BIN_DIR := $(VENV_DIR)/Scripts
	EXE_EXT := .exe
endif

VENV_PYTHON := $(VENV_BIN_DIR)/python$(EXE_EXT)
VENV_PIP := $(VENV_BIN_DIR)/pip$(EXE_EXT)

VENV_REQUIREMENTS_DEV_FILE := requirements-dev.txt

VENV_PIP_SENTINEL := $(VENV_DIR)/.make.pip-updated
VENV_REQUIREMENTS_SENTINEL := $(VENV_DIR)/.make.requirements-dev-installed

# --- Commands and Flags ---

## General

RM := $(SYSTEM_PYTHON) -c "import pathlib, shutil, sys; \
	[shutil.rmtree(p, True) if pathlib.Path(p).is_dir() else pathlib.Path(p).unlink(True) for p in sys.argv[1:]]"
TOUCH := $(SYSTEM_PYTHON) -c "import pathlib, sys; \
	[(pathlib.Path(p).parent.mkdir(parents=True, exist_ok=True), pathlib.Path(p).touch()) for p in sys.argv[1:]]"

## Node.js - npm

NPM_INSTALL := npm install
NODE := node
NPX := npx
TSC := $(NPX) tsc
VITE := $(NPX) vite

## Rust

CARGO := cargo
CARGO_BUILD := $(CARGO) build
CARGO_TEST := $(CARGO) test

## Linting and Formatting

CSPELL := $(NPX) cspell
HTML_VALIDATE := $(NPX) html-validate
OXFMT := $(NPX) oxfmt
OXLINT := $(NPX) oxlint
STYLELINT := $(NPX) stylelint
CLIPPY := $(CARGO) clippy
RUST_FORMAT := $(CARGO) +nightly fmt
BASEDPYRIGHT := $(VENV_BIN_DIR)/basedpyright$(EXE_EXT)
RUFF := $(VENV_BIN_DIR)/ruff$(EXE_EXT)
RUFF_FORMAT := $(RUFF) format
RUFF_CHECK := $(RUFF) check
RUMDL := $(VENV_BIN_DIR)/rumdl$(EXE_EXT)
RUMDL_CHECK := $(RUMDL) check
TOMBI := $(VENV_BIN_DIR)/tombi$(EXE_EXT)
TOMBI_FORMAT := $(TOMBI) format
TOMBI_LINT := $(TOMBI) lint

VERBOSE_FLAG := --verbose
STYLELINT_VERBOSE_FLAG := --formatter verbose

# --- Rules ---

## General

.DEFAULT_GOAL := help

.PHONY: \
	help \
	install \
	clean \
	clean-all \

help:
	@echo "Fractal Explorer Makefile"
	@echo "========================="
	@echo ""
	@echo "Environment:"
	@echo "  OS: $(OS)"
	@echo "  Shell: $(SHELL)"
	@echo ""
	@echo "General:"
	@echo "  install                - Install locked Node.js and Python dev dependencies"
	@echo "  clean                  - Remove Rust, UI, and TypeScript build artifacts"
	@echo "  clean-all              - Remove build artifacts and dependencies (node_modules, .venv)"
	@echo ""
	@echo "Server (Rust & UI):"
	@echo "  run-server-release     - Build embedded release binary and launch in browser"
	@echo "  run-server-dev         - Run debug server alongside Vite HMR dev server"
	@echo "  build-server-release   - Build production UI bundle and embedded release binary"
	@echo "  build-server-dev       - Build debug Rust server binary"
	@echo ""
	@echo "Static site (UI + wasm renderer, no server):"
	@echo "  install-wasm-toolchain - Install nightly, rust-src, wasm32 target and wasm-bindgen-cli (WSL on Windows)"
	@echo "  build-wasm             - Build the shared-memory wasm renderer and JS glue"
	@echo "  build-static-site      - Build the complete static site into target/ui-static"
	@echo "  run-static-dev         - Serve the static site with Vite (cross-origin isolated)"
	@echo ""
	@echo "Checks & Linting:"
	@echo "  check                  - Run all checks (CI sync, spelling, format, types, lint, tests, embed)"
	@echo "  check-embed            - Build production UI and verify Rust embed-assets lint/tests"
	@echo "  fix                    - Regenerate ci.yaml and auto-fix formatting and linting issues"

install: $(NODE_DEPENDENCIES_SENTINEL) $(VENV_REQUIREMENTS_SENTINEL)

clean-all: clean
	$(RM) $(VENV_DIR)
	$(RM) $(NODE_MODULES_DIR)
	$(RM) $(UI_ROOT_DIR)/node_modules

clean:
	$(CARGO) clean
	$(RM) $(UI_ROOT_DIR)/src/generated
	$(RM) $(patsubst %.json,%.tsbuildinfo,$(ALL_TSCONFIG_FILES))

## Server & UI

.PHONY: \
	run-server-release \
	run-server-dev \
	build-server-release \
	build-server-dev \
	build-ui \
	build-wasm \
	build-static-site \
	run-static-dev \
	install-wasm-toolchain \

run-server-release: build-server-release
	$(SYSTEM_PYTHON) -m tools.launcher.release

run-server-dev: build-server-dev $(NODE_DEPENDENCIES_SENTINEL)
	$(SYSTEM_PYTHON) -m tools.launcher.dev

build-server-release: build-ui
	$(CARGO_BUILD) --release --features embed-assets

build-server-dev:
	$(CARGO_BUILD)

build-ui: check-types-ts
	$(VITE) build $(UI_ROOT_DIR)

## Static site: the whole app (UI + wasm renderer) with no server. Nightly Rust; the wasm step runs in WSL on Windows.

install-wasm-toolchain:
	$(SYSTEM_PYTHON) -m tools.wasm.build --install

build-wasm:
	$(SYSTEM_PYTHON) -m tools.wasm.build

build-static-site: build-wasm check-types-ts
	$(VITE) build $(UI_ROOT_DIR) --mode static

run-static-dev: build-wasm $(NODE_DEPENDENCIES_SENTINEL)
	$(VITE) $(UI_ROOT_DIR) --mode static

## Development Dependencies

### Node modules

$(NODE_DEPENDENCIES_SENTINEL): $(NODE_MANIFEST_FILES)
	$(NPM_INSTALL)
	$(TOUCH) $(NODE_DEPENDENCIES_SENTINEL)

### Python venv

$(VENV_REQUIREMENTS_SENTINEL): $(VENV_PIP_SENTINEL) $(VENV_REQUIREMENTS_DEV_FILE)
	$(VENV_PIP) install -r $(VENV_REQUIREMENTS_DEV_FILE)
	$(TOUCH) $(VENV_REQUIREMENTS_SENTINEL)

$(VENV_PIP_SENTINEL): $(VENV_PYTHON)
	$(VENV_PYTHON) -m pip install --upgrade pip
	$(TOUCH) $(VENV_PIP_SENTINEL)

$(VENV_PYTHON):
	$(SYSTEM_PYTHON) -m venv $(VENV_DIR)

## Checks and Fixes

.PHONY: \
	check \
	check-ci \
	check-embed \
	check-spelling \
	check-format \
	check-types \
	check-lint \
	check-tests \
	fix \
	fix-ci \
	fix-format \
	fix-lint \
	check-format-oxfmt \
	fix-format-oxfmt \
	check-format-python \
	fix-format-python \
	check-format-rust \
	fix-format-rust \
	check-format-toml \
	fix-format-toml \
	check-types-python \
	check-types-ts \
	check-lint-css \
	fix-lint-css \
	check-lint-html \
	check-lint-ts \
	fix-lint-ts \
	check-lint-markdown \
	fix-lint-markdown \
	check-lint-python \
	fix-lint-python \
	check-lint-rust \
	check-lint-wasm \
	fix-lint-rust \
	check-lint-toml \
	check-tests-linters \
	check-tests-python \
	check-tests-rust \
	check-tests-ui \

check: check-ci check-spelling check-format check-types check-lint check-tests check-embed

check-ci:
	$(SYSTEM_PYTHON) -m tools.ci.generator --check

check-embed: build-ui
	$(CLIPPY) --all-targets --features embed-assets -- -D warnings
	$(CARGO_TEST) --features embed-assets

check-format: check-format-oxfmt check-format-python check-format-rust check-format-toml

check-types: check-types-python check-types-ts

check-lint: check-lint-css check-lint-html check-lint-ts check-lint-markdown check-lint-python check-lint-rust check-lint-wasm check-lint-toml

check-tests: check-tests-linters check-tests-python check-tests-rust check-tests-ui

fix: fix-ci fix-format fix-lint

fix-ci:
	$(SYSTEM_PYTHON) -m tools.ci.generator

fix-format: fix-format-oxfmt fix-format-python fix-format-rust fix-format-toml

fix-lint: fix-lint-css fix-lint-ts fix-lint-markdown fix-lint-python fix-lint-rust

# Spelling

check-spelling: $(NODE_DEPENDENCIES_SENTINEL)
	$(CSPELL) "**" $(VERBOSE_FLAG)

# Formatting

check-format-oxfmt: $(NODE_DEPENDENCIES_SENTINEL)
	$(OXFMT) . --check

fix-format-oxfmt: $(NODE_DEPENDENCIES_SENTINEL) fix-ci
	$(OXFMT) . --write

check-format-python: $(VENV_REQUIREMENTS_SENTINEL)
	$(RUFF_FORMAT) . --check $(VERBOSE_FLAG)

fix-format-python: $(VENV_REQUIREMENTS_SENTINEL)
	$(RUFF_FORMAT) . $(VERBOSE_FLAG)

check-format-rust:
	$(RUST_FORMAT) -- --check $(VERBOSE_FLAG)

fix-format-rust:
	$(RUST_FORMAT) -- $(VERBOSE_FLAG)

check-format-toml: $(VENV_REQUIREMENTS_SENTINEL)
	$(TOMBI_FORMAT) --check $(VERBOSE_FLAG)

fix-format-toml: $(VENV_REQUIREMENTS_SENTINEL)
	$(TOMBI_FORMAT) $(VERBOSE_FLAG)

# Types

check-types-python: $(VENV_REQUIREMENTS_SENTINEL)
	$(BASEDPYRIGHT) $(VERBOSE_FLAG)
	$(BASEDPYRIGHT) -p .agents $(VERBOSE_FLAG)

check-types-ts: $(NODE_DEPENDENCIES_SENTINEL)
	$(TSC) -b $(ALL_TSCONFIG_FILES) $(VERBOSE_FLAG)

# Lint

check-lint-css: $(NODE_DEPENDENCIES_SENTINEL)
	$(STYLELINT) "**/*.css" --ignore-path .gitignore $(STYLELINT_VERBOSE_FLAG)

fix-lint-css: $(NODE_DEPENDENCIES_SENTINEL)
	$(STYLELINT) "**/*.css" --fix --ignore-path .gitignore $(STYLELINT_VERBOSE_FLAG)

check-lint-html: $(NODE_DEPENDENCIES_SENTINEL)
	$(HTML_VALIDATE) . --max-warnings 0

check-lint-ts: $(NODE_DEPENDENCIES_SENTINEL)
	$(OXLINT) .

fix-lint-ts: $(NODE_DEPENDENCIES_SENTINEL)
	$(OXLINT) . --fix

check-lint-markdown: $(VENV_REQUIREMENTS_SENTINEL)
	$(RUMDL_CHECK) . --deny-config-warnings $(VERBOSE_FLAG)
	$(SYSTEM_PYTHON) -m tools.ci.agents_md

fix-lint-markdown: $(VENV_REQUIREMENTS_SENTINEL)
	$(RUMDL_CHECK) . --fix --deny-config-warnings $(VERBOSE_FLAG)

check-lint-python: $(VENV_REQUIREMENTS_SENTINEL)
	$(RUFF_CHECK) . $(VERBOSE_FLAG)

fix-lint-python: $(VENV_REQUIREMENTS_SENTINEL)
	$(RUFF_CHECK) . --fix $(VERBOSE_FLAG)

check-lint-rust:
	$(CLIPPY) --all-targets -- -D warnings

check-lint-wasm:
	$(SYSTEM_PYTHON) -m tools.wasm.build --lint

fix-lint-rust:
	$(CLIPPY) --fix --all-targets --allow-dirty --allow-staged

check-lint-toml: $(VENV_REQUIREMENTS_SENTINEL)
	$(TOMBI_LINT) --error-on-warnings $(VERBOSE_FLAG)

# Tests

check-tests-linters: $(NODE_DEPENDENCIES_SENTINEL)
	$(NODE) --test "$(LINTERS_ROOT_DIR)/**/*.test.ts"

check-tests-python:
	$(SYSTEM_PYTHON) -m unittest discover -s tools/ci -t . -p "test_*.py" -v
	$(SYSTEM_PYTHON) -m unittest discover -s tools/launcher -t . -p "test_*.py" -v
	$(SYSTEM_PYTHON) -m unittest discover -s tools/wasm -t . -p "test_*.py" -v
	$(SYSTEM_PYTHON) -m unittest discover -s .agents/skills/review-loop/scripts -t .agents/skills/review-loop/scripts -p "test_*.py" -v

check-tests-rust:
	$(CARGO_TEST)

check-tests-ui: $(NODE_DEPENDENCIES_SENTINEL)
	$(NODE) --test "$(UI_ROOT_DIR)/**/*.test.ts"
