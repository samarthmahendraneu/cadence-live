import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ConfigManager, sanitizeConfigForDisplay, type CadenceConfig } from "../core/config.js";
import { loadLibraryIndex, searchDrumKits, searchSamples } from "../core/library/indexer.js";
import { redactSecrets, safeFetchText, writeFileAtomic } from "../core/security.js";
import { SkillRegistry } from "../core/skills/registry.js";
import { SnapshotStore } from "../core/snapshots/store.js";
import type { LiveDevice, LiveHost, LiveTrack } from "../live/adapter.js";
import { readDrumPadMap } from "../live/context-builder.js";
import {
  buildPadsIntoRack,
  getCoreDrumSamplesDir,
  getCoreLibraryDir,
  getDrumKitsDir,
  parseDrumKitAdg,
  type KitPad,
} from "../live/drum-kits.js";
import {
  applyDeviceParamChanges,
  readDeviceParamsSnapshot,
  type ParamChange,
} from "../live/mutations.js";
import { createProvider, type AgentTool, type LLMProvider, type ToolDef } from "../providers/index.js";

import promptHtml from "../ui/prompt.html";
import previewHtml from "../ui/preview.html";
import reportHtml from "../ui/report.html";
import settingsHtml from "../ui/settings.html";
import snapshotsHtml from "../ui/snapshots.html";

export interface BridgeControl {
  isRunning(): boolean;
  getUrl(): string | null;
  syncWithConfig(config: CadenceConfig): Promise<void>;
}

export interface CommandRuntime {
  readonly host: LiveHost;
  readonly configManager: ConfigManager;
  readonly snapshots: SnapshotStore;
  readonly skills: SkillRegistry;
  bridgeControl?: BridgeControl;
}

export const UI_TEMPLATES = {
  prompt: promptHtml,
  preview: previewHtml,
  report: reportHtml,
  settings: settingsHtml,
  snapshots: snapshotsHtml,
};

export function injectUiData(template: string, data: unknown): string {
  const json = JSON.stringify(data ?? null)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  // Replacer function avoids String.prototype.replace $-pattern expansion ($', $`, $&, $$)
  return template.replace("/*__CADENCE_DATA__*/null", () => json);
}

export function safeDataHtmlUrl(html: string): string {
  const wellFormed = typeof (html as { toWellFormed?: () => string }).toWellFormed === "function"
    ? (html as unknown as { toWellFormed(): string }).toWellFormed()
    : html;
  return `data:text/html,${encodeURIComponent(wellFormed)}`;
}

export function safeParseModalJson<T>(raw: string): T | null {
  if (!raw || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function getActiveConfigAndProvider(runtime: CommandRuntime): {
  config: CadenceConfig;
  provider: LLMProvider;
} {
  const { config } = runtime.configManager.load();
  if (!config.apiKey && config.provider !== "ollama" && config.provider !== "custom") {
    throw new Error(
      `API key is not configured for provider "${config.provider}". Click Settings to add a key or switch to local Ollama.`,
    );
  }
  const provider = createProvider(config);
  return { config, provider };
}

function historyFilePath(runtime: CommandRuntime): string {
  return path.join(runtime.configManager.storageDir, "prompt-history.json");
}

export function loadPromptHistory(runtime: CommandRuntime): string[] {
  const p = historyFilePath(runtime);
  if (!fs.existsSync(p)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 25)
      : [];
  } catch {
    return [];
  }
}

export function recordPromptHistory(runtime: CommandRuntime, prompt: string): void {
  const trimmed = prompt.trim().slice(0, 1000);
  if (!trimmed) return;
  const prev = loadPromptHistory(runtime).filter((x) => x !== trimmed);
  const next = [trimmed, ...prev].slice(0, 25);
  try {
    writeFileAtomic(historyFilePath(runtime), JSON.stringify(next, null, 2) + "\n", 0o600);
  } catch {
    // Non-fatal if storage directory is unavailable
  }
}

export async function showReportDialog(
  runtime: CommandRuntime,
  opts: { title: string; subtitle?: string; body: string; isError?: boolean },
): Promise<void> {
  const cappedBody =
    opts.body.length > 100_000 ? opts.body.slice(0, 100_000) + "\n\n…(truncated for display)" : opts.body;
  const html = injectUiData(UI_TEMPLATES.report, { ...opts, body: cappedBody });
  await runtime.host.ui.showModalDialog(safeDataHtmlUrl(html), 540, 460);
}

export async function showErrorDialog(
  runtime: CommandRuntime,
  contextLabel: string,
  err: unknown,
): Promise<void> {
  const { config } = runtime.configManager.load();
  const rawMsg = err instanceof Error ? err.message : String(err);
  const safeMsg = redactSecrets(rawMsg, [
    config.apiKey,
    config.bridgeAdminToken,
    config.bridgeReadOnlyToken,
  ]);
  console.error(`[Cadence] ${contextLabel} error:`, safeMsg);
  try {
    await showReportDialog(runtime, {
      title: `Cadence Error — ${contextLabel}`,
      subtitle: `Provider: ${config.provider} · Model: ${config.model}`,
      body:
        `${safeMsg}\n\n` +
        "Tip: Right-click any track or scene → Cadence: Settings & MCP Bridge to verify your API key, model, or local Ollama endpoint.",
      isError: true,
    });
  } catch {
    // WebView may be unavailable during shutdown
  }
}

export async function confirmPreviewDialog(
  runtime: CommandRuntime,
  opts: { title: string; subtitle?: string; body: string; confirmLabel?: string },
): Promise<boolean> {
  const cappedBody =
    opts.body.length > 100_000 ? opts.body.slice(0, 100_000) + "\n\n…(truncated)" : opts.body;
  const html = injectUiData(UI_TEMPLATES.preview, { ...opts, body: cappedBody });
  const raw = await runtime.host.ui.showModalDialog(safeDataHtmlUrl(html), 520, 400);
  const parsed = safeParseModalJson<{ confirmed?: boolean }>(raw);
  return Boolean(parsed?.confirmed);
}

export type PromptHint = string | { label: string; prompt: string };

export async function askPromptDialog(
  runtime: CommandRuntime,
  opts: {
    title: string;
    subtitle: string;
    hints: PromptHint[];
    submitLabel?: string;
    placeholder?: string;
    openSettingsHandler: () => Promise<void>;
  },
): Promise<string | null> {
  let draft = "";
  for (let loop = 0; loop < 20; loop++) {
    const { config } = runtime.configManager.load();
    const display = sanitizeConfigForDisplay(config);
    const html = injectUiData(UI_TEMPLATES.prompt, {
      title: opts.title,
      subtitle: opts.subtitle,
      submitLabel: opts.submitLabel,
      placeholder: opts.placeholder,
      provider: config.provider,
      model: config.model,
      apiKeyConfigured: Boolean(display.apiKeyConfigured),
      hints: opts.hints,
      history: loadPromptHistory(runtime),
      draft,
    });

    const raw = await runtime.host.ui.showModalDialog(safeDataHtmlUrl(html), 520, 380);
    const parsed = safeParseModalJson<{ prompt?: string | null; openSettings?: boolean; draft?: string }>(raw);
    if (!parsed) return null;
    if (parsed.openSettings) {
      draft = typeof parsed.draft === "string" ? parsed.draft : draft;
      await opts.openSettingsHandler();
      continue;
    }
    const text = parsed.prompt?.trim() ?? null;
    if (text) recordPromptHistory(runtime, text);
    return text;
  }
  return null;
}

let commandQueue: Promise<void> = Promise.resolve();

export function withErrorUI<TArgs extends unknown[]>(
  runtime: CommandRuntime,
  label: string,
  fn: (...args: TArgs) => Promise<void>,
): (...args: TArgs) => void {
  return (...args: TArgs) => {
    commandQueue = commandQueue
      .catch(() => {})
      .then(() => fn(...args))
      .catch((err) => showErrorDialog(runtime, label, err));
  };
}

// ─── Shared Musical Rules & Tool Schemas ─────────────────────────────────────

export const DRUM_PITCH_RULE = [
  "CRITICAL — DRUM PITCHES ARE PAD ADDRESSES, NOT HARMONIC NOTES:",
  "On a drum track, MIDI pitch numbers select WHICH PAD plays.",
  "Key, scale, and Scale Mode NEVER apply to drums.",
  "Choose pitches strictly from the DrumRack pad map (kick, snare, hat, clap...).",
].join("\n");

export const MELODY_RULES = [
  "CRITICAL MELODY & HARMONY RULES:",
  "1. BREATHING ROOM: Leave deliberate rests/gaps between phrases (>= 1 beat after 1-2 bar phrases).",
  "2. CHORDS vs MELODY: Chords may stack simultaneous pitches at the same startTime; melodies use 3-7 rhythmic onsets per bar.",
  "3. DURATION VARIETY: Mix short rhythmic notes (0.25-0.5) with held landing notes (1-2 beats).",
  "4. VELOCITY HUMANIZATION: Vary velocities naturally (60-112); accent downbeats.",
  "5. REGISTER: Compare the same part in neighboring octaves when the pitches are too low, too high, or crowd another part. Keep requested pitches, deliberate voicings, and fixed sample triggers.",
].join("\n");

export const SET_DRUM_PATTERN_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "set_drum_pattern",
    description:
      "Write a drum pattern with optional MPC swing_pct (50-75), per-role Dilla push_pull_ms offsets, multi-bar cycle_bars, Live 12 per-hit probability/velocityDeviation/releaseVelocity, and additive or subtractive/replace variation_bars (including mute_roles for bar drops).",
    strict: false,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["base_pattern", "variation_bars", "reasoning"],
      properties: {
        base_pattern: {
          type: "object",
          additionalProperties: false,
          required: ["hits"],
          properties: {
            hits: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["pitch", "beat", "velocity"],
                properties: {
                  pitch: { type: "number" },
                  beat: { type: "number" },
                  velocity: { type: "number" },
                  probability: { type: "number" },
                  velocityDeviation: { type: "number" },
                  releaseVelocity: { type: "number" },
                },
              },
            },
          },
        },
        variation_bars: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["bar_index", "hits"],
            properties: {
              bar_index: { type: "number" },
              mode: { type: "string", enum: ["add", "replace"] },
              mute_roles: {
                type: "array",
                items: {
                  type: "string",
                  enum: ["kick", "snare", "clap", "rim", "hat_closed", "hat_open", "tom", "cymbal", "perc", "other"],
                },
              },
              hits: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["pitch", "beat", "velocity"],
                  properties: {
                    pitch: { type: "number" },
                    beat: { type: "number" },
                    velocity: { type: "number" },
                    probability: { type: "number" },
                    velocityDeviation: { type: "number" },
                    releaseVelocity: { type: "number" },
                  },
                },
              },
            },
          },
        },
        swing_pct: { type: "number" },
        cycle_bars: { type: "number" },
        push_pull_ms: {
          type: "object",
          additionalProperties: { type: "number" },
        },
        reasoning: { type: "string" },
      },
    },
  },
};

export const SET_NOTES_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "set_notes",
    description:
      "Replace MIDI notes in the clip. Pitch = MIDI number (60=C3 in Ableton). Timing in beats relative to clip start. Optional Live 12 expression fields: probability (0..1), velocityDeviation (-127..127), releaseVelocity (0..127).",
    strict: false,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["phrase_plan", "notes", "reasoning"],
      properties: {
        phrase_plan: { type: "string" },
        slide_mode: { type: "boolean" },
        allow_borrowed_chords: { type: "boolean" },
        notes: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["pitch", "startTime", "duration", "velocity", "muted"],
            properties: {
              pitch: { type: "number" },
              startTime: { type: "number" },
              duration: { type: "number" },
              velocity: { type: "number" },
              muted: { type: "boolean" },
              probability: { type: "number" },
              velocityDeviation: { type: "number" },
              releaseVelocity: { type: "number" },
            },
          },
        },
        reasoning: { type: "string" },
      },
    },
  },
};

export const RENAME_CLIP_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "rename_clip",
    description: "Rename the clip.",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: { name: { type: "string" } },
    },
  },
};

export const SET_DEVICE_PARAMS_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "set_device_params",
    description:
      "Update device parameters within [min, max]. For quantized params pass the integer option index.",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["changes", "reasoning"],
      properties: {
        changes: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["device_name", "param_name", "value"],
            properties: {
              device_name: { type: "string" },
              param_name: { type: "string" },
              value: { type: "number" },
            },
          },
        },
        reasoning: { type: "string" },
      },
    },
  },
};

export const INSERT_DEVICES_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "insert_devices",
    description:
      "Insert built-in Ableton Live instruments or creative/mixing Audio FX into the track chain (Drum Buss, Glue Compressor, Compressor, Multiband Dynamics, Limiter, Saturator, Roar, Pedal, Overdrive, Redux, Erosion, Vinyl Distortion, EQ Eight, Auto Filter, Auto Pan, Chorus-Ensemble, Phaser-Flanger, Shifter, Utility, Hybrid Reverb, Reverb, Echo, Delay, Grain Delay, Beat Repeat, Wavetable, Operator, Drift, Electric, Simpler, Drum Rack). Use index -1 to append.",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["devices", "reasoning"],
      properties: {
        devices: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["device_name", "index"],
            properties: {
              device_name: { type: "string" },
              index: { type: "number" },
            },
          },
        },
        reasoning: { type: "string" },
      },
    },
  },
};

export const DELETE_DEVICE_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "delete_device",
    description: "Delete a device from the track's device chain by exact device_name.",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["device_name"],
      properties: { device_name: { type: "string" } },
    },
  },
};

export const DUPLICATE_DEVICE_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "duplicate_device",
    description: "Duplicate an existing device on the track chain by exact device_name.",
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["device_name"],
      properties: { device_name: { type: "string" } },
    },
  },
};

export async function readChainText(devices: LiveDevice[]): Promise<string> {
  if (devices.length === 0) return "  (empty device chain)";
  const sections: string[] = [];
  for (const d of devices) {
    const params = await readDeviceParamsSnapshot(d);
    if (params.length === 0) {
      sections.push(`  Device "${d.name}" (no readable params)`);
      continue;
    }
    const lines = params.map((p) => {
      const opts = p.isQuantized && p.valueItems.length > 0 ? ` options=[${p.valueItems.join("|")}]` : "";
      return `    "${p.name}" = ${p.currentValue.toFixed(3)} range=[${p.min.toFixed(2)}..${p.max.toFixed(2)}]${opts}`;
    });
    sections.push([`  Device "${d.name}" (${params.length} params)`, ...lines].join("\n"));
  }
  return sections.join("\n\n");
}

export function makeDeviceAgentTools(
  track: LiveTrack,
  update: (label: string) => Promise<void> | void,
  signal?: AbortSignal,
): AgentTool[] {
  return [
    {
      def: {
        type: "function",
        function: {
          name: "read_device_params",
          description: "Read current device names and parameter ranges on this track.",
          strict: true,
          parameters: { type: "object", additionalProperties: false, required: [], properties: {} },
        },
      },
      handler: async () => {
        if (signal?.aborted) return "Aborted.";
        await update("Reading device parameters…");
        return `Chain on "${track.name}":\n${await readChainText(track.devices)}`;
      },
    },
    {
      def: INSERT_DEVICES_TOOL,
      handler: async (args) => {
        const input = args as { devices: Array<{ device_name: string; index: number }> };
        const out: string[] = [];
        for (const d of input.devices) {
          if (signal?.aborted) {
            out.push("Aborted.");
            break;
          }
          const idx = d.index < 0 || d.index > track.devices.length ? track.devices.length : Math.round(d.index);
          await update(`Inserting ${d.device_name}…`);
          try {
            await track.insertDevice(d.device_name, idx);
            out.push(`Inserted "${d.device_name}" at index ${idx}.`);
          } catch (err) {
            out.push(`FAILED "${d.device_name}": ${(err as Error).message}`);
          }
        }
        out.push("", await readChainText(track.devices));
        return out.join("\n");
      },
    },
    {
      def: SET_DEVICE_PARAMS_TOOL,
      handler: async (args) => {
        const input = args as { changes: ParamChange[] };
        await update("Updating device parameters…");
        const { applied, warnings } = await applyDeviceParamChanges(input.changes, track.devices);
        return `Applied ${applied}/${input.changes.length} changes.${warnings.length ? " Warnings: " + warnings.join("; ") : ""}`;
      },
    },
    {
      def: DELETE_DEVICE_TOOL,
      handler: async (args) => {
        const name = String(args.device_name ?? "");
        const dev = track.devices.find((d) => d.name.toLowerCase() === name.toLowerCase());
        if (!dev) return `Device "${name}" not found.`;
        await track.deleteDevice(dev);
        return `Deleted "${dev.name}".`;
      },
    },
    {
      def: DUPLICATE_DEVICE_TOOL,
      handler: async (args) => {
        const name = String(args.device_name ?? "");
        const dev = track.devices.find((d) => d.name.toLowerCase() === name.toLowerCase());
        if (!dev) return `Device "${name}" not found.`;
        const dup = await track.duplicateDevice(dev);
        return `Duplicated "${dev.name}" -> "${dup.name}".`;
      },
    },
  ];
}

export function makeDrumKitAgentTools(
  track: LiveTrack,
  update: (label: string) => Promise<void> | void,
  storageDir?: string,
): AgentTool[] {
  const resolveIdx = () =>
    storageDir ? loadLibraryIndex(storageDir) : null;

  return [
    {
      def: {
        type: "function",
        function: {
          name: "list_drum_kits",
          description: "List Live Core Library & User Library Drum Rack presets by category.",
          strict: true,
          parameters: { type: "object", additionalProperties: false, required: [], properties: {} },
        },
      },
      handler: async () => {
        const idx = resolveIdx();
        if (idx && idx.kits.length > 0) {
          const byCat = new Map<string, string[]>();
          for (const k of idx.kits) {
            const arr = byCat.get(k.category) ?? [];
            arr.push(k.name);
            byCat.set(k.category, arr);
          }
          return [...byCat.entries()].map(([cat, names]) => `${cat}: ${names.join(", ")}`).join("\n");
        }
        const root = getDrumKitsDir();
        if (!root) return "Core Library drum kits not found. Run `cadence library scan` to index samples & kits.";
        const lines: string[] = [];
        for (const cat of fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())) {
          const kits = fs.readdirSync(path.join(root, cat.name)).filter((f) => f.endsWith(".adg"));
          if (kits.length === 0) continue;
          lines.push(`${cat.name}: ${kits.map((k) => k.replace(/\.adg$/, "")).join(", ")}`);
        }
        return lines.join("\n") || "No kits found.";
      },
    },
    {
      def: {
        type: "function",
        function: {
          name: "load_drum_kit",
          description: "Load an existing Drum Rack kit preset onto this track by kit_name.",
          strict: true,
          parameters: {
            type: "object",
            additionalProperties: false,
            required: ["kit_name"],
            properties: { kit_name: { type: "string" } },
          },
        },
      },
      handler: async (args) => {
        const kitName = String(args.kit_name ?? "").trim().toLowerCase().replace(/\.adg$/, "");
        const idx = resolveIdx();
        if (idx && idx.kits.length > 0) {
          const match =
            idx.kits.find((k) => k.name.toLowerCase() === kitName || k.slug === kitName) ??
            searchDrumKits(idx, kitName, 1)[0];
          if (match) {
            await update(`Loading kit "${match.name}"…`);
            const lines = await buildPadsIntoRack(track, match.pads, (l) => void update(l));
            return [...lines, "", readDrumPadMap(track)].join("\n");
          }
        }
        const root = getDrumKitsDir();
        const coreLib = getCoreLibraryDir();
        if (!root || !coreLib) return `Kit "${args.kit_name}" not found.`;
        let kitPath: string | null = null;
        for (const cat of fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())) {
          const hit = fs.readdirSync(path.join(root, cat.name))
            .find((f) => f.endsWith(".adg") && f.replace(/\.adg$/, "").toLowerCase() === kitName);
          if (hit) {
            kitPath = path.join(root, cat.name, hit);
            break;
          }
        }
        if (!kitPath) return `Kit "${args.kit_name}" not found.`;
        await update(`Loading kit "${args.kit_name}"…`);
        const pads = parseDrumKitAdg(kitPath, coreLib);
        if (pads.length === 0) return `Kit "${args.kit_name}" had no sample pads.`;
        const lines = await buildPadsIntoRack(track, pads, (l) => void update(l));
        return [...lines, "", readDrumPadMap(track)].join("\n");
      },
    },
    {
      def: {
        type: "function",
        function: {
          name: "list_drum_samples",
          description: "List Core Library & User Library one-shot drum samples in a category (kick, snare, hihat, clap, rim, tom, cymbal, 808, perc).",
          strict: true,
          parameters: {
            type: "object",
            additionalProperties: false,
            required: ["category", "filter"],
            properties: { category: { type: "string" }, filter: { type: "string" } },
          },
        },
      },
      handler: async (args) => {
        const idx = resolveIdx();
        const cat = String(args.category ?? "").trim().toLowerCase();
        const filter = String(args.filter ?? "").trim();
        if (idx && idx.samples.length > 0) {
          const matches = searchSamples(idx, filter, cat || "all", 60);
          return matches.map((m) => `${m.name} (${m.path})`).join("\n") || "No matching samples.";
        }
        const root = getCoreDrumSamplesDir();
        if (!root) return "Core Library drum samples not found. Run `cadence library scan`.";
        const dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
        const dir = dirs.find((d) => d.name.toLowerCase() === cat);
        if (!dir) return `Unknown category. Available: ${dirs.map((d) => d.name).join(", ")}`;
        const files = fs.readdirSync(path.join(root, dir.name))
          .filter((f) => /\.(wav|aif|aiff|flac)$/i.test(f))
          .filter((f) => !filter || f.toLowerCase().includes(filter.toLowerCase()));
        return files.slice(0, 60).join("\n") || "No matching samples.";
      },
    },
    {
      def: {
        type: "function",
        function: {
          name: "create_drum_kit",
          description: "Build a custom Drum Rack from indexed WAV/AIF sample paths or filenames.",
          strict: true,
          parameters: {
            type: "object",
            additionalProperties: false,
            required: ["pads"],
            properties: {
              pads: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["receiving_note", "category", "sample_file"],
                  properties: {
                    receiving_note: { type: "number" },
                    category: { type: "string" },
                    sample_file: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
      handler: async (args) => {
        const idx = resolveIdx();
        const inputPads = args.pads as Array<{ receiving_note: number; category: string; sample_file: string }>;
        const resolved: KitPad[] = [];

        if (idx && idx.samples.length > 0) {
          for (const p of inputPads) {
            const target = p.sample_file.trim();
            if (path.isAbsolute(target)) {
              resolved.push({ note: p.receiving_note, samplePath: target, label: path.basename(target).replace(/\.[^.]+$/, "") });
              continue;
            }
            const hit = searchSamples(idx, target.replace(/\.[^.]+$/, ""), p.category.trim().toLowerCase(), 1)[0]
              ?? searchSamples(idx, target.replace(/\.[^.]+$/, ""), "all", 1)[0];
            if (hit) {
              resolved.push({ note: p.receiving_note, samplePath: hit.path, label: hit.name });
            }
          }
        } else {
          const root = getCoreDrumSamplesDir();
          if (!root) return "Core Library drum samples not found.";
          for (const p of inputPads) {
            const dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
            const catDir = dirs.find((d) => d.name.toLowerCase() === p.category.trim().toLowerCase());
            if (!catDir) continue;
            const files = fs.readdirSync(path.join(root, catDir.name));
            const hit = files.find((f) => f.toLowerCase() === p.sample_file.trim().toLowerCase());
            if (hit) {
              resolved.push({
                note: p.receiving_note,
                samplePath: path.join(root, catDir.name, hit),
                label: hit.replace(/\.[^.]+$/, ""),
              });
            }
          }
        }
        const lines = await buildPadsIntoRack(track, resolved, (l) => void update(l));
        return [...lines, "", readDrumPadMap(track)].join("\n");
      },
    },
  ];
}

export function makeFetchUrlAgentTool(
  config: CadenceConfig,
  update: (label: string) => Promise<void> | void,
  signal?: AbortSignal,
): AgentTool | null {
  if (!config.allowWebFetch) return null;
  return {
    def: {
      type: "function",
      function: {
        name: "fetch_url",
        description: "Fetch an external public http(s) URL for musical reference.",
        strict: true,
        parameters: {
          type: "object",
          additionalProperties: false,
          required: ["url"],
          properties: { url: { type: "string" } },
        },
      },
    },
    handler: async (args) => {
      const url = String(args.url ?? "");
      await update(`Fetching ${url}…`);
      const res = await safeFetchText(url, {
        allowWebFetch: config.allowWebFetch,
        allowlist: config.webAllowlist,
        timeoutMs: Math.min(config.timeoutMs, 15_000),
        signal,
      });
      return res.text.slice(0, 12_000);
    },
  };
}
