import { type AppStateStore } from "../core_protocol/app_state.ts";
import { assert } from "../core_protocol/assert.ts";
import { ExplorerCommands } from "../core_protocol/explorer_commands.ts";
import { type RenderTransport } from "../core_protocol/render_transport.ts";
import { type PadController } from "./audio/pads.ts";
import { createShortcutsDialog } from "./hud/shortcuts_dialog_dom.ts";
import { HudSurfaceCoordinator } from "./hud/surface_coordinator.ts";
import { initializeKeyboardController } from "./input/keyboard_controller.ts";
import { initializePointerController } from "./input/pointer_controller.ts";
import { SHORTCUT_SECTIONS } from "./input/shortcut_registry.ts";
import { initializeSettingsController } from "./settings/controller.ts";
import { Viewport } from "./viewport.ts";

export interface MountExplorerUiOptions {
  readonly pads?: PadController | undefined;
  readonly store: AppStateStore;
  readonly transport: RenderTransport;
  readonly viewportStage: HTMLElement;
  readonly maxPixels?: number | undefined;
  readonly threadsNotice?: string | undefined;
}

export function mountExplorerUi(options: MountExplorerUiOptions): () => void {
  const { pads } = options;
  const disposeSound = pads?.bind(options.store);
  const navigation: RenderTransport = pads
    ? {
        ...options.transport,
        sendClientMessage(message) {
          options.transport.sendClientMessage(message);
          pads.navigate(message);
        },
      }
    : options.transport;
  const viewport = new Viewport(options.transport, options.maxPixels);
  // Register pointer marquee Escape handling before HudSurfaceCoordinator so cancelling an
  // active marquee prevents Escape from dismissing an open panel.
  const disposePointer = initializePointerController(navigation, options.viewportStage, viewport);
  const commands = new ExplorerCommands(options.store, options.transport);
  const { surfaces, disposeHud } = mountHudSurfaces(commands);

  const disposeKeyboard = initializeKeyboardController(
    navigation,
    options.viewportStage,
    viewport,
    {
      isModalOpen: () => surfaces.hasOpenModal(),
      onResetView: () => {
        commands.resetView();
      },
      onToggleShortcuts: () => {
        surfaces.toggleDialog("shortcuts");
      },
    },
  );
  const disposeSettings = initializeSettingsController(options.store, options.transport, viewport, {
    commands,
    ...(options.threadsNotice ? { threadsNotice: options.threadsNotice } : {}),
  });
  return (): void => {
    disposeSound?.();
    disposeSettings();
    disposeKeyboard();
    disposeHud();
    disposePointer();
    viewport.dispose();
  };
}

function mountHudSurfaces(commands: ExplorerCommands): {
  readonly surfaces: HudSurfaceCoordinator;
  readonly disposeHud: () => void;
} {
  const abort = new AbortController();
  const helpButton = document.querySelector<HTMLButtonElement>("#help-button");
  const settingsButton = document.querySelector<HTMLButtonElement>("#settings-button");
  const resetViewButton = document.querySelector<HTMLButtonElement>("#reset-view-button");
  const settingsPane = document.querySelector<HTMLDivElement>("#settings-pane");
  assert(
    helpButton && settingsButton && resetViewButton && settingsPane,
    "Required HUD elements not found in the DOM",
  );

  resetViewButton.addEventListener(
    "click",
    () => {
      commands.resetView();
    },
    { signal: abort.signal },
  );

  const surfaces = new HudSurfaceCoordinator();
  surfaces.registerPanel({
    id: "settings",
    button: settingsButton,
    panel: settingsPane,
  });
  const shortcutsDialog = createShortcutsDialog(SHORTCUT_SECTIONS, abort.signal);
  settingsPane.after(shortcutsDialog);
  surfaces.registerDialog({
    id: "shortcuts",
    dialog: shortcutsDialog,
    trigger: helpButton,
  });

  return {
    surfaces,
    disposeHud: (): void => {
      shortcutsDialog.remove();
      abort.abort();
      surfaces.dispose();
    },
  };
}
