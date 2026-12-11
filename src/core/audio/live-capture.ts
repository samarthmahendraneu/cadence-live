import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { LiveHost } from "../../live/adapter.js";
import type { AbletonOscSidecar } from "../../sidecar/osc-client.js";
import { prepareAudioForModel, type PreparedAudio } from "./audio-encoder.js";
import { analyzeWavFile, type WavAnalysis } from "./wav-analyzer.js";

const execFileAsync = promisify(execFile);

export type AudioCaptureSource = "ableton_live" | "audio_track" | "file";

export interface CaptureAbletonAudioResult {
  captureSource: AudioCaptureSource;
  wavPath: string;
  dsp: WavAnalysis | null;
  prepared: PreparedAudio;
  warning?: string;
}

export function getAudioTapPaths(storageDir: string): {
  appDir: string;
  binaryPath: string;
  plistPath: string;
} {
  const appDir = path.join(storageDir, "bin", "CadenceAudioTap.app");
  return {
    appDir,
    binaryPath: path.join(appDir, "Contents", "MacOS", "cadence-audio-tap"),
    plistPath: path.join(appDir, "Contents", "Info.plist"),
  };
}

export function isAudioTapInstalled(storageDir: string): boolean {
  if (process.platform !== "darwin") return false;
  const { binaryPath } = getAudioTapPaths(storageDir);
  return fs.existsSync(binaryPath);
}

function findBundledAudioTapSource(): { swiftPath: string; plistPath: string } {
  const candidates = [
    path.resolve(process.cwd(), "sidecar", "cadence-audio-tap"),
    ...(typeof __dirname === "string"
      ? [path.resolve(__dirname, "../../../sidecar/cadence-audio-tap"), path.resolve(__dirname, "../sidecar/cadence-audio-tap")]
      : []),
    ...(process.argv[1]
      ? [path.resolve(path.dirname(path.resolve(process.argv[1])), "../sidecar/cadence-audio-tap")]
      : []),
  ];
  for (const dir of candidates) {
    const swiftPath = path.join(dir, "main.swift");
    const plistPath = path.join(dir, "Info.plist");
    if (fs.existsSync(swiftPath) && fs.existsSync(plistPath)) {
      return { swiftPath, plistPath };
    }
  }
  throw new Error(
    "Bundled sidecar/cadence-audio-tap/main.swift not found. Run from the cadence-live repository root.",
  );
}

export async function installAudioTapHelper(storageDir: string): Promise<{
  installed: true;
  appDir: string;
  binaryPath: string;
}> {
  if (process.platform !== "darwin") {
    throw new Error("CoreAudio Process Tap is only supported on macOS 14.2+.");
  }

  const { swiftPath, plistPath: srcPlist } = findBundledAudioTapSource();
  const { appDir, binaryPath, plistPath } = getAudioTapPaths(storageDir);
  fs.mkdirSync(path.dirname(binaryPath), { recursive: true, mode: 0o755 });
  fs.copyFileSync(srcPlist, plistPath);

  try {
    await execFileAsync(
      "swiftc",
      ["-O", "-target", `${process.arch}-apple-macosx14.2`, swiftPath, "-o", binaryPath],
      { timeout: 60_000 },
    );
  } catch (err) {
    throw new Error(
      `Failed to compile CadenceAudioTap with swiftc (requires Xcode CLI tools on macOS 14.2+): ${(err as Error).message}`,
    );
  }

  // Ad-hoc codesign bundle so macOS tracks Screen & System Audio Recording permission cleanly
  try {
    await execFileAsync("codesign", ["--force", "--deep", "--sign", "-", appDir], { timeout: 15_000 });
  } catch {
    // Non-fatal if codesign is unavailable in minimal test environments
  }

  return { installed: true, appDir, binaryPath };
}

export async function captureAbletonAudio(opts: {
  host: LiveHost;
  osc?: AbletonOscSidecar;
  storageDir: string;
  source?: "auto" | AudioCaptureSource;
  trackId?: string;
  filePath?: string;
  startBeat?: number;
  durationSec?: number;
  mono?: boolean;
  label?: string;
}): Promise<CaptureAbletonAudioResult> {
  const durationSec = Math.max(1, Math.min(20, opts.durationSec ?? 8));
  const reqSource = opts.source ?? "auto";

  let chosen: AudioCaptureSource;
  if (reqSource === "auto") {
    if (opts.filePath) chosen = "file";
    else if (opts.trackId) chosen = "audio_track";
    else if (isAudioTapInstalled(opts.storageDir)) chosen = "ableton_live";
    else if (opts.host.song.tracks.some((t) => t.kind === "audio")) chosen = "audio_track";
    else {
      throw new Error(
        "No audio source ready: run `cadence audio tap-install` on macOS 14.2+ to capture Ableton Live's Master output directly, or pass `track_id` (Audio track) / `file_path` (.wav/.mp3).",
      );
    }
  } else {
    chosen = reqSource;
  }

  let capturedPath = "";

  if (chosen === "file") {
    const raw = opts.filePath?.trim();
    if (!raw) throw new Error("file_path is required when source='file'");
    const abs = path.resolve(raw);
    if (!fs.existsSync(abs)) throw new Error(`Audio file not found: ${abs}`);
    capturedPath = abs;
  } else if (chosen === "audio_track") {
    const audioTrack = opts.trackId
      ? opts.host.song.tracks.find((t) => t.handleId === opts.trackId && t.kind === "audio")
      : opts.host.song.tracks.find((t) => t.kind === "audio");
    if (!audioTrack) {
      throw new Error("No AudioTrack available to render via renderPreFxAudio (pass an Audio track_id or use ableton_live tap).");
    }
    const bpm = Math.max(20, opts.host.song.tempo || 120);
    const beatLen = Math.max(4, (durationSec * bpm) / 60);
    const firstClip = audioTrack.arrangementClips[0];
    const startBeat = opts.startBeat ?? firstClip?.startTime ?? 0;
    const endBeat = startBeat + beatLen;
    capturedPath = await opts.host.resources.renderPreFxAudio(audioTrack, startBeat, endBeat);
  } else {
    const { binaryPath } = getAudioTapPaths(opts.storageDir);
    if (!fs.existsSync(binaryPath)) {
      throw new Error(
        "CadenceAudioTap.app is not installed. Run `cadence audio tap-install` once on macOS 14.2+.",
      );
    }
    const tmpDir = path.join(os.tmpdir(), "cadence-listen");
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    capturedPath = path.join(tmpDir, `ableton_${Date.now()}.wav`);

    const oscReady = Boolean(opts.osc?.isEnabled());
    if (oscReady && opts.osc) {
      if (opts.startBeat !== undefined) {
        await opts.osc.setPlayhead(opts.startBeat);
      }
      await opts.osc.play();
    }

    try {
      await execFileAsync(
        binaryPath,
        ["--out", capturedPath, "--duration", String(durationSec), "--process", "Live"],
        { timeout: (durationSec + 10) * 1000 },
      );
    } finally {
      if (oscReady && opts.osc) {
        await opts.osc.stop().catch(() => {});
      }
    }
  }

  const isMp3 = capturedPath.toLowerCase().endsWith(".mp3");
  const dsp = isMp3 ? null : analyzeWavFile(capturedPath, opts.host.song.tempo || 120);
  const prepared = prepareAudioForModel(capturedPath, {
    maxDurationSec: durationSec,
    mono: opts.mono ?? true,
    label: opts.label ?? `${chosen}@${Math.round(opts.host.song.tempo || 120)}bpm`,
  });

  let warning: string | undefined;
  if (prepared.isSilent) {
    warning =
      chosen === "ableton_live"
        ? "Captured audio is near-silent (RMS < -72 dBFS). Either Ableton transport is stopped (enable CadenceOSC or press Play in Live), or macOS blocked Screen & System Audio Recording permission for CadenceAudioTap in System Settings -> Privacy & Security."
        : "Captured audio is near-silent (RMS < -72 dBFS). Check that clips exist in the selected beat range and track is not muted.";
  }

  return {
    captureSource: chosen,
    wavPath: capturedPath,
    dsp,
    prepared,
    ...(warning ? { warning } : {}),
  };
}
