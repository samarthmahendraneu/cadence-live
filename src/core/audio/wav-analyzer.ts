import * as fs from "node:fs";
import { NOTE_NAMES } from "../music/theory.js";

const MAX_WAV_BYTES = 100 * 1024 * 1024; // 100 MB safety ceiling

export interface StereoAnalysis {
  lrBalanceDb: number;
  midSideRatioDb: number;
  phaseCorrelation: number;
  subBassCorrelation: number;
  monoCompatible: boolean;
}

export interface SixBandEnergy {
  subPct: number; // < 60 Hz
  kickPct: number; // 60 - 120 Hz
  lowMidPct: number; // 120 - 300 Hz
  midPct: number; // 300 - 2000 Hz
  presencePct: number; // 2000 - 6000 Hz
  airPct: number; // > 6000 Hz
}

export interface BarChordEstimate {
  bar: number;
  startBeat: number;
  chord: string;
  root: string;
  confidence: number;
}

export interface HarmonyAnalysis {
  estimatedKey: string;
  estimatedScale: "major" | "minor";
  confidence: number;
  chroma: number[];
  barChords: BarChordEstimate[];
}

export interface WavAnalysis {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  audioFormat: number;
  durationSec: number;
  sampleCount: number;
  rmsDbfs: number;
  peakDbfs: number;
  truePeakDbtp: number;
  lufsIntegrated: number;
  lufsShortTermMax: number;
  crestFactorDb: number;
  clippedSamples: number;
  spectralBalance: {
    lowPct: number;
    midPct: number;
    highPct: number;
  };
  sixBandEnergy: SixBandEnergy;
  stereo: StereoAnalysis;
  harmony: HarmonyAnalysis;
  onsetBeats: number[];
  summary: string;
}

export interface ReferenceComparison {
  lufsDelta: number;
  truePeakDeltaDb: number;
  crestDeltaDb: number;
  phaseCorrelationDelta: number;
  bandDeltasPct: {
    sub: number;
    kick: number;
    lowMid: number;
    mid: number;
    presence: number;
    air: number;
  };
  recommendations: string[];
}

export interface TrackMaskingConflict {
  trackA: string;
  trackB: string;
  band: "sub" | "kick" | "lowMid" | "mid" | "presence" | "air";
  combinedEnergyPct: number;
  suggestion: string;
}

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function makeKWeightingFilters(fsHz: number): { shelf: BiquadCoeffs; hp: BiquadCoeffs } {
  // ITU-R BS.1770-4 Stage 1: +4 dB high-shelf (~1682 Hz)
  const db = 3.999843853973347;
  const f0Shelf = 1681.974450955533;
  const QShelf = 0.7071752369554196;
  const K1 = Math.tan((Math.PI * f0Shelf) / fsHz);
  const Vh = Math.pow(10, db / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0s = 1 + K1 / QShelf + K1 * K1;
  const shelf: BiquadCoeffs = {
    b0: (Vh + (Vb * K1) / QShelf + K1 * K1) / a0s,
    b1: (2 * (K1 * K1 - Vh)) / a0s,
    b2: (Vh - (Vb * K1) / QShelf + K1 * K1) / a0s,
    a1: (2 * (K1 * K1 - 1)) / a0s,
    a2: (1 - K1 / QShelf + K1 * K1) / a0s,
  };

  // Stage 2: RLB high-pass (~38.135 Hz)
  const f0Hp = 38.13547087602444;
  const QHp = 0.5003270373238773;
  const K2 = Math.tan((Math.PI * f0Hp) / fsHz);
  const a0h = 1 + K2 / QHp + K2 * K2;
  const hp: BiquadCoeffs = {
    b0: 1 / a0h,
    b1: -2 / a0h,
    b2: 1 / a0h,
    a1: (2 * (K2 * K2 - 1)) / a0h,
    a2: (1 - K2 / QHp + K2 * K2) / a0h,
  };

  return { shelf, hp };
}

function stepBiquad(
  c: BiquadCoeffs,
  x: number,
  state: Float64Array,
  idx: number,
): number {
  const w1 = state[idx]!;
  const w2 = state[idx + 1]!;
  const y = c.b0 * x + w1;
  state[idx] = c.b1 * x - c.a1 * y + w2;
  state[idx + 1] = c.b2 * x - c.a2 * y;
  return y;
}

function catmullRomMax(y0: number, y1: number, y2: number, y3: number): number {
  let maxVal = Math.max(Math.abs(y1), Math.abs(y2));
  for (let s = 1; s <= 3; s++) {
    const t = s * 0.25;
    const t2 = t * t;
    const t3 = t2 * t;
    const interp =
      0.5 *
      (2 * y1 +
        (-y0 + y2) * t +
        (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 +
        (-y0 + 3 * y1 - 3 * y2 + y3) * t3);
    const absV = Math.abs(interp);
    if (absV > maxVal) maxVal = absV;
  }
  return maxVal;
}

function toDbfs(linear: number): number {
  if (linear <= 1e-9) return -96;
  return Math.max(-96, 20 * Math.log10(linear));
}

function energyToLufs(meanSquareSum: number): number {
  if (meanSquareSum <= 1e-12) return -70;
  return Math.max(-70, -0.691 + 10 * Math.log10(meanSquareSum));
}

// Krumhansl-Schmuckler key profiles
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function pearsonCorrelation12(a: number[], b: number[], shift: number): number {
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < 12; i++) {
    sumA += a[(i + shift) % 12]!;
    sumB += b[i]!;
  }
  const meanA = sumA / 12;
  const meanB = sumB / 12;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < 12; i++) {
    const da = a[(i + shift) % 12]! - meanA;
    const db = b[i]! - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const denom = Math.sqrt(denA * denB);
  return denom <= 1e-12 ? 0 : num / denom;
}

function estimateKeyFromChroma(chroma: number[]): {
  estimatedKey: string;
  estimatedScale: "major" | "minor";
  confidence: number;
} {
  const total = chroma.reduce((a, b) => a + b, 0);
  if (total <= 1e-9) {
    return { estimatedKey: "C", estimatedScale: "minor", confidence: 0 };
  }

  let bestRoot = 0;
  let bestScale: "major" | "minor" = "major";
  let bestCorr = -Infinity;

  for (let root = 0; root < 12; root++) {
    const maj = pearsonCorrelation12(chroma, MAJOR_PROFILE, root);
    if (maj > bestCorr) {
      bestCorr = maj;
      bestRoot = root;
      bestScale = "major";
    }
    const min = pearsonCorrelation12(chroma, MINOR_PROFILE, root);
    if (min > bestCorr) {
      bestCorr = min;
      bestRoot = root;
      bestScale = "minor";
    }
  }

  return {
    estimatedKey: NOTE_NAMES[bestRoot]!,
    estimatedScale: bestScale,
    confidence: Number(Math.max(0, Math.min(1, (bestCorr + 1) / 2)).toFixed(3)),
  };
}

function estimateChordFromChroma(chroma: number[]): { chord: string; root: string; confidence: number } {
  const total = chroma.reduce((a, b) => a + b, 0);
  if (total <= 1e-9) return { chord: "N.C.", root: "N.C.", confidence: 0 };

  const norm = chroma.map((v) => v / total);
  let bestChord = "N.C.";
  let bestRoot = "N.C.";
  let bestScore = -1;

  for (let r = 0; r < 12; r++) {
    const thirdMaj = (r + 4) % 12;
    const thirdMin = (r + 3) % 12;
    const fifth = (r + 7) % 12;
    const majScore = norm[r]! * 1.15 + norm[thirdMaj]! * 0.95 + norm[fifth]! * 0.85;
    if (majScore > bestScore) {
      bestScore = majScore;
      bestRoot = NOTE_NAMES[r]!;
      bestChord = `${bestRoot}maj`;
    }
    const minScore = norm[r]! * 1.15 + norm[thirdMin]! * 0.95 + norm[fifth]! * 0.85;
    if (minScore > bestScore) {
      bestScore = minScore;
      bestRoot = NOTE_NAMES[r]!;
      bestChord = `${bestRoot}m`;
    }
  }

  return {
    chord: bestChord,
    root: bestRoot,
    confidence: Number(Math.max(0, Math.min(1, bestScore)).toFixed(3)),
  };
}

/** Compute 12-pitch-class chromagram energy across octaves C3-B4 for one downsampled window. */
function computeWindowChroma(samples: Float64Array, count: number, effSampleRate: number): number[] {
  const chroma = new Array<number>(12).fill(0);
  if (count < 16 || effSampleRate <= 0) return chroma;

  // 24 target bins covering C3 (130.81 Hz) .. B4 (493.88 Hz) for crisp pitch-class separation
  for (let oct = 0; oct < 2; oct++) {
    for (let pc = 0; pc < 12; pc++) {
      const midi = 48 + oct * 12 + pc; // C3 = 48 .. B4 = 71
      const freq = 440 * Math.pow(2, (midi - 69) / 12);
      if (freq >= effSampleRate * 0.45) continue;
      const w = (2 * Math.PI * freq) / effSampleRate;
      const coeff = 2 * Math.cos(w);
      let s0 = 0;
      let s1 = 0;
      let s2 = 0;
      for (let i = 0; i < count; i++) {
        s0 = samples[i]! + coeff * s1 - s2;
        s2 = s1;
        s1 = s0;
      }
      const power = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
      chroma[pc]! += Math.sqrt(power) / count;
    }
  }
  return chroma;
}

export interface ParsedWavHeader {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataStart: number;
  dataSize: number;
  frameStride: number;
  sampleCount: number;
}

export function parseWavHeader(buf: Buffer): ParsedWavHeader {
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Invalid WAV header (expected RIFF/WAVE)");
  }

  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = Math.min(buf.length, payloadStart + chunkSize);

    if (chunkId === "fmt " && chunkSize >= 16) {
      if (payloadStart + 16 > buf.length) {
        throw new Error("Truncated WAV fmt chunk");
      }
      audioFormat = buf.readUInt16LE(payloadStart);
      channels = buf.readUInt16LE(payloadStart + 2);
      sampleRate = buf.readUInt32LE(payloadStart + 4);
      bitsPerSample = buf.readUInt16LE(payloadStart + 14);
    } else if (chunkId === "data") {
      dataStart = payloadStart;
      dataSize = payloadEnd - payloadStart;
      break;
    }

    offset = payloadStart + chunkSize + (chunkSize % 2);
  }

  if (dataStart < 0 || channels <= 0 || sampleRate <= 0 || bitsPerSample <= 0) {
    throw new Error("WAV file missing valid fmt or data chunk");
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new Error(`Unsupported WAV format code ${audioFormat} (only PCM=1 and IEEE float=3 supported)`);
  }
  if (
    (audioFormat === 3 && bitsPerSample !== 32) ||
    (audioFormat === 1 && ![8, 16, 24, 32].includes(bitsPerSample))
  ) {
    throw new Error(`Unsupported bit depth ${bitsPerSample} for WAV format ${audioFormat}`);
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameStride = bytesPerSample * channels;
  const sampleCount = Math.floor(dataSize / frameStride);
  if (sampleCount === 0) {
    throw new Error("WAV data chunk contains 0 audio frames");
  }

  return {
    audioFormat,
    channels,
    sampleRate,
    bitsPerSample,
    dataStart,
    dataSize,
    frameStride,
    sampleCount,
  };
}

export function readWavSample(
  buf: Buffer,
  sampleOffset: number,
  audioFormat: number,
  bitsPerSample: number,
): number {
  if (audioFormat === 3) {
    return buf.readFloatLE(sampleOffset);
  }
  if (bitsPerSample === 16) {
    return buf.readInt16LE(sampleOffset) / 32768;
  }
  if (bitsPerSample === 24) {
    const b0 = buf[sampleOffset]!;
    const b1 = buf[sampleOffset + 1]!;
    const b2 = buf[sampleOffset + 2]!;
    let raw = (b2 << 16) | (b1 << 8) | b0;
    if (raw & 0x800000) raw |= ~0xffffff;
    return raw / 8388608;
  }
  if (bitsPerSample === 32) {
    return buf.readInt32LE(sampleOffset) / 2147483648;
  }
  return (buf[sampleOffset]! - 128) / 128;
}

export function analyzeWavBuffer(buf: Buffer, bpm = 120): WavAnalysis {
  const hdr = parseWavHeader(buf);
  const { audioFormat, channels, sampleRate, bitsPerSample, frameStride, sampleCount, dataStart } = hdr;
  const bytesPerSample = bitsPerSample / 8;
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const durationSec = sampleCount / sampleRate;

  let sumSq = 0;
  let peak = 0;
  let truePeak = 0;
  let clippedSamples = 0;

  // Stereo / Phase accumulators (channels >= 2)
  let sumLSq = 0;
  let sumRSq = 0;
  let sumLR = 0;
  let midEnergy = 0;
  let sideEnergy = 0;
  const lpSubAlpha = 1 - Math.exp((-2 * Math.PI * 120) / sampleRate);
  let lpSubL = 0;
  let lpSubR = 0;
  let sumSubLSq = 0;
  let sumSubRSq = 0;
  let sumSubLR = 0;

  // True Peak ring history (up to 8 channels, flat Float64Array)
  const trackedCh = Math.min(8, channels);
  const tpHist = new Float64Array(trackedCh * 4);

  // K-weighting biquads per tracked channel (2 biquads * 2 state vars = 4 floats per channel)
  const kw = makeKWeightingFilters(sampleRate);
  const kwState = new Float64Array(trackedCh * 4);
  const blockSamples100ms = Math.max(32, Math.floor(sampleRate * 0.1));
  let kwBlockSqSum = 0;
  let kwBlockSampleCount = 0;
  const blockMeanSq100ms: number[] = [];

  // Legacy 3-band filters (exact 250 Hz / 4000 Hz crossovers)
  const lp250Alpha = 1 - Math.exp((-2 * Math.PI * 250) / sampleRate);
  const hp4kAlpha = Math.exp((-2 * Math.PI * 4000) / sampleRate);
  let lp250State = 0;
  let hp4kPrev = 0;
  let hp4kState = 0;
  let lowEnergy = 0;
  let midEnergy3 = 0;
  let highEnergy = 0;

  // 6-band ladder crossovers (60, 120, 300, 2000, 6000 Hz) evaluated per L/R so phase-inverted stereo never cancels spectrum
  const a60 = 1 - Math.exp((-2 * Math.PI * 60) / sampleRate);
  const a120 = 1 - Math.exp((-2 * Math.PI * 120) / sampleRate);
  const a300 = 1 - Math.exp((-2 * Math.PI * 300) / sampleRate);
  const a2k = 1 - Math.exp((-2 * Math.PI * 2000) / sampleRate);
  const a6k = 1 - Math.exp((-2 * Math.PI * 6000) / sampleRate);
  let f60L = 0, f120L = 0, f300L = 0, f2kL = 0, f6kL = 0;
  let f60R = 0, f120R = 0, f300R = 0, f2kR = 0, f6kR = 0;
  let eSub = 0;
  let eKick = 0;
  let eLowMid = 0;
  let eMid6 = 0;
  let ePresence = 0;
  let eAir = 0;

  // 10ms RMS onset blocks
  const hopSamples = Math.max(64, Math.floor(sampleRate * 0.01));
  const energies: number[] = [];
  let blockSq = 0;
  let blockCount = 0;

  // Decimated mono buffer for fast chromagram (~11-12 kHz effective sample rate)
  const decimate = Math.max(1, Math.floor(sampleRate / 12000));
  const effRate = sampleRate / decimate;
  const barDurationSec = (4 * 60) / safeBpm;
  const samplesPerBarEff = Math.max(64, Math.floor(barDurationSec * effRate));
  const chromaWindow = new Float64Array(Math.min(16384, samplesPerBarEff));
  let decAcc = 0;
  let decCount = 0;
  let chromaIdx = 0;
  let currentBar = 0;
  const globalChroma = new Array<number>(12).fill(0);
  const barChords: BarChordEstimate[] = [];

  for (let i = 0; i < sampleCount; i++) {
    let frameSum = 0;
    let ch0 = 0;
    let ch1 = 0;
    let frameKwEnergy = 0;
    const frameOffset = dataStart + i * frameStride;

    for (let ch = 0; ch < channels; ch++) {
      const sampleOffset = frameOffset + ch * bytesPerSample;
      const val = readWavSample(buf, sampleOffset, audioFormat, bitsPerSample);

      const absVal = Math.abs(val);
      if (absVal > peak) peak = absVal;
      if (absVal >= 0.999) clippedSamples++;
      sumSq += val * val;
      frameSum += val;

      if (ch === 0) ch0 = val;
      if (ch === 1) ch1 = val;

      if (ch < trackedCh) {
        const base = ch * 4;
        const y0 = tpHist[base]!;
        const y1 = tpHist[base + 1]!;
        const y2 = tpHist[base + 2]!;
        const y3 = val;
        if (i >= 3) {
          const tp = catmullRomMax(y0, y1, y2, y3);
          if (tp > truePeak) truePeak = tp;
        }
        tpHist[base] = y1;
        tpHist[base + 1] = y2;
        tpHist[base + 2] = y3;

        // ITU-R BS.1770 K-weighting
        const s1 = stepBiquad(kw.shelf, val, kwState, ch * 4);
        const s2 = stepBiquad(kw.hp, s1, kwState, ch * 4 + 2);
        // BS.1770 channel weights (1.0 for L/R/C, 1.41 for Ls/Rs; skip LFE idx 3 in 5.1)
        const weight = ch === 3 && channels >= 6 ? 0 : ch >= 4 ? 1.41 : 1.0;
        frameKwEnergy += weight * s2 * s2;
      }
    }

    if (channels === 1) {
      ch1 = ch0;
    }

    // Stereo L/R & Mid/Side & Sub correlation (<120 Hz)
    sumLSq += ch0 * ch0;
    sumRSq += ch1 * ch1;
    sumLR += ch0 * ch1;
    const midCh = 0.5 * (ch0 + ch1);
    const sideCh = 0.5 * (ch0 - ch1);
    midEnergy += midCh * midCh;
    sideEnergy += sideCh * sideCh;
    lpSubL += lpSubAlpha * (ch0 - lpSubL);
    lpSubR += lpSubAlpha * (ch1 - lpSubR);
    sumSubLSq += lpSubL * lpSubL;
    sumSubRSq += lpSubR * lpSubR;
    sumSubLR += lpSubL * lpSubR;

    // 100ms K-weighted energy accumulator for LUFS
    kwBlockSqSum += frameKwEnergy;
    kwBlockSampleCount++;
    if (kwBlockSampleCount === blockSamples100ms) {
      blockMeanSq100ms.push(kwBlockSqSum / blockSamples100ms);
      kwBlockSqSum = 0;
      kwBlockSampleCount = 0;
    }

    const m = frameSum / channels;
    blockSq += m * m;
    blockCount++;
    if (blockCount === hopSamples) {
      energies.push(Math.sqrt(blockSq / hopSamples));
      blockSq = 0;
      blockCount = 0;
    }

    // Decimate for chromagram
    decAcc += m;
    decCount++;
    if (decCount === decimate) {
      chromaWindow[chromaIdx++] = decAcc / decimate;
      decAcc = 0;
      decCount = 0;
      if (chromaIdx === chromaWindow.length) {
        const wChroma = computeWindowChroma(chromaWindow, chromaIdx, effRate);
        for (let pc = 0; pc < 12; pc++) globalChroma[pc]! += wChroma[pc]!;
        const barEst = estimateChordFromChroma(wChroma);
        barChords.push({
          bar: currentBar,
          startBeat: currentBar * 4,
          chord: barEst.chord,
          root: barEst.root,
          confidence: barEst.confidence,
        });
        currentBar++;
        chromaIdx = 0;
      }
    }

    // 3-band crossover
    lp250State += lp250Alpha * (m - lp250State);
    hp4kState = hp4kAlpha * (hp4kState + m - hp4kPrev);
    hp4kPrev = m;
    const bLow = lp250State;
    const bHigh = hp4kState;
    const bMid = m - bLow - bHigh;
    lowEnergy += bLow * bLow;
    midEnergy3 += bMid * bMid;
    highEnergy += bHigh * bHigh;

    // 6-band phase-invariant stereo energy accumulation
    f60L += a60 * (ch0 - f60L);
    f120L += a120 * (ch0 - f120L);
    f300L += a300 * (ch0 - f300L);
    f2kL += a2k * (ch0 - f2kL);
    f6kL += a6k * (ch0 - f6kL);
    const lSub = f60L;
    const lKick = f120L - f60L;
    const lLowMid = f300L - f120L;
    const lMid6 = f2kL - f300L;
    const lPres = f6kL - f2kL;
    const lAir = ch0 - f6kL;
    eSub += lSub * lSub;
    eKick += lKick * lKick;
    eLowMid += lLowMid * lLowMid;
    eMid6 += lMid6 * lMid6;
    ePresence += lPres * lPres;
    eAir += lAir * lAir;

    if (channels >= 2) {
      f60R += a60 * (ch1 - f60R);
      f120R += a120 * (ch1 - f120R);
      f300R += a300 * (ch1 - f300R);
      f2kR += a2k * (ch1 - f2kR);
      f6kR += a6k * (ch1 - f6kR);
      const rSub = f60R;
      const rKick = f120R - f60R;
      const rLowMid = f300R - f120R;
      const rMid6 = f2kR - f300R;
      const rPres = f6kR - f2kR;
      const rAir = ch1 - f6kR;
      eSub += rSub * rSub;
      eKick += rKick * rKick;
      eLowMid += rLowMid * rLowMid;
      eMid6 += rMid6 * rMid6;
      ePresence += rPres * rPres;
      eAir += rAir * rAir;
    }
  }

  // Flush remaining chroma samples if short clip (< 1 bar)
  if (chromaIdx >= 32) {
    const wChroma = computeWindowChroma(chromaWindow, chromaIdx, effRate);
    for (let pc = 0; pc < 12; pc++) globalChroma[pc]! += wChroma[pc]!;
    const barEst = estimateChordFromChroma(wChroma);
    barChords.push({
      bar: currentBar,
      startBeat: currentBar * 4,
      chord: barEst.chord,
      root: barEst.root,
      confidence: barEst.confidence,
    });
  }

  if (truePeak < peak) truePeak = peak;

  // Integrated & Short-Term LUFS over 400ms (4x100ms) and 3s (30x100ms) windows with BS.1770 gating
  if (kwBlockSampleCount > 0) {
    blockMeanSq100ms.push(kwBlockSqSum / kwBlockSampleCount);
  }
  const blocks400ms: number[] = [];
  if (blockMeanSq100ms.length <= 4) {
    const avg = blockMeanSq100ms.reduce((a, b) => a + b, 0) / Math.max(1, blockMeanSq100ms.length);
    blocks400ms.push(avg);
  } else {
    for (let b = 0; b <= blockMeanSq100ms.length - 4; b++) {
      blocks400ms.push(
        (blockMeanSq100ms[b]! + blockMeanSq100ms[b + 1]! + blockMeanSq100ms[b + 2]! + blockMeanSq100ms[b + 3]!) / 4,
      );
    }
  }
  // Absolute gate (-70 LUFS) then relative gate (-10 LU below ungated)
  const absGated = blocks400ms.filter((e) => energyToLufs(e) > -70);
  const absMean = absGated.reduce((a, b) => a + b, 0) / Math.max(1, absGated.length);
  const relThreshold = energyToLufs(absMean) - 10;
  const relGated = absGated.filter((e) => energyToLufs(e) > relThreshold);
  const finalGatedMean =
    relGated.length > 0
      ? relGated.reduce((a, b) => a + b, 0) / relGated.length
      : absMean;
  const lufsIntegrated = Number(energyToLufs(finalGatedMean).toFixed(2));

  let shortTermMaxEnergy = absMean;
  if (blockMeanSq100ms.length <= 30) {
    shortTermMaxEnergy = blockMeanSq100ms.reduce((a, b) => a + b, 0) / Math.max(1, blockMeanSq100ms.length);
  } else {
    let win = 0;
    for (let i = 0; i < 30; i++) win += blockMeanSq100ms[i]!;
    shortTermMaxEnergy = win / 30;
    for (let i = 30; i < blockMeanSq100ms.length; i++) {
      win += blockMeanSq100ms[i]! - blockMeanSq100ms[i - 30]!;
      if (win / 30 > shortTermMaxEnergy) shortTermMaxEnergy = win / 30;
    }
  }
  const lufsShortTermMax = Number(energyToLufs(shortTermMaxEnergy).toFixed(2));

  const totalChannelsSamples = sampleCount * channels;
  const rms = Math.sqrt(sumSq / totalChannelsSamples);
  const rmsDbfs = Number(toDbfs(rms).toFixed(2));
  const peakDbfs = Number(toDbfs(peak).toFixed(2));
  const truePeakDbtp = Number(toDbfs(truePeak).toFixed(2));
  const crestFactorDb = Number(Math.max(0, peakDbfs - rmsDbfs).toFixed(2));

  const bandTotal = Math.max(1e-12, lowEnergy + midEnergy3 + highEnergy);
  const lowPct = Math.round((lowEnergy / bandTotal) * 100);
  const highPct = Math.round((highEnergy / bandTotal) * 100);
  const midPct = Math.max(0, 100 - lowPct - highPct);

  const sixTotal = Math.max(1e-12, eSub + eKick + eLowMid + eMid6 + ePresence + eAir);
  const subPct = Math.round((eSub / sixTotal) * 100);
  const kickPct = Math.round((eKick / sixTotal) * 100);
  const lowMidPct = Math.round((eLowMid / sixTotal) * 100);
  const midPct6 = Math.round((eMid6 / sixTotal) * 100);
  const presencePct = Math.round((ePresence / sixTotal) * 100);
  const airPct = Math.max(0, 100 - subPct - kickPct - lowMidPct - midPct6 - presencePct);

  // Stereo metrics
  const rmsL = Math.sqrt(sumLSq / sampleCount);
  const rmsR = Math.sqrt(sumRSq / sampleCount);
  const lrBalanceDb =
    channels === 1 || (rmsL <= 1e-9 && rmsR <= 1e-9)
      ? 0
      : Number(Math.max(-24, Math.min(24, 20 * Math.log10((rmsR + 1e-9) / (rmsL + 1e-9)))).toFixed(2));
  const midSideRatioDb =
    channels === 1 || sideEnergy <= 1e-12
      ? 48
      : Number(Math.max(-48, Math.min(48, 10 * Math.log10((midEnergy + 1e-12) / (sideEnergy + 1e-12)))).toFixed(2));

  const fullDenom = Math.sqrt(sumLSq * sumRSq);
  const phaseCorrelation =
    channels === 1
      ? 1
      : fullDenom <= 1e-12
        ? 1
        : Number(Math.max(-1, Math.min(1, sumLR / fullDenom)).toFixed(3));

  const subDenom = Math.sqrt(sumSubLSq * sumSubRSq);
  const subBassCorrelation =
    channels === 1
      ? 1
      : subDenom <= 1e-12
        ? 1
        : Number(Math.max(-1, Math.min(1, sumSubLR / subDenom)).toFixed(3));

  const monoCompatible = phaseCorrelation >= 0.1 && (subPct + kickPct < 15 || subBassCorrelation >= 0.5);

  // Onsets
  const onsetBeats: number[] = [];
  const avgEnergy = energies.reduce((a, b) => a + b, 0) / Math.max(1, energies.length);
  const minFramesBetweenOnsets = 6; // ~60ms debounce
  let lastOnsetFrame = -minFramesBetweenOnsets;

  for (let f = 1; f < energies.length; f++) {
    const prev = energies[f - 1]!;
    const curr = energies[f]!;
    if (
      f - lastOnsetFrame >= minFramesBetweenOnsets &&
      curr > avgEnergy * 1.15 &&
      curr > prev * 1.35
    ) {
      const timeSec = (f * hopSamples) / sampleRate;
      const beat = Number(((timeSec * safeBpm) / 60).toFixed(3));
      onsetBeats.push(beat);
      lastOnsetFrame = f;
      if (onsetBeats.length >= 256) break;
    }
  }

  const keyEst = estimateKeyFromChroma(globalChroma);
  const chromaTotal = globalChroma.reduce((a, b) => a + b, 0) || 1;
  const normChroma = globalChroma.map((v) => Number((v / chromaTotal).toFixed(3)));

  const summary =
    `duration=${durationSec.toFixed(2)}s (${sampleRate}Hz/${bitsPerSample}bit/${channels}ch), ` +
    `LUFS=${lufsIntegrated}, TruePeak=${truePeakDbtp} dBTP, RMS=${rmsDbfs} dBFS, Peak=${peakDbfs} dBFS, ` +
    `Crest=${crestFactorDb} dB, Clips=${clippedSamples}, ` +
    `Corr=${phaseCorrelation} (sub=${subBassCorrelation}, mono=${monoCompatible ? "OK" : "WARN"}), ` +
    `Key≈${keyEst.estimatedKey} ${keyEst.estimatedScale}, ` +
    `Bands(L/M/H)=${lowPct}%/${midPct}%/${highPct}%, Onsets=${onsetBeats.length}`;

  return {
    sampleRate,
    channels,
    bitsPerSample,
    audioFormat,
    durationSec: Number(durationSec.toFixed(3)),
    sampleCount,
    rmsDbfs,
    peakDbfs,
    truePeakDbtp,
    lufsIntegrated,
    lufsShortTermMax,
    crestFactorDb,
    clippedSamples,
    spectralBalance: { lowPct, midPct, highPct },
    sixBandEnergy: {
      subPct,
      kickPct,
      lowMidPct,
      midPct: midPct6,
      presencePct,
      airPct,
    },
    stereo: {
      lrBalanceDb,
      midSideRatioDb,
      phaseCorrelation,
      subBassCorrelation,
      monoCompatible,
    },
    harmony: {
      estimatedKey: keyEst.estimatedKey,
      estimatedScale: keyEst.estimatedScale,
      confidence: keyEst.confidence,
      chroma: normChroma,
      barChords: barChords.slice(0, 64),
    },
    onsetBeats,
    summary,
  };
}

export function analyzeWavFile(filePath: string, bpm = 120): WavAnalysis {
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_WAV_BYTES) {
    throw new Error(`WAV file too large (${Math.round(stat.size / (1024 * 1024))}MB > 100MB cap)`);
  }
  const buf = fs.readFileSync(filePath);
  return analyzeWavBuffer(buf, bpm);
}

export function compareWavAnalyses(target: WavAnalysis, reference: WavAnalysis): ReferenceComparison {
  const lufsDelta = Number((target.lufsIntegrated - reference.lufsIntegrated).toFixed(2));
  const truePeakDeltaDb = Number((target.truePeakDbtp - reference.truePeakDbtp).toFixed(2));
  const crestDeltaDb = Number((target.crestFactorDb - reference.crestFactorDb).toFixed(2));
  const phaseCorrelationDelta = Number(
    (target.stereo.phaseCorrelation - reference.stereo.phaseCorrelation).toFixed(3),
  );

  const bandDeltasPct = {
    sub: target.sixBandEnergy.subPct - reference.sixBandEnergy.subPct,
    kick: target.sixBandEnergy.kickPct - reference.sixBandEnergy.kickPct,
    lowMid: target.sixBandEnergy.lowMidPct - reference.sixBandEnergy.lowMidPct,
    mid: target.sixBandEnergy.midPct - reference.sixBandEnergy.midPct,
    presence: target.sixBandEnergy.presencePct - reference.sixBandEnergy.presencePct,
    air: target.sixBandEnergy.airPct - reference.sixBandEnergy.airPct,
  };

  const recommendations: string[] = [];
  if (target.truePeakDbtp > -0.3) {
    recommendations.push(
      `True Peak is hot (${target.truePeakDbtp} dBTP); lower master ceiling/gain by ${Math.abs(target.truePeakDbtp + 1.0).toFixed(1)} dB to prevent codec ISP clipping.`,
    );
  }
  if (lufsDelta < -3.0) {
    recommendations.push(`Mix is ${Math.abs(lufsDelta).toFixed(1)} LU quieter than reference; consider bus glue compression or limiter push.`);
  } else if (lufsDelta > 3.0) {
    recommendations.push(`Mix is ${lufsDelta.toFixed(1)} LU louder than reference; pull back limiter drive if transients feel squashed.`);
  }
  if (!target.stereo.monoCompatible) {
    recommendations.push(
      `Sub-bass/stereo phase correlation warning (corr=${target.stereo.phaseCorrelation}, sub=${target.stereo.subBassCorrelation}); enable Utility Bass Mono <= 120 Hz.`,
    );
  }
  if (bandDeltasPct.sub > 8 || bandDeltasPct.kick > 8) {
    recommendations.push("Low end (<120 Hz) exceeds reference balance; high-pass non-bass elements and carve 60–120 Hz.");
  }
  if (bandDeltasPct.lowMid > 7) {
    recommendations.push("Low-mid buildup (120–300 Hz) exceeds reference; try dynamic EQ -1.5 to -3 dB around 200–280 Hz.");
  }
  if (bandDeltasPct.presence < -7) {
    recommendations.push("Presence band (2–6 kHz) trails reference; check lead/vocal forwardness.");
  }
  if (bandDeltasPct.air < -6) {
    recommendations.push("Top air (>6 kHz) is darker than reference; add subtle shelf boost above 8–10 kHz.");
  }

  return {
    lufsDelta,
    truePeakDeltaDb,
    crestDeltaDb,
    phaseCorrelationDelta,
    bandDeltasPct,
    recommendations,
  };
}

export function detectTrackMasking(
  tracks: Array<{ name: string; analysis: WavAnalysis }>,
): TrackMaskingConflict[] {
  const conflicts: TrackMaskingConflict[] = [];
  const bands: Array<{ key: keyof SixBandEnergy; name: TrackMaskingConflict["band"]; threshold: number; tip: string }> = [
    { key: "subPct", name: "sub", threshold: 28, tip: "High-pass one track above 55–80 Hz or duck via sidechain." },
    { key: "kickPct", name: "kick", threshold: 30, tip: "Carve 60–120 Hz on the non-kick track with EQ Eight." },
    { key: "lowMidPct", name: "lowMid", threshold: 34, tip: "Cut 150–280 Hz boxiness on supporting pads/guitars." },
    { key: "presencePct", name: "presence", threshold: 35, tip: "Notch 2–5 kHz on accompaniment to clear vocal/lead focus." },
  ];

  for (let i = 0; i < tracks.length; i++) {
    for (let j = i + 1; j < tracks.length; j++) {
      const a = tracks[i]!;
      const b = tracks[j]!;
      for (const band of bands) {
        const va = a.analysis.sixBandEnergy[band.key];
        const vb = b.analysis.sixBandEnergy[band.key];
        if (va >= band.threshold && vb >= band.threshold) {
          conflicts.push({
            trackA: a.name,
            trackB: b.name,
            band: band.name,
            combinedEnergyPct: va + vb,
            suggestion: `${a.name} (${va}%) and ${b.name} (${vb}%) compete in ${band.name}. ${band.tip}`,
          });
        }
      }
    }
  }

  return conflicts.sort((a, b) => b.combinedEnergyPct - a.combinedEnergyPct);
}
