import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as path from "node:path";
import { promisify } from "node:util";
import type { LiveHost } from "../../live/adapter.js";
import type { AbletonOscSidecar } from "../../sidecar/osc-client.js";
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
  const { binaryPath, capturesDir } = getAudioTapPaths(opts.storageDir);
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
            const { stdout } = await execFileAsync(
              binaryPath,
              ["--out", targetOut, "--duration", String(durationSec), "--process", processHint],
              { timeout: (durationSec + 10) * 1000 },
            );
            try {
              const parsed = JSON.parse(stdout.trim()) as { mode?: string };
              if (parsed.mode) mode = parsed.mode;
            } catch {
              // ignore non-JSON stdout
            }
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
  bridgeAdminToken?: string;
  tapServerPort?: number;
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
    const { binaryPath, capturesDir } = getAudioTapPaths(opts.storageDir);
    if (!fs.existsSync(binaryPath)) {
      throw new Error(
        "CadenceAudioTap.app is not installed. Run `cadence audio tap-install` once on macOS 14.2+.",
      );
    }
    fs.mkdirSync(capturesDir, { recursive: true, mode: 0o700 });
    capturedPath = path.join(capturesDir, `ableton_${Date.now()}.wav`);

    const oscReady = Boolean(opts.osc?.isEnabled());
    if (oscReady && opts.osc) {
      if (opts.startBeat !== undefined) {
        await opts.osc.setPlayhead(opts.startBeat);
      }
      await opts.osc.play();
    }

    try {
      try {
        await execFileAsync(
          binaryPath,
          ["--out", capturedPath, "--duration", String(durationSec), "--process", "Live"],
          { timeout: (durationSec + 10) * 1000 },
        );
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
    } finally {
      if (oscReady && opts.osc) {
        await opts.osc.stop().catch(() => {});
      }
    }
    pruneOldCaptures(capturesDir, 10);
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
