import * as fs from "node:fs";
import * as path from "node:path";
import type { AudioAttachment } from "../../providers/types.js";
import { encodePcm16Wav, prepareWavForModel } from "./audio-encoder.js";
import { analyzeWavBuffer, parseWavHeader, readWavSample } from "./wav-analyzer.js";

const SAMPLE_PREVIEW_SECONDS = 4;
const MAX_SAMPLE_BYTES = 100 * 1024 * 1024;
const PAUSE_SECONDS = 0.35;
const PREVIEW_RMS = 10 ** (-18 / 20);
const PREVIEW_PEAK = 10 ** (-1 / 20);

export function samplePreviewFormat(filePath: string): "wav" | "aiff" | null {
  switch (path.extname(filePath).toLowerCase()) {
    case ".wav": return "wav";
    case ".aif":
    case ".aiff": return "aiff";
    default: return null;
  }
}

interface AuditionAudio {
  label: string;
  attachment: AudioAttachment;
}

/** Place each labeled clip in one WAV so the listener can hear all candidates together. */
export function combineAuditionAudio(
  previews: AuditionAudio[],
  options?: { levelMatch?: boolean },
): { attachment: AudioAttachment; ranges: Array<{ label: string; startSec: number; endSec: number }> } {
  if (!previews.length) throw new Error("No audition audio is available");
  const clips = previews.map(({ label, attachment }) => {
    const wav = Buffer.from(attachment.dataBase64, "base64");
    return { label, wav, header: parseWavHeader(wav) };
  });
  const { sampleRate } = clips[0].header;
  const channels = Math.max(...clips.map(({ header }) => header.channels));
  const pauseFrames = Math.round(sampleRate * PAUSE_SECONDS);
  const frames = clips.reduce((sum, clip) => sum + clip.header.sampleCount, pauseFrames * (clips.length - 1));
  const waveform = new Float32Array(frames * channels);

  let startFrame = 0;
  const ranges = clips.map(({ label, wav, header }) => {
    if (header.sampleRate !== sampleRate || (header.channels !== channels && header.channels !== 1)) {
      throw new Error("Audition previews must share a sample rate and compatible channel counts");
    }

    const bytesPerSample = header.bitsPerSample / 8;
    const clipSamples = waveform.subarray(startFrame * channels, (startFrame + header.sampleCount) * channels);
    let peak = 0;
    let sumSquares = 0;
    for (let frame = 0; frame < header.sampleCount; frame++) {
      for (let channel = 0; channel < channels; channel++) {
        const offset = header.dataStart + frame * header.frameStride + (channel % header.channels) * bytesPerSample;
        const value = readWavSample(wav, offset, header.audioFormat, header.bitsPerSample);
        clipSamples[frame * channels + channel] = value;
        peak = Math.max(peak, Math.abs(value));
        sumSquares += value * value;
      }
    }
    if (options?.levelMatch && peak > 0) {
      const rms = Math.sqrt(sumSquares / clipSamples.length);
      const gain = Math.min(PREVIEW_RMS / rms, PREVIEW_PEAK / peak);
      for (let i = 0; i < clipSamples.length; i++) clipSamples[i] *= gain;
    }

    const endFrame = startFrame + header.sampleCount;
    const range = { label, startSec: toSeconds(startFrame, sampleRate), endSec: toSeconds(endFrame, sampleRate) };
    startFrame = endFrame + pauseFrames;
    return range;
  });

  return {
    attachment: {
      format: "wav",
      label: `Audition ${previews.map(({ label }) => label).join(" / ")}`,
      durationSec: toSeconds(frames, sampleRate),
      dataBase64: encodePcm16Wav(waveform, sampleRate, channels).toString("base64"),
    },
    ranges,
  };
}

function toSeconds(frames: number, sampleRate: number): number {
  return Number((frames / sampleRate).toFixed(3));
}

/** Decode PCM AIFF in-process, including on the ExtensionHost where subprocesses are disabled. */
function aiffPreviewAsWav(file: Buffer): Buffer {
  const format = file.toString("ascii", 8, 12);
  if (format !== "AIFF" && format !== "AIFC") throw new Error("Invalid AIFF header");

  let channels = 0;
  let declaredFrames = 0;
  let bits = 0;
  let sampleRate = 0;
  let encoding = "NONE";
  let dataStart = 0;
  let dataEnd = 0;
  for (let offset = 12; offset + 8 <= file.length;) {
    const type = file.toString("ascii", offset, offset + 4);
    const size = file.readUInt32BE(offset + 4);
    const start = offset + 8;
    const end = Math.min(file.length, start + size);
    if (type === "COMM" && end - start >= (format === "AIFC" ? 22 : 18)) {
      channels = file.readUInt16BE(start);
      declaredFrames = file.readUInt32BE(start + 2);
      bits = file.readUInt16BE(start + 6);
      const exponent = file.readUInt16BE(start + 8) - 0x3fff;
      const significand = Number(file.readBigUInt64BE(start + 10)) / 2 ** 63;
      sampleRate = Math.round(significand * 2 ** exponent);
      if (format === "AIFC") encoding = file.toString("ascii", start + 18, start + 22);
    } else if (type === "SSND" && end - start >= 8) {
      dataStart = start + 8 + file.readUInt32BE(start);
      dataEnd = end;
    }
    offset = start + size + (size % 2);
  }

  const float = encoding.toLowerCase() === "fl32";
  const littleEndian = encoding === "sowt";
  const integerPCM = ["NONE", "twos", "sowt"].includes(encoding);
  if (!(float && bits === 32) && !(integerPCM && [8, 16, 24, 32].includes(bits))) {
    throw new Error(`Unsupported AIFF encoding ${encoding} at ${bits} bits`);
  }
  if (!channels || !sampleRate || sampleRate > 384000 || !dataStart || dataStart >= dataEnd) {
    throw new Error("AIFF file missing valid common or sound data chunk");
  }

  const bytesPerSample = bits / 8;
  const frameStride = bytesPerSample * channels;
  const frames = Math.min(declaredFrames, Math.floor((dataEnd - dataStart) / frameStride), sampleRate * SAMPLE_PREVIEW_SECONDS);
  const outputChannels = Math.min(channels, 2);
  const samples = new Float32Array(frames * outputChannels);
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < outputChannels; channel++) {
      const offset = dataStart + frame * frameStride + channel * bytesPerSample;
      const value = float
        ? file.readFloatBE(offset)
        : (littleEndian ? file.readIntLE(offset, bytesPerSample) : file.readIntBE(offset, bytesPerSample)) / 2 ** (bits - 1);
      samples[frame * outputChannels + channel] = Number.isFinite(value) ? value : 0;
    }
  }
  return encodePcm16Wav(samples, sampleRate, outputChannels);
}

export function prepareSampleAudition(filePath: string, label: string) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error("Sample path is not a file");
  if (stat.size > MAX_SAMPLE_BYTES) throw new Error("Sample exceeds the 100 MB audition limit");
  const input = fs.readFileSync(filePath);
  const magic = input.toString("ascii", 0, 4);
  if (magic !== "RIFF" && magic !== "FORM") {
    throw new Error("Use a WAV or PCM AIFF file for direct audio audition");
  }
  const wave = magic === "FORM" ? aiffPreviewAsWav(input) : input;
  const prepared = prepareWavForModel(wave, {
    label,
    maxDurationSec: SAMPLE_PREVIEW_SECONDS,
    mono: false,
  });

  const decoded = Buffer.from(prepared.attachment.dataBase64, "base64");
  const { crestFactorDb, lufsIntegrated, sixBandEnergy, stereo } = analyzeWavBuffer(decoded);

  return {
    attachment: prepared.attachment,
    isSilent: prepared.isSilent,
    dsp: {
      previewDurationSec: prepared.durationSec,
      peakDbfs: prepared.peakDb,
      rmsDbfs: prepared.rmsDb,
      crestFactorDb,
      lufsIntegrated,
      sixBandEnergy,
      phaseCorrelation: stereo.phaseCorrelation,
    },
  };
}
