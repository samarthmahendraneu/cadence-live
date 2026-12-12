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
  type: "thinking" | "tool_start" | "tool_end" | "diff" | "done";
  label: string;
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
        : "MODE = EXECUTE: When asked for a specific artist, iconic track, or specialized subgenre, FIRST call `research_music_style` before creating tracks or writing MIDI (and optionally persist distilled breakdowns via `save_style_skill`). Edit existing tracks/clips/devices in-place (`edit_midi_clip`, `delete_device`, `clear_track_clips`) or clean up replaced tracks (`delete_track`, `delete_cue_point`) rather than piling up muted clutter. NEVER build drums with raw Operator oscillators—load real sampled Drum Kits (`list_drum_kits` -> `load_drum_kit`) or real WAV samples. For melodic keys, bass, pads, and leads use native `Electric`, `Drift`, `Wavetable`, `Analog` (or multi-sampled Browser presets / VST3s via `load_plugin_or_preset`), NEVER single-note vocal/flute one-shots stretched across octaves in `Simpler`. Verify `set_tempo` (`verified: true`), optionally add fitting FX audio transitions via `create_audio_clip`, use `osc_write_automation` when `CadenceOSC` is active, critique melodic/bass clips, and summarize concisely." +
          (supportsNativeAudioModel(config.provider, config.model)
            ? "\nMULTIMODAL AUDIO LISTEN->REFINE LOOP: Your model supports native audio listening. After building or modifying a mix, when audio capture is available (`CadenceAudioTap` or Audio tracks / WAV files), call `listen_to_audio` to hear the actual playback + DSP telemetry; if you hear flaws (buried drums, mud, off-key chop, harsh resonance, weak sidechain, dead silence), fix them in-place before finishing."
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
    };

    const specs = listMcpTools(toolScope, config.localCompact);
    const toolTrace: AgentToolTraceEntry[] = [];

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
        input.onEvent?.({ type: "tool_start", label: spec.name });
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
          input.onEvent?.({ type: "tool_end", label: `${spec.name} (${durationMs}ms)` });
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
          input.onEvent?.({ type: "tool_end", label: `${spec.name} FAILED: ${msg}` });
          throw err;
        }
      },
    }));

    input.onEvent?.({
      type: "thinking",
      label: requestedMode === "plan" ? "Planning session changes…" : "Working inside Live session…",
    });

    const messages: ChatMessage[] = [
      { role: "system", content: this.buildSystemPrompt(trimmedPrompt, requestedMode, config) },
      ...this.history,
      { role: "user", content: userMessageContent },
    ];

    const maxIterations = input.maxIterations ?? (requestedMode === "plan" ? 5 : 20);
    const res = await runAgent({
      provider,
      messages,
      tools: agentTools,
      maxIterations,
      requireFirstTool: false,
      signal: input.signal,
      onProgress: (label) => input.onEvent?.({ type: "thinking", label }),
    });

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

    this.history.push(
      { role: "user", content: trimmedPrompt },
      { role: "assistant", content: replyText },
    );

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
