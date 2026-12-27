import { PASS_COUNT, type ServerMessage } from "../core_protocol/protocol_api.ts";
import { type FrameProgress } from "./frame_decoder.ts";
import {
  WORKER_RENDER_ACTIVITY,
  WORKER_PASS_COMPLETE,
  type WorkerPassComplete,
  type WorkerMessage,
  type WorkerRenderActivity,
} from "./worker_api.ts";

export function parseServerMessage(raw: string): ServerMessage {
  const parsed: unknown = JSON.parse(raw);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Rust server serializes verified ServerMessage DTOs over authenticated WebSocket
  return parsed as ServerMessage;
}

export function readServerMessage(event: MessageEvent<unknown>): ServerMessage {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Dedicated worker forwards verified ServerMessage objects to main thread
  return event.data as ServerMessage;
}

export function readWorkerMessage(event: MessageEvent<unknown>): WorkerMessage {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Main thread posts typed WorkerMessage payloads via createWorkerRenderTransport and typed envelopes
  return event.data as WorkerMessage;
}

export function dispatchRenderProgress(
  data: unknown,
  wakeLock: { setActive(active: boolean): void },
  sound: { checkpoint(pass: number): void; setRendering(active: boolean): void } | undefined,
): boolean {
  const activity = parseWorkerRenderActivity(data);
  if (activity) {
    wakeLock.setActive(activity.active);
    sound?.setRendering(activity.active);
    return true;
  }
  const pass = parseCompletedPass(data);
  if (pass === undefined) return false;
  sound?.checkpoint(pass);
  return true;
}

export function parseWorkerRenderActivity(data: unknown): WorkerRenderActivity | undefined {
  if (typeof data !== "object" || !data || !("type" in data)) {
    return undefined;
  }
  if (data.type !== WORKER_RENDER_ACTIVITY || !("active" in data)) {
    return undefined;
  }
  return typeof data.active === "boolean"
    ? { type: WORKER_RENDER_ACTIVITY, active: data.active }
    : undefined;
}

// Completed bits are the passes cleared by every active worker. Fold skipped frames into
// the finest new milestone and ignore acknowledgements for superseded camera commands.
export class PassTracker {
  #renderId = 0;
  #highest = -1;

  public reset(): void {
    this.#highest = -1;
  }

  public take(frame: FrameProgress, expected: number): WorkerPassComplete | undefined {
    if (frame.acknowledgedSeq !== expected || frame.completedPasses === 0) return undefined;
    const pass = 31 - Math.clz32(frame.completedPasses);
    if (pass < 5 && frame.completedPasses !== frame.enabledPasses) return undefined;
    if (this.#renderId === frame.renderId && pass <= this.#highest) return undefined;
    this.#renderId = frame.renderId;
    this.#highest = pass;
    return { type: WORKER_PASS_COMPLETE, pass };
  }
}

export function parseCompletedPass(data: unknown): number | undefined {
  if (
    typeof data !== "object"
    || !data
    || !("type" in data)
    || data.type !== WORKER_PASS_COMPLETE
    || !("pass" in data)
  )
    return undefined;
  const pass = data.pass;
  return typeof pass === "number" && Number.isInteger(pass) && pass >= 0 && pass < PASS_COUNT
    ? pass
    : undefined;
}
