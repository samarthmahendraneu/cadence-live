export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface AudioAttachment {
  dataBase64: string;
  format: "wav" | "mp3";
  label?: string;
  durationSec?: number;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface ChatMessage {
  role: ChatRole;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  audioAttachments?: AudioAttachment[];
}

export interface ToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    strict?: boolean;
    parameters: Record<string, unknown>;
  };
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ChatCompletionRequest {
  messages: ChatMessage[];
  tools?: ToolDef[];
  tool_choice?: "auto" | "required" | "none";
  signal?: AbortSignal;
}

export interface ChatCompletionResponse {
  message: {
    content: string | null;
    reasoning?: string;
    tool_calls?: ToolCall[];
  };
  usage?: TokenUsage;
  model?: string;
}

export interface LLMProvider {
  readonly id: string;
  readonly model: string;
  complete(req: ChatCompletionRequest): Promise<ChatCompletionResponse>;
}
