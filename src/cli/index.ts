import * as fs from "node:fs";
import * as path from "node:path";
import { CadenceBridgeServer } from "../bridge/server.js";
import {
  ConfigManager,
  isProviderId,
  parseBoolStrict,
  sanitizeConfigForDisplay,
  VALID_PROVIDERS,
} from "../core/config.js";
import { decodeMidiFile } from "../core/midi/smf.js";
import { generateToken, redactSecrets } from "../core/security.js";
import { SkillRegistry } from "../core/skills/registry.js";
import { SnapshotStore } from "../core/snapshots/store.js";
import { createDemoLiveHost } from "../live/adapter.js";
import { buildSessionContext } from "../live/context-builder.js";
import { getCoreLibraryDir } from "../live/drum-kits.js";
import { testProviderConnection } from "../providers/index.js";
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

function printHelp(): void {
  console.log(`Cadence CLI v1.0.0

Usage:
  cadence status [--json]
  cadence inspect [--json]
  cadence doctor [--json]
  cadence config show [--json]
  cadence config set [--provider P] [--model M] [--api-key K] [--base-url U] [--timeout-ms N] [--allow-web true|false] [--bridge-enabled true|false] [--bridge-port P] [--rotate-tokens]
  cadence config test [--json]
  cadence bridge start [--host 127.0.0.1] [--port 38421] [--demo] [--token T] [--readonly-token R] [--allow-remote] [--json]
  cadence mcp-stdio [--url http://127.0.0.1:38421/mcp] [--token T]
  cadence snapshot list [--json]
  cadence snapshot delete <id> [--json]
  cadence midi inspect <file.mid> [--json]
  cadence skill list [--json]
  cadence skill install <slug> <file.md> [--json]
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
          version: "1.0.0",
          commands: ["status", "inspect", "doctor", "config", "bridge", "mcp-stdio", "snapshot", "midi", "skill"],
        }),
      );
    } else {
      printHelp();
    }
    return;
  }

  if (cmd === "status") {
    const { config, configPath, quarantinedFile } = cfgMgr.load();
    const snaps = new SnapshotStore(cfgMgr.storageDir).list();
    const out = {
      version: "1.0.0",
      configPath,
      quarantinedFile: quarantinedFile ?? null,
      config: sanitizeConfigForDisplay(config),
      snapshotCount: snaps.length,
    };
    console.log(asJson ? JSON.stringify(out, null, 2) : `Cadence v1.0.0 · ${config.provider}/${config.model} · snapshots=${snaps.length}`);
    return;
  }

  if (cmd === "doctor") {
    const { config, configPath, quarantinedFile } = cfgMgr.load();
    const extHost = findExtensionHostBinary();
    const coreLib = getCoreLibraryDir();
    const nodeMajor = Number(process.versions.node.split(".")[0]);
    const report = {
      ok: nodeMajor >= 22,
      nodeVersion: process.version,
      configPath,
      quarantinedFile: quarantinedFile ?? null,
      provider: config.provider,
      model: config.model,
      apiKeyConfigured: config.apiKey.length > 0,
      extensionHostFound: extHost !== null,
      extensionHostPath: extHost,
      coreLibraryFound: coreLib !== null,
      coreLibraryPath: coreLib,
    };
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log("Cadence Doctor:");
      console.log(`  Node.js:        ${report.nodeVersion} (${report.ok ? "OK" : "Need >= 22"})`);
      console.log(`  Config:         ${report.configPath}`);
      console.log(`  Provider/Model: ${report.provider}/${report.model} (key=${report.apiKeyConfigured ? "set" : "not set"})`);
      console.log(`  ExtensionHost:  ${report.extensionHostPath ?? "not detected (only needed for npm start dev runner)"}`);
      console.log(`  Core Library:   ${report.coreLibraryPath ?? "not detected"}`);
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
    const srv = new CadenceBridgeServer(liveHost, snapshots, {
      ...config,
      bridgeEnabled: true,
      bridgeHost: hostArg,
      bridgePort: portArg,
      bridgeAllowRemote: allowRemote,
      bridgeAdminToken: tokenArg,
      bridgeReadOnlyToken: roTokenArg,
    });

    const { url, port } = await srv.start();
    const info = {
      running: true,
      url,
      port,
      simulated: true,
      mcpEndpoint: `${url}/mcp`,
      healthEndpoint: `${url}/api/v1/health`,
    };
    console.log(asJson ? JSON.stringify(info) : `Cadence bridge listening at ${url} (demo simulated LiveHost)`);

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
    throw new Error(`Unknown snapshot subcommand: "${sub}"`);
  }

  if (cmd === "midi" && sub === "inspect") {
    const filePath = positionals[2];
    if (!filePath) throw new Error("Provide path to a .mid file");
    const decoded = decodeMidiFile(fs.readFileSync(path.resolve(filePath)));
    console.log(
      asJson
        ? JSON.stringify(decoded, null, 2)
        : `MIDI format=${decoded.format} ppq=${decoded.ticksPerQuarter} bpm=${decoded.bpm} notes=${decoded.notes.length}`,
    );
    return;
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
