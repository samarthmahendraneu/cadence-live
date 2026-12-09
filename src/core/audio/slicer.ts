import * as fs from "node:fs";
import * as path from "node:path";
import { assertPathInside, writeFileAtomic } from "../security.js";
import { analyzeWavBuffer, parseWavHeader, readWavSample } from "./wav-analyzer.js";

export interface WavSliceSegment {
  index: number;
  startFrame: number;
  endFrame: number;
  startBeat: number;
  durationBeats: number;
  durationSec: number;
  wavBuffer: Buffer;
}

export interface WrittenWavSlice {
  index: number;
  filePath: string;
  startBeat: number;
  durationBeats: number;
  durationSec: number;
}

function encodePcm16Wav(
  sampleRate: number,
  channels: number,
  interleavedInt16: Int16Array,
): Buffer {
  const dataBytes = interleavedInt16.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < interleavedInt16.length; i++) {
    buf.writeInt16LE(interleavedInt16[i]!, 44 + i * 2);
  }
  return buf;
}

/**
 * Pure-TS transient WAV slicer:
 * Splits a PCM/IEEE-float WAV buffer into click-free 16-bit PCM slices using
 * supplied `onsetBeats` or automatic transient detection from `analyzeWavBuffer`.
 */
export function sliceWavBuffer(
  buf: Buffer,
  opts: {
    bpm?: number;
    onsetBeats?: number[];
    maxSlices?: number;
    fadeMs?: number;
    minSliceMs?: number;
  } = {},
): WavSliceSegment[] {
  const hdr = parseWavHeader(buf);
  const bpm = opts.bpm && Number.isFinite(opts.bpm) && opts.bpm > 0 ? opts.bpm : 120;
  const maxSlices = Math.max(1, Math.min(64, Math.round(opts.maxSlices ?? 16)));
  const fadeMs = Math.max(0, Math.min(25, opts.fadeMs ?? 3));
  const minSliceFrames = Math.max(64, Math.floor((hdr.sampleRate * (opts.minSliceMs ?? 45)) / 1000));
  const bytesPerSample = hdr.bitsPerSample / 8;

  const detectedBeats =
    opts.onsetBeats && opts.onsetBeats.length > 0
      ? opts.onsetBeats
      : analyzeWavBuffer(buf, bpm).onsetBeats;

  const boundaries = new Set<number>([0]);
  for (const beat of detectedBeats) {
    if (!Number.isFinite(beat) || beat < 0) continue;
    const sec = (beat * 60) / bpm;
    const frame = Math.round(sec * hdr.sampleRate);
    if (frame > 0 && frame < hdr.sampleCount) {
      boundaries.add(frame);
    }
  }

  const sortedStarts = [...boundaries].sort((a, b) => a - b);
  const filteredStarts: number[] = [0];
  for (let i = 1; i < sortedStarts.length; i++) {
    const f = sortedStarts[i]!;
    if (f - filteredStarts[filteredStarts.length - 1]! >= minSliceFrames) {
      filteredStarts.push(f);
    }
    if (filteredStarts.length >= maxSlices) break;
  }

  // Fallback equal grid if no internal transients crossed threshold
  if (filteredStarts.length === 1 && hdr.sampleCount >= minSliceFrames * 4) {
    const targetSlices = Math.min(maxSlices, 8);
    const step = Math.floor(hdr.sampleCount / targetSlices);
    for (let s = 1; s < targetSlices; s++) {
      filteredStarts.push(s * step);
    }
  }

  const fadeFrames = Math.floor((hdr.sampleRate * fadeMs) / 1000);
  const segments: WavSliceSegment[] = [];

  for (let idx = 0; idx < filteredStarts.length; idx++) {
    const startFrame = filteredStarts[idx]!;
    const endFrame =
      idx + 1 < filteredStarts.length ? filteredStarts[idx + 1]! : hdr.sampleCount;
    const frameLen = endFrame - startFrame;
    if (frameLen <= 0) continue;

    const pcm = new Int16Array(frameLen * hdr.channels);
    const actualFade = Math.min(fadeFrames, Math.floor(frameLen / 4));

    for (let f = 0; f < frameLen; f++) {
      let gain = 1;
      if (actualFade > 0) {
        if (f < actualFade) {
          gain = f / actualFade;
        } else if (f >= frameLen - actualFade) {
          gain = (frameLen - 1 - f) / actualFade;
        }
      }

      const srcFrameOffset = hdr.dataStart + (startFrame + f) * hdr.frameStride;
      for (let ch = 0; ch < hdr.channels; ch++) {
        const val = readWavSample(
          buf,
          srcFrameOffset + ch * bytesPerSample,
          hdr.audioFormat,
          hdr.bitsPerSample,
        );
        const scaled = Math.max(-1, Math.min(1, val * gain));
        pcm[f * hdr.channels + ch] = Math.round(scaled * 32767);
      }
    }

    const startSec = startFrame / hdr.sampleRate;
    const durationSec = frameLen / hdr.sampleRate;
    const startBeat = Number(((startSec * bpm) / 60).toFixed(3));
    const durationBeats = Number(((durationSec * bpm) / 60).toFixed(3));

    segments.push({
      index: idx,
      startFrame,
      endFrame,
      startBeat,
      durationBeats,
      durationSec: Number(durationSec.toFixed(4)),
      wavBuffer: encodePcm16Wav(hdr.sampleRate, hdr.channels, pcm),
    });
  }

  return segments;
}

export function sliceWavFileToDirectory(
  wavPath: string,
  outDir: string,
  opts: {
    bpm?: number;
    onsetBeats?: number[];
    maxSlices?: number;
    fadeMs?: number;
    prefix?: string;
  } = {},
): { slices: WrittenWavSlice[] } {
  const buf = fs.readFileSync(wavPath);
  const segments = sliceWavBuffer(buf, opts);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const safePrefix = (opts.prefix ?? path.basename(wavPath, path.extname(wavPath)))
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 32) || "slice";

  const slices: WrittenWavSlice[] = [];
  for (const seg of segments) {
    const filename = `${safePrefix}_slice_${String(seg.index + 1).padStart(2, "0")}.wav`;
    const filePath = assertPathInside(outDir, filename);
    writeFileAtomic(filePath, seg.wavBuffer, 0o600);
    slices.push({
      index: seg.index,
      filePath,
      startBeat: seg.startBeat,
      durationBeats: seg.durationBeats,
      durationSec: seg.durationSec,
    });
  }
  return { slices };
}
