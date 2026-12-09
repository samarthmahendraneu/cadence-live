import type { CadenceConfig } from "../core/config.js";
import { AnthropicProvider } from "./anthropic.js";
import { GeminiProvider } from "./gemini.js";
import { OpenAICompatProvider } from "./openai-compat.js";
import type { LLMProvider } from "./types.js";

export * from "./types.js";
export * from "./agent.js";

export function createProvider(config: CadenceConfig): LLMProvider {
  switch (config.provider) {
    case "anthropic":
      return new AnthropicProvider(config);
    case "gemini":
      return new GeminiProvider(config);
    case "openai":
    case "openrouter":
    case "ollama":
    case "custom":
      return new OpenAICompatProvider(config);
  }
}

export async function testProviderConnection(
  config: CadenceConfig,
  signal?: AbortSignal,
): Promise<{ ok: boolean; model: string; latencyMs: number; message: string }> {
  const provider = createProvider(config);
  const start = Date.now();
  const res = await provider.complete({
    messages: [{ role: "user", content: 'Reply with strictly "OK".' }],
    signal,
  });
  const latencyMs = Date.now() - start;
  return {
    ok: true,
    model: res.model ?? config.model,
    latencyMs,
    message: (res.message.content ?? "OK").trim().slice(0, 120),
  };
}
