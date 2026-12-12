import * as fs from "node:fs";
import * as path from "node:path";
import type { AudioAttachment } from "../../providers/types.js";
import { parseWavHeader, readWavSample } from "./wav-analyzer.js";

const MAX_INPUT_AUDIO_BYTES = 100 * 1024 * 1024;
const MAX_MODEL_AUDIO_BYTES = 10 * 1024 * 1024;

interface AudioPreparationOptions {
  maxDurationSec?: number;
  targetSampleRate?: number;
  mono?: boolean;
  label?: string;
}

export interface PreparedAudio {
  attachment: AudioAttachment;
  sampleRate: number;
  channels: number;
  durationSec: number;
  bytes: number;
  peakDb: number;
  rmsDb: number;
  isSilent: boolean;
}

export function encodePcm16Wav(samples: Float32Array, sampleRate: number, channels: number): Buffer {
  const ch = Math.max(1, channels);
  const dataBytes = samples.length * 2;
  const out = Buffer.allocUnsafe(44 + dataBytes);

  out.write("RIFF", 0);
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write("WAVE", 8);
  out.write("fmt ", 12);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(ch, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * ch * 2, 28);
  out.writeUInt16LE(ch * 2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    out.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return out;
}

export function prepareAudioForModel(
  filePath: string,
  opts?: AudioPreparationOptions,
): PreparedAudio {
  const absPath = path.resolve(filePath);
  const stat = fs.statSync(absPath);
  if (stat.size > MAX_INPUT_AUDIO_BYTES) {
    throw new Error(`Audio file too large (${stat.size} bytes > ${MAX_INPUT_AUDIO_BYTES})`);
  }
  const buf = fs.readFileSync(absPath);

  if (absPath.toLowerCase().endsWith(".mp3")) {
    if (buf.length > MAX_MODEL_AUDIO_BYTES) {
      throw new Error(`MP3 exceeds ${MAX_MODEL_AUDIO_BYTES} byte inline limit (${buf.length} bytes)`);
    }
    const maxDurationSec = Math.max(0.5, Math.min(20, opts?.maxDurationSec ?? 12));
    return {
      attachment: {
        dataBase64: buf.toString("base64"),
        format: "mp3",
        label: opts?.label ?? path.basename(absPath),
        durationSec: maxDurationSec,
      },
      sampleRate: 44100,
      channels: 2,
      durationSec: maxDurationSec,
      bytes: buf.length,
      peakDb: -6,
      rmsDb: -18,
      isSilent: buf.length < 256,
    };
  }

  return prepareWavForModel(buf, { ...opts, label: opts?.label ?? path.basename(absPath) });
}

export function prepareWavForModel(buf: Buffer, opts?: AudioPreparationOptions): PreparedAudio {
  const hdr = parseWavHeader(buf);
  const bytesPerSample = hdr.bitsPerSample / 8;
  const maxDurationSec = Math.max(0.5, Math.min(20, opts?.maxDurationSec ?? 12));
  const usedFrames = Math.min(hdr.sampleCount, Math.floor(maxDurationSec * hdr.sampleRate));

  const mono = opts?.mono ?? true;
  const targetCh = mono ? 1 : Math.min(2, hdr.channels);
  const targetRate = Math.max(8000, Math.min(48000, Math.round(opts?.targetSampleRate ?? 24000)));
  const outFrames = Math.max(1, Math.floor((usedFrames * targetRate) / hdr.sampleRate));
  const outSamples = new Float32Array(outFrames * targetCh);

  let sumSq = 0;
  let peak = 0;
  const srcRatio = usedFrames / outFrames;

  for (let i = 0; i < outFrames; i++) {
    const srcPos = Math.min(Math.max(0, usedFrames - 1), i * srcRatio);
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(usedFrames - 1, idx0 + 1);
    const frac = srcPos - idx0;

    if (targetCh === 1) {
      let s0 = 0;
      let s1 = 0;
      for (let ch = 0; ch < hdr.channels; ch++) {
        s0 += readWavSample(buf, hdr.dataStart + idx0 * hdr.frameStride + ch * bytesPerSample, hdr.audioFormat, hdr.bitsPerSample);
        s1 += readWavSample(buf, hdr.dataStart + idx1 * hdr.frameStride + ch * bytesPerSample, hdr.audioFormat, hdr.bitsPerSample);
      }
      const val = (s0 + (s1 - s0) * frac) / hdr.channels;
      outSamples[i] = val;
      const absV = Math.abs(val);
      if (absV > peak) peak = absV;
      sumSq += val * val;
    } else {
      for (let ch = 0; ch < 2; ch++) {
        const srcCh = Math.min(hdr.channels - 1, ch);
        const s0 = readWavSample(buf, hdr.dataStart + idx0 * hdr.frameStride + srcCh * bytesPerSample, hdr.audioFormat, hdr.bitsPerSample);
        const s1 = readWavSample(buf, hdr.dataStart + idx1 * hdr.frameStride + srcCh * bytesPerSample, hdr.audioFormat, hdr.bitsPerSample);
        const val = s0 + (s1 - s0) * frac;
        outSamples[i * 2 + ch] = val;
        const absV = Math.abs(val);
        if (absV > peak) peak = absV;
        sumSq += val * val;
      }
    }
  }

  const encodedWav = encodePcm16Wav(outSamples, targetRate, targetCh);
  if (encodedWav.length > MAX_MODEL_AUDIO_BYTES) {
    throw new Error(`Encoded WAV exceeds ${MAX_MODEL_AUDIO_BYTES} byte inline limit (${encodedWav.length} bytes)`);
  }

  const totalCount = outFrames * targetCh;
  const rms = totalCount > 0 ? Math.sqrt(sumSq / totalCount) : 0;
  const rmsDb = rms <= 1e-9 ? -96 : Number(Math.max(-96, 20 * Math.log10(rms)).toFixed(2));
  const peakDb = peak <= 1e-9 ? -96 : Number(Math.max(-96, 20 * Math.log10(peak)).toFixed(2));
  const durationSec = Number((outFrames / targetRate).toFixed(2));

  return {
    attachment: {
      dataBase64: encodedWav.toString("base64"),
      format: "wav",
      label: opts?.label,
      durationSec,
    },
    sampleRate: targetRate,
    channels: targetCh,
    durationSec,
    bytes: encodedWav.length,
    peakDb,
    rmsDb,
    isSilent: rmsDb < -72 || peak < 1e-4,
  };
}
