import type { CadenceConfig } from "../core/config.js";
import { requestJsonWithRetry } from "./http-client.js";
import type {
  AudioAttachment,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  LLMProvider,
  ToolCall,
} from "./types.js";

export function supportsNativeAudioModel(_provider: string, model: string): boolean {
  const m = model.trim().toLowerCase();
  return (
    /(^|\/)gpt-6\.3/.test(m) ||
    /gpt-audio|audio-preview/.test(m) ||
    /gemini-(2\.[05]|3)/.test(m)
  );
}

function serializeChatCompletionMessage(msg: ChatMessage): Record<string, unknown> {
  if (msg.role === "user" && msg.audioAttachments && msg.audioAttachments.length > 0) {
    const parts: Array<Record<string, unknown>> = [];
    if (msg.content) {
      parts.push({ type: "text", text: msg.content });
    }
    for (const att of msg.audioAttachments) {
      parts.push({
        type: "input_audio",
        input_audio: { data: att.dataBase64, format: att.format },
      });
    }
    return { role: "user", content: parts };
  }
  const out: Record<string, unknown> = {
    role: msg.role,
    content: msg.content,
  };
  if (msg.tool_calls) out.tool_calls = msg.tool_calls;
  if (msg.tool_call_id) out.tool_call_id = msg.tool_call_id;
  if (msg.name) out.name = msg.name;
  return out;
}

function serializeResponsesUserContent(
  text: string | null,
  audioAttachments?: AudioAttachment[],
): string | Array<Record<string, unknown>> {
  if (!audioAttachments || audioAttachments.length === 0) {
    return text ?? "";
  }
  const parts: Array<Record<string, unknown>> = [];
  if (text) {
    parts.push({ type: "input_text", text });
  }
  for (const att of audioAttachments) {
    const mime = att.format === "mp3" ? "audio/mpeg" : "audio/wav";
    parts.push({
      type: "input_audio",
      audio_url: `data:${mime};base64,${att.dataBase64}`,
    });
  }
  return parts;
}

interface OpenAiRawResponse {
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: ToolCall[];
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

interface OpenAiResponsesRaw {
  model?: string;
  output_text?: string;
  output?: Array<{
    type?: string;
    id?: string;
    call_id?: string;
    name?: string;
    arguments?: string;
    content?: Array<{ type?: string; text?: string }>;
    summary?: Array<{ type?: string; text?: string }>;
  }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
}

export class OpenAICompatProvider implements LLMProvider {
  readonly id: string;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly requireKey: boolean;

  constructor(config: CadenceConfig) {
    this.id = config.provider;
    this.model = config.model;
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs;
    this.maxRetries = config.maxRetries;
    this.requireKey = config.provider !== "ollama" && config.provider !== "custom";
  }

  private async completeViaResponses(
    req: ChatCompletionRequest,
    headers: Record<string, string>,
  ): Promise<ChatCompletionResponse> {
    const systemParts: string[] = [];
    const input: Array<Record<string, unknown>> = [];

    for (const msg of req.messages) {
      if (msg.role === "system") {
        if (msg.content) systemParts.push(msg.content);
        continue;
      }
      if (msg.role === "user") {
        input.push({
          role: "user",
          content: serializeResponsesUserContent(msg.content, msg.audioAttachments),
        });
        continue;
      }
      if (msg.role === "assistant") {
        if (msg.content) {
          input.push({ role: "assistant", content: msg.content });
        }
        for (const tc of msg.tool_calls ?? []) {
          input.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments || "{}",
          });
        }
        continue;
      }
      if (msg.role === "tool") {
        input.push({
          type: "function_call_output",
          call_id: msg.tool_call_id ?? "",
          output: msg.content ?? "",
        });
      }
    }

    const body: Record<string, unknown> = {
      model: this.model,
      input,
    };
    if (systemParts.length > 0) {
      body.instructions = systemParts.join("\n\n");
    }
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
        ...(t.function.strict !== undefined ? { strict: t.function.strict } : {}),
      }));
      if (req.tool_choice) {
        body.tool_choice = req.tool_choice;
      }
    }

    const { data } = await requestJsonWithRetry<OpenAiResponsesRaw>({
      url: `${this.baseUrl}/responses`,
      method: "POST",
      headers,
      body,
      timeoutMs: this.timeoutMs,
      maxRetries: this.maxRetries,
      signal: req.signal,
      secretsToRedact: this.apiKey ? [this.apiKey] : [],
    });

    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const toolCalls: ToolCall[] = [];

    for (const item of data.output ?? []) {
      if (item.type === "reasoning") {
        for (const s of item.summary ?? []) {
          if (typeof s.text === "string" && s.text.trim()) {
            reasoningParts.push(s.text.trim());
          }
        }
      } else if (item.type === "message") {
        for (const c of item.content ?? []) {
          if (typeof c.text === "string" && c.text) {
            textParts.push(c.text);
          }
        }
      } else if (item.type === "function_call") {
        toolCalls.push({
          id: item.call_id ?? item.id ?? `call_${toolCalls.length + 1}`,
          type: "function",
          function: {
            name: item.name ?? "",
            arguments: item.arguments ?? "{}",
          },
        });
      }
    }

    const joined = textParts.join("\n").trim();
    const content = joined || data.output_text || null;
    if (toolCalls.length > 0 && joined) {
      reasoningParts.push(joined);
    }
    const reasoning = reasoningParts.join("\n").trim() || undefined;
    if (!content && toolCalls.length === 0) {
      throw new Error(`Provider "${this.id}" returned empty /responses output`);
    }

    return {
      model: data.model ?? this.model,
      message: {
        content,
        ...(reasoning ? { reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      usage: data.usage
        ? {
            inputTokens: data.usage.input_tokens ?? 0,
            outputTokens: data.usage.output_tokens ?? 0,
            totalTokens: data.usage.total_tokens ?? 0,
          }
        : undefined,
    };
  }

  async complete(req: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    if (this.requireKey && !this.apiKey) {
      throw new Error(
        `API key is not configured for provider "${this.id}". Open Cadence Settings in Live or set the environment variable.`,
      );
    }

    const headers: Record<string, string> = {};
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    if (this.id === "openrouter") {
      headers["HTTP-Referer"] = "https://github.com/samarthmahendraneu/AI-Copilot-Extension-Ableton";
      headers["X-Title"] = "Cadence for Ableton Live";
    }

    const hasTools = Boolean(req.tools && req.tools.length > 0);
    const hasAudio = req.messages.some((m) => Boolean(m.audioAttachments && m.audioAttachments.length > 0));
    // Reasoning Sol & multimodal Astra models (gpt-6.x) route through OpenAI's /v1/responses API
    // when function tools or native input_audio parts are attached.
    if (
      (hasTools && /(^|\/)gpt-6\.\d+-(sol|astra)\b/i.test(this.model)) ||
      (hasAudio && /(^|\/)gpt-6\.\d+/i.test(this.model))
    ) {
      return this.completeViaResponses(req, headers);
    }

    const body: Record<string, unknown> = {
      model: this.model,
      messages: req.messages.map(serializeChatCompletionMessage),
    };
    if (hasTools) {
      body.tools = req.tools;
      if (req.tool_choice) {
        body.tool_choice = req.tool_choice;
      }
    }

    let data: OpenAiRawResponse;
    try {
      ({ data } = await requestJsonWithRetry<OpenAiRawResponse>({
        url: `${this.baseUrl}/chat/completions`,
        method: "POST",
        headers,
        body,
        timeoutMs: this.timeoutMs,
        maxRetries: this.maxRetries,
        signal: req.signal,
        secretsToRedact: this.apiKey ? [this.apiKey] : [],
      }));
    } catch (err) {
      const msg = (err as Error).message;
      if (hasTools && /\/v1\/responses|reasoning_effort/i.test(msg)) {
        return this.completeViaResponses(req, headers);
      }
      throw err;
    }

    const choice = data.choices?.[0]?.message;
    if (!choice) {
      throw new Error(`Provider "${this.id}" returned no completion choices`);
    }

    const reasoningText =
      typeof choice.reasoning_content === "string" && choice.reasoning_content.trim()
        ? choice.reasoning_content.trim()
        : undefined;

    return {
      model: data.model ?? this.model,
      message: {
        content: choice.content ?? null,
        ...(reasoningText ? { reasoning: reasoningText } : {}),
        tool_calls: choice.tool_calls,
      },
      usage: data.usage
        ? {
            inputTokens: data.usage.prompt_tokens ?? 0,
            outputTokens: data.usage.completion_tokens ?? 0,
            totalTokens: data.usage.total_tokens ?? 0,
          }
        : undefined,
    };
  }
}
