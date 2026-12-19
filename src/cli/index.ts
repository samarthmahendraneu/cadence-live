import * as fs from "node:fs";
import * as path from "node:path";
import { CadenceBridgeServer } from "../bridge/server.js";
import {
  captureAbletonAudio,
  DEFAULT_AUDIO_TAP_PORT,
  installAudioTapHelper,
  startAudioTapHttpServer,
} from "../core/audio/live-capture.js";
import { sliceWavFileToDirectory } from "../core/audio/slicer.js";
import { analyzeWavFile, compareWavAnalyses } from "../core/audio/wav-analyzer.js";
import { FxChainStore } from "../core/chains/store.js";
import {
  ConfigManager,
  isProviderId,
  parseBoolStrict,
  sanitizeConfigForDisplay,
  VALID_PROVIDERS,
} from "../core/config.js";
import { initProducerProfile, loadProducerProfile } from "../core/memory/producer-profile.js";
import {
  loadLibraryIndex,
  saveLibraryIndex,
  scanLocalLibrary,
  searchDrumKits,
  searchPlugins,
  searchPresets,
  searchSamples,
  syncLibraryIndexToAbletonData,
} from "../core/library/indexer.js";
import { decodeMidiFile, encodeMidiFile, encodeMultiTrackMidiFile } from "../core/midi/smf.js";
import { generateToken, redactSecrets, writeFileAtomic } from "../core/security.js";
import { SkillRegistry } from "../core/skills/registry.js";
import { SnapshotStore } from "../core/snapshots/store.js";
import { CADENCE_VERSION } from "../core/version.js";
import { createDemoLiveHost, type LiveMidiClip } from "../live/adapter.js";
import { buildSessionContext, getSongTimeSignature, isDrumTrack } from "../live/context-builder.js";
import { getCoreLibraryDir } from "../live/drum-kits.js";
import { restoreSessionSnapshot } from "../live/mutations.js";
import { createProvider, testProviderConnection } from "../providers/index.js";
import { installCadenceOscSidecar } from "../sidecar/installer.js";
import { AbletonOscSidecar } from "../sidecar/osc-client.js";
import { runCadenceChat } from "./chat.js";
import { runMcpStdioBridge } from "./mcp-stdio.js";

const VALUE_FLAGS = new Set([
  "--storage-dir",
  "--provider",
  "--model",
  "--api-key",
  "--base-url",
  "--timeout-ms",
  "--allow-web",
  "--bridge-enabled",
  "--bridge-port",
  "--host",
  "--port",
  "--token",
  "--readonly-token",
  "--url",
  "--osc-enabled",
  "--osc-send-port",
  "--osc-receive-port",
  "--local-compact",
  "--ref",
  "--bpm",
  "--slice-out",
  "--file",
  "--duration",
  "--question",
  "--target",
  "--once",
  "--sample-dir",
  "--kind",
]);

interface ParsedArgs {
  flags: Map<string, string | boolean>;
  positionals: string[];
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const key = arg.slice(0, eqIdx);
        const val = arg.slice(eqIdx + 1);
        flags.set(key, val);
      } else if (VALUE_FLAGS.has(arg)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`Flag ${arg} requires a value`);
        }
        flags.set(arg, next);
        i++;
      } else {
        flags.set(arg, true);
      }
    } else if (arg === "-h") {
      flags.set("--help", true);
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function formatHostForUrl(host: string): string {
  const clean = host.trim().replace(/^\[|\]$/g, "");
  return clean.includes(":") ? `[${clean}]` : clean;
}

function findExtensionHostBinary(): string | null {
  const candidates = [
    process.env.EXTENSION_HOST_PATH,
    "/Applications/Ableton Live 12 Suite.app/Contents/Helpers/ExtensionHost/ExtensionHostNodeModule.node",
    "/Applications/Ableton Live 12 Beta.app/Contents/Helpers/ExtensionHost/ExtensionHostNodeModule.node",
    "/Applications/Ableton Live 12 Standard.app/Contents/Helpers/ExtensionHost/ExtensionHostNodeModule.node",
    "C:\\ProgramData\\Ableton\\Live 12 Suite\\Program\\ExtensionHost\\ExtensionHostNodeModule.node",
    "C:\\ProgramData\\Ableton\\Live 12 Beta\\Program\\ExtensionHost\\ExtensionHostNodeModule.node",
    "C:\\ProgramData\\Ableton\\Live 12 Standard\\Program\\ExtensionHost\\ExtensionHostNodeModule.node",
  ].filter((x): x is string => Boolean(x));

  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

async function remoteFetch<T>(url: string, token: string, opts?: { method?: string; body?: unknown }): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (opts?.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method: opts?.method ?? "GET",
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const txt = await res.text();
  const data = txt ? (JSON.parse(txt) as T & { error?: string }) : ({} as T & { error?: string });
  if (!res.ok) {
    throw new Error(data.error ?? `HTTP ${res.status}`);
  }
  return data;
}

function printHelp(): void {
  console.log(`Cadence CLI v${CADENCE_VERSION}

Usage:
  cadence chat [--url http://127.0.0.1:38421] [--token T] [--demo] [--plan] [--once "..."] [--json]
  cadence remote <inspect|diff|snapshots|restore <id>|ab|transport <play|stop>> [--url U] [--token T] [--json]
  cadence status [--json]
  cadence inspect [--json]
  cadence doctor [--json]
  cadence config show [--json]
  cadence config set [--provider P] [--model M] [--api-key K] [--base-url U] [--timeout-ms N] [--allow-web true|false] [--bridge-enabled true|false] [--bridge-port P] [--osc-enabled true|false] [--osc-send-port P] [--osc-receive-port P] [--local-compact true|false] [--rotate-tokens]
  cadence config test [--json]
  cadence bridge start [--host 127.0.0.1] [--port 38421] [--demo] [--token T] [--readonly-token R] [--allow-remote] [--json]
  cadence mcp-stdio [--url http://127.0.0.1:38421/mcp] [--token T]
  cadence snapshot <list|delete <id>|restore <id>> [--json]
  cadence midi inspect <file.mid> [--json]
  cadence midi export-pack <outDir> [--url U] [--token T] [--demo] [--json]
  cadence audio analyze <file.wav> [--ref <ref.wav>] [--bpm N] [--slice-out <dir>] [--json]
  cadence audio tap-install [--json]
  cadence audio tap-serve [--port 38422] [--json]
  cadence audio listen [--file <file.wav|.mp3>] [--duration 8] [--bpm 120] [--question "..."] [--json]
  cadence producer <init|show> [--json]
  cadence chain list [--json]
  cadence skill <list|install <slug> <file.md>> [--json]
  cadence library <scan [--sample-dir <dir>]|search [query] [--kind all|kits|samples|plugins]> [--json]
  cadence sidecar <install [--target dir]|ping> [--json]
`);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const asJson = rawArgs.includes("--json");

  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(rawArgs);
  } catch (err) {
    const msg = (err as Error).message;
    if (asJson) {
      console.log(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(msg);
    }
    process.exit(1);
  }

  const { flags, positionals } = parsed;
  const cmd = positionals[0] ?? "help";
  const sub = positionals[1] ?? "";
  const strFlag = (name: string): string | undefined => {
    const v = flags.get(name);
    return typeof v === "string" ? v : undefined;
  };
  const boolFlag = (name: string): boolean => flags.get(name) === true;

  const storageArg = strFlag("--storage-dir");
  if (flags.has("--storage-dir") && (!storageArg || !storageArg.trim())) {
    throw new Error("--storage-dir cannot be empty");
  }
  const cfgMgr = new ConfigManager(storageArg);

  if (cmd === "help" || boolFlag("--help")) {
    if (asJson) {
      console.log(
        JSON.stringify({
          name: "cadence",
          version: CADENCE_VERSION,
          commands: [
            "chat",
            "remote",
            "status",
            "inspect",
            "doctor",
            "config",
            "bridge",
            "mcp-stdio",
            "snapshot",
            "midi",
            "audio",
            "producer",
            "chain",
            "skill",
            "library",
            "sidecar",
          ],
        }),
      );
    } else {
      printHelp();
    }
    return;
  }

  if (cmd === "chat") {
    const { config } = cfgMgr.load();
    const url = strFlag("--url") ?? `http://${formatHostForUrl(config.bridgeHost)}:${config.bridgePort}`;
    const token = strFlag("--token") ?? config.bridgeAdminToken;
    await runCadenceChat({
      cfgMgr,
      url,
      token,
      demo: boolFlag("--demo"),
      planMode: boolFlag("--plan"),
      once: strFlag("--once"),
      asJson,
    });
    return;
  }

  if (cmd === "remote") {
    const { config } = cfgMgr.load();
    const baseUrl = (strFlag("--url") ?? `http://${formatHostForUrl(config.bridgeHost)}:${config.bridgePort}`).replace(/\/+$/, "");
    const token = strFlag("--token") ?? config.bridgeAdminToken;
    if (sub === "inspect") {
      const ses = await remoteFetch<{ overview: string }>(`${baseUrl}/api/v1/session`, token);
      console.log(asJson ? JSON.stringify(ses, null, 2) : ses.overview);
      return;
    }
    if (sub === "diff") {
      const d = await remoteFetch<{ formatted: string }>(`${baseUrl}/api/v1/diff`, token);
      console.log(asJson ? JSON.stringify(d, null, 2) : d.formatted);
      return;
    }
    if (sub === "snapshots") {
      const s = await remoteFetch<Record<string, unknown>>(`${baseUrl}/api/v1/snapshots`, token);
      console.log(JSON.stringify(s, null, 2));
      return;
    }
    if (sub === "restore") {
      const id = positionals[2] ?? "";
      if (!id) throw new Error("Usage: cadence remote restore <snapshotId>");
      const r = await remoteFetch<Record<string, unknown>>(
        `${baseUrl}/api/v1/snapshots/${encodeURIComponent(id)}/restore`,
        token,
        { method: "POST", body: {} },
      );
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    if (sub === "ab") {
      const r = await remoteFetch<Record<string, unknown>>(`${baseUrl}/api/v1/ab`, token, {
        method: "POST",
        body: { action: "toggle" },
      });
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    if (sub === "transport") {
      const action = positionals[2] ?? "play";
      const r = await remoteFetch<Record<string, unknown>>(`${baseUrl}/api/v1/osc/action`, token, {
        method: "POST",
        body: { action },
      });
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    throw new Error(`Unknown remote subcommand: "${sub}"`);
  }

  if (cmd === "status") {
    const { config, configPath, quarantinedFile } = cfgMgr.load();
    const snaps = new SnapshotStore(cfgMgr.storageDir).list();
    const out = {
      version: CADENCE_VERSION,
      configPath,
      quarantinedFile: quarantinedFile ?? null,
      config: sanitizeConfigForDisplay(config),
      snapshotCount: snaps.length,
    };
    console.log(asJson ? JSON.stringify(out, null, 2) : `Cadence v${CADENCE_VERSION} · ${config.provider}/${config.model} · snapshots=${snaps.length}`);
    return;
  }

  if (cmd === "doctor") {
    const { config, configPath, quarantinedFile } = cfgMgr.load();
    const extHost = findExtensionHostBinary();
    const coreLib = getCoreLibraryDir();
    const libIdx = loadLibraryIndex(cfgMgr.storageDir, config.extraSampleDirs);
    const nodeMajor = Number(process.versions.node.split(".")[0]);
    const report = {
      ok: nodeMajor >= 22,
      version: CADENCE_VERSION,
      nodeVersion: process.version,
      configPath,
      quarantinedFile: quarantinedFile ?? null,
      provider: config.provider,
      model: config.model,
      apiKeyConfigured: config.apiKey.length > 0,
      oscEnabled: config.oscEnabled,
      localCompact: config.localCompact,
      extensionHostFound: extHost !== null,
      extensionHostPath: extHost,
      coreLibraryFound: coreLib !== null,
      coreLibraryPath: coreLib,
      libraryIndex: {
        scannedAt: libIdx.scannedAt,
        kits: libIdx.kits.length,
        samples: libIdx.samples.length,
        plugins: libIdx.plugins.length,
      },
    };
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Cadence Doctor (v${CADENCE_VERSION}):`);
      console.log(`  Node.js:        ${report.nodeVersion} (${report.ok ? "OK" : "Need >= 22"})`);
      console.log(`  Config:         ${report.configPath}`);
      console.log(`  Provider/Model: ${report.provider}/${report.model} (key=${report.apiKeyConfigured ? "set" : "not set"})`);
      console.log(`  OSC Sidecar:    ${report.oscEnabled ? `enabled (${config.oscHost}:${config.oscSendPort})` : "disabled (opt-in)"}`);
      console.log(`  Local Compact:  ${report.localCompact}`);
      console.log(`  ExtensionHost:  ${report.extensionHostPath ?? "not detected (only needed for npm start dev runner)"}`);
      console.log(`  Core Library:   ${report.coreLibraryPath ?? "not detected"}`);
      console.log(`  Library Index:  ${report.libraryIndex.kits} kits, ${report.libraryIndex.samples} samples, ${report.libraryIndex.plugins} VST3/AU plugins`);
    }
    if (!report.ok) process.exit(1);
    return;
  }

  if (cmd === "inspect") {
    const host = createDemoLiveHost(cfgMgr.storageDir);
    const out = {
      simulated: true,
      tempo: host.song.tempo,
      tracks: host.song.tracks.map((t) => ({ id: t.handleId, name: t.name, kind: t.kind, clips: t.arrangementClips.length })),
      overview: buildSessionContext(host.song),
    };
    console.log(asJson ? JSON.stringify(out, null, 2) : out.overview);
    return;
  }

  if (cmd === "config") {
    if (sub === "show") {
      const { config, configPath } = cfgMgr.load();
      const out = { configPath, ...sanitizeConfigForDisplay(config) };
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (sub === "set") {
      const providerRaw = strFlag("--provider");
      if (providerRaw !== undefined && !isProviderId(providerRaw)) {
        throw new Error(`Invalid --provider "${providerRaw}". Valid: ${[...VALID_PROVIDERS].join(", ")}`);
      }
      const model = strFlag("--model");
      const apiKey = strFlag("--api-key");
      const baseUrl = strFlag("--base-url");

      const timeoutMsRaw = strFlag("--timeout-ms");
      let timeoutMs: number | undefined;
      if (timeoutMsRaw !== undefined) {
        timeoutMs = Number(timeoutMsRaw);
        if (!Number.isFinite(timeoutMs) || timeoutMs < 3_000 || timeoutMs > 300_000) {
          throw new Error("--timeout-ms must be a number between 3000 and 300000");
        }
      }

      const allowWebRaw = strFlag("--allow-web");
      let allowWebFetch: boolean | undefined;
      if (allowWebRaw !== undefined) {
        const parsedBool = parseBoolStrict(allowWebRaw);
        if (parsedBool === null) throw new Error("--allow-web must be true or false");
        allowWebFetch = parsedBool;
      }

      const bridgeEnabledRaw = strFlag("--bridge-enabled");
      let bridgeEnabled: boolean | undefined;
      if (bridgeEnabledRaw !== undefined) {
        const parsedBool = parseBoolStrict(bridgeEnabledRaw);
        if (parsedBool === null) throw new Error("--bridge-enabled must be true or false");
        bridgeEnabled = parsedBool;
      }

      const bridgePortRaw = strFlag("--bridge-port");
      let bridgePort: number | undefined;
      if (bridgePortRaw !== undefined) {
        bridgePort = Number(bridgePortRaw);
        if (!Number.isInteger(bridgePort) || bridgePort < 1 || bridgePort > 65535) {
          throw new Error("--bridge-port must be an integer between 1 and 65535");
        }
      }

      const oscEnabledRaw = strFlag("--osc-enabled");
      let oscEnabled: boolean | undefined;
      if (oscEnabledRaw !== undefined) {
        const parsedBool = parseBoolStrict(oscEnabledRaw);
        if (parsedBool === null) throw new Error("--osc-enabled must be true or false");
        oscEnabled = parsedBool;
      }

      const oscSendPortRaw = strFlag("--osc-send-port");
      let oscSendPort: number | undefined;
      if (oscSendPortRaw !== undefined) {
        oscSendPort = Number(oscSendPortRaw);
        if (!Number.isInteger(oscSendPort) || oscSendPort < 1 || oscSendPort > 65535) {
          throw new Error("--osc-send-port must be an integer between 1 and 65535");
        }
      }

      const oscReceivePortRaw = strFlag("--osc-receive-port");
      let oscReceivePort: number | undefined;
      if (oscReceivePortRaw !== undefined) {
        oscReceivePort = Number(oscReceivePortRaw);
        if (!Number.isInteger(oscReceivePort) || oscReceivePort < 1 || oscReceivePort > 65535) {
          throw new Error("--osc-receive-port must be an integer between 1 and 65535");
        }
      }

      const localCompactRaw = strFlag("--local-compact");
      let localCompact: boolean | undefined;
      if (localCompactRaw !== undefined) {
        const parsedBool = parseBoolStrict(localCompactRaw);
        if (parsedBool === null) throw new Error("--local-compact must be true or false");
        localCompact = parsedBool;
      }

      const rotate = boolFlag("--rotate-tokens");
      const updated = cfgMgr.update({
        ...(providerRaw ? { provider: providerRaw } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(allowWebFetch !== undefined ? { allowWebFetch } : {}),
        ...(bridgeEnabled !== undefined ? { bridgeEnabled } : {}),
        ...(bridgePort !== undefined ? { bridgePort } : {}),
        ...(oscEnabled !== undefined ? { oscEnabled } : {}),
        ...(oscSendPort !== undefined ? { oscSendPort } : {}),
        ...(oscReceivePort !== undefined ? { oscReceivePort } : {}),
        ...(localCompact !== undefined ? { localCompact } : {}),
        ...(rotate
          ? {
              bridgeAdminToken: generateToken("cad_adm"),
              bridgeReadOnlyToken: generateToken("cad_ro"),
            }
          : {}),
      });
      const out = sanitizeConfigForDisplay(updated);
      console.log(asJson ? JSON.stringify(out, null, 2) : `Saved config (${updated.provider}/${updated.model})`);
      return;
    }
    if (sub === "test") {
      const { config } = cfgMgr.load();
      const res = await testProviderConnection(config);
      console.log(asJson ? JSON.stringify(res, null, 2) : `OK (${res.model}, ${res.latencyMs}ms): ${res.message}`);
      return;
    }
    throw new Error(`Unknown config subcommand: "${sub}"`);
  }

  if (cmd === "bridge" && sub === "start") {
    const { config } = cfgMgr.load();
    const hostArg = strFlag("--host") ?? config.bridgeHost;
    const portStr = strFlag("--port");
    let portArg = config.bridgePort;
    if (portStr !== undefined) {
      portArg = Number(portStr);
      if (!Number.isInteger(portArg) || portArg < 0 || portArg > 65535) {
        throw new Error("--port must be an integer between 0 and 65535");
      }
    }
    const tokenArg = strFlag("--token") ?? config.bridgeAdminToken;
    const roTokenArg = strFlag("--readonly-token") ?? config.bridgeReadOnlyToken;
    const allowRemote = boolFlag("--allow-remote") || config.bridgeAllowRemote;

    const liveHost = createDemoLiveHost(cfgMgr.storageDir);
    const snapshots = new SnapshotStore(cfgMgr.storageDir);
    const skills = new SkillRegistry(cfgMgr.storageDir);
    const srv = new CadenceBridgeServer(
      liveHost,
      snapshots,
      {
        ...config,
        bridgeEnabled: true,
        bridgeHost: hostArg,
        bridgePort: portArg,
        bridgeAllowRemote: allowRemote,
        bridgeAdminToken: tokenArg,
        bridgeReadOnlyToken: roTokenArg,
      },
      { storageDir: cfgMgr.storageDir, skills },
    );

    const { url, port } = await srv.start();
    const info = {
      running: true,
      url,
      port,
      simulated: true,
      studioUrl: `${url}/studio`,
      mcpEndpoint: `${url}/mcp`,
      healthEndpoint: `${url}/api/v1/health`,
    };
    console.log(asJson ? JSON.stringify(info) : `Cadence bridge listening at ${url} (Studio: ${url}/studio)`);

    await new Promise<void>((resolve) => {
      const shutdown = () => {
        void srv.stop().then(resolve);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return;
  }

  if (cmd === "mcp-stdio") {
    const { config } = cfgMgr.load();
    const url = strFlag("--url") ?? `http://${formatHostForUrl(config.bridgeHost)}:${config.bridgePort}/mcp`;
    const token = strFlag("--token") ?? config.bridgeAdminToken;
    await runMcpStdioBridge({ url, token });
    return;
  }

  if (cmd === "snapshot") {
    const store = new SnapshotStore(cfgMgr.storageDir);
    if (sub === "list") {
      const list = store.list();
      console.log(asJson ? JSON.stringify({ snapshots: list }, null, 2) : list.map((s) => `${s.id} | ${s.command} | ${s.summary}`).join("\n") || "(no snapshots)");
      return;
    }
    if (sub === "delete") {
      const id = positionals[2] ?? "";
      if (!id) throw new Error("Usage: cadence snapshot delete <id>");
      const ok = store.delete(id);
      console.log(asJson ? JSON.stringify({ deleted: ok, id }) : ok ? `Deleted ${id}` : `Not found: ${id}`);
      if (!ok) process.exit(1);
      return;
    }
    if (sub === "restore") {
      const id = positionals[2] ?? "";
      if (!id) throw new Error("Usage: cadence snapshot restore <id>");
      if (boolFlag("--demo")) {
        const snap = store.get(id);
        if (!snap) throw new Error(`Snapshot "${id}" not found`);
        const demoHost = createDemoLiveHost(cfgMgr.storageDir);
        const res = await restoreSessionSnapshot(demoHost, snap);
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const { config } = cfgMgr.load();
      const baseUrl = (strFlag("--url") ?? `http://${formatHostForUrl(config.bridgeHost)}:${config.bridgePort}`).replace(/\/+$/, "");
      const token = strFlag("--token") ?? config.bridgeAdminToken;
      const res = await remoteFetch<Record<string, unknown>>(
        `${baseUrl}/api/v1/snapshots/${encodeURIComponent(id)}/restore`,
        token,
        { method: "POST", body: {} },
      );
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    throw new Error(`Unknown snapshot subcommand: "${sub}"`);
  }

  if (cmd === "audio" && sub === "analyze") {
    const wavPath = positionals[2];
    if (!wavPath) throw new Error("Usage: cadence audio analyze <file.wav> [--ref <ref.wav>] [--bpm N] [--slice-out <dir>] [--json]");
    const bpm = Number(strFlag("--bpm") ?? 120);
    const analysis = analyzeWavFile(path.resolve(wavPath), bpm);
    const refPath = strFlag("--ref");
    const comparison = refPath ? compareWavAnalyses(analysis, analyzeWavFile(path.resolve(refPath), bpm)) : undefined;
    const sliceOut = strFlag("--slice-out");
    const sliceResult = sliceOut ? sliceWavFileToDirectory(path.resolve(wavPath), path.resolve(sliceOut), { bpm }) : undefined;

    const out = { analysis, ...(comparison ? { comparison } : {}), ...(sliceResult ? { sliceResult } : {}) };
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(analysis.summary);
      if (comparison) console.log("Ref Recommendations:\n  " + (comparison.recommendations.join("\n  ") || "(balanced)"));
      if (sliceResult) console.log(`Wrote ${sliceResult.slices.length} slices -> ${sliceOut}`);
    }
    return;
  }

  if (cmd === "audio" && sub === "tap-install") {
    const res = await installAudioTapHelper(cfgMgr.storageDir);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.backend === "wasapi_loopback") {
      console.log(`Installed Windows WASAPI loopback helper -> ${res.binaryPath}`);
      console.log("Ableton-only capture requires Windows build 20348 or later. It returns an error if Live's audio cannot be isolated.");
    } else {
      console.log(`Installed macOS CoreAudio Tap helper -> ${res.appDir}`);
      console.log("Note: On first capture, grant macOS System Settings -> Privacy & Security -> Screen & System Audio Recording access if prompted.");
    }
    return;
  }

  if (cmd === "audio" && sub === "tap-serve") {
    const { config } = cfgMgr.load();
    const port = strFlag("--port") ? Number(strFlag("--port")) : DEFAULT_AUDIO_TAP_PORT;
    const srv = await startAudioTapHttpServer({
      storageDir: cfgMgr.storageDir,
      token: config.bridgeAdminToken,
      port,
    });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, url: srv.url, port: srv.port }));
    } else {
      console.log(`Cadence Audio Tap Server listening on ${srv.url} (127.0.0.1 loopback only, Bearer-authenticated)`);
      console.log("Leave running while using Web Studio (/studio) or MCP so Ableton ExtensionHost can capture Master audio. Ctrl+C to stop.");
    }
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        void srv.close().then(resolve);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return;
  }

  if (cmd === "audio" && sub === "listen") {
    const { config } = cfgMgr.load();
    const filePath = strFlag("--file") ?? positionals[2];
    const durationSec = Number(strFlag("--duration") ?? 8);
    const bpm = Number(strFlag("--bpm") ?? 120);
    const question =
      strFlag("--question") ??
      "Listen closely to this music clip. Critique low-end punch, drum pocket, harmonic tuning, timbre realism, and mix balance, with concrete Ableton fixes.";

    const host = createDemoLiveHost(cfgMgr.storageDir);
    host.song.tempo = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
    const osc = config.oscEnabled ? new AbletonOscSidecar(config) : undefined;
    try {
      const cap = await captureAbletonAudio({
        host,
        osc,
        storageDir: cfgMgr.storageDir,
        source: filePath ? "file" : "ableton_live",
        filePath,
        durationSec,
      });

      let critique: string | null = null;
      if (!cap.prepared.isSilent && (config.apiKey || config.provider === "ollama" || config.provider === "custom")) {
        const provider = createProvider(config);
        const reply = await provider.complete({
          messages: [
            {
              role: "system",
              content: "You are an expert mixing/mastering engineer and Ableton Live producer listening to captured audio.",
            },
            {
              role: "user",
              content: cap.dsp ? `${question}\n\nDSP: ${cap.dsp.summary}` : question,
              audioAttachments: [cap.prepared.attachment],
            },
          ],
        });
        critique = reply.message.content ?? null;
      }

      const out = {
        captureSource: cap.captureSource,
        ...(cap.captureMode ? { captureMode: cap.captureMode } : {}),
        wavPath: cap.wavPath,
        dsp: cap.dsp ? { lufsIntegrated: cap.dsp.lufsIntegrated, truePeakDbtp: cap.dsp.truePeakDbtp, summary: cap.dsp.summary } : null,
        audioMeta: {
          format: cap.prepared.attachment.format,
          sampleRate: cap.prepared.sampleRate,
          durationSec: cap.prepared.durationSec,
          peakDb: cap.prepared.peakDb,
          rmsDb: cap.prepared.rmsDb,
          isSilent: cap.prepared.isSilent,
        },
        ...(cap.warning ? { warning: cap.warning } : {}),
        ...(critique ? { model: config.model, critique } : {}),
      };
      if (asJson) {
        console.log(JSON.stringify(out, null, 2));
      } else {
        const source = cap.captureMode ? `${cap.captureSource}, ${cap.captureMode}` : cap.captureSource;
        console.log(`Captured (${source}): ${cap.wavPath} [${cap.prepared.durationSec}s, peak=${cap.prepared.peakDb}dB, rms=${cap.prepared.rmsDb}dB]`);
        if (cap.dsp) console.log(cap.dsp.summary);
        if (cap.warning) console.log(`WARNING: ${cap.warning}`);
        if (critique) console.log(`\n${config.model} Audio Critique:\n${critique}`);
      }
    } finally {
      osc?.close();
    }
    return;
  }

  if (cmd === "producer") {
    if (sub === "init") {
      const res = initProducerProfile(cfgMgr.storageDir);
      console.log(asJson ? JSON.stringify(res, null, 2) : `${res.created ? "Created" : "Exists"}: ${res.path}`);
      return;
    }
    if (sub === "show") {
      const prof = loadProducerProfile(cfgMgr.storageDir);
      console.log(asJson ? JSON.stringify(prof, null, 2) : prof.hasProfile ? prof.content : `(missing — run cadence producer init)`);
      return;
    }
    throw new Error(`Unknown producer subcommand: "${sub}"`);
  }

  if (cmd === "chain" && sub === "list") {
    const store = new FxChainStore(cfgMgr.storageDir);
    const list = store.list();
    console.log(
      asJson
        ? JSON.stringify({ chains: list }, null, 2)
        : list.map((c) => `${c.slug} (${c.builtIn ? "built-in" : "custom"}): ${c.devices.map((d) => d.name).join(" -> ")}`).join("\n"),
    );
    return;
  }

  if (cmd === "midi") {
    if (sub === "inspect") {
      const filePath = positionals[2];
      if (!filePath) throw new Error("Provide path to a .mid file");
      const decoded = decodeMidiFile(fs.readFileSync(path.resolve(filePath)));
      console.log(
        asJson
          ? JSON.stringify(decoded, null, 2)
          : `MIDI format=${decoded.format} ppq=${decoded.ticksPerQuarter} bpm=${decoded.bpm} tracks=${decoded.tracks.length} notes=${decoded.notes.length} cues=${decoded.cuePoints.length}`,
      );
      return;
    }
    if (sub === "export-pack") {
      const outDir = positionals[2] ? path.resolve(positionals[2]!) : "";
      if (!outDir) throw new Error("Usage: cadence midi export-pack <outDir> [--demo | --url U --token T]");
      fs.mkdirSync(outDir, { recursive: true, mode: 0o755 });
      const host = createDemoLiveHost(cfgMgr.storageDir);
      const written: string[] = [];

      if (boolFlag("--demo")) {
        const sig = getSongTimeSignature(host.song);
        const sessionMid = encodeMultiTrackMidiFile({
          tracks: host.song.tracks
            .filter((t) => t.kind === "midi")
            .map((t, idx) => ({
              name: t.name,
              channel: isDrumTrack(t) ? 9 : idx % 15,
              notes: t.arrangementClips
                .filter((c) => c.kind === "midi")
                .flatMap((c) => (c as LiveMidiClip).notes.map((n) => ({ ...n, startTime: c.startTime + n.startTime }))),
            })),
          bpm: host.song.tempo,
          timeSignature: sig,
          cuePoints: host.song.cuePoints.map((cp) => ({ name: cp.name, time: cp.time })),
        });
        const fullPath = path.join(outDir, "session_full.mid");
        writeFileAtomic(fullPath, sessionMid, 0o644);
        written.push(fullPath);
        for (const t of host.song.tracks) {
          for (const c of t.arrangementClips) {
            if (c.kind !== "midi") continue;
            const buf = encodeMidiFile({ notes: (c as LiveMidiClip).notes, bpm: host.song.tempo, timeSignature: sig, trackName: c.name });
            const fname = `${t.name}_${c.name}`.replace(/[^a-zA-Z0-9_-]+/g, "_") + ".mid";
            const fp = path.join(outDir, fname);
            writeFileAtomic(fp, buf, 0o644);
            written.push(fp);
          }
        }
      } else {
        const { config } = cfgMgr.load();
        const baseUrl = (strFlag("--url") ?? `http://${formatHostForUrl(config.bridgeHost)}:${config.bridgePort}`).replace(/\/+$/, "");
        const token = strFlag("--token") ?? config.bridgeAdminToken;
        const res = await fetch(`${baseUrl}/api/v1/midi/export-session`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} exporting session MIDI`);
        const fullBuf = Buffer.from(await res.arrayBuffer());
        const fullPath = path.join(outDir, "session_full.mid");
        writeFileAtomic(fullPath, fullBuf, 0o644);
        written.push(fullPath);
      }

      console.log(asJson ? JSON.stringify({ outDir, files: written }, null, 2) : `Exported ${written.length} .mid file(s) -> ${outDir}`);
      return;
    }
  }

  if (cmd === "skill") {
    const registry = new SkillRegistry(cfgMgr.storageDir);
    if (sub === "list") {
      const list = registry.listAll().map((s) => ({ id: s.id, source: s.source, bytes: s.content.length }));
      console.log(asJson ? JSON.stringify({ skills: list }, null, 2) : list.map((s) => `${s.id} (${s.source})`).join("\n"));
      return;
    }
    if (sub === "install") {
      const slug = positionals[2] ?? "";
      const mdPath = positionals[3] ?? "";
      if (!slug || !mdPath) throw new Error("Usage: cadence skill install <slug> <file.md>");
      const content = fs.readFileSync(path.resolve(mdPath), "utf8");
      const saved = registry.installCustomSkill(slug, content);
      console.log(asJson ? JSON.stringify({ installed: saved }) : `Installed skill "${slug}" -> ${saved}`);
      return;
    }
    throw new Error(`Unknown skill subcommand: "${sub}"`);
  }

  if (cmd === "library") {
    const { config } = cfgMgr.load();
    if (sub === "scan" || !sub) {
      const sampleDirFlag = strFlag("--sample-dir");
      const extraSampleDirs = [...config.extraSampleDirs];
      if (sampleDirFlag) {
        const resolved = path.resolve(sampleDirFlag);
        if (!extraSampleDirs.includes(resolved)) {
          extraSampleDirs.push(resolved);
          cfgMgr.update({ extraSampleDirs });
        }
      }
      const index = scanLocalLibrary({ extraSampleDirs });
      const savedPath = saveLibraryIndex(cfgMgr.storageDir, index);
      const syncedPaths = syncLibraryIndexToAbletonData(index);
      const out = {
        savedPath,
        syncedPaths,
        scannedAt: index.scannedAt,
        coreLibraryDir: index.coreLibraryDir,
        kits: index.kits.length,
        presets: index.presets?.length ?? 0,
        samples: index.samples.length,
        plugins: index.plugins.length,
      };
      console.log(
        asJson
          ? JSON.stringify(out, null, 2)
          : `Indexed ${out.kits} drum kits, ${out.presets} pack presets, ${out.samples} samples, ${out.plugins} VST3/AU plugins -> ${savedPath}${syncedPaths.length ? ` (synced to Ableton Extensions Data: ${syncedPaths.join(", ")})` : ""}`,
      );
      return;
    }
    if (sub === "search") {
      const kind = strFlag("--kind") ?? "all";
      const query = positionals[2] ?? "";
      const index = loadLibraryIndex(cfgMgr.storageDir, config.extraSampleDirs);
      const kits = kind === "all" || kind === "kits" ? searchDrumKits(index, query, 20) : [];
      const presets = kind === "all" || kind === "presets" ? searchPresets(index, query, { limit: 20 }) : [];
      const samples = kind === "all" || kind === "samples" ? searchSamples(index, query, undefined, 20) : [];
      const plugins = kind === "all" || kind === "plugins" ? searchPlugins(index, query, undefined, 20) : [];
      if (asJson) {
        console.log(JSON.stringify({ query, kind, kits, presets, samples, plugins }, null, 2));
      } else {
        if (kits.length) {
          console.log(`Drum Kits (${kits.length}):`);
          for (const k of kits) console.log(`  - ${k.name} [${k.pack ?? k.source}]`);
        }
        if (presets.length) {
          console.log(`Pack Presets (${presets.length}):`);
          for (const p of presets) console.log(`  - ${p.name} [${p.pack} · ${p.kind}]`);
        }
        if (samples.length) {
          console.log(`Samples (${samples.length}):`);
          for (const s of samples) console.log(`  - ${s.name} (${s.category}, ${s.source}) -> ${s.path}`);
        }
        if (plugins.length) {
          console.log(`Plugins (${plugins.length}):`);
          for (const p of plugins) console.log(`  - ${p.name} [${p.format.toUpperCase()}]`);
        }
        if (!kits.length && !presets.length && !samples.length && !plugins.length) {
          console.log(`No matches for "${query}". Run "cadence library scan" first if empty.`);
        }
      }
      return;
    }
    throw new Error(`Unknown library subcommand: "${sub}"`);
  }

  if (cmd === "sidecar") {
    if (sub === "install") {
      const target = strFlag("--target");
      const res = installCadenceOscSidecar(target);
      console.log(
        asJson
          ? JSON.stringify(res, null, 2)
          : `Installed CadenceOSC Remote Script -> ${res.installedDir}\nSelect 'CadenceOSC' under Ableton Live -> Settings -> MIDI -> Control Surface.`,
      );
      return;
    }
    if (sub === "ping") {
      const { config } = cfgMgr.load();
      const osc = new AbletonOscSidecar(config);
      try {
        const res = await osc.ping(1000);
        console.log(asJson ? JSON.stringify(res, null, 2) : `OSC connected=${res.connected} (${res.error ?? `${res.latencyMs}ms`})`);
        if (!res.connected && config.oscEnabled) process.exit(1);
      } finally {
        osc.close();
      }
      return;
    }
    throw new Error(`Unknown sidecar subcommand: "${sub}"`);
  }

  if (asJson) {
    console.log(JSON.stringify({ ok: false, error: `Unknown command: ${cmd}` }));
  } else {
    printHelp();
  }
  process.exit(1);
}

main().catch((err) => {
  const safe = redactSecrets((err as Error).message);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ ok: false, error: safe }));
  } else {
    console.error(safe);
  }
  process.exit(1);
});
