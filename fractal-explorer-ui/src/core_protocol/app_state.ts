import {
  type AppStateSnapshot,
  DEFAULT_JULIA_CX,
  DEFAULT_JULIA_CY,
  DEFAULT_PANEL_BACKGROUND_COLOR,
  DEFAULT_PANEL_FOREGROUND_COLOR,
  DEFAULT_PANEL_OPACITY,
  type JuliaParams,
  type PanelThemeState,
} from "./app_state_api.ts";
import {
  CLIENT_COLOR_SETTINGS,
  CLIENT_FRACTAL_SETTINGS,
  CLIENT_RENDER_SETTINGS,
  CLIENT_THREAD_SETTINGS,
  type ColorStep,
  FRACTAL_JULIA,
  FRACTAL_MANDELBROT,
  type FractalDescriptor,
  type RenderStrategyDescriptor,
  type ServerInit,
} from "./protocol_api.ts";
import {
  DEFAULT_INDICATOR_SETTINGS,
  type RenderTransport,
  assertValidFadeDurationMs,
} from "./render_transport.ts";
import { type IndicatorSettings, type OverlayColorMode } from "./transport_api.ts";

export type AppStateSource = "local" | "server";

export type AppStateListener = (
  next: AppStateSnapshot,
  previous: AppStateSnapshot,
  source: AppStateSource,
) => void;

export interface AppStateView {
  readonly sync: (state: AppStateSnapshot) => void;
}

export interface PanelThemePatch {
  readonly opacity?: number | undefined;
  readonly background?: string | undefined;
  readonly foreground?: string | undefined;
}

export interface IndicatorSettingsPatch {
  readonly highContrast?: boolean | undefined;
  readonly renderIndicator?: boolean | undefined;
  readonly cursorTrails?: boolean | undefined;
  readonly activeRegions?: boolean | undefined;
  readonly splitIndicator?: boolean | undefined;
  readonly completionIndicator?: boolean | undefined;
  readonly colorMode?: OverlayColorMode | undefined;
  readonly fadeDurationMs?: number | undefined;
}

export interface RenderSettingsPatch {
  readonly maxIterations?: number | undefined;
  readonly strategy?: RenderStrategyDescriptor | undefined;
  readonly passMask?: number | undefined;
}

export function createInitialAppState(init: ServerInit): AppStateSnapshot {
  const lastJulia: JuliaParams =
    init.fractal.fractal === FRACTAL_JULIA
      ? { cx: init.fractal.cx, cy: init.fractal.cy }
      : { cx: DEFAULT_JULIA_CX, cy: DEFAULT_JULIA_CY };
  const palette = clonePalette(init.palette);
  return {
    panelTheme: {
      opacity: DEFAULT_PANEL_OPACITY,
      background: DEFAULT_PANEL_BACKGROUND_COLOR,
      foreground: DEFAULT_PANEL_FOREGROUND_COLOR,
    },
    pads: "off",
    padVolume: 35,
    highDpi: true,
    indicators: DEFAULT_INDICATOR_SETTINGS,
    fractal: cloneFractal(init.fractal),
    lastJulia,
    maxIterations: init.maxIterations,
    strategy: init.strategy,
    passMask: init.passMask,
    threads: {
      maxThreads: init.threads.maxThreads,
      threadCount: init.threads.threadCount,
    },
    palette,
    selectedColorIndex: palette.length > 0 ? palette.length - 1 : undefined,
  };
}

export function reconcileServerInit(current: AppStateSnapshot, init: ServerInit): AppStateSnapshot {
  const lastJulia: JuliaParams =
    init.fractal.fractal === FRACTAL_JULIA
      ? { cx: init.fractal.cx, cy: init.fractal.cy }
      : current.lastJulia;
  const palette = clonePalette(init.palette);
  const selectedColorIndex = clampSelectedColorIndex(current.selectedColorIndex, palette.length);
  return {
    ...current,
    fractal: cloneFractal(init.fractal),
    lastJulia,
    maxIterations: init.maxIterations,
    strategy: init.strategy,
    passMask: init.passMask,
    threads: {
      maxThreads: init.threads.maxThreads,
      threadCount: init.threads.threadCount,
    },
    palette,
    selectedColorIndex,
  };
}

export function bindTransportSync(store: AppStateStore, transport: RenderTransport): () => void {
  return store.subscribe((next, previous, source) => {
    if (source !== "local") return;
    if (next.fractal !== previous.fractal) {
      transport.sendClientMessage({
        type: CLIENT_FRACTAL_SETTINGS,
        fractal: next.fractal,
      });
    }
    if (
      next.maxIterations !== previous.maxIterations
      || next.strategy !== previous.strategy
      || next.passMask !== previous.passMask
    ) {
      transport.sendClientMessage({
        type: CLIENT_RENDER_SETTINGS,
        maxIterations: next.maxIterations,
        strategy: next.strategy,
        passMask: next.passMask,
      });
    }
    if (next.threads.threadCount !== previous.threads.threadCount) {
      transport.sendClientMessage({
        type: CLIENT_THREAD_SETTINGS,
        threadCount: next.threads.threadCount,
      });
    }
    if (next.palette !== previous.palette) {
      transport.sendClientMessage({
        type: CLIENT_COLOR_SETTINGS,
        palette: next.palette,
      });
    }
    if (next.indicators !== previous.indicators) {
      transport.sendIndicatorSettings(next.indicators);
    }
  });
}

export class AppStateStore {
  readonly #listeners = new Set<AppStateListener>();
  #state: AppStateSnapshot;
  #reducedMotionRestoreFadeMs: number | undefined = undefined;

  constructor(initialState: AppStateSnapshot) {
    this.#state = initialState;
  }

  public getSnapshot(): AppStateSnapshot {
    return this.#state;
  }

  public subscribe(listener: AppStateListener): () => void {
    this.#listeners.add(listener);
    return (): void => {
      this.#listeners.delete(listener);
    };
  }

  public applyServerInit(init: ServerInit): void {
    this.#commit(reconcileServerInit(this.#state, init), "server");
  }

  public setPanelTheme(patch: PanelThemePatch): void {
    const nextTheme: PanelThemeState = {
      opacity: patch.opacity ?? this.#state.panelTheme.opacity,
      background: patch.background ?? this.#state.panelTheme.background,
      foreground: patch.foreground ?? this.#state.panelTheme.foreground,
    };
    if (
      nextTheme.opacity === this.#state.panelTheme.opacity
      && nextTheme.background === this.#state.panelTheme.background
      && nextTheme.foreground === this.#state.panelTheme.foreground
    ) {
      return;
    }
    this.#commit({ ...this.#state, panelTheme: nextTheme }, "local");
  }

  public setPads(pads: AppStateSnapshot["pads"]): void {
    if (this.#state.pads === pads) return;
    this.#commit({ ...this.#state, pads }, "local");
  }

  public setPadVolume(padVolume: number): void {
    if (this.#state.padVolume === padVolume) return;
    this.#commit({ ...this.#state, padVolume }, "local");
  }

  public setHighDpi(highDpi: boolean): void {
    if (this.#state.highDpi === highDpi) return;
    this.#commit({ ...this.#state, highDpi }, "local");
  }

  public setIndicators(patch: IndicatorSettingsPatch): void {
    if (patch.fadeDurationMs !== undefined) {
      this.#reducedMotionRestoreFadeMs = undefined;
    }
    const current = this.#state.indicators;
    const nextIndicators = mergeIndicators(current, patch);
    if (indicatorsEqual(nextIndicators, current)) {
      return;
    }
    this.#commit({ ...this.#state, indicators: nextIndicators }, "local");
  }

  public applyReducedMotion(reduced: boolean): void {
    if (reduced) {
      const currentFade = this.#state.indicators.fadeDurationMs;
      if (currentFade !== 0) {
        this.#reducedMotionRestoreFadeMs = currentFade;
        this.#commit(
          {
            ...this.#state,
            indicators: { ...this.#state.indicators, fadeDurationMs: 0 },
          },
          "local",
        );
      }
      return;
    }
    const restoreFade = this.#reducedMotionRestoreFadeMs;
    this.#reducedMotionRestoreFadeMs = undefined;
    if (restoreFade !== undefined) {
      this.#commit(
        {
          ...this.#state,
          indicators: { ...this.#state.indicators, fadeDurationMs: restoreFade },
        },
        "local",
      );
    }
  }

  public setFractalKind(kind: FractalDescriptor["fractal"]): void {
    if (this.#state.fractal.fractal === kind) return;
    const fractal: FractalDescriptor =
      kind === FRACTAL_JULIA
        ? { fractal: FRACTAL_JULIA, cx: this.#state.lastJulia.cx, cy: this.#state.lastJulia.cy }
        : { fractal: FRACTAL_MANDELBROT };
    this.#commit({ ...this.#state, fractal }, "local");
  }

  public setJuliaParams(cx: number, cy: number): void {
    const current = this.#state.fractal;
    if (current.fractal === FRACTAL_JULIA && current.cx === cx && current.cy === cy) {
      return;
    }
    this.#commit(
      {
        ...this.#state,
        fractal: { fractal: FRACTAL_JULIA, cx, cy },
        lastJulia: { cx, cy },
      },
      "local",
    );
  }

  public setRenderSettings(patch: RenderSettingsPatch): void {
    const maxIterations = patch.maxIterations ?? this.#state.maxIterations;
    const strategy = patch.strategy ?? this.#state.strategy;
    const passMask = patch.passMask ?? this.#state.passMask;
    if (
      maxIterations === this.#state.maxIterations
      && strategy === this.#state.strategy
      && passMask === this.#state.passMask
    ) {
      return;
    }
    this.#commit({ ...this.#state, maxIterations, strategy, passMask }, "local");
  }

  public setThreadCount(threadCount: number): void {
    if (this.#state.threads.threadCount === threadCount) return;
    this.#commit(
      {
        ...this.#state,
        threads: {
          maxThreads: this.#state.threads.maxThreads,
          threadCount,
        },
      },
      "local",
    );
  }

  public setPalette(palette: readonly ColorStep[], selectedColorIndex: number | undefined): void {
    const cloned = clonePalette(palette);
    const clampedIndex = clampSelectedColorIndex(selectedColorIndex, cloned.length);
    this.#commit(
      {
        ...this.#state,
        palette: cloned,
        selectedColorIndex: clampedIndex,
      },
      "local",
    );
  }

  public selectColorIndex(index: number): void {
    const clamped = clampSelectedColorIndex(index, this.#state.palette.length);
    if (this.#state.selectedColorIndex === clamped) return;
    this.#commit({ ...this.#state, selectedColorIndex: clamped }, "local");
  }

  #commit(next: AppStateSnapshot, source: AppStateSource): void {
    const previous = this.#state;
    this.#state = next;
    for (const listener of this.#listeners) {
      listener(next, previous, source);
    }
  }
}

function mergeIndicators(
  current: IndicatorSettings,
  patch: IndicatorSettingsPatch,
): IndicatorSettings {
  const fadeDurationMs = patch.fadeDurationMs ?? current.fadeDurationMs;
  assertValidFadeDurationMs(fadeDurationMs);
  return {
    highContrast: patch.highContrast ?? current.highContrast,
    renderIndicator: patch.renderIndicator ?? current.renderIndicator,
    cursorTrails: patch.cursorTrails ?? current.cursorTrails,
    activeRegions: patch.activeRegions ?? current.activeRegions,
    splitIndicator: patch.splitIndicator ?? current.splitIndicator,
    completionIndicator: patch.completionIndicator ?? current.completionIndicator,
    colorMode: patch.colorMode ?? current.colorMode,
    fadeDurationMs,
  };
}

function indicatorsEqual(a: IndicatorSettings, b: IndicatorSettings): boolean {
  return (
    a.highContrast === b.highContrast
    && a.renderIndicator === b.renderIndicator
    && a.cursorTrails === b.cursorTrails
    && a.activeRegions === b.activeRegions
    && a.splitIndicator === b.splitIndicator
    && a.completionIndicator === b.completionIndicator
    && a.colorMode === b.colorMode
    && a.fadeDurationMs === b.fadeDurationMs
  );
}

function cloneFractal(fractal: FractalDescriptor): FractalDescriptor {
  return fractal.fractal === FRACTAL_JULIA
    ? { fractal: FRACTAL_JULIA, cx: fractal.cx, cy: fractal.cy }
    : { fractal: FRACTAL_MANDELBROT };
}

function clonePalette(palette: readonly ColorStep[]): readonly ColorStep[] {
  return palette.map(step => ({
    r: step.r,
    g: step.g,
    b: step.b,
    steps: step.steps,
  }));
}

function clampSelectedColorIndex(
  index: number | undefined,
  paletteLength: number,
): number | undefined {
  if (paletteLength <= 0) return undefined;
  if (index === undefined) return paletteLength - 1;
  return Math.max(0, Math.min(paletteLength - 1, Math.trunc(index)));
}
