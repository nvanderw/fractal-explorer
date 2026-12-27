import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { END, FREQUENCY, START, type PadMessage } from "./bandtable_api.ts";
import { mixChord, startChord } from "./harmony.ts";

void describe("Bandtable pad arrangement", () => {
  void it("configures Church and starts one quiet, uniquely keyed chord", () => {
    const messages: PadMessage[] = [];
    startChord(message => {
      messages.push(message);
    });
    const play = messages.at(-1);
    assert.ok(play?.type === "play");
    const room = messages.filter(message => message.type === "reverb");
    assert.deepEqual(
      room.map(({ value }) => value),
      [1, 0.35, 4.5, 2.5, 0.035, 1.3],
    );
    const notes = play.notes;
    assert.equal(new Set(notes.map(note => note.key)).size, 8);
    const gains = messages.filter(message => message.type === "param" && message.param === 0);
    assert.equal(gains.length, 4);
    for (const note of notes) {
      assert.equal(note[START], 0);
      assert.equal(note[END], Number.MAX_SAFE_INTEGER);
      assert.ok(note[FREQUENCY] >= 70 && note[FREQUENCY] < 400);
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
