import * as fs from "node:fs";
import * as path from "node:path";
import { CadenceBridgeServer } from "../bridge/server.js";
import { ConfigManager, sanitizeConfigForDisplay, type ProviderId } from "../core/config.js";
import { decodeMidiFile } from "../core/midi/smf.js";
import { generateToken } from "../core/security.js";
import { SkillRegistry } from "../core/skills/registry.js";
import { SnapshotStore } from "../core/snapshots/store.js";
import { createDemoLiveHost } from "../live/adapter.js";
import { buildSessionContext } from "../live/context-builder.js";
import { getCoreLibraryDir } from "../live/drum-kits.js";
import { testProviderConnection } from "../providers/index.js";
import { runMcpStdioBridge } from "./mcp-stdio.js";

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

function findExtensionHostBinary(): string | null {
  const candidates = [
    process.env.EXTENSION_HOST_PATH,
    "/Applications/Ableton Live 12 Suite.app/Contents/Helpers/ExtensionHost/ExtensionHostNodeModule.node",
    "/Applications/Ableton Live 12 Beta.app/Contents/Helpers/ExtensionHost/ExtensionHostNodeModule.node",
    "C:\\ProgramData\\Ableton\\Live 12 Suite\\Program\\ExtensionHost\\ExtensionHostNodeModule.node",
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
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "help";
  const sub = args[1] ?? "";
  const asJson = hasFlag(args, "--json");
  const storageOverride = getFlag(args, "--storage-dir");
  const cfgMgr = new ConfigManager(storageOverride);

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  if (cmd === "status") {
    const { config, configPath, quarantinedFile } = cfgMgr.load();
    const snaps = new SnapshotStore(cfgMgr.storageDir).list();
    const out = {
      version: "1.0.0",
      configPath,
      quarantinedFile,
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
      console.log(asJson ? JSON.stringify(out, null, 2) : JSON.stringify(out, null, 2));
      return;
    }
    if (sub === "set") {
      const provider = getFlag(args, "--provider") as ProviderId | undefined;
      const model = getFlag(args, "--model");
      const apiKey = getFlag(args, "--api-key");
      const baseUrl = getFlag(args, "--base-url");
      const timeoutMsRaw = getFlag(args, "--timeout-ms");
      const allowWebRaw = getFlag(args, "--allow-web");
      const bridgeEnabledRaw = getFlag(args, "--bridge-enabled");
      const bridgePortRaw = getFlag(args, "--bridge-port");
      const rotate = hasFlag(args, "--rotate-tokens");

      const updated = cfgMgr.update({
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(timeoutMsRaw ? { timeoutMs: Number(timeoutMsRaw) } : {}),
        ...(allowWebRaw !== undefined ? { allowWebFetch: allowWebRaw === "true" } : {}),
        ...(bridgeEnabledRaw !== undefined ? { bridgeEnabled: bridgeEnabledRaw === "true" } : {}),
        ...(bridgePortRaw ? { bridgePort: Number(bridgePortRaw) } : {}),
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
    const hostArg = getFlag(args, "--host") ?? config.bridgeHost;
    const portArg = getFlag(args, "--port") ? Number(getFlag(args, "--port")) : config.bridgePort;
    const tokenArg = getFlag(args, "--token") ?? config.bridgeAdminToken;
    const roTokenArg = getFlag(args, "--readonly-token") ?? config.bridgeReadOnlyToken;
    const allowRemote = hasFlag(args, "--allow-remote") || config.bridgeAllowRemote;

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
    const url = getFlag(args, "--url") ?? `http://${config.bridgeHost}:${config.bridgePort}/mcp`;
    const token = getFlag(args, "--token") ?? config.bridgeAdminToken;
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
      const id = args[2] ?? "";
      const ok = store.delete(id);
      console.log(asJson ? JSON.stringify({ deleted: ok, id }) : ok ? `Deleted ${id}` : `Not found: ${id}`);
      if (!ok) process.exit(1);
      return;
    }
    throw new Error(`Unknown snapshot subcommand: "${sub}"`);
  }

  if (cmd === "midi" && sub === "inspect") {
    const filePath = args[2];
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
      const slug = args[2] ?? "";
      const mdPath = args[3] ?? "";
      if (!slug || !mdPath) throw new Error("Usage: cadence skill install <slug> <file.md>");
      const content = fs.readFileSync(path.resolve(mdPath), "utf8");
      const saved = registry.installCustomSkill(slug, content);
      console.log(asJson ? JSON.stringify({ installed: saved }) : `Installed skill "${slug}" -> ${saved}`);
      return;
    }
    throw new Error(`Unknown skill subcommand: "${sub}"`);
  }

  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
