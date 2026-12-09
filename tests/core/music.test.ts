import test from "node:test";
import assert from "node:assert/strict";
import {
  beatsPerBar,
  formatBarBeat,
  pitchClassToName,
  pitchToName,
} from "../../src/core/music/theory.js";
import {
  clampMelodyDensity,
  enforceGaps,
  runMelodyValidators,
} from "../../src/core/music/validators.js";
import { classifyDrumPad, expandDrumPattern } from "../../src/core/music/drums.js";

test("music theory formats rootNote pitch classes and non-4/4 time signatures accurately", () => {
  assert.equal(pitchToName(60), "C3");
  assert.equal(pitchToName(36), "C1");
  assert.equal(pitchClassToName(0), "C");
  assert.equal(pitchClassToName(9), "A");
  assert.equal(beatsPerBar({ numerator: 4, denominator: 4 }), 4);
  assert.equal(beatsPerBar({ numerator: 3, denominator: 4 }), 3);
  assert.equal(beatsPerBar({ numerator: 6, denominator: 8 }), 3);
  assert.equal(beatsPerBar({ numerator: 7, denominator: 8 }), 3.5);
  assert.equal(formatBarBeat(3, { numerator: 3, denominator: 4 }), "bar 2 beat 1.0");
});

test("polyphonic validators preserve full chord durations and voicings", () => {
  const cm9Chord = [
    { pitch: 48, startTime: 0, duration: 3.5, velocity: 90 },
    { pitch: 55, startTime: 0, duration: 3.5, velocity: 85 },
    { pitch: 58, startTime: 0, duration: 3.5, velocity: 82 },
    { pitch: 62, startTime: 0, duration: 3.5, velocity: 80 },
    { pitch: 50, startTime: 4, duration: 3.5, velocity: 88 },
    { pitch: 56, startTime: 4, duration: 3.5, velocity: 84 },
    { pitch: 60, startTime: 4, duration: 3.5, velocity: 80 },
  ];

  const gapped = enforceGaps(cm9Chord, 0.125);
  assert.equal(gapped.length, 7);
  // Every voice of bar 1 chord keeps full 3.5 beat sustain
  for (const note of gapped.filter((n) => n.startTime === 0)) {
    assert.equal(note.duration, 3.5);
  }

  // Onset-cluster density clamp keeps 4-note chords intact even when 12 notes exist across 3 beats
  const threeChordsInOneBar = [
    ...[48, 52, 55, 59].map((p) => ({ pitch: p, startTime: 0, duration: 1, velocity: 90 })),
    ...[50, 53, 57, 60].map((p) => ({ pitch: p, startTime: 1, duration: 1, velocity: 88 })),
    ...[52, 55, 59, 62].map((p) => ({ pitch: p, startTime: 2, duration: 1, velocity: 86 })),
  ];
  const clamped = clampMelodyDensity(threeChordsInOneBar, 4);
  assert.equal(clamped.length, 12);

  // Full validator pipeline snaps out-of-key chord tone (E=52 -> D#=51 or F=53 in C Minor) while preserving chord duration
  const res = runMelodyValidators(cm9Chord.concat([{ pitch: 64, startTime: 8, duration: 2, velocity: 80 }]), {
    scaleMode: true,
    scaleName: "Minor",
    rootNote: 0,
    scaleIntervals: [0, 2, 3, 5, 7, 8, 10],
    maxOnsetsPerBar: 8,
  });
  assert.equal(res.notes.length, 8);
  assert.equal(res.stats.scaleSnapped, 1);
  assert.equal(res.notes[0]!.duration, 3.5);
});

test("drum expander honors custom pad roles, 3/4 time signatures, and intentional 0.01-beat flams", () => {
  const padRoles = new Map([
    [36, classifyDrumPad("Kick-808")],
    [37, classifyDrumPad("Cowbell-Latin")], // MIDI 37 is NOT a snare on this custom kit!
    [38, classifyDrumPad("Snare-Tight")],
    [39, classifyDrumPad("Clap-Crisp")],
  ]);

  const notes = expandDrumPattern(
    {
      base_pattern: {
        hits: [
          { pitch: 36, beat: 0, velocity: 115 },
          { pitch: 38, beat: 1, velocity: 105 },
          { pitch: 37, beat: 1, velocity: 90 }, // Cowbell at beat 1 must NOT be deleted by snare dedup!
          { pitch: 39, beat: 2, velocity: 100 },
          { pitch: 38, beat: 2.01, velocity: 85 }, // Intentional 0.01-beat flam preserved
          { pitch: 39, beat: 2.001, velocity: 70 }, // Unintentional <0.008 duplicate dropped
        ],
      },
      variation_bars: [],
    },
    6, // 2 bars in 3/4
    { numerator: 3, denominator: 4 },
    padRoles,
  );

  // Bar 0 + Bar 1 in 3/4 (3 beats/bar)
  assert.equal(notes.some((n) => n.pitch === 37 && n.startTime === 1), true);
  assert.equal(notes.some((n) => n.pitch === 37 && n.startTime === 4), true);
  assert.equal(notes.some((n) => n.pitch === 38 && Math.abs(n.startTime - 2.01) < 0.0005), true);
  assert.equal(notes.some((n) => n.pitch === 39 && Math.abs(n.startTime - 2.001) < 0.0005), false);
});
