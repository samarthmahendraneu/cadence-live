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

    const body: Record<string, unknown> = {
      model: this.model,
      messages: req.messages,
    };
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools;
      if (req.tool_choice) {
        body.tool_choice = req.tool_choice;
      }
    }

    const { data } = await requestJsonWithRetry<OpenAiRawResponse>({
      url: `${this.baseUrl}/chat/completions`,
      method: "POST",
      headers,
      body,
      timeoutMs: this.timeoutMs,
      maxRetries: this.maxRetries,
      signal: req.signal,
      secretsToRedact: this.apiKey ? [this.apiKey] : [],
    });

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
