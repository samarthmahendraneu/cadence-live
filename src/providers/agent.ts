import type {
  AudioAttachment,
  ChatMessage,
  LLMProvider,
  TokenUsage,
  ToolDef,
} from "./types.js";

export type AgentToolOutput =
  | string
  | {
      text: string;
      audioAttachments?: AudioAttachment[];
    };

export interface AgentTool {
  def: ToolDef;
  handler: (args: Record<string, unknown>) => Promise<AgentToolOutput>;
}

export type AgentStepEvent =
  | { type: "step_start"; step: number; maxIterations: number }
  | { type: "reasoning"; step: number; text: string }
  | { type: "guidance"; step: number; text: string }
  | { type: "usage"; step: number; usage: TokenUsage }
  | { type: "tool_start"; step: number; toolName: string; args: Record<string, unknown> }
  | { type: "tool_end"; step: number; toolName: string; ok: boolean; durationMs: number; summary: string };

export interface AgentRunResult {
  summary: string | null;
  steps: number;
  usage: TokenUsage;
  aborted: boolean;
  hitIterationLimit?: boolean;
  maxIterations?: number;
  capturedAudio?: AudioAttachment[];
}

export function safeParseToolArguments(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Tool arguments must be a JSON object" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: `Invalid JSON arguments: ${(err as Error).message}` };
  }
}

function addUsage(acc: TokenUsage, next?: TokenUsage): void {
  if (!next) return;
  acc.inputTokens += next.inputTokens;
  acc.outputTokens += next.outputTokens;
  acc.totalTokens += next.totalTokens;
}

const COMPACT_TOOL_KEYS = [
  "ok",
  "error",
  "handleId",
  "trackId",
  "trackName",
  "clipId",
  "name",
  "loadedName",
  "deleted",
  "total",
  "succeeded",
  "failed",
  "count",
  "tempo",
  "score",
] as const;

function compactToolOutput(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  const suffix = "…[pruned]";
  const budget = Math.max(32, maxChars - suffix.length);
  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const summary: Record<string, unknown> = {};
      for (const key of COMPACT_TOOL_KEYS) {
        if (obj[key] !== undefined) {
          summary[key] = obj[key];
        }
      }
      if (Object.keys(summary).length > 0) {
        summary._pruned = true;
        const json = JSON.stringify(summary);
        if (json.length <= maxChars) return json;
        return `${json.slice(0, budget)}${suffix}`;
      }
    }
  } catch {
    // Non-JSON tool output — fall through to clean truncation
  }
  return `${content.slice(0, budget)}${suffix}`;
}

export function pruneAgentMessages(
  messages: ChatMessage[],
  opts?: {
    keepRecentToolSteps?: number;
    maxLiveAudioClips?: number;
    maxOldToolChars?: number;
  },
): ChatMessage[] {
  const keepRecentToolSteps = Math.max(0, opts?.keepRecentToolSteps ?? 4);
  const maxLiveAudioClips = Math.max(0, opts?.maxLiveAudioClips ?? 2);
  const maxOldToolChars = Math.max(64, opts?.maxOldToolChars ?? 280);

  // Identify assistant messages with tool_calls so we know which tool results are older than keepRecentToolSteps
  const assistantToolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0) {
      assistantToolIndices.push(i);
    }
  }
  const cutoffAssistantIdx =
    assistantToolIndices.length > keepRecentToolSteps
      ? assistantToolIndices[assistantToolIndices.length - keepRecentToolSteps]!
      : -1;

  // Determine which messages keep their audioAttachments (most recent maxLiveAudioClips)
  const audioMsgIndicesToKeep = new Set<number>();
  let remainingAudio = maxLiveAudioClips;
  for (let i = messages.length - 1; i >= 0 && remainingAudio > 0; i--) {
    const msg = messages[i]!;
    if (msg.audioAttachments && msg.audioAttachments.length > 0) {
      audioMsgIndicesToKeep.add(i);
      remainingAudio -= 1;
    }
  }

  return messages.map((msg, idx) => {
    // 1. Strip audioAttachments from older audio messages while preserving text summary
    if (msg.audioAttachments && msg.audioAttachments.length > 0 && !audioMsgIndicesToKeep.has(idx)) {
      const { audioAttachments: _stripped, ...rest } = msg;
      const baseText = typeof rest.content === "string" ? rest.content : "";
      const note = "[Earlier audio clip pruned to save tokens]";
      return {
        ...rest,
        content: baseText.includes(note) ? baseText : (baseText ? `${baseText}\n${note}` : note),
      };
    }

    // 2. Compact large tool results from steps strictly older than the last keepRecentToolSteps
    if (
      cutoffAssistantIdx > 0 &&
      idx < cutoffAssistantIdx &&
      msg.role === "tool" &&
      typeof msg.content === "string" &&
      msg.content.length > maxOldToolChars
    ) {
      return {
        ...msg,
        content: compactToolOutput(msg.content, maxOldToolChars),
      };
    }

    return msg;
  });
}

export async function runAgent(opts: {
  provider: LLMProvider;
  messages: ChatMessage[];
  tools: AgentTool[];
  maxIterations?: number;
  keepRecentToolSteps?: number;
  maxLiveAudioClips?: number;
  drainGuidance?: () => string[];
  requireFirstTool?: boolean;
  onProgress?: (label: string) => void;
  onEvent?: (ev: AgentStepEvent) => void;
  signal?: AbortSignal;
}): Promise<AgentRunResult> {
  const messages: ChatMessage[] = [...opts.messages];
  const defs = opts.tools.map((t) => t.def);
  const maxIterations = opts.maxIterations ?? 10;
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const capturedAudio: AudioAttachment[] = [];

  const flushGuidance = (step: number): boolean => {
    const notes = opts.drainGuidance?.() ?? [];
    if (notes.length === 0) return false;
    const combined = notes.join("\n").trim();
    if (!combined) return false;
    messages.push({
      role: "user",
      content: `[LIVE PRODUCER STEERING GUIDE — apply this immediately on your next step without restarting from scratch]:\n${combined}`,
    });
    opts.onEvent?.({ type: "guidance", step, text: combined });
    return true;
  };

  for (let iter = 0; iter < maxIterations; iter++) {
    if (opts.signal?.aborted) {
      return {
        summary: null,
        steps: iter,
        usage,
        aborted: true,
        hitIterationLimit: false,
        maxIterations,
        ...(capturedAudio.length > 0 ? { capturedAudio: capturedAudio.slice(-2) } : {}),
      };
    }

    const stepNum = iter + 1;
    opts.onEvent?.({ type: "step_start", step: stepNum, maxIterations });
    flushGuidance(stepNum);

    const tool_choice = iter === 0 && (opts.requireFirstTool ?? true) ? "required" : "auto";
    const prunedMessages = pruneAgentMessages(messages, {
      keepRecentToolSteps: opts.keepRecentToolSteps,
      maxLiveAudioClips: opts.maxLiveAudioClips,
    });
    let response;
    try {
      response = await opts.provider.complete({
        messages: prunedMessages,
        tools: defs,
        tool_choice,
        signal: opts.signal,
      });
    } catch (err) {
      if (opts.signal?.aborted || (err instanceof Error && err.message === "Request aborted")) {
        return {
          summary: null,
          steps: iter,
          usage,
          aborted: true,
          hitIterationLimit: false,
          maxIterations,
          ...(capturedAudio.length > 0 ? { capturedAudio: capturedAudio.slice(-2) } : {}),
        };
      }
      throw err;
    }
    addUsage(usage, response.usage);
    if (usage.totalTokens > 0) {
      opts.onEvent?.({ type: "usage", step: stepNum, usage: { ...usage } });
    }

    const calls = response.message.tool_calls ?? [];
    const reasoningSnippet =
      response.message.reasoning?.trim() ||
      (calls.length > 0 && response.message.content ? response.message.content.trim() : "");
    if (reasoningSnippet) {
      opts.onEvent?.({ type: "reasoning", step: stepNum, text: reasoningSnippet.slice(0, 600) });
    }

    if (calls.length === 0) {
      if (iter + 1 < maxIterations && flushGuidance(stepNum)) {
        if (response.message.content) {
          messages.push({ role: "assistant", content: response.message.content });
        }
        continue;
      }
      return {
        summary: response.message.content ?? null,
        steps: iter,
        usage,
        aborted: false,
        hitIterationLimit: false,
        maxIterations,
        ...(capturedAudio.length > 0 ? { capturedAudio: capturedAudio.slice(-2) } : {}),
      };
    }

    messages.push({
      role: "assistant",
      content: response.message.content ?? null,
      tool_calls: calls,
    });

    const pendingAudio: AudioAttachment[] = [];

    for (const call of calls) {
      if (opts.signal?.aborted) {
        return { summary: null, steps: iter + 1, usage, aborted: true, hitIterationLimit: false, maxIterations };
      }

      const tool = opts.tools.find((t) => t.def.function.name === call.function.name);
      const t0 = performance.now();
      let content: string;
      let ok = false;
      if (!tool) {
        content = `Unknown tool "${call.function.name}". Available: ${defs.map((d) => d.function.name).join(", ")}`;
      } else {
        const parsed = safeParseToolArguments(call.function.arguments);
        if (!parsed.ok) {
          content = `Tool argument error for "${call.function.name}": ${parsed.error}. Retry with valid JSON.`;
        } else {
          opts.onEvent?.({ type: "tool_start", step: stepNum, toolName: call.function.name, args: parsed.value });
          try {
            opts.onProgress?.(`Running ${call.function.name}…`);
            const rawOut = await tool.handler(parsed.value);
            if (typeof rawOut === "string") {
              content = rawOut;
            } else {
              content = rawOut.text;
              if (rawOut.audioAttachments && rawOut.audioAttachments.length > 0) {
                pendingAudio.push(...rawOut.audioAttachments);
              }
            }
            ok = true;
          } catch (err) {
            content = `Tool "${call.function.name}" failed: ${(err as Error).message}`;
          }
        }
      }

      const durationMs = Number((performance.now() - t0).toFixed(2));
      opts.onEvent?.({
        type: "tool_end",
        step: stepNum,
        toolName: call.function.name,
        ok,
        durationMs,
        summary: content.length > 160 ? `${content.slice(0, 157)}…` : content,
      });

      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.function.name,
        content,
      });
    }

    if (pendingAudio.length > 0) {
      capturedAudio.push(...pendingAudio);
      const labels = pendingAudio.map((audio, index) => `${index + 1}. ${audio.label || "Audio"}`);
      messages.push({
        role: "user",
        content: [
          "Listen to these clips in order and use the preceding tool results to identify the source and any labeled candidate ranges.",
          ...labels,
          "For auditions, compare the audible candidates for the requested role. For session or reference captures, use the stated listening question. Follow the original request when deciding whether to edit the session.",
        ].join("\n"),
        audioAttachments: pendingAudio,
      });
    }
  }

  return {
    summary: `Stopped after reaching max agent iterations (${maxIterations}).`,
    steps: maxIterations,
    usage,
    aborted: false,
    hitIterationLimit: true,
    maxIterations,
    ...(capturedAudio.length > 0 ? { capturedAudio: capturedAudio.slice(-2) } : {}),
  };
}

/**
 * Execute a single-goal generation turn where the model may call helper tools
 * (like fetch_url) before calling a terminal tool (which completes the task).
 */
export async function runTerminalGeneration(opts: {
  provider: LLMProvider;
  messages: ChatMessage[];
  terminalTools: ToolDef[];
  helperTools?: AgentTool[];
  maxHelperRounds?: number;
  onProgress?: (label: string) => void;
  signal?: AbortSignal;
}): Promise<{
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  usage: TokenUsage;
  aborted: boolean;
}> {
  const terminalNames = new Set(opts.terminalTools.map((t) => t.function.name));
  const helperTools = opts.helperTools ?? [];
  const allDefs = [...opts.terminalTools, ...helperTools.map((h) => h.def)];
  const messages: ChatMessage[] = [...opts.messages];
  const maxRounds = opts.maxHelperRounds ?? 6;
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  let helperRoundsUsed = 0;

  for (let iter = 0; iter < maxRounds + 2; iter++) {
    if (opts.signal?.aborted) {
      return { calls: [], usage, aborted: true };
    }

    const useHelpers = helperTools.length > 0 && helperRoundsUsed < maxRounds;
    const tools = useHelpers ? allDefs : opts.terminalTools;
    const tool_choice = useHelpers ? "auto" : "required";

    let response;
    try {
      response = await opts.provider.complete({
        messages,
        tools,
        tool_choice,
        signal: opts.signal,
      });
    } catch (err) {
      if (opts.signal?.aborted || (err instanceof Error && err.message === "Request aborted")) {
        return { calls: [], usage, aborted: true };
      }
      throw err;
    }
    addUsage(usage, response.usage);

    const calls = response.message.tool_calls ?? [];
    const terminalCalls = calls.filter((c) => terminalNames.has(c.function.name));

    if (terminalCalls.length > 0) {
      const parsedCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const errors: Array<{ id: string; name: string; error: string }> = [];

      for (const tc of terminalCalls) {
        const parsed = safeParseToolArguments(tc.function.arguments);
        if (parsed.ok) {
          parsedCalls.push({ name: tc.function.name, args: parsed.value });
        } else {
          errors.push({ id: tc.id, name: tc.function.name, error: parsed.error });
        }
      }

      if (errors.length === 0) {
        return { calls: parsedCalls, usage, aborted: false };
      }

      // Feed JSON parse error back to model so it can self-correct once
      messages.push({ role: "assistant", content: response.message.content ?? null, tool_calls: calls });
      for (const tc of calls) {
        const err = errors.find((e) => e.id === tc.id);
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          name: tc.function.name,
          content: err ? `Error: ${err.error}. Please return valid JSON.` : "Ignored until errors fixed.",
        });
      }
      continue;
    }

    const helperCalls = calls.filter((c) => helperTools.some((h) => h.def.function.name === c.function.name));
    if (helperCalls.length > 0 && helperRoundsUsed < maxRounds) {
      helperRoundsUsed++;
      messages.push({ role: "assistant", content: response.message.content ?? null, tool_calls: calls });

      for (const call of helperCalls) {
        const helper = helperTools.find((h) => h.def.function.name === call.function.name)!;
        const parsed = safeParseToolArguments(call.function.arguments);
        let result: string;
        if (!parsed.ok) {
          result = parsed.error;
        } else {
          try {
            opts.onProgress?.(`Running ${call.function.name}…`);
            const helperOut = await helper.handler(parsed.value);
            result = typeof helperOut === "string" ? helperOut : helperOut.text;
          } catch (err) {
            result = `Failed: ${(err as Error).message}`;
          }
        }
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.function.name,
          content: result,
        });
      }
      continue;
    }

    if (response.message.content) {
      messages.push({ role: "assistant", content: response.message.content });
    }
    helperRoundsUsed = maxRounds; // Next turn forces required terminal tool
  }

  throw new Error("Model did not invoke a required output tool within allowed rounds.");
}
