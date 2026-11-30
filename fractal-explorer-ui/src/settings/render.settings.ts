import { type ServerInit, type WorkerMessage } from "../api.ts";
import { assert } from "../assert.ts";
import * as Message from "../message.types.ts";
import * as Strategy from "../strategy.types.ts";
import {
  createCheckboxMaskSetting,
  createCheckboxSettingRow,
  createLogSliderSetting,
  createSelectSetting,
  createSliderSetting,
} from "./ui.utils.ts";

const LABEL_FLOOD_FILL_BREADTH_FIRST = "Flood Fill (Breadth-First)";
const LABEL_FLOOD_FILL_DEPTH_FIRST = "Flood Fill (Depth-First)";
const LABEL_MARIANI_SILVER = "Mariani-Silver (Quadtree)";
const LABEL_SCANLINE = "Scanline";
const MIN_ITERATIONS = 1;
const MAX_ITERATIONS = 1_000_000;

const STRATEGY_OPTIONS: [Strategy.RenderStrategyType, string][] = [
  [Strategy.FLOOD_FILL_BREADTH_FIRST, LABEL_FLOOD_FILL_BREADTH_FIRST],
  [Strategy.FLOOD_FILL_DEPTH_FIRST, LABEL_FLOOD_FILL_DEPTH_FIRST],
  [Strategy.MARIANI_SILVER, LABEL_MARIANI_SILVER],
  [Strategy.SCANLINE, LABEL_SCANLINE],
];

const PASS_OPTIONS: readonly (readonly [number, string])[] = [
  [0, "1/4096"],
  [1, "1/256"],
  [2, "1/64"],
  [3, "1/16"],
  [4, "1/4"],
  [5, "1x"],
  [6, "4x"],
  [7, "16x"],
  [8, "64x"],
  [9, "256x"],
  [10, "1024x"],
  [11, "4096x"],
];

function createGpuSetting(worker: Worker, enabled: boolean): HTMLDivElement {
  return createCheckboxSettingRow("Use GPU:", enabled, nextEnabled => {
    const message: WorkerMessage = { type: Message.GPU_SETTINGS, enabled: nextEnabled };
    worker.postMessage(message);
  });
}

export function mountRenderSettings(worker: Worker, init: ServerInit): void {
  const renderSettings = document.querySelector<HTMLFieldSetElement>("#render-settings");
  assert(renderSettings, "Required render settings element not found in the DOM");

  let maxIterations = init.maxIterations;
  let strategy = init.strategy;
  let passMask = init.passMask;

  const sendRenderSettings = (): void => {
    const message: WorkerMessage = {
      type: Message.RENDER_SETTINGS,
      maxIterations,
      strategy,
      passMask,
    };
    worker.postMessage(message);
  };

  const strategySetting = createSelectSetting("Render Strategy:", STRATEGY_OPTIONS, strategy, nextStrategy => {
    strategy = nextStrategy;
    sendRenderSettings();
  });
  const maxIterationsSetting = createLogSliderSetting(
    "Max Iterations:",
    MIN_ITERATIONS,
    MAX_ITERATIONS,
    maxIterations,
    nextMaxIterations => {
      maxIterations = nextMaxIterations;
      sendRenderSettings();
    },
  );
  const samplingSetting = createCheckboxMaskSetting("Sampling:", PASS_OPTIONS, passMask, nextPassMask => {
    passMask = nextPassMask;
    sendRenderSettings();
  });
  const threadsSetting = createSliderSetting(
    "Threads:",
    [1, init.threads.maxThreads, 1],
    init.threads.threadCount,
    threadCount => {
      const message: WorkerMessage = {
        type: Message.THREAD_SETTINGS,
        threadCount,
      };
      worker.postMessage(message);
    },
  );

  renderSettings.append(strategySetting, maxIterationsSetting, samplingSetting, threadsSetting);
  if (init.gpu.available) {
    renderSettings.append(createGpuSetting(worker, init.gpu.enabled));
  }
}
