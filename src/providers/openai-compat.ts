import type { CadenceConfig } from "../core/config.js";
import { requestJsonWithRetry } from "./http-client.js";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  LLMProvider,
  ToolCall,
} from "./types.js";

interface OpenAiRawResponse {
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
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
        input.push({ role: "user", content: msg.content ?? "" });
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
    const toolCalls: ToolCall[] = [];

    for (const item of data.output ?? []) {
      if (item.type === "message") {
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
    if (!content && toolCalls.length === 0) {
      throw new Error(`Provider "${this.id}" returned empty /responses output`);
    }

    return {
      model: data.model ?? this.model,
      message: {
        content,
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
    // Reasoning Sol models reject function tools with reasoning_effort on /v1/chat/completions
    // (including reasoning_effort='none') and require OpenAI's /v1/responses API.
    if (hasTools && /(^|\/)gpt-6\.\d+-sol\b/i.test(this.model)) {
      return this.completeViaResponses(req, headers);
    }

    const body: Record<string, unknown> = {
      model: this.model,
      messages: req.messages,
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

    return {
      model: data.model ?? this.model,
      message: {
        content: choice.content ?? null,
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
