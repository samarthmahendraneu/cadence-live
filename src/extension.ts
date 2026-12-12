import { URL, URLSearchParams } from "node:url";
import { TextDecoder, TextEncoder } from "node:util";
import { initialize, type ActivationContext } from "@ableton-extensions/sdk";

// Ableton Live's ExtensionHost runs modules inside vm.createContext without global URL/TextEncoder.
const g = globalThis as Record<string, unknown>;
if (typeof g.URL === "undefined") g.URL = URL;
if (typeof g.URLSearchParams === "undefined") g.URLSearchParams = URLSearchParams;
if (typeof g.TextEncoder === "undefined") g.TextEncoder = TextEncoder;
if (typeof g.TextDecoder === "undefined") g.TextDecoder = TextDecoder;
import { CadenceBridgeServer } from "./bridge/server.js";
import { buildArrangementCommand, rearrangeArrangementCommand } from "./commands/arrangement.js";
import { withErrorUI, type CommandRuntime } from "./commands/context.js";
import { analyzeAudioTrackCommand, mixDoctorCommand } from "./commands/mix-doctor.js";
import {
  buildSongCommand,
  editClipCommand,
  generateClipCommand,
  generateTakesCommand,
} from "./commands/midi-commands.js";
import {
  analyzeSessionCommand,
  exportClipMidiCommand,
  fillArrangementSelectionCommand,
  fillClipSlotSelectionCommand,
  manageSnapshotsCommand,
} from "./commands/session-tools.js";
import { settingsCommand } from "./commands/settings.js";
import { soundDesignDeviceCommand, soundDesignTrackCommand } from "./commands/sound-design.js";
import { ConfigManager } from "./core/config.js";
import { SkillRegistry } from "./core/skills/registry.js";
import { SnapshotStore } from "./core/snapshots/store.js";
import { CADENCE_VERSION } from "./core/version.js";
import { RealLiveHost } from "./live/adapter.js";
import { showReportDialog } from "./commands/context.js";

export function activate(activation: ActivationContext): void {
  // Guard against a known Ableton Live 12.4 Beta ExtensionHost Flip race
  // (`TypeError: Invalid object reference at Object.onFlipDocumentChanged`) so the
  // loopback bridge stays alive instead of crashing the ExtensionHost process.
  process.on("uncaughtException", (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? String(err.stack ?? "") : "";
    if (err instanceof TypeError && /Invalid object reference/i.test(msg) && /onFlipDocumentChanged/i.test(stack)) {
      console.warn("[Cadence] Suppressed transient Ableton Live Flip reference error (onFlipDocumentChanged) to keep bridge alive.");
      return;
    }
    console.error("[Cadence] Uncaught exception:", msg, stack);
    process.exitCode = 1;
  });

  const sdkCtx = initialize(activation, "1.0.0");
  const host = new RealLiveHost(sdkCtx);
  const configManager = new ConfigManager(host.environment.storageDirectory);
  const { config, quarantinedFile } = configManager.load();

  if (quarantinedFile) {
    console.warn(`[Cadence] Corrupt config.json quarantined to ${quarantinedFile}; using safe defaults.`);
  }

  const snapshots = new SnapshotStore(configManager.storageDir);
  const skills = new SkillRegistry(configManager.storageDir);
  const bridge = new CadenceBridgeServer(host, snapshots, config, {
    storageDir: configManager.storageDir,
    skills,
  });

  const runtime: CommandRuntime = {
    host,
    configManager,
    snapshots,
    skills,
    bridgeControl: bridge,
  };

  if (config.bridgeEnabled) {
    bridge
      .start()
      .then(({ url }) => console.log(`[Cadence] Loopback MCP/REST bridge listening on ${url}`))
      .catch((err) => console.error("[Cadence] Failed to start loopback bridge:", (err as Error).message));
  }

  // Graceful teardown hooks
  const shutdown = () => {
    void bridge.stop();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  // Register commands (every command surfaces errors cleanly via UI modal)
  host.registerCommand("cadence.editClip", withErrorUI(runtime, "Edit Clip", (arg) => editClipCommand(runtime, arg)));
  host.registerCommand("cadence.generateClip", withErrorUI(runtime, "Generate Clip", (arg) => generateClipCommand(runtime, arg)));
  host.registerCommand("cadence.generateTakes", withErrorUI(runtime, "Generate Takes", (arg) => generateTakesCommand(runtime, arg)));
  host.registerCommand("cadence.buildSong", withErrorUI(runtime, "Build Song Starter", () => buildSongCommand(runtime)));
  host.registerCommand("cadence.soundDesignDevice", withErrorUI(runtime, "Design Sound", (arg) => soundDesignDeviceCommand(runtime, arg)));
  host.registerCommand("cadence.soundDesignTrack", withErrorUI(runtime, "Design FX Chain", (arg) => soundDesignTrackCommand(runtime, arg)));
  host.registerCommand("cadence.analyzeAudio", withErrorUI(runtime, "Audio DSP Analysis", (arg) => analyzeAudioTrackCommand(runtime, arg)));
  host.registerCommand("cadence.mixDoctor", withErrorUI(runtime, "Mix Doctor", () => mixDoctorCommand(runtime)));
  host.registerCommand("cadence.analyzeSession", withErrorUI(runtime, "Analyze Session", () => analyzeSessionCommand(runtime)));
  host.registerCommand("cadence.buildArrangement", withErrorUI(runtime, "Build Arrangement", () => buildArrangementCommand(runtime)));
  host.registerCommand("cadence.rearrangeArrangement", withErrorUI(runtime, "Rearrange Clips", () => rearrangeArrangementCommand(runtime)));
  host.registerCommand("cadence.fillArrangementSelection", withErrorUI(runtime, "Fill Selection", (arg) => fillArrangementSelectionCommand(runtime, arg)));
  host.registerCommand("cadence.fillClipSlotSelection", withErrorUI(runtime, "Fill Slots", (arg) => fillClipSlotSelectionCommand(runtime, arg)));
  host.registerCommand("cadence.exportClipMidi", withErrorUI(runtime, "Export .mid", (arg) => exportClipMidiCommand(runtime, arg)));
  host.registerCommand("cadence.snapshots", withErrorUI(runtime, "Snapshots", () => manageSnapshotsCommand(runtime)));
  host.registerCommand("cadence.settings", withErrorUI(runtime, "Settings", () => settingsCommand(runtime)));
  host.registerCommand("cadence.openStudio", withErrorUI(runtime, "Side-by-Side Web Studio", async () => {
    const activeCfg = configManager.load().config;
    if (!bridge.isRunning()) {
      await showReportDialog(runtime, {
        title: "Cadence Side-by-Side Web Studio",
        subtitle: "Bridge is currently disabled",
        body: [
          "The persistent non-blocking Web Studio and `cadence chat` terminal run over Cadence's Loopback Bridge.",
          "",
          "To enable it:",
          "1. Right-click any track/scene -> Cadence: Settings & MCP Bridge",
          "2. Enable 'Loopback MCP / REST Bridge' (default 127.0.0.1:38421)",
          "3. Open http://127.0.0.1:38421/studio in your browser side-by-side with Ableton Live",
          "   OR run `cadence chat` in your terminal.",
        ].join("\n"),
      });
      return;
    }
    const baseUrl = bridge.getUrl()!;
    await showReportDialog(runtime, {
      title: `Cadence Web Studio v${CADENCE_VERSION}`,
      subtitle: "Persistent non-blocking workspace — runs alongside Ableton Live",
      body: [
        `Studio URL: ${baseUrl}/studio`,
        `MCP URL:    ${baseUrl}/mcp`,
        "",
        `Admin Token:     ${activeCfg.bridgeAdminToken}`,
        `Read-Only Token: ${activeCfg.bridgeReadOnlyToken}`,
        "",
        "Terminal TUI command:",
        `  cadence chat --url ${baseUrl}`,
        "",
        "Paste either token into the Studio prompt (held in browser sessionStorage only).",
      ].join("\n"),
    });
  }));

  // Context menu registration across all supported Live 12 scopes
  void host.ui.registerContextMenuAction("MidiClip", "Cadence: Edit this clip", "cadence.editClip");
  void host.ui.registerContextMenuAction("MidiClip", "Cadence: Generate 3 Take variations", "cadence.generateTakes");
  void host.ui.registerContextMenuAction("MidiClip", "Cadence: Export clip (.mid)", "cadence.exportClipMidi");

  void host.ui.registerContextMenuAction("MidiTrack", "Cadence: Generate clip", "cadence.generateClip");
  void host.ui.registerContextMenuAction("MidiTrack", "Cadence: Generate 3 Take variations", "cadence.generateTakes");
  void host.ui.registerContextMenuAction("MidiTrack", "Cadence: Design sound (full chain)", "cadence.soundDesignTrack");
  void host.ui.registerContextMenuAction("MidiTrack", "Cadence: Settings & MCP Bridge", "cadence.settings");

  void host.ui.registerContextMenuAction("AudioTrack", "Cadence: Analyze Audio (DSP & Transients)", "cadence.analyzeAudio");
  void host.ui.registerContextMenuAction("AudioTrack", "Cadence: Design FX chain", "cadence.soundDesignTrack");
  void host.ui.registerContextMenuAction("AudioTrack", "Cadence: Settings & MCP Bridge", "cadence.settings");
  void host.ui.registerContextMenuAction("AudioClip", "Cadence: Analyze Audio (DSP & Transients)", "cadence.analyzeAudio");

  void host.ui.registerContextMenuAction("Simpler", "Cadence: Design sound", "cadence.soundDesignDevice");
  void host.ui.registerContextMenuAction("DrumRack", "Cadence: Design sound", "cadence.soundDesignDevice");

  void host.ui.registerContextMenuAction("Scene", "Cadence: Build multi-track song starter", "cadence.buildSong");
  void host.ui.registerContextMenuAction("Scene", "Cadence: Mix & Gain-Stage Doctor", "cadence.mixDoctor");
  void host.ui.registerContextMenuAction("Scene", "Cadence: Analyze full session", "cadence.analyzeSession");
  void host.ui.registerContextMenuAction("Scene", "Cadence: Build arrangement + Cue Points", "cadence.buildArrangement");
  void host.ui.registerContextMenuAction("Scene", "Cadence: Rearrange clips", "cadence.rearrangeArrangement");
  void host.ui.registerContextMenuAction("Scene", "Cadence: Snapshots / Time-Machine", "cadence.snapshots");
  void host.ui.registerContextMenuAction("Scene", "Cadence: Open Side-by-Side Web Studio", "cadence.openStudio");
  void host.ui.registerContextMenuAction("Scene", "Cadence: Settings & MCP Bridge", "cadence.settings");
  void host.ui.registerContextMenuAction("MidiTrack", "Cadence: Open Side-by-Side Web Studio", "cadence.openStudio");
  void host.ui.registerContextMenuAction("AudioTrack", "Cadence: Open Side-by-Side Web Studio", "cadence.openStudio");

  void host.ui.registerContextMenuAction("MidiTrack.ArrangementSelection", "Cadence: Fill selection", "cadence.fillArrangementSelection");
  void host.ui.registerContextMenuAction("AudioTrack.ArrangementSelection", "Cadence: Fill / Analyze selection", "cadence.fillArrangementSelection");
  void host.ui.registerContextMenuAction("ClipSlotSelection", "Cadence: Fill selected slots", "cadence.fillClipSlotSelection");

  console.log(`[Cadence] v${CADENCE_VERSION} ready (${config.provider}/${config.model}).`);
}
