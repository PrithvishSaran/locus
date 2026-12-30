import type { Effort } from "../../shared/protocol";

export interface LlmToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type LlmMessage =
  | { role: "system"; content: string }
  /** images: ids in the image store; the provider sends them as image parts when the model can see. */
  | { role: "user"; content: string; images?: string[] }
  | { role: "assistant"; content: string; reasoning_content?: string; tool_calls?: LlmToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatCall {
  messages: LlmMessage[];
  tools?: ToolSpec[];
  /** Recognize calls to tools that are not listed in `tools`. */
  unlisted?: boolean;
  effort: Effort;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface CallUsage {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  decodeTps?: number;
  prefillTps?: number;
}

export type StreamChunk =
  | { kind: "reasoning"; text: string }
  | { kind: "text"; text: string }
  | { kind: "tool_start"; index: number; id: string; name: string }
  | { kind: "tool_args"; index: number; text: string }
  | { kind: "progress"; processed: number; total: number; cache: number }
  | { kind: "done"; finish: string; usage: CallUsage | null };

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: "offline" | "http" | "stream" | "aborted",
  ) {
    super(message);
  }
}
