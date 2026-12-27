import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { END, FREQUENCY, START, type PadMessage } from "./bandtable_api.ts";
import { CheckpointBells, mixChord, startChord } from "./harmony.ts";

void describe("Bandtable pad arrangement", () => {
  void it("configures Church and starts one quiet, uniquely keyed chord", () => {
    const messages: PadMessage[] = [];
    startChord(message => {
      messages.push(message);
    });
    assert.deepEqual(messages[0], { type: "kernel", kernel: 1 });
    const play = messages.at(-1);
    assert.ok(play?.type === "play");
    const room = messages.filter(message => message.type === "reverb");
    assert.deepEqual(
      room.map(({ value }) => value),
      [1, 0.35, 4.5, 2.5, 0.035, 1.3],
    );
    const notes = play.notes;
    assert.equal(new Set(notes.map(note => note.key)).size, 13);
    assert.equal(notes.filter(note => note.patch < 4).length, 8);
    assert.deepEqual(
      notes.slice(8).map(note => note[FREQUENCY]),
      [6, 9, 20 / 3, 10, 8].map(ratio => (440 / 3) * ratio),
    );
    const gains = messages.filter(message => message.type === "param" && message.param === 0);
    assert.equal(gains.length, 9);
    for (const note of notes) {
      assert.equal(note[START], 0);
      assert.equal(note[END], Number.MAX_SAFE_INTEGER);
      if (note.patch < 4) assert.ok(note[FREQUENCY] >= 70 && note[FREQUENCY] < 400);
      const gain = gains[note.patch];
      assert.ok(gain?.type === "param");
      assert.equal(gain.patch, note.patch);
      assert.equal(gain.value, 0);
    }
  });

  void it("changes the voicing without replaying notes or resetting the room", () => {
    const dark = gainsAt(-Math.PI / 2, 0, 1);
    const bright = gainsAt(Math.PI / 2, 0, 1);
    assert.ok((dark[0] ?? 0) > (bright[0] ?? 0));
    assert.equal(dark[3], 0);
    assert.ok((bright[3] ?? 0) > 0.5);
    assert.notDeepEqual(gainsAt(0, 0, 1), gainsAt(0, 8, 1));
    assert.deepEqual(gainsAt(2, 4, 0), [0, 0, 0, 0]);
  });
});

function gainsAt(color: number, time: number, level: number): number[] {
  const gains: number[] = [];
  mixChord(
    message => {
      assert.ok(message.type === "param" && message.param === 0);
      assert.ok(message.value >= 0 && message.value <= 1);
      gains[message.patch] = message.value;
    },
    color,
    time,
    level,
  );
  return gains;
}

void it("coalesces pass bursts and lets different bells overlap at one-second intervals", () => {
  const bells = new CheckpointBells();
  const strikes: number[] = [];
  const gains = new Map<number, number>();

  const send = (message: PadMessage): void => {
    assert.ok(message.type === "param" && message.param === 0);
    if (message.value === 0.68) strikes.push(message.patch);
    gains.set(message.patch, message.value);
  };

  bells.checkpoint(5, 0);
  bells.cancelPending();
  bells.update(send, 1);
  assert.equal(gains.size, 0);
  bells.checkpoint(5, 2);
  bells.checkpoint(6, 2);
  bells.update(send, 2);
  bells.checkpoint(7, 2.99);
  bells.update(send, 2.99);
  assert.deepEqual(strikes, [6]);
  bells.checkpoint(9, 3);
  bells.update(send, 3);
  assert.deepEqual(strikes, [6, 8]);
  const tail = gains.get(6);
  assert.ok(tail && tail < 0.68);
  bells.update(send, 7);
  assert.deepEqual([...gains.values()], [0, 0]);
});
