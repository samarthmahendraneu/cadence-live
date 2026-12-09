import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { sliceWavBuffer, sliceWavFileToDirectory } from "../../src/core/audio/slicer.js";
import {
  analyzeWavBuffer,
  compareWavAnalyses,
  detectTrackMasking,
} from "../../src/core/audio/wav-analyzer.js";

function buildStereoWav(
  sampleRate: number,
  durationSec: number,
  gen: (i: number, tSec: number) => [number, number],
): Buffer {
  const sampleCount = Math.floor(sampleRate * durationSec);
  const channels = 2;
  const buf = Buffer.alloc(44 + sampleCount * channels * 2);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + sampleCount * channels * 2, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(sampleCount * channels * 2, 40);

  for (let i = 0; i < sampleCount; i++) {
    const [l, r] = gen(i, i / sampleRate);
    const il = Math.max(-32767, Math.min(32767, Math.round(l * 32767)));
    const ir = Math.max(-32767, Math.min(32767, Math.round(r * 32767)));
    buf.writeInt16LE(il, 44 + i * 4);
    buf.writeInt16LE(ir, 44 + i * 4 + 2);
  }
  return buf;
}

test("v2 stereo DSP computes LUFS, True Peak, stereo phase cancellation warning, and C major key/chords", () => {
  const sr = 48000;
  // 1) Centered C major triad (C4=261.63Hz, E4=329.63Hz, G4=392.00Hz)
  const cMajWav = buildStereoWav(sr, 2.5, (_i, t) => {
    const s =
      0.22 * Math.sin(2 * Math.PI * 261.63 * t) +
      0.2 * Math.sin(2 * Math.PI * 329.63 * t) +
      0.18 * Math.sin(2 * Math.PI * 392.0 * t);
    return [s, s];
  });
  const cRes = analyzeWavBuffer(cMajWav, 120);
  assert.ok(cRes.lufsIntegrated > -25 && cRes.lufsIntegrated < 0);
  assert.ok(cRes.truePeakDbtp >= cRes.peakDbfs - 0.1);
  assert.ok(cRes.stereo.phaseCorrelation > 0.98);
  assert.equal(cRes.stereo.monoCompatible, true);
  assert.equal(cRes.harmony.estimatedKey, "C");
  assert.equal(cRes.harmony.estimatedScale, "major");

  // 2) Phase-inverted sub bass (80 Hz: L = +s, R = -s) -> monoIncompatible warning!
  const invertedSub = buildStereoWav(sr, 1.5, (_i, t) => {
    const s = 0.5 * Math.sin(2 * Math.PI * 80 * t);
    return [s, -s];
  });
  const subRes = analyzeWavBuffer(invertedSub, 120);
  assert.ok(subRes.stereo.phaseCorrelation < -0.95);
  assert.ok(subRes.stereo.subBassCorrelation < -0.9);
  assert.equal(subRes.stereo.monoCompatible, false);
  assert.ok(subRes.sixBandEnergy.subPct + subRes.sixBandEnergy.kickPct >= 50);

  // Reference comparison and masking conflict detector
  const cmp = compareWavAnalyses(subRes, cRes);
  assert.ok(cmp.recommendations.length > 0);
  const masking = detectTrackMasking([
    { name: "Sub 808", analysis: subRes },
    { name: "Kick Layer", analysis: subRes },
  ]);
  assert.ok(masking.length > 0 && masking.some((m) => m.band === "sub" || m.band === "kick"));
});

test("v2 WAV slicer chops percussive WAV on transients into playable WAV slices on disk", () => {
  const sr = 44100;
  // 4 sharp transients spaced every 0.5s (= every beat at 120 BPM)
  const hitsWav = buildStereoWav(sr, 2.0, (_i, t) => {
    const local = t % 0.5;
    const env = local < 0.08 ? Math.exp(-local * 45) : 0.01;
    const tone = env * Math.sin(2 * Math.PI * 180 * t) * 0.85;
    return [tone, tone];
  });

  const segs = sliceWavBuffer(hitsWav, { bpm: 120, maxSlices: 8, fadeMs: 2 });
  assert.ok(segs.length >= 3, `Expected >= 3 transient slices, got ${segs.length}`);
  for (const s of segs) {
    assert.equal(s.wavBuffer.toString("ascii", 0, 4), "RIFF");
    const check = analyzeWavBuffer(s.wavBuffer, 120);
    assert.ok(check.sampleCount > 100);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-slices-"));
  const wavPath = path.join(tmp, "break.wav");
  fs.writeFileSync(wavPath, hitsWav);
  const { slices } = sliceWavFileToDirectory(wavPath, path.join(tmp, "out"), { bpm: 120 });
  assert.equal(slices.length, segs.length);
  for (const sl of slices) {
    assert.ok(fs.existsSync(sl.filePath));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});
