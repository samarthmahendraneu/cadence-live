import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { decodeMidiFile, encodeMidiFile } from "../../src/core/midi/smf.js";
import { SkillRegistry } from "../../src/core/skills/registry.js";

test("SMF .mid encode and decode round-trips polyphonic notes, tempo, and 3/4 time signature", () => {
  const notes = [
    { pitch: 48, startTime: 0, duration: 1.5, velocity: 95 },
    { pitch: 55, startTime: 0, duration: 1.5, velocity: 88 },
    { pitch: 60, startTime: 1.5, duration: 0.5, velocity: 102 },
  ];
  const bytes = encodeMidiFile({
    notes,
    bpm: 94,
    timeSignature: { numerator: 3, denominator: 4 },
    trackName: "Chord Idea",
  });
  assert.equal(bytes.toString("ascii", 0, 4), "MThd");

  const decoded = decodeMidiFile(bytes);
  assert.equal(decoded.bpm, 94);
  assert.deepEqual(decoded.timeSignature, { numerator: 3, denominator: 4 });
  assert.equal(decoded.trackName, "Chord Idea");
  assert.equal(decoded.notes.length, 3);
  assert.equal(decoded.notes[0]!.pitch, 48);
  assert.ok(Math.abs(decoded.notes[0]!.duration - 1.5) < 0.01);
});

test("SkillRegistry installs custom Markdown skills safely and injects matching packs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-skill-"));
  const reg = new SkillRegistry(tmp);
  reg.installCustomSkill("afrobeats", "keywords: afrobeats, amapiano, log drum\n# Afrobeats Skill\nUse log drum syncopation.");

  const selected = reg.select({ role: "drums", prompt: "amapiano log drum groove" });
  assert.match(selected, /Core Music Production Knowledge/);
  assert.match(selected, /Audio Art Direction/);
  assert.match(selected, /Afrobeats Skill/);
  assert.match(selected, /Drum Programming Reference/);

  // Audio Art Direction is always loaded by default even with no matching genre keywords
  const baseline = reg.select({ role: "unknown", prompt: "hello" });
  assert.match(baseline, /Core Music Production Knowledge/);
  assert.match(baseline, /Audio Art Direction/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("SkillRegistry selects the included community genre packs for common names", () => {
  const reg = new SkillRegistry();
  for (const [prompt, title] of [
    ["Make a dub techno loop", "# Techno Reference"],
    ["Make an R&B beat", "# R&B Reference"],
    ["Write an afro-swing groove", "# Afroswing Reference"],
    ["Build a drum & bass break", "# DnB (Drum and Bass) Reference"],
    ["Build a deep house groove", "# House / Techno / Four-on-the-Floor Reference"],
  ]) {
    assert.ok(reg.select({ role: "unknown", prompt }).includes(title), prompt);
  }
});
