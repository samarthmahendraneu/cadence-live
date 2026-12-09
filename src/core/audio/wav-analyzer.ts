import * as fs from "node:fs";

const MAX_WAV_BYTES = 100 * 1024 * 1024; // 100 MB safety ceiling

export interface WavAnalysis {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  audioFormat: number;
  durationSec: number;
  sampleCount: number;
  rmsDbfs: number;
  peakDbfs: number;
  crestFactorDb: number;
  clippedSamples: number;
  spectralBalance: {
    lowPct: number;
    midPct: number;
    highPct: number;
  };
  onsetBeats: number[];
  summary: string;
}

function toDbfs(linear: number): number {
  if (linear <= 1e-9) return -96;
  return Math.max(-96, 20 * Math.log10(linear));
}

export function analyzeWavBuffer(buf: Buffer, bpm = 120): WavAnalysis {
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

  const durationSec = sampleCount / sampleRate;

  let sumSq = 0;
  let peak = 0;
  let clippedSamples = 0;

  // 1st-order crossover coefficients for low (<250 Hz), mid (250-4000 Hz), high (>4000 Hz)
  const lpAlpha = 1 - Math.exp((-2 * Math.PI * 250) / sampleRate);
  const hpAlpha = Math.exp((-2 * Math.PI * 4000) / sampleRate);
  let lpState = 0;
  let hpInputPrev = 0;
  let hpState = 0;
  let lowEnergy = 0;
  let midEnergy = 0;
  let highEnergy = 0;

  // Compute 10ms RMS energy blocks inline without allocating a multi-megabyte Float64Array
  const hopSamples = Math.max(64, Math.floor(sampleRate * 0.01));
  const energies: number[] = [];
  let blockSq = 0;
  let blockCount = 0;

  for (let i = 0; i < sampleCount; i++) {
    let frameSum = 0;
    const frameOffset = dataStart + i * frameStride;

    for (let ch = 0; ch < channels; ch++) {
      const sampleOffset = frameOffset + ch * bytesPerSample;
      let val = 0;
      if (audioFormat === 3) {
        val = buf.readFloatLE(sampleOffset);
      } else if (bitsPerSample === 16) {
        val = buf.readInt16LE(sampleOffset) / 32768;
      } else if (bitsPerSample === 24) {
        const b0 = buf[sampleOffset]!;
        const b1 = buf[sampleOffset + 1]!;
        const b2 = buf[sampleOffset + 2]!;
        let raw = (b2 << 16) | (b1 << 8) | b0;
        if (raw & 0x800000) raw |= ~0xffffff;
        val = raw / 8388608;
      } else if (bitsPerSample === 32) {
        val = buf.readInt32LE(sampleOffset) / 2147483648;
      } else {
        val = (buf[sampleOffset]! - 128) / 128;
      }

      const absVal = Math.abs(val);
      if (absVal > peak) peak = absVal;
      if (absVal >= 0.999) clippedSamples++;
      sumSq += val * val;
      frameSum += val;
    }

    const m = frameSum / channels;
    blockSq += m * m;
    blockCount++;
    if (blockCount === hopSamples) {
      energies.push(Math.sqrt(blockSq / hopSamples));
      blockSq = 0;
      blockCount = 0;
    }

    lpState += lpAlpha * (m - lpState);
    hpState = hpAlpha * (hpState + m - hpInputPrev);
    hpInputPrev = m;
    const low = lpState;
    const high = hpState;
    const mid = m - low - high;

    lowEnergy += low * low;
    midEnergy += mid * mid;
    highEnergy += high * high;
  }

  const totalChannelsSamples = sampleCount * channels;
  const rms = Math.sqrt(sumSq / totalChannelsSamples);
  const rmsDbfs = Number(toDbfs(rms).toFixed(2));
  const peakDbfs = Number(toDbfs(peak).toFixed(2));
  const crestFactorDb = Number(Math.max(0, peakDbfs - rmsDbfs).toFixed(2));

  const bandTotal = Math.max(1e-12, lowEnergy + midEnergy + highEnergy);
  const lowPct = Math.round((lowEnergy / bandTotal) * 100);
  const highPct = Math.round((highEnergy / bandTotal) * 100);
  const midPct = Math.max(0, 100 - lowPct - highPct);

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
      const beat = Number(((timeSec * bpm) / 60).toFixed(3));
      onsetBeats.push(beat);
      lastOnsetFrame = f;
      if (onsetBeats.length >= 128) break;
    }
  }

  const summary =
    `duration=${durationSec.toFixed(2)}s (${sampleRate}Hz/${bitsPerSample}bit/${channels}ch), ` +
    `RMS=${rmsDbfs} dBFS, Peak=${peakDbfs} dBFS, Crest=${crestFactorDb} dB, ` +
    `Clips=${clippedSamples}, Bands(L/M/H)=${lowPct}%/${midPct}%/${highPct}%, ` +
    `Onsets=${onsetBeats.length}`;

  return {
    sampleRate,
    channels,
    bitsPerSample,
    audioFormat,
    durationSec: Number(durationSec.toFixed(3)),
    sampleCount,
    rmsDbfs,
    peakDbfs,
    crestFactorDb,
    clippedSamples,
    spectralBalance: { lowPct, midPct, highPct },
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
