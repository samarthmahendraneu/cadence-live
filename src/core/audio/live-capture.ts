import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as path from "node:path";
import { promisify } from "node:util";
import type { LiveHost, LiveTrack } from "../../live/adapter.js";
import { getSongTimeSignature } from "../../live/context-builder.js";
import type { AbletonOscSidecar, OscTransportState } from "../../sidecar/osc-client.js";
import { beatsPerBar } from "../music/theory.js";
import {
  assertPathInside,
  timingSafeTokenEqual,
  validateJsonContentType,
  validateLocalHostHeader,
  validateOriginHeader,
} from "../security.js";
import { prepareAudioForModel, type PreparedAudio } from "./audio-encoder.js";
import { analyzeWavFile, type WavAnalysis } from "./wav-analyzer.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_AUDIO_TAP_PORT = 38422;

export type AudioCaptureSource = "ableton_live" | "audio_track" | "file";

export interface ListenedRangeInfo {
  startBeat: number;
  endBeat: number;
  startBar: number;
  endBar: number;
  durationSec: number;
  sectionName?: string;
  selectionReason: string;
  soloedTracks: string[];
  autoTransport: "osc_autoplay" | "manual";
  oscConnected: boolean;
}

export interface CaptureAbletonAudioResult {
  captureSource: AudioCaptureSource;
  wavPath: string;
  dsp: WavAnalysis | null;
  prepared: PreparedAudio;
  listenedRange?: ListenedRangeInfo;
  warning?: string;
}

export function getAudioTapPaths(storageDir: string): {
  appDir: string;
  binaryPath: string;
  plistPath: string;
  capturesDir: string;
} {
  const appDir = path.join(storageDir, "bin", "CadenceAudioTap.app");
  return {
    appDir,
    binaryPath: path.join(appDir, "Contents", "MacOS", "cadence-audio-tap"),
    plistPath: path.join(appDir, "Contents", "Info.plist"),
    capturesDir: path.join(storageDir, "captures"),
  };
}

export function isAudioTapInstalled(storageDir: string): boolean {
  if (process.platform !== "darwin") return false;
  const { binaryPath } = getAudioTapPaths(storageDir);
  return fs.existsSync(binaryPath);
}

function pruneOldCaptures(capturesDir: string, keep = 10): void {
  try {
    if (!fs.existsSync(capturesDir)) return;
    const files = fs
      .readdirSync(capturesDir)
      .filter((f) => f.endsWith(".wav"))
      .map((f) => {
        const full = path.join(capturesDir, f);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(keep)) {
      fs.unlinkSync(stale.full);
    }
  } catch {
    // Non-fatal cleanup
  }
}

function findBundledAudioTapSource(): { swiftPath: string; plistPath: string } {
  const candidates = [
    path.resolve(process.cwd(), "sidecar", "cadence-audio-tap"),
    ...(typeof __dirname === "string"
      ? [
          path.resolve(__dirname, "../../../sidecar/cadence-audio-tap"),
          path.resolve(__dirname, "../sidecar/cadence-audio-tap"),
        ]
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

function isSandboxPermissionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  const code = String(e?.code ?? "");
  const msg = String(e?.message ?? "");
  return (
    code === "ERR_ACCESS_DENIED" ||
    /access to this api has been restricted|allow-child-process|allow-fs-write/i.test(msg)
  );
}

/**
 * Launch CadenceAudioTap.app via macOS LaunchServices (`open -W -n -a`) so
 * macOS attributes System Audio Recording (TCC) permission directly to
 * CadenceAudioTap.app (which declares NSAudioCaptureUsageDescription) rather
 * than inheriting Ableton Live's or Terminal's responsible-process attribution.
 * Falls back cleanly to direct binary execution if LaunchServices is unavailable.
 */
async function execAudioTap(opts: {
  appDir: string;
  binaryPath: string;
  outPath: string;
  durationSec: number;
  processHint: string;
}): Promise<{ mode?: string }> {
  const timeoutMs = (opts.durationSec + 12) * 1000;
  const metaPath = `${opts.outPath}.meta.json`;

  if (process.platform === "darwin" && fs.existsSync(opts.appDir)) {
    try {
      await execFileAsync(
        "/usr/bin/open",
        [
          "-W",
          "-n",
          "-a",
          opts.appDir,
          "--args",
          "--out",
          opts.outPath,
          "--meta",
          metaPath,
          "--duration",
          String(opts.durationSec),
          "--process",
          opts.processHint,
        ],
        { timeout: timeoutMs },
      );

      let meta: { ok?: boolean; mode?: string; error?: string } | null = null;
      if (fs.existsSync(metaPath)) {
        try {
          meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { ok?: boolean; mode?: string; error?: string };
        } catch {
          // ignore malformed meta
        } finally {
          try {
            fs.unlinkSync(metaPath);
          } catch {
            // ignore
          }
        }
      }

      if (meta && meta.ok === false) {
        throw new Error(meta.error || "CadenceAudioTap failed");
      }
      if (fs.existsSync(opts.outPath) && fs.statSync(opts.outPath).size > 44) {
        return { mode: meta?.mode };
      }
    } catch (err) {
      if (fs.existsSync(metaPath)) {
        try {
          fs.unlinkSync(metaPath);
        } catch {
          // ignore
        }
      }
      if (isSandboxPermissionError(err)) {
        throw err;
      }
      // Fall through to direct binary invocation in headless/non-LaunchServices environments
    }
  }

  const { stdout } = await execFileAsync(
    opts.binaryPath,
    ["--out", opts.outPath, "--duration", String(opts.durationSec), "--process", opts.processHint],
    { timeout: timeoutMs },
  );
  try {
    const parsed = JSON.parse(stdout.trim()) as { mode?: string };
    return { mode: parsed.mode };
  } catch {
    return {};
  }
}

function requestLoopbackTapCapture(opts: {
  port: number;
  token: string;
  durationSec: number;
  outPath: string;
  processHint?: string;
}): Promise<{ wavPath: string; mode?: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      durationSec: opts.durationSec,
      outPath: opts.outPath,
      processHint: opts.processHint ?? "Live",
    });
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        path: "/capture",
        method: "POST",
        headers: {
          Host: `127.0.0.1:${opts.port}`,
          Authorization: `Bearer ${opts.token}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: (opts.durationSec + 15) * 1000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: { ok?: boolean; wavPath?: string; mode?: string; error?: string } = {};
          try {
            parsed = text ? (JSON.parse(text) as typeof parsed) : {};
          } catch {
            // handled below
          }
          if ((res.statusCode ?? 500) >= 400 || !parsed.ok || !parsed.wavPath) {
            reject(new Error(parsed.error || `Audio tap server HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
            return;
          }
          resolve({ wavPath: parsed.wavPath, mode: parsed.mode });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Loopback audio tap server timed out"));
    });
    req.on("error", (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

export interface AudioTapServerHandle {
  port: number;
  url: string;
  close(): Promise<void>;
}

export async function startAudioTapHttpServer(opts: {
  storageDir: string;
  token: string;
  port?: number;
  /** Test hook: override capture execution in unit tests */
  _captureFn?: (req: { outPath: string; durationSec: number; processHint: string }) => Promise<{ mode?: string }>;
}): Promise<AudioTapServerHandle> {
  const { appDir, binaryPath, capturesDir } = getAudioTapPaths(opts.storageDir);
  fs.mkdirSync(capturesDir, { recursive: true, mode: 0o700 });

  const server = http.createServer((req, res) => {
    const send = (status: number, body: Record<string, unknown>) => {
      const json = JSON.stringify(body);
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(json),
        "Cache-Control": "no-store",
      });
      res.end(json);
    };

    if (!validateLocalHostHeader(req.headers.host, "127.0.0.1")) {
      send(403, { ok: false, error: "Forbidden Host header" });
      return;
    }
    if (!validateOriginHeader(req.headers.origin)) {
      send(403, { ok: false, error: "Cross-origin requests are blocked" });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const pathname = (req.url ?? "/").split("?")[0];

    if (method === "GET" && pathname === "/health") {
      send(200, { ok: true, tapInstalled: isAudioTapInstalled(opts.storageDir) });
      return;
    }

    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Bearer ") || !timingSafeTokenEqual(auth.slice(7).trim(), opts.token)) {
      send(401, { ok: false, error: "Unauthorized" });
      return;
    }

    if (method !== "POST" || pathname !== "/capture") {
      send(404, { ok: false, error: "Not found" });
      return;
    }

    if (!validateJsonContentType(req.headers["content-type"])) {
      send(415, { ok: false, error: "Expected application/json" });
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total <= 65_536) chunks.push(c);
    });
    req.on("end", () => {
      void (async () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
            durationSec?: number;
            outPath?: string;
            processHint?: string;
          };
          const durationSec = Math.max(1, Math.min(20, Number(body.durationSec ?? 8)));
          const processHint = typeof body.processHint === "string" && body.processHint.trim()
            ? body.processHint.trim()
            : "Live";
          const defaultOut = path.join(capturesDir, `ableton_${Date.now()}.wav`);
          const targetOut = body.outPath
            ? assertPathInside(capturesDir, body.outPath)
            : defaultOut;
          fs.mkdirSync(path.dirname(targetOut), { recursive: true, mode: 0o700 });

          let mode = "process_tap";
          if (opts._captureFn) {
            const r = await opts._captureFn({ outPath: targetOut, durationSec, processHint });
            if (r.mode) mode = r.mode;
          } else {
            if (!fs.existsSync(binaryPath)) {
              send(400, {
                ok: false,
                error: "CadenceAudioTap.app is not installed. Run `cadence audio tap-install` first.",
              });
              return;
            }
            const tapRes = await execAudioTap({
              appDir,
              binaryPath,
              outPath: targetOut,
              durationSec,
              processHint,
            });
            if (tapRes.mode) mode = tapRes.mode;
          }

          pruneOldCaptures(capturesDir, 10);
          send(200, { ok: true, wavPath: targetOut, mode });
        } catch (err) {
          send(400, { ok: false, error: (err as Error).message });
        }
      })();
    });
  });

  const requestedPort = opts.port ?? DEFAULT_AUDIO_TAP_PORT;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const boundPort = (server.address() as net.AddressInfo).port;
  return {
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveSoloTracks(host: LiveHost, selectors?: string[]): LiveTrack[] {
  if (!selectors || selectors.length === 0) return [];
  const tracks = host.song.tracks;
  const matched: LiveTrack[] = [];
  const seen = new Set<string>();

  for (const raw of selectors) {
    const sel = raw.trim();
    if (!sel) continue;
    const lower = sel.toLowerCase();
    const found =
      tracks.find((t) => t.handleId === sel) ??
      tracks.find((t) => t.name.toLowerCase() === lower) ??
      tracks.find((t) => t.name.toLowerCase().includes(lower));
    if (!found) {
      const available = tracks.map((t) => `"${t.name}" (${t.handleId})`).join(", ");
      throw new Error(`Could not find track "${sel}" to solo. Available tracks: ${available || "(none)"}`);
    }
    if (!seen.has(found.handleId)) {
      seen.add(found.handleId);
      matched.push(found);
    }
  }
  return matched;
}

export interface ResolvedListenWindow {
  startBeat: number;
  endBeat: number;
  startBar: number;
  endBar: number;
  durationSec: number;
  sectionName?: string;
  selectionReason: string;
}

function findDensestStartBeat(tracks: LiveTrack[], bpb: number): number | null {
  const candidates = new Set<number>();
  for (const t of tracks) {
    if (t.mute) continue;
    for (const c of t.arrangementClips) {
      if (c.muted || c.duration <= 0) continue;
      candidates.add(Math.max(0, c.startTime));
    }
  }
  if (candidates.size === 0) return null;

  const sorted = [...candidates].sort((a, b) => a - b);
  let bestBeat = sorted[0]!;
  let bestCount = -1;

  for (const beat of sorted) {
    let active = 0;
    for (const t of tracks) {
      if (t.mute) continue;
      const hasActive = t.arrangementClips.some(
        (c) => !c.muted && c.duration > 0 && beat >= c.startTime - 0.01 && beat < c.startTime + c.duration - 0.01,
      );
      if (hasActive) active++;
    }
    if (active > bestCount) {
      bestCount = active;
      bestBeat = beat;
    }
  }

  // Snap down to bar boundary when within 0.05 beats of a bar line
  const barPos = Math.round(bestBeat / bpb) * bpb;
  if (Math.abs(bestBeat - barPos) <= 0.05) {
    return Math.max(0, barPos);
  }
  return Number(bestBeat.toFixed(3));
}

export function resolveListenWindow(
  host: LiveHost,
  opts: {
    startBeat?: number;
    startBar?: number;
    bars?: number;
    section?: string;
    durationSec?: number;
    soloTracks?: LiveTrack[];
  },
): ResolvedListenWindow {
  const tempo = Math.max(20, host.song.tempo || 120);
  const sig = getSongTimeSignature(host.song);
  const bpb = Math.max(1, beatsPerBar(sig));
  const cues = [...host.song.cuePoints].sort((a, b) => a.time - b.time);

  let startBeat = 0;
  let sectionName: string | undefined;
  let selectionReason = "default_start";
  let sectionBeatsHint: number | undefined;

  if (opts.startBeat !== undefined && Number.isFinite(opts.startBeat)) {
    startBeat = Math.max(0, opts.startBeat);
    selectionReason = "explicit_start_beat";
  } else if (opts.startBar !== undefined && Number.isFinite(opts.startBar)) {
    startBeat = Math.max(0, (Math.max(1, opts.startBar) - 1) * bpb);
    selectionReason = "explicit_start_bar";
  } else if (opts.section && opts.section.trim()) {
    const needle = opts.section.trim().toLowerCase();
    const idx =
      cues.findIndex((c) => c.name.toLowerCase() === needle) >= 0
        ? cues.findIndex((c) => c.name.toLowerCase() === needle)
        : cues.findIndex((c) => c.name.toLowerCase().includes(needle));
    if (idx < 0) {
      const available = cues.map((c) => `"${c.name}" (Bar ${Math.floor(c.time / bpb) + 1})`).join(", ");
      throw new Error(
        `Cue section "${opts.section}" not found. Available cue points: ${available || "(none — pass start_bar instead)"}`,
      );
    }
    const cue = cues[idx]!;
    startBeat = Math.max(0, cue.time);
    sectionName = cue.name;
    selectionReason = "cue_section";
    const nextCue = cues[idx + 1];
    if (nextCue && nextCue.time > cue.time) {
      sectionBeatsHint = nextCue.time - cue.time;
    }
  } else {
    // Autonomous selection when caller didn't specify a start position
    const soloList = opts.soloTracks ?? [];
    const soloBest = soloList.length > 0 ? findDensestStartBeat(soloList, bpb) : null;
    if (soloBest !== null) {
      startBeat = soloBest;
      selectionReason = "auto_solo_active_clips";
    } else {
      const dropIdx = cues.findIndex((c) => /\b(drop|chorus|hook|climax|main)\b/i.test(c.name));
      if (dropIdx >= 0) {
        const cue = cues[dropIdx]!;
        startBeat = Math.max(0, cue.time);
        sectionName = cue.name;
        selectionReason = "auto_cue_drop";
        const nextCue = cues[dropIdx + 1];
        if (nextCue && nextCue.time > cue.time) {
          sectionBeatsHint = nextCue.time - cue.time;
        }
      } else {
        const dense = findDensestStartBeat(host.song.tracks, bpb);
        if (dense !== null) {
          startBeat = dense;
          selectionReason = "auto_densest_section";
        }
      }
    }
  }

  let durationSec: number;
  if (opts.bars !== undefined && Number.isFinite(opts.bars) && opts.bars > 0) {
    const beats = opts.bars * bpb;
    durationSec = Math.max(1, Math.min(20, Number(((beats * 60) / tempo).toFixed(2))));
  } else if (opts.durationSec !== undefined && Number.isFinite(opts.durationSec)) {
    durationSec = Math.max(1, Math.min(20, opts.durationSec));
  } else if (sectionBeatsHint !== undefined && sectionBeatsHint > 0) {
    const rawSec = (sectionBeatsHint * 60) / tempo;
    durationSec = Math.max(4, Math.min(16, Number(rawSec.toFixed(2))));
  } else {
    durationSec = 8;
  }

  const endBeat = Number((startBeat + (durationSec * tempo) / 60).toFixed(3));
  const startBar = Math.floor(startBeat / bpb) + 1;
  const endBar = Math.max(startBar, Math.ceil(endBeat / bpb));

  return {
    startBeat,
    endBeat,
    startBar,
    endBar,
    durationSec,
    ...(sectionName ? { sectionName } : {}),
    selectionReason,
  };
}

export async function captureAbletonAudio(opts: {
  host: LiveHost;
  osc?: AbletonOscSidecar;
  storageDir: string;
  source?: "auto" | AudioCaptureSource;
  trackId?: string;
  filePath?: string;
  startBeat?: number;
  startBar?: number;
  bars?: number;
  section?: string;
  soloTracks?: string[];
  loopRegion?: boolean;
  durationSec?: number;
  mono?: boolean;
  label?: string;
  bridgeAdminToken?: string;
  tapServerPort?: number;
  /** Test hook to mock audio capture without spawning macOS CadenceAudioTap */
  _captureOverride?: (req: { outPath: string; durationSec: number }) => Promise<void>;
}): Promise<CaptureAbletonAudioResult> {
  const reqSource = opts.source ?? "auto";

  let chosen: AudioCaptureSource;
  if (reqSource === "auto") {
    if (opts.filePath) chosen = "file";
    else if (opts.trackId) chosen = "audio_track";
    else if (opts._captureOverride || isAudioTapInstalled(opts.storageDir)) chosen = "ableton_live";
    else if (opts.host.song.tracks.some((t) => t.kind === "audio")) chosen = "audio_track";
    else {
      throw new Error(
        "No audio source ready: run `cadence audio tap-install` on macOS 14.2+ to capture Ableton Live's Master output directly, or pass `track_id` (Audio track) / `file_path` (.wav/.mp3).",
      );
    }
  } else {
    chosen = reqSource;
  }

  const matchedSoloTracks =
    chosen === "ableton_live" && opts.soloTracks && opts.soloTracks.length > 0
      ? resolveSoloTracks(opts.host, opts.soloTracks)
      : [];

  const win = resolveListenWindow(opts.host, {
    startBeat: opts.startBeat,
    startBar: opts.startBar,
    bars: opts.bars,
    section: opts.section,
    durationSec: opts.durationSec,
    soloTracks: matchedSoloTracks,
  });
  const durationSec = win.durationSec;

  let capturedPath = "";
  let autoTransport: "osc_autoplay" | "manual" = "manual";
  let oscConnected = false;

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
    const startBeat =
      opts.startBeat !== undefined || opts.startBar !== undefined || opts.section
        ? win.startBeat
        : (firstClip?.startTime ?? win.startBeat);
    const endBeat = startBeat + beatLen;
    capturedPath = await opts.host.resources.renderPreFxAudio(audioTrack, startBeat, endBeat);
  } else {
    const { appDir, binaryPath, capturesDir } = getAudioTapPaths(opts.storageDir);
    if (!opts._captureOverride && !fs.existsSync(binaryPath)) {
      throw new Error(
        "CadenceAudioTap.app is not installed. Run `cadence audio tap-install` once on macOS 14.2+.",
      );
    }
    fs.mkdirSync(capturesDir, { recursive: true, mode: 0o700 });
    capturedPath = path.join(capturesDir, `ableton_${Date.now()}.wav`);

    // Save original solo state across all tracks so temporary soloing is 100% non-destructive
    const origSolo = new Map<LiveTrack, boolean>();
    if (matchedSoloTracks.length > 0) {
      const soloIds = new Set(matchedSoloTracks.map((t) => t.handleId));
      for (const t of opts.host.song.tracks) {
        origSolo.set(t, t.solo);
        t.solo = soloIds.has(t.handleId);
      }
    }

    let prevTransport: OscTransportState | null = null;
    let oscStartedPlayback = false;

    try {
      if (opts.osc?.isEnabled()) {
        const ping = await opts.osc.ping(500).catch(() => ({ connected: false }));
        if (ping.connected) {
          oscConnected = true;
          autoTransport = "osc_autoplay";
          prevTransport = await opts.osc.getTransportState(600).catch(() => null);
          if (opts.loopRegion !== false && win.endBeat > win.startBeat) {
            await opts.osc.setLoop(true, win.startBeat, Math.max(1, win.endBeat - win.startBeat)).catch(() => {});
          }
          await opts.osc.setPlayhead(win.startBeat);
          await sleepMs(80);
          await opts.osc.play();
          oscStartedPlayback = true;
          // Give Live's audio engine a brief moment to start streaming before capture begins
          await sleepMs(160);
        }
      }

      if (opts._captureOverride) {
        await opts._captureOverride({ outPath: capturedPath, durationSec });
      } else {
        try {
          await execAudioTap({
            appDir,
            binaryPath,
            outPath: capturedPath,
            durationSec,
            processHint: "Live",
          });
        } catch (err) {
          if (!isSandboxPermissionError(err)) {
            throw err;
          }
          // Ableton ExtensionHost sandbox restricts child_process -> delegate cleanly over loopback 127.0.0.1
          const tapPort = opts.tapServerPort ?? DEFAULT_AUDIO_TAP_PORT;
          if (!opts.bridgeAdminToken) {
            throw new Error(
              "Ableton ExtensionHost sandbox blocks launching CadenceAudioTap directly. Keep `cadence chat` open or run `cadence audio tap-serve` in Terminal (binds 127.0.0.1:38422) so Web Studio & MCP can capture Live's Master audio.",
            );
          }
          try {
            const remote = await requestLoopbackTapCapture({
              port: tapPort,
              token: opts.bridgeAdminToken,
              durationSec,
              outPath: capturedPath,
              processHint: "Live",
            });
            capturedPath = remote.wavPath;
          } catch (remoteErr) {
            const rMsg = (remoteErr as Error).message;
            if (/ECONNREFUSED|connect/i.test(rMsg)) {
              throw new Error(
                `Ableton ExtensionHost sandbox blocks launching CadenceAudioTap directly. Keep \`cadence chat\` open or run \`cadence audio tap-serve\` in Terminal (binds 127.0.0.1:${tapPort}) so Web Studio & MCP can capture Live's Master audio.`,
              );
            }
            throw remoteErr;
          }
        }
      }
    } finally {
      if (oscStartedPlayback && opts.osc) {
        if (!prevTransport?.isPlaying) {
          await opts.osc.stop().catch(() => {});
        }
        if (prevTransport) {
          await opts.osc.setLoop(prevTransport.loopEnabled).catch(() => {});
        }
      }
      for (const [track, wasSolo] of origSolo) {
        track.solo = wasSolo;
      }
    }
    pruneOldCaptures(capturesDir, 10);
  }

  const isMp3 = capturedPath.toLowerCase().endsWith(".mp3");
  const dsp = isMp3 ? null : analyzeWavFile(capturedPath, opts.host.song.tempo || 120);
  const defaultLabel =
    `${chosen} Bar ${win.startBar}-${win.endBar}` +
    `${win.sectionName ? ` "${win.sectionName}"` : ""}` +
    `${matchedSoloTracks.length > 0 ? ` (solo: ${matchedSoloTracks.map((t) => t.name).join(", ")})` : " (full mix)"}` +
    ` @ ${Math.round(opts.host.song.tempo || 120)}bpm`;
  const prepared = prepareAudioForModel(capturedPath, {
    maxDurationSec: durationSec,
    mono: opts.mono ?? true,
    label: opts.label ?? defaultLabel,
  });

  const listenedRange: ListenedRangeInfo = {
    startBeat: win.startBeat,
    endBeat: win.endBeat,
    startBar: win.startBar,
    endBar: win.endBar,
    durationSec,
    ...(win.sectionName ? { sectionName: win.sectionName } : {}),
    selectionReason: win.selectionReason,
    soloedTracks: matchedSoloTracks.map((t) => t.name),
    autoTransport,
    oscConnected,
  };

  let warning: string | undefined;
  if (prepared.isSilent) {
    const { appDir } = getAudioTapPaths(opts.storageDir);
    if (chosen === "ableton_live") {
      warning =
        autoTransport === "manual"
          ? `Captured audio is near-silent (RMS < -72 dBFS) and CadenceOSC is not connected, so Cadence could not press Play automatically. Do NOT call \`listen_to_audio\` again in this turn while CadenceOSC is disconnected and playback is silent — further captures will also be silent. Tell the user to select \`CadenceOSC\` in Ableton Live Settings -> Link, Tempo & MIDI -> Control Surface (or press Play manually), and confirm CadenceAudioTap (${appDir}) is enabled in macOS System Settings -> Privacy & Security -> Screen & System Audio Recording -> System Audio Recording Only.`
          : `Captured audio is near-silent (RMS < -72 dBFS) even though CadenceOSC triggered playback at Bar ${win.startBar}. Check that clips exist at Bar ${win.startBar}–${win.endBar} and that CadenceAudioTap (${appDir}) is enabled in System Settings -> Privacy & Security -> Screen & System Audio Recording -> System Audio Recording Only.`;
    } else {
      warning =
        "Captured audio is near-silent (RMS < -72 dBFS). Check that clips exist in the selected beat range and track is not muted.";
    }
  }

  return {
    captureSource: chosen,
    wavPath: capturedPath,
    dsp,
    prepared,
    listenedRange,
    ...(warning ? { warning } : {}),
  };
}
