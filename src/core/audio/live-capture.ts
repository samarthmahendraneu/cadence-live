import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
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
  captureMode?: string;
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

export type AudioTapBackend = "coreaudio_process_tap" | "wasapi_loopback";

export function audioTapBackendForPlatform(platform: string = process.platform): AudioTapBackend | null {
  if (platform === "darwin") return "coreaudio_process_tap";
  if (platform === "win32") return "wasapi_loopback";
  return null;
}

export function getWindowsAudioTapPaths(storageDir: string): {
  dir: string;
  binaryPath: string;
  capturesDir: string;
} {
  const dir = path.join(storageDir, "bin");
  return {
    dir,
    binaryPath: path.join(dir, "cadence-audio-tap.exe"),
    capturesDir: path.join(storageDir, "captures"),
  };
}

/**
 * Platform-native tap layout. On macOS `appDir` is the CadenceAudioTap.app
 * bundle; on Windows it is the plain `bin/` directory holding
 * cadence-audio-tap.exe (same field name keeps existing callers simple).
 * Unsupported platforms fall back to the macOS layout so capturesDir stays
 * stable for tests and offline tooling.
 */
export function getNativeAudioTapPaths(
  storageDir: string,
  platform: string = process.platform,
): { backend: AudioTapBackend | null; appDir: string; binaryPath: string; plistPath?: string; capturesDir: string } {
  const backend = audioTapBackendForPlatform(platform);
  if (backend === "wasapi_loopback") {
    const win = getWindowsAudioTapPaths(storageDir);
    return { backend, appDir: win.dir, binaryPath: win.binaryPath, capturesDir: win.capturesDir };
  }
  const mac = getAudioTapPaths(storageDir);
  return { backend, appDir: mac.appDir, binaryPath: mac.binaryPath, plistPath: mac.plistPath, capturesDir: mac.capturesDir };
}

export function isAudioTapInstalledForPlatform(storageDir: string, platform: string = process.platform): boolean {
  if (audioTapBackendForPlatform(platform) === null) return false;
  const { binaryPath } = getNativeAudioTapPaths(storageDir, platform);
  return fs.existsSync(binaryPath);
}

export function isAudioTapInstalled(storageDir: string, platform: string = process.platform): boolean {
  return isAudioTapInstalledForPlatform(storageDir, platform);
}

export function audioTapInstallHint(platform: string = process.platform): string {
  if (platform === "win32") {
    return "on Windows (requires the Visual Studio Build Tools C++ workload; per-process capture needs Windows 10 build 20348+)";
  }
  if (platform === "darwin") return "on macOS 14.2+";
  return "on macOS 14.2+ or Windows 10 build 20348+";
}

export function audioTapNotInstalledMessage(platform: string = process.platform): string {
  if (platform === "win32") {
    return "Cadence WASAPI loopback helper (cadence-audio-tap.exe) is not installed. Run `cadence audio tap-install` first.";
  }
  if (platform === "darwin") {
    return "CadenceAudioTap.app is not installed. Run `cadence audio tap-install` first.";
  }
  return "Native audio tap helper is not installed on this platform. Run `cadence audio tap-install` on macOS 14.2+ or Windows 10 build 20348+ first.";
}

/** CLI args for the Windows WASAPI helper (same contract as the macOS tap). */
export function buildWindowsTapArgs(opts: {
  outPath: string;
  durationSec: number;
  processHint?: string;
  pid?: number;
  metaPath?: string;
  globalOnly?: boolean;
}): string[] {
  const args = ["--out", opts.outPath, "--duration", String(opts.durationSec)];
  if (opts.metaPath) args.push("--meta", opts.metaPath);
  if (opts.pid !== undefined && Number.isFinite(opts.pid) && opts.pid > 0) {
    args.push("--pid", String(Math.trunc(opts.pid)));
  }
  if (opts.processHint && opts.processHint.trim()) args.push("--process", opts.processHint.trim());
  args.push(opts.globalOnly ? "--global-only" : "--no-global");
  return args;
}

/**
 * Parse `tasklist /FO CSV` output and return the PID of Ableton Live.
 * Prefer the unversioned executable over versioned editions of Live.
 * Ignore other Ableton programs such as Index and Plugin Scanner.
 */
export function resolveWindowsLivePidFromTasklist(output: string): number | null {
  let abletonPid: number | null = null;
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const match = line.match(/"([^"]+)","(\d+)"/);
    if (!match) continue;
    const pid = Number.parseInt(match[2]!, 10);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) continue;
    const image = match[1]!.toLowerCase();
    if (image === "ableton live.exe") return pid;
    if (abletonPid === null && /^ableton live \d+(?:\.\d+)*(?: (?:suite|standard|intro|lite))?(?: beta)?\.exe$/.test(image)) {
      abletonPid = pid;
    }
  }
  return abletonPid;
}

/** Best-effort discovery of the running Ableton Live PID on Windows. */
export async function findWindowsLivePid(): Promise<number | null> {
  if (process.platform !== "win32") return null;
  try {
    const { stdout } = await execFileAsync("tasklist.exe", ["/FO", "CSV", "/NH"], { timeout: 5_000 });
    return resolveWindowsLivePidFromTasklist(stdout);
  } catch (err) {
    if (isSandboxPermissionError(err)) throw err;
    return null;
  }
}

async function requireWindowsLivePid(): Promise<number> {
  const pid = await findWindowsLivePid();
  if (pid === null) throw new Error("Ableton Live is not running or could not be identified. Start Live and retry per-process audio capture.");
  return pid;
}

function requireWindowsLiveCaptureMode(mode: unknown, outPath: string, expectedPid?: number): string {
  const match = typeof mode === "string" ? /^wasapi_process_loopback\(pid=([1-9]\d*)\)$/.exec(mode) : null;
  const pid = match ? Number(match[1]) : 0;
  if (!pid || pid > 0xffffffff || (expectedPid !== undefined && pid !== expectedPid)) {
    // A helper from an older installation may already have written a system mix.
    fs.rmSync(outPath, { force: true });
    throw new Error("Could not verify Ableton-only Windows audio capture. Start Live and reinstall the current audio tap helper with `cadence audio tap-install`.");
  }
  return mode as string;
}

function isMacProcessCaptureMode(mode: string | undefined): mode is string {
  return typeof mode === "string" && /^process_tap\(.+\)$/.test(mode);
}

function requireMacLiveCaptureMode(mode: string | undefined, outPath: string): string {
  if (!isMacProcessCaptureMode(mode)) {
    fs.rmSync(outPath, { force: true });
    throw new Error("Could not verify Ableton-only macOS capture. Start Live and reinstall the current audio tap helper with `cadence audio tap-install`.");
  }
  return mode;
}

function requireReferenceCaptureMode(mode: string | undefined, requestedApp: string, outPath: string): string {
  const referenceMode = requestedApp.toLowerCase() === "system"
    ? /^reference_system_tap\(excluding=\d+\)$/
    : /^reference_single_app_tap\(procs=[1-9]\d*\)$/;
  if (!mode || !referenceMode.test(mode)) {
    fs.rmSync(outPath, { force: true });
    throw new Error("Could not verify reference audio capture. Play the requested app and reinstall the current macOS helper with `cadence audio tap-install`.");
  }
  return mode;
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

function bundledSidecarCandidateDirs(dirName: string): string[] {
  return [
    path.resolve(process.cwd(), "sidecar", dirName),
    ...(typeof __dirname === "string"
      ? [path.resolve(__dirname, `../../../sidecar/${dirName}`), path.resolve(__dirname, `../sidecar/${dirName}`)]
      : []),
    ...(process.argv[1]
      ? [path.resolve(path.dirname(path.resolve(process.argv[1])), `../sidecar/${dirName}`)]
      : []),
  ];
}

function findBundledAudioTapSource(): { swiftPath: string; plistPath: string } {
  for (const dir of bundledSidecarCandidateDirs("cadence-audio-tap")) {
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

function findBundledWindowsAudioTapSource(): { cppPath: string } {
  for (const dir of bundledSidecarCandidateDirs("cadence-audio-tap-windows")) {
    const cppPath = path.join(dir, "main.cpp");
    if (fs.existsSync(cppPath)) {
      return { cppPath };
    }
  }
  throw new Error(
    "Bundled sidecar/cadence-audio-tap-windows/main.cpp not found. Run from the cadence-live repository root.",
  );
}

export async function installAudioTapHelper(storageDir: string): Promise<{
  installed: true;
  appDir: string;
  binaryPath: string;
  backend: AudioTapBackend;
}> {
  if (process.platform === "win32") {
    const { cppPath } = findBundledWindowsAudioTapSource();
    const { dir, binaryPath } = getWindowsAudioTapPaths(storageDir);
    fs.mkdirSync(dir, { recursive: true });

    const compileArgs = ["/nologo", "/O2", "/std:c++17", "/EHsc", cppPath, `/Fe:${binaryPath}`, "ole32.lib", "Mmdevapi.lib"];
    let lastError: Error | null = null;
    for (const compiler of ["cl.exe", "clang-cl.exe"]) {
      try {
        await execFileAsync(compiler, compileArgs, { cwd: dir, timeout: 120_000 });
        lastError = null;
        break;
      } catch (err) {
        lastError = err as Error;
      }
    }
    if (lastError !== null) {
      throw new Error(
        `Failed to compile the WASAPI loopback helper with MSVC (requires the Visual Studio Build Tools C++ workload or a Developer Command Prompt with cl.exe on PATH): ${lastError.message}`,
      );
    }
    return { installed: true, appDir: dir, binaryPath, backend: "wasapi_loopback" };
  }

  if (process.platform !== "darwin") {
    throw new Error(
      `Live audio tap capture is only supported on macOS 14.2+ (CoreAudio Process Tap) or Windows 10 build 20348+ (WASAPI loopback); this platform is ${process.platform}.`,
    );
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

  return { installed: true, appDir, binaryPath, backend: "coreaudio_process_tap" };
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
function readAndRemoveTapMeta(metaPath: string): { ok?: boolean; mode?: string; error?: string } | null {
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
  return meta;
}

async function execAudioTap(opts: {
  appDir: string;
  binaryPath: string;
  outPath: string;
  durationSec: number;
  processHint: string;
  pid?: number;
  excludeProcess?: string;
}): Promise<{ mode?: string }> {
  const timeoutMs = (opts.durationSec + 12) * 1000;
  const metaPath = `${opts.outPath}.meta.json`;
  const macCaptureArgs = [
    "--out", opts.outPath,
    "--meta", metaPath,
    "--duration", String(opts.durationSec),
    "--process", opts.processHint,
    "--no-global",
    ...(opts.excludeProcess ? ["--exclude", opts.excludeProcess] : []),
  ];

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
          ...macCaptureArgs,
        ],
        { timeout: timeoutMs },
      );

      const meta = readAndRemoveTapMeta(metaPath);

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

  const isWindowsHelper = process.platform === "win32" || opts.binaryPath.toLowerCase().endsWith(".exe");
  const directArgs = isWindowsHelper
    ? buildWindowsTapArgs({
        outPath: opts.outPath,
        durationSec: opts.durationSec,
        processHint: opts.processHint,
        pid: opts.pid,
        metaPath,
      })
    : macCaptureArgs;

  let stdout = "";
  try {
    const res = await execFileAsync(opts.binaryPath, directArgs, { timeout: timeoutMs });
    stdout = res.stdout;
  } catch (err) {
    const meta = readAndRemoveTapMeta(metaPath);
    if (meta?.ok === false && meta.error) {
      throw new Error(meta.error);
    }
    throw err;
  }

  const meta = readAndRemoveTapMeta(metaPath);
  if (meta?.ok === false) {
    throw new Error(meta.error || "Audio tap helper failed");
  }
  if (meta?.mode) return { mode: meta.mode };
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
  pid?: number;
  excludeProcess?: string;
  route: "/capture/ableton-live" | "/capture/reference";
}): Promise<{ wavPath: string; mode?: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      durationSec: opts.durationSec,
      outPath: opts.outPath,
      processHint: opts.processHint ?? "Live",
      ...(opts.pid !== undefined && Number.isFinite(opts.pid) && opts.pid > 0 ? { pid: Math.trunc(opts.pid) } : {}),
      ...(opts.excludeProcess ? { excludeProcess: opts.excludeProcess } : {}),
    });
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        // Old daemons only know /capture and do not enforce the requested scope.
        path: opts.route,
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
          if (res.statusCode === 404) {
            const scope = opts.route === "/capture/reference" ? "reference" : "Ableton-only";
            reject(new Error(`The running audio tap server does not support ${scope} capture. Restart \`cadence audio tap-serve\` or \`cadence chat\` with the current CLI.`));
            return;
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
  _platform?: string;
  /** Test hook: override capture execution in unit tests */
  _captureFn?: (req: {
    outPath: string;
    durationSec: number;
    processHint: string;
    pid: number;
    excludeProcess?: string;
  }) => Promise<{ mode?: string }>;
}): Promise<AudioTapServerHandle> {
  const platform = opts._platform ?? process.platform;
  const { backend, appDir, binaryPath, capturesDir } = getNativeAudioTapPaths(opts.storageDir, platform);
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
      send(200, { ok: true, tapInstalled: isAudioTapInstalled(opts.storageDir, platform) });
      return;
    }

    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Bearer ") || !timingSafeTokenEqual(auth.slice(7).trim(), opts.token)) {
      send(401, { ok: false, error: "Unauthorized" });
      return;
    }

    if (method !== "POST" || (pathname !== "/capture" &&
        !(pathname === "/capture/ableton-live" && backend !== null) &&
        !(pathname === "/capture/reference" && backend === "coreaudio_process_tap"))) {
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
            pid?: number;
            excludeProcess?: string;
          };
          const durationSec = Math.max(1, Math.min(20, Number(body.durationSec ?? 8)));
          const reference = pathname === "/capture/reference";
          const abletonOnly = pathname === "/capture/ableton-live";
          const excludeProcess = reference ? "Live"
            : typeof body.excludeProcess === "string" && body.excludeProcess.trim()
            ? body.excludeProcess.trim()
            : undefined;
          if (excludeProcess && backend !== "coreaudio_process_tap") {
            throw new Error("App reference audio capture requires macOS 14.2+.");
          }
          if (abletonOnly && excludeProcess) {
            throw new Error("Ableton-only capture cannot exclude a process.");
          }
          const processHint = !abletonOnly && typeof body.processHint === "string" && body.processHint.trim()
            ? body.processHint.trim()
            : reference ? "auto" : "Live";
          const requestedPid = Number(body.pid);
          const pid = Number.isSafeInteger(requestedPid) && requestedPid > 0 && requestedPid <= 0xffffffff ? requestedPid : 0;
          const defaultOut = path.join(capturesDir, `${reference ? "reference" : "ableton"}_${Date.now()}-${randomUUID()}.wav`);
          const targetOut = body.outPath
            ? assertPathInside(capturesDir, body.outPath)
            : defaultOut;
          fs.mkdirSync(path.dirname(targetOut), { recursive: true, mode: 0o700 });

          let mode: string | undefined;
          let capturePid = pid || undefined;
          if (opts._captureFn) {
            const r = await opts._captureFn({ outPath: targetOut, durationSec, processHint, pid, excludeProcess });
            mode = r.mode;
          } else {
            if (!fs.existsSync(binaryPath)) {
              send(400, {
                ok: false,
                error: audioTapNotInstalledMessage(platform),
              });
              return;
            }
            if (backend === "wasapi_loopback") capturePid = await requireWindowsLivePid();
            const tapRes = await execAudioTap({
              appDir,
              binaryPath,
              outPath: targetOut,
              durationSec,
              processHint,
              pid: capturePid,
              excludeProcess,
            });
            mode = tapRes.mode;
          }
          if (backend === "wasapi_loopback") {
            mode = requireWindowsLiveCaptureMode(mode, targetOut, capturePid);
          } else if (excludeProcess) {
            mode = requireReferenceCaptureMode(mode, processHint, targetOut);
          } else if (abletonOnly) {
            mode = requireMacLiveCaptureMode(mode, targetOut);
          } else {
            mode ??= "process_tap";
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
  requireStoppedTransport?: boolean;
  bridgeAdminToken?: string;
  tapServerPort?: number;
  /** Test hooks to exercise capture validation without running native helpers. */
  _platform?: string;
  _captureOverride?: (req: { outPath: string; durationSec: number }) => Promise<void | { mode?: string }>;
}): Promise<CaptureAbletonAudioResult> {
  const platform = opts._platform ?? process.platform;
  const reqSource = opts.source ?? "auto";

  let chosen: AudioCaptureSource;
  if (reqSource === "auto") {
    if (opts.filePath) chosen = "file";
    else if (opts.trackId) chosen = "audio_track";
    else if (opts._captureOverride || isAudioTapInstalled(opts.storageDir, platform)) chosen = "ableton_live";
    else if (opts.host.song.tracks.some((t) => t.kind === "audio")) chosen = "audio_track";
    else {
      throw new Error(
        `No audio source ready: run \`cadence audio tap-install\` ${audioTapInstallHint(platform)} to capture Ableton Live's Master output directly, or pass \`track_id\` (Audio track) / \`file_path\` (.wav/.mp3).`,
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
  let captureMode: string | undefined;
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
    const { backend, appDir, binaryPath, capturesDir } = getNativeAudioTapPaths(opts.storageDir, platform);
    const windowsLiveOnly = backend === "wasapi_loopback";
    if (!opts._captureOverride && !fs.existsSync(binaryPath)) {
      throw new Error(audioTapNotInstalledMessage(platform));
    }
    fs.mkdirSync(capturesDir, { recursive: true, mode: 0o700 });
    capturedPath = path.join(capturesDir, `ableton_${Date.now()}-${randomUUID()}.wav`);

    // Save original solo states before changing playback isolation.
    const origSolo = new Map<LiveTrack, boolean>();
    let prevTransport: OscTransportState | null = null;
    let oscStartedPlayback = false;
    let tapPid: number | undefined;
    let changedTransport = false;

    try {
      if (opts.osc?.isEnabled()) {
        const ping = await opts.osc.ping(500).catch(() => ({ connected: false }));
        if (ping.connected) {
          oscConnected = true;
          autoTransport = "osc_autoplay";
          prevTransport = await opts.osc.getTransportState(600).catch(() => null);
        }
      }

      if (opts.requireStoppedTransport && (!prevTransport || prevTransport.isPlaying)) {
        throw new Error("Sound audition requires a connected CadenceOSC and stopped Ableton transport.");
      }

      if (matchedSoloTracks.length > 0) {
        const soloIds = new Set(matchedSoloTracks.map((t) => t.handleId));
        for (const t of opts.host.song.tracks) {
          origSolo.set(t, t.solo);
          t.solo = soloIds.has(t.handleId);
        }
      }

      if (oscConnected && opts.osc) {
        changedTransport = true;
        if (!opts.requireStoppedTransport && typeof opts.osc.playRange === "function" && win.endBeat > win.startBeat) {
          await opts.osc.playRange(win.startBeat, Math.max(1, win.endBeat - win.startBeat), opts.loopRegion !== false);
          oscStartedPlayback = true;
          await sleepMs(180);
        } else {
          if (typeof opts.osc.backToArranger === "function") {
            await opts.osc.backToArranger().catch(() => {});
          }
          if (opts.requireStoppedTransport) {
            if (prevTransport?.loopEnabled) await opts.osc.setLoop(false);
          } else {
            if (opts.loopRegion !== false && win.endBeat > win.startBeat) {
              await opts.osc.setLoop(true, win.startBeat, Math.max(1, win.endBeat - win.startBeat)).catch(() => {});
            }
          }
          await opts.osc.setPlayhead(win.startBeat);
          await sleepMs(80);
          if (typeof opts.osc.continuePlaying === "function") {
            await opts.osc.continuePlaying();
          } else {
            await opts.osc.play();
          }
          oscStartedPlayback = true;
          // Give Live's audio engine a brief moment to start streaming before capture begins.
          await sleepMs(160);
        }
      }

      if (opts._captureOverride) {
        const result = await opts._captureOverride({ outPath: capturedPath, durationSec });
        captureMode = result?.mode;
      } else {
        try {
          if (windowsLiveOnly) tapPid = await requireWindowsLivePid();
          const result = await execAudioTap({
            appDir,
            binaryPath,
            outPath: capturedPath,
            durationSec,
            processHint: "Live",
            pid: tapPid,
          });
          captureMode = result.mode;
        } catch (err) {
          if (!isSandboxPermissionError(err)) {
            throw err;
          }
          // Ableton ExtensionHost sandbox restricts child_process -> delegate cleanly over loopback 127.0.0.1
          const tapPort = opts.tapServerPort ?? DEFAULT_AUDIO_TAP_PORT;
          const tapLabel =
            windowsLiveOnly ? "the WASAPI loopback helper" : "CadenceAudioTap";
          if (!opts.bridgeAdminToken) {
            throw new Error(
              `Ableton ExtensionHost sandbox blocks launching ${tapLabel} directly. Keep \`cadence chat\` open or run \`cadence audio tap-serve\` in Terminal (binds 127.0.0.1:38422) so Web Studio & MCP can capture Live's Master audio.`,
            );
          }
          try {
            const remote = await requestLoopbackTapCapture({
              port: tapPort,
              token: opts.bridgeAdminToken,
              durationSec,
              outPath: capturedPath,
              processHint: "Live",
              pid: tapPid,
              route: "/capture/ableton-live",
            });
            captureMode = remote.mode;
          } catch (remoteErr) {
            const rMsg = (remoteErr as Error).message;
            if (/ECONNREFUSED|connect/i.test(rMsg)) {
              throw new Error(
                `Ableton ExtensionHost sandbox blocks launching ${tapLabel} directly. Keep \`cadence chat\` open or run \`cadence audio tap-serve\` in Terminal (binds 127.0.0.1:${tapPort}) so Web Studio & MCP can capture Live's Master audio.`,
              );
            }
            throw remoteErr;
          }
        }
      }
      if (windowsLiveOnly) captureMode = requireWindowsLiveCaptureMode(captureMode, capturedPath, tapPid);
      if (backend === "coreaudio_process_tap" && !opts._captureOverride) {
        captureMode = requireMacLiveCaptureMode(captureMode, capturedPath);
      }
    } finally {
      if (changedTransport && opts.osc) {
        if (oscStartedPlayback && !prevTransport?.isPlaying) {
          await opts.osc.stop().catch(() => {});
        }
        if (prevTransport) {
          await opts.osc.setLoop(prevTransport.loopEnabled).catch(() => {});
          if (opts.requireStoppedTransport) {
            await opts.osc.setPlayhead(prevTransport.currentBeat).catch(() => {});
          }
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
    if (chosen === "ableton_live" && platform === "win32") {
      const { binaryPath: winBinaryPath } = getWindowsAudioTapPaths(opts.storageDir);
      warning =
        autoTransport === "manual"
          ? `Captured audio is near-silent (RMS < -72 dBFS) and CadenceOSC is not connected, so Cadence could not press Play automatically. Tell the user to select \`CadenceOSC\` in Ableton Live Settings -> Link, Tempo & MIDI -> Control Surface or press Play manually before retrying.`
          : `Captured audio is near-silent (RMS < -72 dBFS) even though CadenceOSC triggered playback at Bar ${win.startBar}. Check that clips exist at Bar ${win.startBar}–${win.endBar} and that Live is using a Windows audio path the WASAPI helper (${winBinaryPath}) can capture.`;
    } else if (chosen === "ableton_live") {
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
    ...(captureMode ? { captureMode } : {}),
    wavPath: capturedPath,
    dsp,
    prepared,
    listenedRange,
    ...(warning ? { warning } : {}),
  };
}

export interface CaptureReferenceOptions {
  storageDir: string;
  /** App name or mode: "auto", "Google Chrome", "Safari", "Spotify", "Arc", "Brave", "Firefox", "Apple Music", "system", or custom app name */
  app?: string;
  durationSec?: number;
  mono?: boolean;
  label?: string;
  fallbackBpm?: number;
  bridgeAdminToken?: string;
  tapServerPort?: number;
  /** Test hook: override capture execution in unit tests */
  _captureFn?: (req: {
    outPath: string;
    durationSec: number;
    processHint: string;
    excludeProcess?: string;
  }) => Promise<{ mode?: string }>;
}

export interface CaptureReferenceResult {
  captureSource: "reference_audio";
  app: string;
  tapMode: string;
  wavPath: string;
  dsp: WavAnalysis | null;
  prepared: PreparedAudio;
  warning?: string;
}

/**
 * Capture live reference audio from a browser or music app (YouTube in Chrome/Safari/Arc/Brave,
 * Spotify, Apple Music, or System Audio excluding Ableton Live) via macOS CadenceAudioTap.app
 * (or the loopback `cadence audio tap-serve` daemon when inside Ableton's ExtensionHost sandbox).
 */
export async function captureReferenceAudio(opts: CaptureReferenceOptions): Promise<CaptureReferenceResult> {
  if (!opts._captureFn && process.platform !== "darwin") {
    throw new Error(
      "Live browser/app reference audio capture currently requires macOS 14.2+. On Windows or Linux, pass a local WAV file to listen_to_audio(source='file').",
    );
  }
  const durationSec = Math.max(3, Math.min(20, Number(opts.durationSec ?? 12)));
  const requestedApp = typeof opts.app === "string" && opts.app.trim() ? opts.app.trim() : "auto";
  const { appDir, binaryPath, capturesDir } = getAudioTapPaths(opts.storageDir);
  fs.mkdirSync(capturesDir, { recursive: true, mode: 0o700 });

  const capturedPath = path.join(capturesDir, `reference_${Date.now()}-${randomUUID()}.wav`);
  let tapMode: string | undefined;

  if (opts._captureFn) {
    const r = await opts._captureFn({
      outPath: capturedPath,
      durationSec,
      processHint: requestedApp,
      excludeProcess: "Live",
    });
    tapMode = r.mode;
  } else {
    if (!fs.existsSync(binaryPath)) {
      try {
        await installAudioTapHelper(opts.storageDir);
      } catch (installErr) {
        if (!isSandboxPermissionError(installErr)) {
          throw installErr;
        }
      }
    }
    try {
      const tapRes = await execAudioTap({
        appDir,
        binaryPath,
        outPath: capturedPath,
        durationSec,
        processHint: requestedApp,
        excludeProcess: "Live",
      });
      tapMode = tapRes.mode;
    } catch (tapErr) {
      if (!isSandboxPermissionError(tapErr)) {
        throw tapErr;
      }
      const tapPort = opts.tapServerPort ?? DEFAULT_AUDIO_TAP_PORT;
      if (!opts.bridgeAdminToken) {
        throw new Error(
          `Ableton ExtensionHost sandbox blocks launching CadenceAudioTap directly. Keep \`cadence chat\` open or run \`cadence audio tap-serve\` in Terminal (binds 127.0.0.1:${tapPort}) so Web Studio & MCP can capture live reference audio.`,
        );
      }
      try {
        const remote = await requestLoopbackTapCapture({
          port: tapPort,
          token: opts.bridgeAdminToken,
          durationSec,
          outPath: capturedPath,
          processHint: requestedApp,
          excludeProcess: "Live",
          route: "/capture/reference",
        });
        tapMode = remote.mode;
      } catch (remoteErr) {
        const rMsg = (remoteErr as Error).message;
        if (/ECONNREFUSED|connect/i.test(rMsg)) {
          throw new Error(
            `Ableton ExtensionHost sandbox blocks launching CadenceAudioTap directly. Keep \`cadence chat\` open or run \`cadence audio tap-serve\` in Terminal (binds 127.0.0.1:${tapPort}) so Web Studio & MCP can capture live reference audio.`,
          );
        }
        throw remoteErr;
      }
    }
  }

  tapMode = requireReferenceCaptureMode(tapMode, requestedApp, capturedPath);
  pruneOldCaptures(capturesDir, 10);

  const dsp = analyzeWavFile(capturedPath, opts.fallbackBpm ?? 120);
  const label = opts.label ?? `Reference (${requestedApp}, ${durationSec}s)`;
  const prepared = prepareAudioForModel(capturedPath, {
    maxDurationSec: durationSec,
    mono: opts.mono ?? true,
    label,
  });

  let warning: string | undefined;
  if (prepared.isSilent) {
    warning =
      `Captured reference audio from "${requestedApp}" is near-silent (RMS < -72 dBFS). ` +
      `Make sure the reference track (YouTube/Spotify/etc.) is actively playing with audible volume, ` +
      `and confirm CadenceAudioTap (${appDir}) is enabled in ` +
      `macOS System Settings -> Privacy & Security -> Screen & System Audio Recording -> System Audio Recording Only.`;
  }

  return {
    captureSource: "reference_audio",
    app: requestedApp,
    tapMode,
    wavPath: capturedPath,
    dsp,
    prepared,
    ...(warning ? { warning } : {}),
  };
}
