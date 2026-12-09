import type { CadenceConfig } from "../core/config.js";
import { requestJsonWithRetry } from "./http-client.js";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  LLMProvider,
  ToolCall,
} from "./types.js";

interface AnthropicBlock {
  type: "text" | "tool_use" | "tool_result";
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string;
}

interface AnthropicResponse {
  model?: string;
  content?: AnthropicBlock[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

function toAnthropicMessages(messages: ChatMessage[]): {
  system: string | undefined;
  converted: Array<{ role: "user" | "assistant"; content: string | AnthropicBlock[] }>;
} {
  const systemParts: string[] = [];
  const converted: Array<{ role: "user" | "assistant"; content: string | AnthropicBlock[] }> = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content) systemParts.push(msg.content);
      continue;
    }

    if (msg.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      if (msg.content) blocks.push({ type: "text", text: msg.content });
      for (const tc of msg.tool_calls ?? []) {
        let parsedInput: Record<string, unknown> = {};
        try {
          parsedInput = JSON.parse(tc.function.arguments) as Record<string, unknown>;
        } catch {
          parsedInput = {};
        }
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.function.name,
          input: parsedInput,
        });
      }
      converted.push({ role: "assistant", content: blocks.length > 0 ? blocks : "" });
      continue;
    }

    if (msg.role === "tool") {
      const block: AnthropicBlock = {
        type: "tool_result",
        tool_use_id: msg.tool_call_id ?? "",
        content: msg.content ?? "",
      };
      const prev = converted[converted.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        prev.content.push(block);
      } else {
        converted.push({ role: "user", content: [block] });
      }
      continue;
    }

    converted.push({ role: "user", content: msg.content ?? "" });
  }

  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    converted,
  };
}

export class AnthropicProvider implements LLMProvider {
  readonly id = "anthropic";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(config: CadenceConfig) {
    this.model = config.model;
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs;
    this.maxRetries = config.maxRetries;
  }

  async complete(req: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    if (!this.apiKey) {
      throw new Error(
        'Anthropic API key is not configured. Open Cadence Settings or set ANTHROPIC_API_KEY.',
      );
    }

    const { system, converted } = toAnthropicMessages(req.messages);
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: 4096,
      messages: converted,
    };
    if (system) body.system = system;

    if (req.tools && req.tools.length > 0 && req.tool_choice !== "none") {
      body.tools = req.tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
      }));
      body.tool_choice =
        req.tool_choice === "required" ? { type: "any" } : { type: "auto" };
    }

    const { data } = await requestJsonWithRetry<AnthropicResponse>({
      url: `${this.baseUrl}/messages`,
      method: "POST",
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body,
      timeoutMs: this.timeoutMs,
      maxRetries: this.maxRetries,
      signal: req.signal,
      secretsToRedact: [this.apiKey],
    });

    const textParts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const block of data.content ?? []) {
      if (block.type === "text" && block.text) textParts.push(block.text);
      if (block.type === "tool_use" && block.name) {
        toolCalls.push({
          id: block.id ?? `tool_${toolCalls.length + 1}`,
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      }
    }

    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? 0;

    return {
      model: data.model ?? this.model,
      message: {
        content: textParts.length > 0 ? textParts.join("\n") : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      },
    };
  }
}
