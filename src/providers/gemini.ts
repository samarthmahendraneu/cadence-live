import type { CadenceConfig } from "../core/config.js";
import { requestJsonWithRetry } from "./http-client.js";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  LLMProvider,
  ToolCall,
} from "./types.js";

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: { result: string } };
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: GeminiPart[];
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

function sanitizeSchemaForGemini(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeSchemaForGemini);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === "additionalProperties" || k === "strict" || k === "$schema") continue;
    out[k] = sanitizeSchemaForGemini(v);
  }
  return out;
}

function toGeminiContents(messages: ChatMessage[]): {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: Array<{ role: "user" | "model"; parts: GeminiPart[] }>;
} {
  const sysParts: string[] = [];
  const contents: Array<{ role: "user" | "model"; parts: GeminiPart[] }> = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content) sysParts.push(msg.content);
      continue;
    }

    if (msg.role === "assistant") {
      const parts: GeminiPart[] = [];
      if (msg.content) parts.push({ text: msg.content });
      for (const tc of msg.tool_calls ?? []) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.function.arguments) as Record<string, unknown>;
        } catch {
          args = {};
        }
        parts.push({ functionCall: { name: tc.function.name, args } });
      }
      contents.push({ role: "model", parts: parts.length > 0 ? parts : [{ text: "" }] });
      continue;
    }

    if (msg.role === "tool") {
      const part: GeminiPart = {
        functionResponse: {
          name: msg.name ?? "tool",
          response: { result: msg.content ?? "" },
        },
      };
      const prev = contents[contents.length - 1];
      if (prev && prev.role === "user" && prev.parts.some((p) => p.functionResponse)) {
        prev.parts.push(part);
      } else {
        contents.push({ role: "user", parts: [part] });
      }
      continue;
    }

    const userParts: GeminiPart[] = [{ text: msg.content ?? "" }];
    for (const att of msg.audioAttachments ?? []) {
      userParts.push({
        inlineData: {
          mimeType: att.format === "mp3" ? "audio/mpeg" : "audio/wav",
          data: att.dataBase64,
        },
      });
    }
    contents.push({ role: "user", parts: userParts });
  }

  return {
    ...(sysParts.length > 0 ? { systemInstruction: { parts: [{ text: sysParts.join("\n\n") }] } } : {}),
    contents,
  };
}

export class GeminiProvider implements LLMProvider {
  readonly id = "gemini";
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
        'Gemini API key is not configured. Open Cadence Settings or set GEMINI_API_KEY.',
      );
    }

    const { systemInstruction, contents } = toGeminiContents(req.messages);
    const body: Record<string, unknown> = { contents };
    if (systemInstruction) body.systemInstruction = systemInstruction;

    if (req.tools && req.tools.length > 0 && req.tool_choice !== "none") {
      body.tools = [
        {
          functionDeclarations: req.tools.map((t) => ({
            name: t.function.name,
            description: t.function.description,
            parameters: sanitizeSchemaForGemini(t.function.parameters),
          })),
        },
      ];
      body.toolConfig = {
        functionCallingConfig: {
          mode: req.tool_choice === "required" ? "ANY" : "AUTO",
        },
      };
    }

    const url = `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`;
    const { data } = await requestJsonWithRetry<GeminiResponse>({
      url,
      method: "POST",
      headers: {
        "x-goog-api-key": this.apiKey,
      },
      body,
      timeoutMs: this.timeoutMs,
      maxRetries: this.maxRetries,
      signal: req.signal,
      secretsToRedact: [this.apiKey],
    });

    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const textParts: string[] = [];
    const toolCalls: ToolCall[] = [];

    for (const part of parts) {
      if (part.text) textParts.push(part.text);
      if (part.functionCall) {
        toolCalls.push({
          id: `gem_call_${toolCalls.length + 1}`,
          type: "function",
          function: {
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          },
        });
      }
    }

    return {
      model: this.model,
      message: {
        content: textParts.length > 0 ? textParts.join("\n") : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      usage: data.usageMetadata
        ? {
            inputTokens: data.usageMetadata.promptTokenCount ?? 0,
            outputTokens: data.usageMetadata.candidatesTokenCount ?? 0,
            totalTokens: data.usageMetadata.totalTokenCount ?? 0,
          }
        : undefined,
    };
  }
}
