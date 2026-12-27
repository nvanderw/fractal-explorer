import { END, FREQUENCY, START, type PadMessage } from "./bandtable_api.ts";

type Send = (message: PadMessage) => void;

// Sparse changes from the default patch in Bandtable web-v0.1.0 (ABI 15).
// Warm pad, Choir pad and Soft FM pad with slower attacks and softer high partials.
const WARM = {
  2: 3, // morph
  6: 1, // filter mode
  7: 480, // filter cutoff
  8: 0.15, // filter resonance
  9: 0.4, // filter key track
  11: 6, // unison
  12: 14, // unison detune
  13: 0.9, // unison spread
  15: 1.6, // Amplitude attack
  16: 1, // Amplitude decay
  17: 0.9, // Amplitude sustain
  18: 3, // Amplitude release
  20: 1, // Envelope 2 on
  21: 1.5, // Envelope 2 attack
  22: 2, // Envelope 2 decay
  23: 0.6, // Envelope 2 sustain
  24: 3, // Envelope 2 release
  38: 1, // Slow oscillator 1 on
  39: 0.09, // Slow oscillator 1 rate
  40: 1, // Slow oscillator 1 shape
  57: 2, // Route 2 source
  59: 3, // Route 2 target
  60: 5, // Route 3 source
  61: 0.03, // Route 3 amount
  62: 3, // Route 3 target
  109: 0.6, // drift
};
const CHOIR = {
  2: 1, // morph
  6: 1, // filter mode
  7: 1900, // filter cutoff
  8: 0.05, // filter resonance
  9: 0.5, // filter key track
  11: 3, // unison
  13: 0.7, // unison spread
  15: 2, // Amplitude attack
  16: 0.8, // Amplitude decay
  17: 0.9, // Amplitude sustain
  18: 4, // Amplitude release
  38: 1, // Slow oscillator 1 on
  39: 0.08, // Slow oscillator 1 rate
  42: 1, // Slow oscillator 2 on
  45: 1, // Slow oscillator 2 fade
  57: 5, // Route 2 source
  60: 6, // Route 3 source
  61: 0.003, // Route 3 amount
  109: 0.3, // drift
  110: 2, // wave family
};
const SOFT = {
  2: 0, // morph
  11: 2, // unison
  12: 6, // unison detune
  15: 2, // Amplitude attack
  16: 1, // Amplitude decay
  17: 0.9, // Amplitude sustain
  18: 4, // Amplitude release
  20: 1, // Envelope 2 on
  21: 0.8, // Envelope 2 attack
  22: 2, // Envelope 2 decay
  24: 3, // Envelope 2 release
  57: 2, // Route 2 source
  58: 0.08, // Route 2 amount
  59: 8, // Route 2 target
  104: 0.6, // fm level
  105: 2, // fm ratio
  106: 0.45, // fm index
};

// Church: enabled, wet, bass and treble decay in seconds, pre-delay, room size.
const CHURCH = [1, 0.35, 4.5, 2.5, 0.035, 1.3];
const FEJER = 1;
const GAIN = 0;

// A drone and three interchangeable pairs, all from D major pentatonic.
// Pure ratios keep the upper voices consonant throughout the crossfade.
const ROOT = 220 / 3; // D2, tuned a fifth below A2.
const LAYERS = [
  { sound: WARM, ratios: [1, 1.5], velocity: 0.5 },
  { sound: SOFT, ratios: [2, 3], velocity: 0.38 },
  { sound: CHOIR, ratios: [2.5, 10 / 3], velocity: 0.32 },
  { sound: SOFT, ratios: [4.5, 5], velocity: 0.24 },
];

// Bandtable Bell's 3.5:1 FM pair. Keep these voices muted between strikes:
// a second play command would clear the sustaining chord and the room.
const BELL = { 2: 0, 104: 1, 105: 3.5, 106: 0.36 };
// A5, E6, B5, F-sharp 6 and D6 in the drone's tuning.
const BELLS = [
  { sound: { ...BELL, 1: -0.22 }, ratios: [12], velocity: 0.48 },
  { sound: { ...BELL, 1: 0.28 }, ratios: [18], velocity: 0.4 },
  { sound: { ...BELL, 1: -0.12 }, ratios: [40 / 3], velocity: 0.46 },
  { sound: { ...BELL, 1: -0.32 }, ratios: [20], velocity: 0.38 },
  { sound: { ...BELL, 1: 0.16 }, ratios: [16], velocity: 0.44 },
];

export class CheckpointBells {
  readonly #starts = new Map<number, number>();
  #lastStrike = -Infinity;
  #pending: number | undefined = undefined;
  #next = 0;

  public checkpoint(pass: number, now: number): void {
    if (now - this.#lastStrike >= 1) this.#pending = pass;
  }

  public cancelPending(): void {
    this.#pending = undefined;
  }

  public update(send: Send, now: number): void {
    if (this.#pending !== undefined) {
      this.#strike(this.#pending, now);
      this.#pending = undefined;
    }
    for (const [patch, start] of this.#starts) {
      const age = now - start;
      const value = age < 3.5 ? 0.68 * Math.exp(-age * 1.8) : 0;
      send({ type: "param", patch, param: GAIN, value });
      if (value === 0) this.#starts.delete(patch);
    }
  }

  #strike(pass: number, now: number): void {
    // Vary the starting pitch with pass depth, skipping any bell still ringing.
    for (let offset = 0; offset < BELLS.length; offset++) {
      const index = (this.#next + (pass % (BELLS.length - 1)) + offset) % BELLS.length;
      const patch = LAYERS.length + index;
      if (this.#starts.has(patch)) continue;
      this.#starts.set(patch, now);
      this.#next = (index + 1) % BELLS.length;
      this.#lastStrike = now;
      return;
    }
  }
}

export function startChord(send: Send): void {
  send({ type: "kernel", kernel: FEJER });
  for (const [param, value] of CHURCH.entries()) {
    send({ type: "reverb", param, value });
  }
  const notes = [...LAYERS, ...BELLS].flatMap(({ sound, ratios, velocity }, patch) => {
    send({ type: "param", patch, param: GAIN, value: 0 });
    for (const [id, value] of Object.entries(sound)) {
      send({ type: "param", patch, param: Number(id), value });
    }
    return ratios.map((ratio, index) => ({
      key: patch * 2 + index,
      patch,
      velocity,
      [FREQUENCY]: ROOT * ratio,
      [START]: 0,
      // A finite time beyond the synth's frame counter. Closing the context ends the drone.
      [END]: Number.MAX_SAFE_INTEGER,
    }));
  });
  send({ type: "play", notes, tempos: [], offsetSeconds: 0 });
}

export function mixChord(send: Send, color: number, seconds: number, level: number): void {
  for (const [patch, value] of layerLevels(color, seconds).entries()) {
    send({ type: "param", patch, param: GAIN, value: value * level });
  }
}

function layerLevels(color: number, seconds: number): readonly number[] {
  const light = (1 + Math.sin(color)) * 0.5;
  const breath = Math.sin(seconds * 0.31);
  return [
    0.72 - 0.18 * light,
    0.52 + 0.17 * breath,
    0.25 + 0.25 * Math.cos(color + seconds * 0.19),
    light * (0.52 - 0.08 * breath),
  ];
}
