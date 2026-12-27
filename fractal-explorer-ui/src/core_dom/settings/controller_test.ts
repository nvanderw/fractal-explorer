import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AppStateStore, createInitialAppState } from "../../core_protocol/app_state.ts";
import { ExplorerCommands } from "../../core_protocol/explorer_commands.ts";
import {
  FRACTAL_MANDELBROT,
  RENDER_STRATEGY_SCANLINE,
  SERVER_INIT,
  type ServerInit,
} from "../../core_protocol/protocol_api.ts";
import { type RenderTransport } from "../../core_protocol/render_transport.ts";
import {
  DEFAULT_OVERLAY_FADE_MS,
  type IndicatorSettings,
} from "../../core_protocol/transport_api.ts";
import { type Viewport } from "../viewport.ts";
import { initializeSettingsController } from "./controller.ts";

type MediaChangeListener = (event: { readonly matches: boolean }) => void;

class FakeMediaQueryList {
  readonly #listeners = new Set<MediaChangeListener>();
  public matches: boolean;

  constructor(matches: boolean) {
    this.matches = matches;
  }

  public addEventListener(
    event: string,
    listener: MediaChangeListener,
    options?: AddEventListenerOptions,
  ): void {
    if (event !== "change") return;
    this.#listeners.add(listener);
    options?.signal?.addEventListener("abort", () => {
      this.#listeners.delete(listener);
    });
  }

  public emitChange(matches: boolean): void {
    this.matches = matches;
    for (const listener of this.#listeners) {
      listener({ matches });
    }
  }
}

class FakeNode {
  public readonly tagName: string;
  public readonly dataset: Record<string, string | undefined> = {};

  public readonly classList = {
    tokens: new Set<string>(),
    add: (...items: string[]): void => {
      for (const item of items) this.classList.tokens.add(item);
    },
    remove: (...items: string[]): void => {
      for (const item of items) this.classList.tokens.delete(item);
    },
    toggle: (item: string, force?: boolean): boolean => {
      const next = force ?? !this.classList.tokens.has(item);
      if (next) this.classList.tokens.add(item);
      else this.classList.tokens.delete(item);
      return next;
    },
    has: (item: string): boolean => this.classList.tokens.has(item),
  };

  public readonly style = {
    setProperty: (): void => {},
    background: "",
    backgroundColor: "",
  };

  public readonly children: (FakeNode | string)[] = [];
  public readonly attributes = new Map<string, string>();
  readonly #listeners = new Map<string, (() => void)[]>();
  public id = "";
  public type = "";
  public value = "";
  public textContent = "";
  public htmlFor = "";
  public min = "";
  public max = "";
  public step = "";
  public ariaLabel = "";
  public alt = "";
  public decoding = "";
  public inputMode = "";
  public autocomplete = "";
  public width = 0;
  public height = 0;
  public tabIndex = 0;
  public checked = false;
  public disabled = false;
  public selected = false;
  public draggable = false;
  public spellcheck = false;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  public append(...nodes: (FakeNode | string)[]): void {
    this.children.push(...nodes);
  }

  public before(): void {}

  public remove(): void {}

  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  public removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  public scrollIntoView(): void {}

  public addEventListener(type: string, listener: () => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
  }

  public dispatch(type: string): void {
    for (const listener of this.#listeners.get(type) ?? []) {
      listener();
    }
  }

  public querySelector(selector: string): FakeNode | undefined {
    return this.querySelectorAll(selector)[0];
  }

  public querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    for (const child of this.children) {
      if (typeof child === "string") continue;
      if (
        (selector.startsWith("#") && child.id === selector.slice(1))
        || (selector.startsWith(".") && child.classList.has(selector.slice(1)))
      ) {
        out.push(child);
      }
      out.push(...child.querySelectorAll(selector));
    }
    return out;
  }

  public findAllByTag(tag: string): FakeNode[] {
    const target = tag.toUpperCase();
    const out: FakeNode[] = [];
    for (const child of this.children) {
      if (typeof child === "string") continue;
      if (child.tagName === target) out.push(child);
      out.push(...child.findAllByTag(target));
    }
    return out;
  }
}

interface ControllerTestHarness {
  readonly store: AppStateStore;
  readonly emittedIndicators: readonly IndicatorSettings[];
  readonly reducedMotionQuery: FakeMediaQueryList;
  readonly settingsButton: FakeNode;
  readonly settingsPane: FakeNode;
  readonly removeColorButton: FakeNode;
  readonly liveOverlayCheckboxes: readonly FakeNode[];
  readonly fadeOverlayCheckboxes: readonly FakeNode[];
  readonly overlayColorModeSelect: FakeNode;
  readonly dispose: () => void;
}

const SAMPLE_INIT: ServerInit = {
  type: SERVER_INIT,
  threads: { maxThreads: 4, threadCount: 3 },
  fractal: { fractal: FRACTAL_MANDELBROT },
  maxIterations: 256,
  strategy: RENDER_STRATEGY_SCANLINE,
  passMask: 32,
  palette: [{ r: 10, g: 20, b: 30, steps: 16 }],
};

function withControllerHarness(
  reducedMotion: boolean,
  run: (harness: ControllerTestHarness) => void,
): void {
  const root = new FakeNode("body");
  const settingsButton = new FakeNode("button");
  settingsButton.id = "settings-button";
  const resetButton = new FakeNode("button");
  resetButton.id = "reset-view-button";
  const pane = new FakeNode("div");
  pane.id = "settings-pane";
  pane.classList.add("hidden");
  for (const id of [
    "sound-settings",
    "panel-theme-settings",
    "display-settings",
    "fractal-settings",
    "render-settings",
    "overlay-settings",
    "overlay-fade-settings",
    "palette-overview",
    "color-editor",
    "color-editor-controls",
  ]) {
    const section = new FakeNode("div");
    section.id = id;
    pane.append(section);
  }
  root.append(settingsButton, resetButton, pane);

  const reducedMotionQuery = new FakeMediaQueryList(reducedMotion);
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const previousMatchMedia = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
  const previousAddEventListener = Object.getOwnPropertyDescriptor(globalThis, "addEventListener");
  const previousHtmlElement = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    writable: true,
    value: FakeNode,
  });
  Object.defineProperty(globalThis, "addEventListener", {
    configurable: true,
    writable: true,
    value: (): void => {},
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: {
      body: root,
      documentElement: new FakeNode("html"),
      activeElement: root,
      createElement: (tag: string): FakeNode => new FakeNode(tag),
      querySelector: (selector: string): FakeNode | undefined => root.querySelector(selector),
      querySelectorAll: (selector: string): FakeNode[] => root.querySelectorAll(selector),
    },
  });
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) =>
      query === "(prefers-reduced-motion: reduce)"
        ? reducedMotionQuery
        : new FakeMediaQueryList(false),
  });

  const store = new AppStateStore(createInitialAppState(SAMPLE_INIT));
  const emittedIndicators: IndicatorSettings[] = [];
  const transport: RenderTransport = {
    sendClientMessage: () => {},
    sendOverlayResize: () => {},
    sendIndicatorSettings: settings => {
      emittedIndicators.push(settings);
    },
  };
  const fakeViewport = { setHighDpi: (): void => {} } as unknown as Viewport;
  const commands = new ExplorerCommands(store, transport);
  const dispose = initializeSettingsController(store, transport, fakeViewport, { commands });
  const overlaySection = root.querySelector("#overlay-settings");
  const fadeSection = root.querySelector("#overlay-fade-settings");
  assert.ok(overlaySection && fadeSection);
  const liveOverlayCheckboxes = overlaySection
    .findAllByTag("input")
    .filter(input => input.type === "checkbox");
  const fadeOverlayCheckboxes = fadeSection
    .findAllByTag("input")
    .filter(input => input.type === "checkbox");
  const overlayColorModeSelect = overlaySection.findAllByTag("select")[0];
  const paletteOverview = root.querySelector("#palette-overview");
  assert.ok(overlayColorModeSelect && paletteOverview);
  const removeColorButton = paletteOverview
    .findAllByTag("button")
    .find(button => button.textContent === "Remove Color");
  assert.ok(removeColorButton);

  try {
    run({
      store,
      emittedIndicators,
      reducedMotionQuery,
      settingsButton,
      settingsPane: pane,
      removeColorButton,
      liveOverlayCheckboxes,
      fadeOverlayCheckboxes,
      overlayColorModeSelect,
      dispose,
    });
  } finally {
    dispose();
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
    if (previousMatchMedia) Object.defineProperty(globalThis, "matchMedia", previousMatchMedia);
    else Reflect.deleteProperty(globalThis, "matchMedia");
    if (previousAddEventListener) {
      Object.defineProperty(globalThis, "addEventListener", previousAddEventListener);
    } else {
      Reflect.deleteProperty(globalThis, "addEventListener");
    }
    if (previousHtmlElement) Object.defineProperty(globalThis, "HTMLElement", previousHtmlElement);
    else Reflect.deleteProperty(globalThis, "HTMLElement");
  }
}

void describe("initializeSettingsController reduced-motion and overlay fade sync", () => {
  void it("groups fade-dependent overlays in #overlay-fade-settings, keeps Color Mode always enabled, and clamps fade under reduced motion", () => {
    withControllerHarness(
      true,
      ({
        store,
        emittedIndicators,
        liveOverlayCheckboxes,
        fadeOverlayCheckboxes,
        overlayColorModeSelect,
      }) => {
        assert.equal(store.getSnapshot().indicators.fadeDurationMs, 0);
        assert.equal(emittedIndicators.length, 1);
        assert.equal(emittedIndicators[0]?.fadeDurationMs, 0);

        // #overlay-settings hosts highContrast, renderIndicator, and activeRegions;
        // #overlay-fade-settings hosts cursorTrails, splitIndicator, and completionIndicator.
        assert.deepEqual(
          liveOverlayCheckboxes.map(box => box.disabled),
          [false, false, false],
        );
        assert.deepEqual(
          fadeOverlayCheckboxes.map(box => box.disabled),
          [true, true, true],
        );
        // High Contrast and all 5 overlay toggles start off by default, while Color Mode stays enabled.
        assert.deepEqual(
          liveOverlayCheckboxes.map(box => box.checked),
          [false, false, false],
        );
        assert.deepEqual(
          fadeOverlayCheckboxes.map(box => box.checked),
          [false, false, false],
        );
        assert.equal(overlayColorModeSelect.disabled, false);

        // Toggling High Contrast updates store state while fade toggles remain disabled at 0 ms.
        const highContrastBox = liveOverlayCheckboxes[0];
        assert.ok(highContrastBox);
        highContrastBox.checked = true;
        highContrastBox.dispatch("change");
        assert.equal(store.getSnapshot().indicators.highContrast, true);
        assert.equal(emittedIndicators.at(-1)?.highContrast, true);
        assert.equal(overlayColorModeSelect.disabled, false);

        // Raising fadeDurationMs enables the fade toggles and preserves checked state.
        store.setIndicators({ splitIndicator: true, fadeDurationMs: 3_500 });
        assert.equal(overlayColorModeSelect.disabled, false);
        assert.deepEqual(
          fadeOverlayCheckboxes.map(box => box.disabled),
          [false, false, false],
        );
        assert.deepEqual(
          fadeOverlayCheckboxes.map(box => box.checked),
          [false, true, false],
        );

        // Turning all overlays off keeps Color Mode enabled.
        store.setIndicators({ highContrast: false, splitIndicator: false });
        assert.equal(overlayColorModeSelect.disabled, false);
      },
    );
  });

  void it("subscribes live to prefers-reduced-motion changes, preserves manual values, and detaches on dispose", () => {
    withControllerHarness(
      false,
      ({
        store,
        emittedIndicators,
        reducedMotionQuery,
        liveOverlayCheckboxes,
        fadeOverlayCheckboxes,
        dispose,
      }) => {
        assert.equal(store.getSnapshot().indicators.fadeDurationMs, DEFAULT_OVERLAY_FADE_MS);
        assert.equal(emittedIndicators.length, 0);
        assert.deepEqual(
          liveOverlayCheckboxes.map(box => box.disabled),
          [false, false, false],
        );
        assert.deepEqual(
          fadeOverlayCheckboxes.map(box => box.disabled),
          [false, false, false],
        );

        // Enabling reduced motion mid-session drops fadeDurationMs to 0 and disables fade toggles.
        reducedMotionQuery.emitChange(true);
        assert.equal(store.getSnapshot().indicators.fadeDurationMs, 0);
        assert.equal(emittedIndicators.at(-1)?.fadeDurationMs, 0);
        assert.deepEqual(
          liveOverlayCheckboxes.map(box => box.disabled),
          [false, false, false],
        );
        assert.deepEqual(
          fadeOverlayCheckboxes.map(box => box.disabled),
          [true, true, true],
        );

        // Disabling reduced motion restores the prior fade duration and re-enables fade toggles.
        reducedMotionQuery.emitChange(false);
        assert.equal(store.getSnapshot().indicators.fadeDurationMs, DEFAULT_OVERLAY_FADE_MS);
        assert.deepEqual(
          fadeOverlayCheckboxes.map(box => box.disabled),
          [false, false, false],
        );

        // A user's custom fade duration up to 4000 ms round-trips across reduced-motion ON -> OFF.
        store.setIndicators({ fadeDurationMs: 3_600 });
        reducedMotionQuery.emitChange(true);
        assert.equal(store.getSnapshot().indicators.fadeDurationMs, 0);
        reducedMotionQuery.emitChange(false);
        assert.equal(store.getSnapshot().indicators.fadeDurationMs, 3_600);

        // After dispose(), MediaQueryList change events are detached.
        dispose();
        reducedMotionQuery.emitChange(true);
        assert.equal(store.getSnapshot().indicators.fadeDurationMs, 3_600);
      },
    );
  });

  void it("locks Remove Color when one or fewer palette stops remain and mounts inline Julia map without range sliders", () => {
    withControllerHarness(false, ({ store, settingsPane, removeColorButton }) => {
      // SAMPLE_INIT starts with a single color stop, so Remove Color must be disabled.
      assert.equal(removeColorButton.disabled, true);
      store.setPalette(
        [
          { r: 10, g: 20, b: 30, steps: 16 },
          { r: 40, g: 50, b: 60, steps: 16 },
        ],
        1,
      );
      assert.equal(removeColorButton.disabled, false);
      store.setPalette([{ r: 10, g: 20, b: 30, steps: 16 }], 0);
      assert.equal(removeColorButton.disabled, true);

      const fractalSection = settingsPane.querySelector("#fractal-settings");
      assert.ok(fractalSection);
      const fractalInputs = fractalSection.findAllByTag("input");
      assert.equal(fractalInputs.filter(input => input.type === "range").length, 0);
      assert.equal(
        fractalInputs.filter(input => input.type === "text" && input.inputMode === "decimal")
          .length,
        2,
      );
      const mapImages = fractalSection.findAllByTag("img");
      assert.equal(mapImages.length, 1);
      assert.match(mapImages[0]?.attributes.get("src") ?? "", /mandelbrot_map\.png$/u);
    });
  });
});
