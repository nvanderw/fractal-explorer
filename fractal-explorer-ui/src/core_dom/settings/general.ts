import { type AppStateStore, type AppStateView } from "../../core_protocol/app_state.ts";
import { type AppStateSnapshot, type PanelThemeState } from "../../core_protocol/app_state_api.ts";
import { assert } from "../../core_protocol/assert.ts";
import { HAS_PADS } from "../audio/pads.ts";
import { type Viewport } from "../viewport.ts";
import {
  createCheckboxSettingRow,
  createColorSettingRow,
  createSliderSetting,
  createStatusNote,
} from "./controls_dom.ts";

export function mountGeneralSettings(
  store: AppStateStore,
  viewport: Viewport,
  signal: AbortSignal,
): AppStateView {
  const panelThemeSettings = document.querySelector<HTMLFieldSetElement>("#panel-theme-settings");
  const displaySettings = document.querySelector<HTMLFieldSetElement>("#display-settings");

  assert(
    panelThemeSettings && displaySettings,
    "Required general settings elements not found in the DOM",
  );

  const sound = HAS_PADS ? mountSoundSettings(store, signal) : undefined;
  const syncTheme = mountPanelThemeSettings(panelThemeSettings, store, signal);
  const highDpiControl = createCheckboxSettingRow(
    "HiDPI (Native Pixels):",
    store.getSnapshot().highDpi,
    checked => {
      store.setHighDpi(checked);
    },
    signal,
  );
  displaySettings.append(highDpiControl.element);

  return {
    sync: (state: AppStateSnapshot): void => {
      sound?.sync(state);
      syncTheme(state.panelTheme);
      highDpiControl.sync(state.highDpi);
      viewport.setHighDpi(state.highDpi);
    },
  };
}

function mountSoundSettings(store: AppStateStore, signal: AbortSignal): AppStateView {
  const group = document.querySelector<HTMLFieldSetElement>("#sound-settings");
  assert(group, "Missing sound settings");
  const pads = createCheckboxSettingRow(
    "Ambient pads",
    false,
    enabled => {
      store.setPads(enabled ? "on" : "off");
    },
    signal,
  );
  const volume = createSliderSetting(
    "Volume (%)",
    { min: 0, max: 100, step: 1 },
    store.getSnapshot().padVolume,
    value => {
      store.setPadVolume(value);
    },
    signal,
  );
  const note = createStatusNote("");
  note.setAttribute("role", "status");
  group.append(pads.element, volume.element, note);
  group.classList.remove("hidden");
  return {
    sync: state => {
      pads.sync(state.pads === "on");
      volume.sync(state.padVolume);
      const message =
        state.pads === "unavailable"
          ? "Sound couldn't start. Check browser audio permissions and try again."
          : "Zoom to shift the harmony. Soft bells mark occasional rendering milestones.";
      if (note.textContent !== message) note.textContent = message;
    },
  };
}

function mountPanelThemeSettings(
  container: HTMLFieldSetElement,
  store: AppStateStore,
  signal: AbortSignal,
): (theme: PanelThemeState) => void {
  const initial = store.getSnapshot().panelTheme;
  const opacityControl = createSliderSetting(
    "Opacity:",
    { min: 0, max: 100, step: 1 },
    initial.opacity,
    opacity => {
      store.setPanelTheme({ opacity });
    },
    signal,
  );
  const backgroundColorControl = createColorSettingRow(
    "Background:",
    initial.background,
    background => {
      store.setPanelTheme({ background });
    },
    signal,
  );
  const foregroundColorControl = createColorSettingRow(
    "Text:",
    initial.foreground,
    foreground => {
      store.setPanelTheme({ foreground });
    },
    signal,
  );
  container.append(
    opacityControl.element,
    backgroundColorControl.element,
    foregroundColorControl.element,
  );

  let appliedOpacity: number | undefined = undefined;
  let appliedBackground: string | undefined = undefined;
  let appliedForeground: string | undefined = undefined;

  return (theme: PanelThemeState): void => {
    opacityControl.sync(theme.opacity);
    backgroundColorControl.sync(theme.background);
    foregroundColorControl.sync(theme.foreground);
    if (appliedOpacity !== theme.opacity) {
      appliedOpacity = theme.opacity;
      document.documentElement.style.setProperty(
        "--color-bg-opacity",
        `${theme.opacity.toString()}%`,
      );
    }
    if (appliedBackground !== theme.background) {
      appliedBackground = theme.background;
      document.documentElement.style.setProperty("--color-bg-base", theme.background);
    }
    if (appliedForeground !== theme.foreground) {
      appliedForeground = theme.foreground;
      document.documentElement.style.setProperty("--color-fg", theme.foreground);
    }
  };
}
