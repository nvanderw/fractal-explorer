import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { AppStateStore, createInitialAppState } from "../core_protocol/app_state.ts";
import {
  CLIENT_FRACTAL_SETTINGS,
  CLIENT_RESET_VIEW,
  CLIENT_RESIZE,
  type ClientMessage,
  FRACTAL_JULIA,
  FRACTAL_MANDELBROT,
  RENDER_STRATEGY_SCANLINE,
  SERVER_INIT,
  type ServerInit,
} from "../core_protocol/protocol_api.ts";
import { type RenderTransport } from "../core_protocol/render_transport.ts";
import { type OverlayResize } from "../core_protocol/transport_api.ts";
import { PadController } from "./audio/pads.ts";
import { mountExplorerUi } from "./explorer_ui.ts";

type GenericListener = (event: unknown) => void;

class FakeMediaQueryList {
  public readonly matches = false;

  public addEventListener(): void {}
}

class FakeDomNode {
  public readonly tagName: string;
  public readonly dataset: Record<string, string | undefined> = {};
  public readonly children: (FakeDomNode | string)[] = [];
  public readonly attributes = new Map<string, string>();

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

  public readonly listeners = new Map<string, Set<GenericListener>>();
  public parent: FakeDomNode | undefined = undefined;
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
  public open = false;
  public focusCount = 0;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  public append(...nodes: (FakeDomNode | string)[]): void {
    for (const node of nodes) {
      if (node instanceof FakeDomNode) node.parent = this;
      this.children.push(node);
    }
  }

  public before(...nodes: (FakeDomNode | string)[]): void {
    for (const node of nodes) {
      if (node instanceof FakeDomNode) node.parent = this;
    }
    this.children.unshift(...nodes);
  }

  public after(...nodes: (FakeDomNode | string)[]): void {
    const target = this.parent ?? this;
    for (const node of nodes) {
      if (node instanceof FakeDomNode) node.parent = target;
      target.children.push(node);
    }
  }

  public remove(): void {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = undefined;
  }

  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  public removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  public showModal(): void {
    this.open = true;
  }

  public close(): void {
    if (!this.open) return;
    this.open = false;
    this.dispatch("close");
  }

  public focus(): void {
    this.focusCount += 1;
  }

  public blur(): void {}

  public contains(node: unknown): boolean {
    if (node === this) return true;
    for (const child of this.children) {
      if (child instanceof FakeDomNode && child.contains(node)) return true;
    }
    return false;
  }

  public scrollIntoView(): void {}

  public closest(): FakeDomNode | undefined {
    return undefined;
  }

  public getBoundingClientRect(): {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  } {
    return { left: 0, top: 0, width: 800, height: 600 };
  }

  public addEventListener(
    eventType: string,
    listener: GenericListener,
    options?: AddEventListenerOptions,
  ): void {
    const bucket = this.listeners.get(eventType) ?? new Set<GenericListener>();
    bucket.add(listener);
    this.listeners.set(eventType, bucket);
    options?.signal?.addEventListener("abort", () => {
      bucket.delete(listener);
    });
  }

  public dispatch(eventType: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(eventType) ?? []) {
      listener(event);
    }
  }

  public querySelector(selector: string): FakeDomNode | undefined {
    return this.querySelectorAll(selector)[0];
  }

  public querySelectorAll(selector: string): FakeDomNode[] {
    const matches: FakeDomNode[] = [];
    for (const child of this.children) {
      if (typeof child === "string") continue;
      if (
        (selector.startsWith("#") && child.id === selector.slice(1))
        || (selector.startsWith(".") && child.classList.has(selector.slice(1)))
        || child.tagName === selector.toUpperCase()
      ) {
        matches.push(child);
      }
      matches.push(...child.querySelectorAll(selector));
    }
    return matches;
  }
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

interface ExplorerUiFixture {
  readonly body: FakeDomNode;
  readonly stage: FakeDomNode;
  readonly settingsButton: FakeDomNode;
  readonly settingsPane: FakeDomNode;
  readonly resetButton: FakeDomNode;
  readonly helpButton: FakeDomNode;
  readonly globalListeners: ReadonlyMap<string, ReadonlySet<GenericListener>>;
  readonly dispatchGlobalKeyDown: (key: string) => void;
  readonly restoreGlobals: () => void;
}

function createExplorerUiFixture(): ExplorerUiFixture {
  const body = new FakeDomNode("body");
  const stage = new FakeDomNode("div");
  stage.id = "viewport-stage";
  const settingsButton = new FakeDomNode("button");
  settingsButton.id = "settings-button";
  const resetButton = new FakeDomNode("button");
  resetButton.id = "reset-view-button";
  const helpButton = new FakeDomNode("button");
  helpButton.id = "help-button";
  const settingsPane = new FakeDomNode("div");
  settingsPane.id = "settings-pane";
  settingsPane.classList.add("hidden");
  for (const sectionId of [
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
    const section = new FakeDomNode("fieldset");
    section.id = sectionId;
    settingsPane.append(section);
  }
  body.append(stage, settingsButton, resetButton, helpButton, settingsPane);

  const globalListeners = new Map<string, Set<GenericListener>>();
  const savedGlobals = new Map<string, PropertyDescriptor | undefined>();

  const overrideGlobal = (name: string, value: unknown): void => {
    savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    });
  };

  overrideGlobal("innerWidth", 800);
  overrideGlobal("innerHeight", 600);
  overrideGlobal("devicePixelRatio", 2);
  overrideGlobal("Element", FakeDomNode);
  overrideGlobal("HTMLElement", FakeDomNode);
  overrideGlobal("matchMedia", () => new FakeMediaQueryList());
  overrideGlobal(
    "addEventListener",
    (eventType: string, listener: GenericListener, options?: AddEventListenerOptions): void => {
      const bucket = globalListeners.get(eventType) ?? new Set<GenericListener>();
      bucket.add(listener);
      globalListeners.set(eventType, bucket);
      options?.signal?.addEventListener("abort", () => {
        bucket.delete(listener);
      });
    },
  );
  overrideGlobal("document", {
    body,
    documentElement: new FakeDomNode("html"),
    activeElement: stage,
    createElement: (tag: string): FakeDomNode => new FakeDomNode(tag),
    querySelector: (selector: string): FakeDomNode | undefined => body.querySelector(selector),
    querySelectorAll: (selector: string): FakeDomNode[] => body.querySelectorAll(selector),
  });

  return {
    body,
    stage,
    settingsButton,
    settingsPane,
    resetButton,
    helpButton,
    globalListeners,
    dispatchGlobalKeyDown: (key: string): void => {
      let prevented = false;
      const event = {
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        repeat: false,
        target: stage,
        get defaultPrevented(): boolean {
          return prevented;
        },
        preventDefault: (): void => {
          prevented = true;
        },
      };
      for (const listener of globalListeners.get("keydown") ?? []) {
        listener(event);
      }
    },
    restoreGlobals: (): void => {
      for (const [name, descriptor] of savedGlobals) {
        if (descriptor) {
          Object.defineProperty(globalThis, name, descriptor);
        } else {
          Reflect.deleteProperty(globalThis, name);
        }
      }
    },
  };
}

void describe("mountExplorerUi", () => {
  void it("mounts viewport, HUD surfaces, shortcuts dialog, and tears down cleanly", () => {
    const fixture = createExplorerUiFixture();
    const messages: ClientMessage[] = [];
    const overlayResizes: OverlayResize[] = [];
    const transport: RenderTransport = {
      sendClientMessage: message => {
        messages.push(message);
      },
      sendOverlayResize: resize => {
        overlayResizes.push(resize);
      },
      sendIndicatorSettings: () => {},
    };

    try {
      const store = new AppStateStore(createInitialAppState(SAMPLE_INIT));
      const dispose = mountExplorerUi({
        pads: new PadController(),
        store,
        transport,
        viewportStage: fixture.stage as unknown as HTMLElement,
        maxPixels: 480_000,
        threadsNotice: "Single-threaded fallback",
      });

      assert.equal(overlayResizes.length, 1);
      assert.deepEqual(messages[0], { type: CLIENT_RESIZE, width: 800, height: 600 });

      fixture.settingsButton.dispatch("click");
      assert.equal(fixture.settingsPane.classList.has("hidden"), false);
      assert.equal(fixture.settingsButton.attributes.get("aria-expanded"), "true");
      fixture.dispatchGlobalKeyDown("Escape");
      assert.equal(fixture.settingsPane.classList.has("hidden"), true);
      assert.equal(fixture.settingsButton.focusCount, 1);

      fixture.resetButton.dispatch("click");
      assert.deepEqual(messages[1], { type: CLIENT_RESET_VIEW });

      const fractalSelect = fixture.settingsPane
        .querySelector("#fractal-settings")
        ?.querySelector("select");
      assert.ok(fractalSelect);
      fractalSelect.value = FRACTAL_JULIA;
      fractalSelect.dispatch("change");
      assert.equal(messages[2]?.type, CLIENT_FRACTAL_SETTINGS);
      assert.deepEqual(messages[3], { type: CLIENT_RESET_VIEW });

      const dialog = fixture.body.querySelector("#shortcuts-dialog");
      assert.ok(dialog);
      assert.equal(dialog.open, false);

      // Pressing ? toggles the shortcuts modal open and suppresses canvas reset while open.
      fixture.dispatchGlobalKeyDown("?");
      assert.equal(dialog.open, true);
      assert.equal(fixture.helpButton.attributes.get("aria-expanded"), "true");
      fixture.dispatchGlobalKeyDown("r");
      assert.equal(messages.length, 4);

      // Pressing ? again closes the dialog and restores focus to #viewport-stage.
      fixture.dispatchGlobalKeyDown("?");
      assert.equal(dialog.open, false);
      assert.equal(fixture.stage.focusCount, 1);

      dispose();

      assert.equal(fixture.globalListeners.get("keydown")?.size ?? 0, 0);
      assert.equal(fixture.globalListeners.get("resize")?.size ?? 0, 0);
      assert.equal(fixture.stage.listeners.get("pointerdown")?.size ?? 0, 0);
    } finally {
      fixture.restoreGlobals();
    }
  });
});
