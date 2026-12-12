import * as readline from "node:readline/promises";
import { CadenceSessionAgent, type AgentMode } from "../agent/session-agent.js";
import {
  captureLightState,
  diffSessionStates,
  formatSessionDiff,
  snapshotToLightState,
} from "../agent/session-diff.js";
import { executeMcpTool, type MixABController } from "../bridge/mcp-handler.js";
import {
  DEFAULT_AUDIO_TAP_PORT,
  isAudioTapInstalled,
  startAudioTapHttpServer,
  type AudioTapServerHandle,
} from "../core/audio/live-capture.js";
import { FxChainStore } from "../core/chains/store.js";
import type { ConfigManager } from "../core/config.js";
import { loadProducerProfile } from "../core/memory/producer-profile.js";
import { SkillRegistry } from "../core/skills/registry.js";
import { SnapshotStore } from "../core/snapshots/store.js";
import { CADENCE_VERSION } from "../core/version.js";
import { createDemoLiveHost } from "../live/adapter.js";
import { buildSessionContext } from "../live/context-builder.js";
import { restoreSessionSnapshot } from "../live/mutations.js";
import { AbletonOscSidecar } from "../sidecar/osc-client.js";

export interface ChatCliOptions {
  cfgMgr: ConfigManager;
  url: string;
  token: string;
  demo: boolean;
  planMode: boolean;
  once?: string;
  asJson: boolean;
}

const SLASH_HELP = [
  "Cadence Chat Slash Commands:",
  "  /help             Show this help menu",
  "  /plan [on|off]    Toggle Plan-Only vs Execute mode",
  "  /diff             Show session diff since last snapshot",
  "  /undo             Restore most recent pre-edit snapshot",
  "  /ab               Toggle Mixer + FX A/B comparison state",
  "  /inspect          Show live session overview",
  "  /mix              Run batch audio LUFS/True Peak/masking analysis",
  "  /producer         Show active PRODUCER.md profile",
  "  /play | /stop     Control Live transport via optional OSC sidecar",
  "  /clear            Clear chat history",
  "  /exit             Exit cadence chat",
].join("\n");

async function fetchJson<T>(url: string, token: string, opts?: { method?: string; body?: unknown }): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (opts?.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(url, {
    method: opts?.method ?? "GET",
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(240_000),
  });
  const text = await res.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: text };
  }
  if (!res.ok) {
    const errObj = parsed as { error?: string };
    throw new Error(errObj.error ?? `HTTP ${res.status}`);
  }
  return parsed as T;
}

export async function runCadenceChat(opts: ChatCliOptions): Promise<void> {
  const baseUrl = opts.url.replace(/\/+$/, "");
  let mode: AgentMode = opts.planMode ? "plan" : "execute";
  const sessionId = `cli_${Date.now().toString(36)}`;

  const demoHost = opts.demo ? createDemoLiveHost(opts.cfgMgr.storageDir) : null;
  const snapshots = new SnapshotStore(opts.cfgMgr.storageDir);
  const skills = new SkillRegistry(opts.cfgMgr.storageDir);
  const chains = new FxChainStore(opts.cfgMgr.storageDir);
  const osc = new AbletonOscSidecar(opts.cfgMgr.load().config);
  const abState: MixABController = { current: "A", stateA: null, stateB: null };

  const localAgent = demoHost
    ? new CadenceSessionAgent({
        host: demoHost,
        snapshots,
        skills,
        chains,
        osc,
        storageDir: opts.cfgMgr.storageDir,
        getConfig: () => opts.cfgMgr.load().config,
        abState,
      })
    : null;

  const handleInput = async (rawLine: string): Promise<{ output: string; payload?: unknown; shouldExit?: boolean }> => {
    const line = rawLine.trim();
    if (!line) return { output: "" };

    if (line.startsWith("/")) {
      const [cmd, arg = ""] = line.split(/\s+/, 2);
      switch (cmd) {
        case "/exit":
        case "/quit":
          return { output: "Bye.", shouldExit: true };
        case "/help":
          return { output: SLASH_HELP, payload: { ok: true, help: SLASH_HELP } };
        case "/plan": {
          if (arg === "on") mode = "plan";
          else if (arg === "off") mode = "execute";
          else mode = mode === "plan" ? "execute" : "plan";
          return { output: `Mode switched to: ${mode}`, payload: { mode } };
        }
        case "/producer": {
          if (opts.demo) {
            const prof = loadProducerProfile(opts.cfgMgr.storageDir);
            return { output: prof.hasProfile ? prof.content : "(no PRODUCER.md yet — run `cadence producer init`)", payload: prof };
          }
          const prof = await fetchJson<{ hasProfile: boolean; content: string }>(`${baseUrl}/api/v1/producer`, opts.token);
          return { output: prof.hasProfile ? prof.content : "(no PRODUCER.md yet)", payload: prof };
        }
        case "/inspect": {
          if (demoHost) {
            const overview = buildSessionContext(demoHost.song);
            return { output: overview, payload: { simulated: true, overview } };
          }
          const ses = await fetchJson<{ overview: string }>(`${baseUrl}/api/v1/session`, opts.token);
          return { output: ses.overview, payload: ses };
        }
        case "/diff": {
          if (demoHost) {
            const latest = snapshots.list()[0];
            if (!latest) return { output: "No snapshots available yet.", payload: { hasChanges: false } };
            const snap = snapshots.get(latest.id)!;
            const diff = diffSessionStates(snapshotToLightState(snap), await captureLightState(demoHost));
            const formatted = formatSessionDiff(diff);
            return { output: formatted, payload: { snapshotId: snap.id, diff, formatted } };
          }
          const diffRes = await fetchJson<{ formatted: string }>(`${baseUrl}/api/v1/diff`, opts.token);
          return { output: diffRes.formatted, payload: diffRes };
        }
        case "/undo": {
          if (demoHost) {
            const latest = snapshots.list()[0];
            if (!latest) throw new Error("No snapshots available to restore.");
            const snap = snapshots.get(latest.id)!;
            const res = await restoreSessionSnapshot(demoHost, snap);
            return { output: `Restored ${snap.id} (${res.restoredTracks} tracks, ${res.restoredClips} clips)`, payload: res };
          }
          const list = await fetchJson<{ snapshots: Array<{ id: string }> }>(`${baseUrl}/api/v1/snapshots`, opts.token);
          if (list.snapshots.length === 0) throw new Error("No snapshots available to restore.");
          const target = list.snapshots[0]!.id;
          const res = await fetchJson<Record<string, unknown>>(
            `${baseUrl}/api/v1/snapshots/${encodeURIComponent(target)}/restore`,
            opts.token,
            { method: "POST", body: {} },
          );
          return { output: `Restored ${target}`, payload: res };
        }
        case "/ab": {
          if (demoHost) {
            const res = await executeMcpTool("toggle_mix_ab", { action: "toggle" }, {
              host: demoHost,
              snapshots,
              scope: "admin",
              abState,
            });
            return { output: `Mix A/B active: ${(res as { active: string }).active}`, payload: res };
          }
          const res = await fetchJson<{ active: string }>(`${baseUrl}/api/v1/ab`, opts.token, {
            method: "POST",
            body: { action: "toggle" },
          });
          return { output: `Mix A/B active: ${res.active}`, payload: res };
        }
        case "/mix": {
          if (demoHost) {
            const res = await executeMcpTool("batch_analyze_audio", {}, {
              host: demoHost,
              snapshots,
              scope: "readonly",
            });
            return { output: JSON.stringify(res, null, 2), payload: res };
          }
          const res = await fetchJson<Record<string, unknown>>(`${baseUrl}/api/v1/audio/batch`, opts.token);
          return { output: JSON.stringify(res, null, 2), payload: res };
        }
        case "/play":
        case "/stop": {
          const action = cmd === "/play" ? "play" : "stop";
          if (opts.demo) {
            await executeMcpTool("osc_transport", { action }, { host: demoHost!, snapshots, scope: "admin", osc });
            return { output: `OSC transport ${action} sent.`, payload: { ok: true, action } };
          }
          const res = await fetchJson<Record<string, unknown>>(`${baseUrl}/api/v1/osc/action`, opts.token, {
            method: "POST",
            body: { action },
          });
          return { output: `OSC transport ${action}: ${JSON.stringify(res)}`, payload: res };
        }
        case "/clear": {
          if (localAgent) localAgent.resetHistory();
          else await fetchJson(`${baseUrl}/api/v1/chat/${encodeURIComponent(sessionId)}`, opts.token, { method: "DELETE" });
          return { output: "Conversation history cleared.", payload: { cleared: true } };
        }
        default:
          throw new Error(`Unknown slash command "${cmd}". Type /help.`);
      }
    }

    // Natural language turn
    if (localAgent) {
      const res = await localAgent.runTurn({
        prompt: line,
        mode,
        onEvent: opts.asJson
          ? undefined
          : (ev) => {
              if (ev.type === "tool_start") process.stdout.write(`  [tool] ${ev.label}…\n`);
            },
      });
      const out = [
        res.reply,
        res.diff.hasChanges ? `\nDiff:\n${res.diffSummary}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return { output: out, payload: res };
    }

    const res = await fetchJson<{
      reply: string;
      steps: number;
      diffSummary: string;
      diff: { hasChanges: boolean };
    }>(`${baseUrl}/api/v1/chat`, opts.token, {
      method: "POST",
      body: { sessionId, prompt: line, mode },
    });
    const out = [res.reply, res.diff?.hasChanges ? `\nDiff:\n${res.diffSummary}` : ""].filter(Boolean).join("\n");
    return { output: out, payload: res };
  };

  let tapServer: AudioTapServerHandle | null = null;
  if (!opts.demo && !opts.once && isAudioTapInstalled(opts.cfgMgr.storageDir)) {
    try {
      const cfg = opts.cfgMgr.load().config;
      tapServer = await startAudioTapHttpServer({
        storageDir: opts.cfgMgr.storageDir,
        token: cfg.bridgeAdminToken,
        port: DEFAULT_AUDIO_TAP_PORT,
      });
    } catch {
      // Ignore EADDRINUSE if another tap-serve or chat instance is already running
    }
  }

  try {
    if (opts.once !== undefined) {
      const res = await handleInput(opts.once);
      console.log(opts.asJson ? JSON.stringify(res.payload ?? { output: res.output }, null, 2) : res.output);
      return;
    }

    console.log(
      `Cadence Chat v${CADENCE_VERSION} (${opts.demo ? "demo offline studio" : `connected to ${baseUrl}`}) · mode=${mode}` +
        (tapServer ? ` · audio-tap=${tapServer.url}` : ""),
    );
    console.log("Type /help for slash commands, Ctrl+C or /exit to quit.\n");

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      while (true) {
        let answer: string;
        try {
          answer = await rl.question(`cadence[${mode}]> `);
        } catch {
          break;
        }
        try {
          const res = await handleInput(answer);
          if (res.output) console.log(res.output + "\n");
          if (res.shouldExit) break;
        } catch (err) {
          console.error(`Error: ${(err as Error).message}\n`);
        }
      }
    } finally {
      rl.close();
    }
  } finally {
    if (tapServer) {
      await tapServer.close().catch(() => {});
    }
    osc.close();
  }
}
