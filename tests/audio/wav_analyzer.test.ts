import test from "node:test";
import assert from "node:assert/strict";
import { analyzeWavBuffer } from "../../src/core/audio/wav-analyzer.js";
import { createTestWavBuffer } from "../../src/live/adapter.js";

test("WAV DSP analyzer computes RMS, peak, crest factor, spectral bands, and onsets", () => {
  const buf = createTestWavBuffer({ sampleRate: 44100, durationSec: 1.0, amplitude: 0.7, freqHz: 110 });
  const analysis = analyzeWavBuffer(buf, 120);

  assert.equal(analysis.sampleRate, 44100);
  assert.equal(analysis.channels, 2);
  assert.equal(analysis.bitsPerSample, 16);
  assert.equal(analysis.durationSec, 1);
  assert.equal(analysis.clippedSamples, 0);
  assert.ok(analysis.peakDbfs < -2 && analysis.peakDbfs > -5);
  assert.ok(analysis.rmsDbfs < analysis.peakDbfs);
  assert.ok(analysis.crestFactorDb > 1);
  assert.equal(
    analysis.spectralBalance.lowPct + analysis.spectralBalance.midPct + analysis.spectralBalance.highPct,
    100,
  );
  // 110 Hz sine should concentrate mostly in low band (<250 Hz)
  assert.ok(analysis.spectralBalance.lowPct >= 50);
  // Pulsed envelope should trigger transient onset detection
  assert.ok(analysis.onsetBeats.length >= 1);
});

test("WAV DSP analyzer detects clipped samples", () => {
  const buf = createTestWavBuffer({ sampleRate: 44100, durationSec: 0.25, amplitude: 1.0, freqHz: 440 });
  const analysis = analyzeWavBuffer(buf, 120);
  assert.ok(analysis.clippedSamples > 0);
  assert.ok(analysis.peakDbfs > -0.1);
});
