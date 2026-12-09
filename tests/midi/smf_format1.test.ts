import assert from "node:assert/strict";
import test from "node:test";
import { decodeMidiFile, encodeMultiTrackMidiFile } from "../../src/core/midi/smf.js";

test("v2 SMF Format 1 round-trips multiple tracks, cue markers (FF 06), and CC events", () => {
  const buf = encodeMultiTrackMidiFile({
    bpm: 128,
    timeSignature: { numerator: 4, denominator: 4 },
    cuePoints: [
      { name: "Intro", time: 0 },
      { name: "Drop", time: 16 },
    ],
    tracks: [
      {
        name: "Drums",
        channel: 9,
        notes: [
          { pitch: 36, startTime: 0, duration: 0.25, velocity: 118 },
          { pitch: 38, startTime: 1, duration: 0.25, velocity: 108 },
        ],
      },
      {
        name: "Rhodes Chords",
        channel: 0,
        notes: [
          { pitch: 60, startTime: 0, duration: 2, velocity: 84 },
          { pitch: 64, startTime: 0, duration: 2, velocity: 82 },
          { pitch: 67, startTime: 0, duration: 2, velocity: 80 },
        ],
        cc: [
          { controller: 64, value: 127, beat: 0 },
          { controller: 64, value: 0, beat: 2 },
        ],
      },
    ],
  });

  const decoded = decodeMidiFile(buf);
  assert.equal(decoded.format, 1);
  assert.equal(decoded.bpm, 128);
  assert.equal(decoded.cuePoints.length, 2);
  assert.equal(decoded.cuePoints[1]!.name, "Drop");
  assert.equal(decoded.cuePoints[1]!.time, 16);
  assert.equal(decoded.tracks.length, 2);
  assert.equal(decoded.tracks[0]!.name, "Drums");
  assert.equal(decoded.tracks[0]!.notes.length, 2);
  assert.equal(decoded.tracks[1]!.name, "Rhodes Chords");
  assert.equal(decoded.tracks[1]!.notes.length, 3);
  assert.equal(decoded.tracks[1]!.cc.length, 2);
  assert.equal(decoded.tracks[1]!.cc[0]!.controller, 64);
  assert.equal(decoded.notes.length, 5);
});
