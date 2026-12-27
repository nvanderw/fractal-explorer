// Bandtable web-v0.1.0 AudioWorklet messages. The synth uses seconds for note timing.
export const FREQUENCY = "frequency_hz";
export const START = "start_seconds";
export const END = "end_seconds";

export interface PadNote {
  readonly key: number;
  readonly patch: number;
  readonly velocity: number;
  readonly [FREQUENCY]: number;
  readonly [START]: number;
  readonly [END]: number;
}

export type PadMessage =
  | { readonly type: "kernel"; readonly kernel: number }
  | { readonly type: "reverb"; readonly param: number; readonly value: number }
  | {
      readonly type: "param";
      readonly patch: number;
      readonly param: number;
      readonly value: number;
    }
  | {
      readonly type: "play";
      readonly notes: readonly PadNote[];
      readonly tempos: readonly never[];
      readonly offsetSeconds: number;
    };
