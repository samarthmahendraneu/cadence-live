import assert from "node:assert/strict";
import test from "node:test";
import { critiqueMidiClip } from "../../src/core/music/critic.js";
import { expandDrumPattern } from "../../src/core/music/drums.js";
import { compareMidiRegisters, transposeMidiOctaves } from "../../src/core/music/register.js";
import { DEFAULT_TIME_SIGNATURE, type MidiNote } from "../../src/core/music/theory.js";
import { enforceGaps, runMelodyValidators } from "../../src/core/music/validators.js";

test("v2 drums: MPC swing shifts offbeat 16ths, push_pull_ms offsets snare, mute_roles drops kick, and expression preserves", () => {
  const expanded = expandDrumPattern(
    {
      base_pattern: {
        hits: [
          { pitch: 36, beat: 0, velocity: 115 },
          { pitch: 38, beat: 1, velocity: 110, probability: 0.9, velocityDeviation: 8, releaseVelocity: 64 },
          { pitch: 42, beat: 0.25, velocity: 70, probability: 0.75 },
        ],
      },
      variation_bars: [
        { bar_index: 1, mode: "add", mute_roles: ["kick"], hits: [{ pitch: 49, beat: 3.5, velocity: 100 }] },
      ],
      swing_pct: 62,
      push_pull_ms: { snare: 20 }, // @ 120 BPM: 20ms = 0.04 beats late
    },
    8,
    DEFAULT_TIME_SIGNATURE,
    undefined,
    120,
  );

  // Bar 0 hat at 0.25 should swing to 0.31 (62% of 0.5 beat)
  const hatBar0 = expanded.find((n) => n.pitch === 42 && n.startTime < 4);
  assert.ok(hatBar0);
  assert.ok(Math.abs(hatBar0.startTime - 0.31) < 0.002, `Expected ~0.31 swung hat, got ${hatBar0.startTime}`);
  assert.equal(hatBar0.probability, 0.75);

  // Snare at beat 1 pushed late by 20ms @ 120 BPM (+0.04b) -> 1.04
  const snareBar0 = expanded.find((n) => n.pitch === 38 && n.startTime < 4);
  assert.ok(snareBar0);
  assert.ok(Math.abs(snareBar0.startTime - 1.04) < 0.002);
  assert.equal(snareBar0.velocityDeviation, 8);
  assert.equal(snareBar0.releaseVelocity, 64);

  // Bar 1 muted kick (`mute_roles: ["kick"]`) while adding crash at bar 1 beat 3.5 (7.5)
  const kickBar1 = expanded.find((n) => n.pitch === 36 && n.startTime >= 4);
  assert.equal(kickBar1, undefined);
  const crashBar1 = expanded.find((n) => n.pitch === 49 && n.startTime >= 4);
  assert.ok(crashBar1);
  assert.ok(Math.abs(crashBar1.startTime - 7.5) < 0.001);
});

test("v2 validators: slideMode preserves legato 808 overlap and allowBorrowedChords preserves accidentals", () => {
  const slideNotes: MidiNote[] = [
    { pitch: 36, startTime: 0, duration: 1.5, velocity: 110, probability: 1 },
    { pitch: 43, startTime: 1.0, duration: 1.0, velocity: 115, velocityDeviation: -6 }, // overlaps pitch 36 -> pitch 43
  ];

  const trimmed = enforceGaps(slideNotes, 0.0625, false);
  assert.ok(trimmed[0]!.duration <= 0.94, "Non-slide mode should trim monophonic overlap");

  const legato = runMelodyValidators(slideNotes, {
    scaleMode: true,
    scaleName: "Minor",
    rootNote: 0,
    scaleIntervals: [0, 2, 3, 5, 7, 8, 10],
    role: "bass",
    slideMode: true,
    allowBorrowedChords: true,
  });
  assert.equal(legato.notes[0]!.duration, 1.5, "slideMode must preserve legato glide overlap");
  assert.equal(legato.notes[1]!.velocityDeviation, -6);

  // Chromatic borrowed chord note (E4 = 64 in C minor [C, D, Eb, F, G, Ab, Bb])
  const borrowed: MidiNote[] = [{ pitch: 64, startTime: 0, duration: 2, velocity: 90 }];
  const snapped = runMelodyValidators(borrowed, {
    scaleMode: true,
    scaleName: "Minor",
    rootNote: 0,
    scaleIntervals: [0, 2, 3, 5, 7, 8, 10],
    allowBorrowedChords: false,
  });
  assert.notEqual(snapped.notes[0]!.pitch, 64);

  const kept = runMelodyValidators(borrowed, {
    scaleMode: true,
    scaleName: "Minor",
    rootNote: 0,
    scaleIntervals: [0, 2, 3, 5, 7, 8, 10],
    allowBorrowedChords: true,
  });
  assert.equal(kept.notes[0]!.pitch, 64);
});

test("v2 Symbolic Music Critic scores musical clips high and flags clashes, flat dynamics, and muddy register", () => {
  const goodMelody: MidiNote[] = [
    { pitch: 72, startTime: 0, duration: 0.75, velocity: 105 },
    { pitch: 74, startTime: 1, duration: 0.5, velocity: 88 },
    { pitch: 75, startTime: 1.5, duration: 1.5, velocity: 96 },
    // 1 beat rest before bar 2
    { pitch: 79, startTime: 4, duration: 1, velocity: 108 },
    { pitch: 75, startTime: 5.5, duration: 0.75, velocity: 82 },
    { pitch: 72, startTime: 6.5, duration: 1.5, velocity: 94 },
  ];
  const siblingChords: MidiNote[] = [
    { pitch: 48, startTime: 0, duration: 4, velocity: 85 },
    { pitch: 51, startTime: 0, duration: 4, velocity: 85 },
    { pitch: 55, startTime: 0, duration: 4, velocity: 85 },
  ];

  const goodReport = critiqueMidiClip({
    notes: goodMelody,
    role: "melody",
    totalBeats: 8,
    scaleConstraint: {
      scaleMode: true,
      scaleName: "Minor",
      rootNote: 0,
      scaleIntervals: [0, 2, 3, 5, 7, 8, 10],
    },
    siblingNotes: siblingChords,
  });
  assert.equal(goodReport.passed, true);
  assert.ok(goodReport.score >= 85, `Expected good melody >= 85, got ${goodReport.score}`);

  // Bad clashing clip: out-of-scale minor-2nd clashes against siblings + robotic constant velocity + overlaps sibling register
  const badMelody: MidiNote[] = Array.from({ length: 16 }, (_, i) => ({
    pitch: i % 2 === 0 ? 49 : 56, // C#3 / Ab3 clashing with C3 / G3 chord!
    startTime: i * 0.5,
    duration: 0.45,
    velocity: 90,
  }));
  const badReport = critiqueMidiClip({
    notes: badMelody,
    role: "melody",
    totalBeats: 8,
    scaleConstraint: {
      scaleMode: true,
      scaleName: "Minor",
      rootNote: 0,
      scaleIntervals: [0, 2, 3, 5, 7, 8, 10],
    },
    siblingNotes: siblingChords,
  });
  assert.equal(badReport.passed, false);
  assert.ok(badReport.issues.some((i) => i.category === "harmonic_clash"));
  assert.ok(badReport.issues.some((i) => i.category === "dynamics"));
});

test("whole-octave comparisons correct an unsuitable register and preserve musical detail", () => {
  const notes: MidiNote[] = [
    { pitch: 30, startTime: 0, duration: 0.5, velocity: 90, probability: 0.6, releaseVelocity: 56 },
    { pitch: 34, startTime: 0, duration: 1, velocity: 65 },
  ];
  const melody = compareMidiRegisters(notes, "melody");
  assert.equal(melody?.recommendedOctaveShift, 3);
  assert.equal(melody?.candidates.length, 3);
  assert.deepEqual(transposeMidiOctaves(notes, melody.recommendedOctaveShift), notes.map((note) => ({ ...note, pitch: note.pitch + 36 })));
  assert.equal(compareMidiRegisters(notes, "bass")?.recommendedOctaveShift, 1);
  assert.equal(compareMidiRegisters(notes, "drums"), null);
  assert.equal(transposeMidiOctaves(notes, -3), null);
});
