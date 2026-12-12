import { URL } from "node:url";
import {
  executeMcpTool,
  listMcpTools,
  type AuthScope,
  type McpContext,
  type MixABController,
} from "../bridge/mcp-handler.js";
import type { FxChainStore } from "../core/chains/store.js";
import type { CadenceConfig } from "../core/config.js";
import { loadProducerProfile } from "../core/memory/producer-profile.js";
import { isLoopbackHost } from "../core/security.js";
import type { SkillRegistry } from "../core/skills/registry.js";
import type { SnapshotStore } from "../core/snapshots/store.js";
import type { LiveHost } from "../live/adapter.js";
import { buildSessionContext } from "../live/context-builder.js";
import { captureSessionSnapshot } from "../live/mutations.js";
import { runAgent, type AgentTool } from "../providers/agent.js";
import { createProvider } from "../providers/index.js";
import { supportsNativeAudioModel } from "../providers/openai-compat.js";
import type { AudioAttachment, ChatMessage, LLMProvider, TokenUsage, ToolDef } from "../providers/types.js";
import type { AbletonOscSidecar } from "../sidecar/osc-client.js";
import {
  captureLightState,
  diffSessionStates,
  formatSessionDiff,
  type LightSessionState,
  type SessionDiff,
} from "./session-diff.js";

export type AgentMode = "plan" | "execute";

export type AgentRunOutcome = "completed" | "stopped_step_limit" | "plan_ready" | "aborted";

export interface AgentToolTraceEntry {
  name: string;
  readOnly: boolean;
  ok: boolean;
  durationMs: number;
  summary: string;
}

export interface SessionAgentTurnResult {
  reply: string;
  mode: AgentMode;
  outcome: AgentRunOutcome;
  hitIterationLimit: boolean;
  maxIterations: number;
  steps: number;
  aborted: boolean;
  snapshotId: string | null;
  manualEditsDetected: string | null;
  diff: SessionDiff;
  diffSummary: string;
  toolTrace: AgentToolTraceEntry[];
  usage: TokenUsage;
}

export interface SessionAgentEvent {
  type: "thinking" | "reasoning" | "tool_start" | "tool_end" | "session_update" | "diff" | "done";
  label: string;
  step?: number;
  maxIterations?: number;
  progressPct?: number;
  toolName?: string;
  readOnly?: boolean;
  ok?: boolean;
  durationMs?: number;
  reasoning?: string;
}

export function humanizeToolActivity(toolName: string, args: Record<string, unknown> = {}): string {
  const str = (k: string): string => (typeof args[k] === "string" && args[k].trim() ? args[k].trim() : "");
  const num = (k: string): number | null => (typeof args[k] === "number" && Number.isFinite(args[k]) ? args[k] : null);

  switch (toolName) {
    case "get_session_overview":
      return "Reading session layout";
    case "get_mixer_state":
      return "Inspecting mixer levels & sends";
    case "get_device_params":
      return "Reading device parameters";
    case "list_drum_kits":
      return "Browsing Ableton Drum Kits";
    case "load_drum_kit":
      return str("kit_name") ? `Loading Drum Kit "${str("kit_name")}"` : "Loading Drum Kit";
    case "search_samples":
      return str("query") ? `Searching samples for "${str("query")}"` : "Searching sample library";
    case "set_tempo":
      return num("tempo") !== null ? `Setting tempo to ${num("tempo")} BPM` : "Updating tempo";
    case "create_midi_track":
      return str("name") ? `Creating MIDI track "${str("name")}"` : "Creating MIDI track";
    case "create_audio_track":
      return str("name") ? `Creating audio track "${str("name")}"` : "Creating audio track";
    case "delete_track":
      return "Removing track";
    case "set_track_state":
      return str("name") ? `Updating track "${str("name")}"` : "Updating track state";
    case "insert_device":
      return str("device_name") ? `Adding ${str("device_name")}` : "Inserting device";
    case "delete_device":
      return "Removing device";
    case "set_device_params":
      return "Sculpting device parameters";
    case "create_midi_clip":
      return str("clip_name") ? `Writing MIDI clip "${str("clip_name")}"` : "Writing MIDI clip";
    case "edit_midi_clip":
      return "Editing MIDI clip notes";
    case "clear_track_clips":
      return "Clearing track clips";
    case "create_audio_clip":
      return "Placing audio clip";
    case "create_cue_point":
      return str("name") ? `Adding cue "${str("name")}"` : "Adding cue point";
    case "research_music_style":
      return str("query") ? `Researching style: ${str("query").slice(0, 42)}` : "Researching musical style";
    case "save_style_skill":
      return "Saving style reference";
    case "listen_to_audio": {
      const sec = str("section");
      const bar = num("start_bar");
      const bars = num("bars");
      const solos = Array.isArray(args.solo_tracks)
        ? args.solo_tracks.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [];
      const where = sec
        ? `"${sec}"`
        : bar !== null
          ? `Bar ${bar}${bars !== null ? ` (${bars} bars)` : ""}`
          : "Live audio";
      return solos.length > 0 ? `Listening to ${where} (solo: ${solos.slice(0, 3).join(", ")})` : `Listening to ${where}`;
    }
    case "batch_analyze_audio":
      return "Analyzing LUFS, True Peak & masking";
    case "critique_midi_clip":
      return "Checking groove, harmony & dynamics";
    case "osc_status":
      return "Checking CadenceOSC connection";
    case "osc_write_automation":
      return "Writing clip automation";
    case "load_plugin_or_preset":
      return str("query") ? `Loading "${str("query")}" from Browser` : "Loading Browser preset";
    case "set_mixer":
      return "Adjusting mixer balance";
    default: {
      const cleaned = toolName.replace(/_/g, " ");
      return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
    }
  }
}

function assertLocalCompactSafety(config: CadenceConfig): void {
  if (!config.localCompact) return;
  let hostname = "";
  try {
    hostname = new URL(config.baseUrl).hostname;
  } catch {
    throw new Error(`localCompact mode requires a valid loopback URL (got "${config.baseUrl}")`);
  }
  if (!isLoopbackHost(hostname)) {
    throw new Error(
      `Offline Privacy Lock (localCompact=true) blocked non-loopback provider endpoint "${config.baseUrl}".`,
    );
  }
}

const MAX_HISTORY_AUDIO_CLIPS = 2;

export class CadenceSessionAgent {
  private readonly history: ChatMessage[] = [];
  private lastKnownState: LightSessionState | null = null;

  constructor(
    private readonly opts: {
      host: LiveHost;
      snapshots: SnapshotStore;
      skills: SkillRegistry;
      chains?: FxChainStore;
      osc?: AbletonOscSidecar;
      storageDir: string;
      getConfig: () => CadenceConfig;
      providerOverride?: LLMProvider;
      abState?: MixABController;
    },
  ) {}

  getHistory(): ReadonlyArray<ChatMessage> {
    return this.history;
  }

  resetHistory(): void {
    this.history.length = 0;
    this.lastKnownState = null;
  }

  private pruneOldHistoryAudio(maxClips = MAX_HISTORY_AUDIO_CLIPS): void {
    let remaining = Math.max(0, maxClips);
    for (let i = this.history.length - 1; i >= 0; i--) {
      const msg = this.history[i]!;
      if (!msg.audioAttachments || msg.audioAttachments.length === 0) continue;
      if (remaining <= 0) {
        delete msg.audioAttachments;
        continue;
      }
      if (msg.audioAttachments.length > remaining) {
        msg.audioAttachments = msg.audioAttachments.slice(-remaining);
      }
      remaining -= msg.audioAttachments.length;
    }
  }

  compactHistory(keepRecent = 8): number {
    if (this.history.length <= keepRecent) return 0;
    const dropped = this.history.length - keepRecent;
    const recent = this.history.slice(-keepRecent);
    this.history.length = 0;
    this.history.push(
      {
        role: "assistant",
        content: `[Compacted ${dropped} earlier conversation messages to keep studio context crisp.]`,
      },
      ...recent,
    );
    this.pruneOldHistoryAudio(MAX_HISTORY_AUDIO_CLIPS);
    return dropped;
  }

  private buildSystemPrompt(prompt: string, mode: AgentMode, config: CadenceConfig): string {
    const profile = loadProducerProfile(this.opts.storageDir);
    const matchedSkills = this.opts.skills.select({
      prompt,
      role: "unknown",
    });
    const skillSection = config.localCompact ? matchedSkills.slice(0, 1800) : matchedSkills;

    return [
      "You are Cadence, an autonomous Claude Code-style music production engineer embedded inside Ableton Live 12.",
      mode === "plan"
        ? "MODE = PLAN ONLY: Only read-only inspection, analysis, online style research (`research_music_style`), audio listening (`listen_to_audio`), library search, diff, and Symbolic Critic tools are available. When the user mentions an artist or specialized subgenre, call `research_music_style` first to ground your plan in real production techniques. Inspect the session carefully and propose a crisp, concrete action plan without modifying Live."
        : "MODE = EXECUTE: When asked for a specific artist, iconic track, or specialized subgenre, FIRST call `research_music_style` before creating tracks or writing MIDI (and optionally persist distilled breakdowns via `save_style_skill`). Edit existing tracks/clips/devices in-place (`edit_midi_clip`, `delete_device`, `clear_track_clips`) or clean up replaced tracks (`delete_track`, `delete_cue_point`) rather than piling up muted clutter. NEVER build drums with raw Operator oscillators—load real sampled Drum Kits (`list_drum_kits` -> `load_drum_kit`) or real WAV samples. For melodic keys, bass, pads, and leads use native `Electric`, `Drift`, `Wavetable`, `Analog` (or multi-sampled Browser presets / VST3s via `load_plugin_or_preset`), NEVER single-note vocal/flute one-shots stretched across octaves in `Simpler`. MANDATORY MIX & CREATIVE FX STAGE: Never leave tracks as bare dry instruments or an empty Master bus! Give EVERY musical track a deliberate, genre-authentic Audio FX chain using `apply_fx_chain` (`drum-bus-glue`, `trap-808-knock`, `sub-bass-carve`, `melodic-space`, `dark-trap-bell`, `lofi-tape-warmth`, `edm-supersaw-pump`, `rhodes-neo-soul`, `cinematic-pad-wash`, `vocal-clarity`), custom `insert_device` + `set_device_params` (use Live 12's creative FX: `Drum Buss`, `Roar`, `Saturator`, `Auto Filter`, `Chorus-Ensemble`, `Echo`, `Hybrid Reverb`, `Auto Pan`, `Redux`, `Erosion`, `Multiband Dynamics`, `EQ Eight`, `Glue Compressor`, `Utility`, `Limiter` — `insert_device` returns exact param ranges so dial them in musically, never leave flat defaults), or installed 3rd-party VST3/AU effects (`list_installed_plugins` -> `load_plugin_or_preset`), AND always put a clean mastering chain on Master (`track_id: \"master\"`, e.g. `apply_fx_chain(track_id=\"master\", slug=\"master-bus\")`). Verify `set_tempo` (`verified: true`), optionally add fitting FX audio transitions via `create_audio_clip`, use `osc_write_automation` (passing `track_id` + exact `device_name`/`param_name`) or native modulation (`Auto Filter`/`Auto Pan`) for sweeps, critique melodic/bass clips, and summarize concisely." +
          (supportsNativeAudioModel(config.provider, config.model)
            ? "\nMULTIMODAL AUDIO LISTEN->REFINE LOOP: Your model supports native audio listening. After building or modifying a mix, when audio capture is available (`CadenceAudioTap` or Audio tracks / WAV files), autonomously choose the most revealing musical section (`section: \"Drop\"` or `start_bar` + `bars`) and call `listen_to_audio` — when `CadenceOSC` is active it automatically jumps the playhead, loops the region, presses Play, records, and stops. To diagnose low-end mud, midrange clashes, or harsh leads, run surgical solo passes (`solo_tracks: [\"Drums\", \"Bass\"]` for kick/bass pocket, or `solo_tracks: [\"Lead\"]` for harshness — solo states auto-restore right after capture), fix flaws in-place, and run a final full-mix listening pass to verify."
            : ""),
      profile.hasProfile
        ? `PRODUCER STUDIO PROFILE (PRODUCER.md):\n${profile.content}`
        : "PRODUCER STUDIO PROFILE: (none created yet — follow balanced modern production taste)",
      skillSection ? `RELEVANT GENRE & DAW SKILLS:\n${skillSection}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  async runTurn(input: {
    prompt: string;
    mode?: AgentMode;
    scope?: AuthScope;
    signal?: AbortSignal;
    maxIterations?: number;
    onEvent?: (ev: SessionAgentEvent) => void;
  }): Promise<SessionAgentTurnResult> {
    const trimmedPrompt = input.prompt.trim();
    if (!trimmedPrompt) {
      throw new Error("Prompt cannot be empty");
    }

    const config = this.opts.getConfig();
    assertLocalCompactSafety(config);

    const requestedMode: AgentMode =
      input.scope === "readonly" || input.mode === "plan" ? "plan" : "execute";
    const toolScope: AuthScope = requestedMode === "plan" ? "readonly" : "admin";

    const provider = this.opts.providerOverride ?? createProvider(config);

    // Detect any manual edits made by the producer inside Ableton Live since the previous turn
    const turnStartState = await captureLightState(this.opts.host);
    let manualEditsDetected: string | null = null;
    if (this.lastKnownState) {
      const manualDiff = diffSessionStates(this.lastKnownState, turnStartState);
      if (manualDiff.hasChanges) {
        manualEditsDetected = formatSessionDiff(manualDiff);
      }
    }

    // In execute mode, capture an automatic pre-turn snapshot so /undo is 1-click safe
    let snapshotId: string | null = null;
    if (requestedMode === "execute") {
      const snap = await captureSessionSnapshot(
        this.opts.host,
        this.opts.snapshots,
        "agent:chat",
        `Before agent turn: ${trimmedPrompt.slice(0, 64)}`,
      );
      snapshotId = snap.id;
    }

    if (this.history.length > 24) {
      this.compactHistory(10);
    }

    const sessionCtx = buildSessionContext(this.opts.host.song);
    const userMessageContent = [
      `CURRENT LIVE SESSION SNAPSHOT:\n${sessionCtx}`,
      manualEditsDetected
        ? `PRODUCER MANUAL EDITS IN LIVE SINCE LAST TURN:\n${manualEditsDetected}`
        : "",
      `USER REQUEST: ${trimmedPrompt}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const inlineAudioForAgent = supportsNativeAudioModel(config.provider, config.model);
    const mcpCtx: McpContext = {
      host: this.opts.host,
      snapshots: this.opts.snapshots,
      scope: toolScope,
      config,
      skills: this.opts.skills,
      chains: this.opts.chains,
      osc: this.opts.osc,
      storageDir: this.opts.storageDir,
      abState: this.opts.abState,
      providerOverride: this.opts.providerOverride,
      inlineAudioForAgent,
      // Pre-turn snapshot is already captured above; avoid redundant mid-turn Flip snapshot storms
      skipPerToolSnapshot: true,
    };

    const specs = listMcpTools(toolScope, config.localCompact);
    const specByName = new Map(specs.map((s) => [s.name, s]));
    const toolTrace: AgentToolTraceEntry[] = [];
    const maxIterations = input.maxIterations ?? (requestedMode === "plan" ? 10 : 50);
    let activeStep = 1;

    const emit = (ev: SessionAgentEvent): void => {
      input.onEvent?.(ev);
      if (ev.type === "tool_start" || ev.type === "thinking") {
        this.opts.osc?.showStatusMessage(`Cadence: ${ev.label}`);
      } else if (ev.type === "done") {
        this.opts.osc?.showStatusMessage("Cadence: Finished");
      }
    };

    const agentTools: AgentTool[] = specs.map((spec) => ({
      def: {
        type: "function",
        function: {
          name: spec.name,
          description: spec.description,
          strict: false,
          parameters: spec.inputSchema,
        },
      } as ToolDef,
      handler: async (args) => {
        const t0 = performance.now();
        const humanLabel = humanizeToolActivity(spec.name, args);
        const progressPct = Math.min(94, Math.round((activeStep / Math.max(1, maxIterations)) * 88) + 4);
        emit({
          type: "tool_start",
          label: humanLabel,
          step: activeStep,
          maxIterations,
          progressPct,
          toolName: spec.name,
          readOnly: spec.readOnly,
        });
        try {
          const result = await executeMcpTool(spec.name, args, mcpCtx);
          let extractedAudio: AudioAttachment | undefined;
          let sanitizedResult: unknown = result;
          if (result && typeof result === "object" && !Array.isArray(result) && "__audioAttachment" in result) {
            const { __audioAttachment, ...rest } = result as Record<string, unknown> & {
              __audioAttachment?: AudioAttachment;
            };
            extractedAudio = __audioAttachment;
            sanitizedResult = rest;
          }
          const json = JSON.stringify(sanitizedResult);
          const durationMs = Number((performance.now() - t0).toFixed(2));
          toolTrace.push({
            name: spec.name,
            readOnly: spec.readOnly,
            ok: true,
            durationMs,
            summary: json.length > 160 ? `${json.slice(0, 157)}…` : json,
          });
          emit({
            type: "tool_end",
            label: humanLabel,
            step: activeStep,
            maxIterations,
            progressPct,
            toolName: spec.name,
            readOnly: spec.readOnly,
            ok: true,
            durationMs,
          });
          if (!spec.readOnly) {
            emit({
              type: "session_update",
              label: humanLabel,
              step: activeStep,
              toolName: spec.name,
            });
          }
          return extractedAudio ? { text: json, audioAttachments: [extractedAudio] } : json;
        } catch (err) {
          const msg = (err as Error).message;
          const durationMs = Number((performance.now() - t0).toFixed(2));
          toolTrace.push({
            name: spec.name,
            readOnly: spec.readOnly,
            ok: false,
            durationMs,
            summary: msg,
          });
          emit({
            type: "tool_end",
            label: `${humanLabel} (${msg})`,
            step: activeStep,
            maxIterations,
            progressPct,
            toolName: spec.name,
            readOnly: spec.readOnly,
            ok: false,
            durationMs,
          });
          throw err;
        }
      },
    }));

    emit({
      type: "thinking",
      label: requestedMode === "plan" ? "Reading session & planning…" : "Reading session…",
      step: 1,
      maxIterations,
      progressPct: 6,
    });

    const historyForModel: ChatMessage[] = inlineAudioForAgent
      ? this.history
      : this.history.map((m) => {
          if (!m.audioAttachments) return m;
          const { audioAttachments: _stripped, ...rest } = m;
          return rest;
        });

    const messages: ChatMessage[] = [
      { role: "system", content: this.buildSystemPrompt(trimmedPrompt, requestedMode, config) },
      ...historyForModel,
      { role: "user", content: userMessageContent },
    ];

    const res = await runAgent({
      provider,
      messages,
      tools: agentTools,
      maxIterations,
      requireFirstTool: false,
      signal: input.signal,
      onEvent: (ev) => {
        if (ev.type === "step_start") {
          activeStep = ev.step;
          if (ev.step > 1) {
            const pct = Math.min(92, Math.round(((ev.step - 1) / Math.max(1, ev.maxIterations)) * 88) + 6);
            emit({
              type: "thinking",
              label: requestedMode === "plan" ? `Refining plan (step ${ev.step})…` : `Thinking (step ${ev.step})…`,
              step: ev.step,
              maxIterations: ev.maxIterations,
              progressPct: pct,
            });
          }
        } else if (ev.type === "reasoning") {
          emit({
            type: "reasoning",
            label: ev.text,
            reasoning: ev.text,
            step: ev.step,
            maxIterations,
          });
        }
      },
    });
    void specByName;

    const hitIterationLimit = Boolean(res.hitIterationLimit);
    const outcome: AgentRunOutcome = res.aborted
      ? "aborted"
      : hitIterationLimit
        ? "stopped_step_limit"
        : requestedMode === "plan"
          ? "plan_ready"
          : "completed";

    const turnEndState = await captureLightState(this.opts.host);
    const diff = diffSessionStates(turnStartState, turnEndState);
    const diffSummary = formatSessionDiff(diff);
    this.lastKnownState = turnEndState;

    if (diff.hasChanges) {
      input.onEvent?.({ type: "diff", label: diffSummary });
    }

    const replyText =
      res.summary?.trim() ||
      (res.aborted
        ? "Aborted."
        : diff.hasChanges
          ? `Completed ${toolTrace.length} tool step(s).\n\n${diffSummary}`
          : "Done.");

    this.history.push({ role: "user", content: trimmedPrompt });
    if (inlineAudioForAgent && res.capturedAudio && res.capturedAudio.length > 0) {
      const labels = res.capturedAudio.map((a) => a.label || "Ableton Live audio").join("; ");
      this.history.push({
        role: "user",
        content: `[Carried-over Ableton Live audio from this turn: ${labels}]`,
        audioAttachments: res.capturedAudio,
      });
    }
    this.history.push({ role: "assistant", content: replyText });
    this.pruneOldHistoryAudio(MAX_HISTORY_AUDIO_CLIPS);

    input.onEvent?.({ type: "done", label: replyText });

    return {
      reply: replyText,
      mode: requestedMode,
      outcome,
      hitIterationLimit,
      maxIterations,
      steps: res.steps,
      aborted: res.aborted,
      snapshotId,
      manualEditsDetected,
      diff,
      diffSummary,
      toolTrace,
      usage: res.usage,
    };
  }
}
