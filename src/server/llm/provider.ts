import { config, type Dialect } from "../config";
import type { Effort, ModelStatus } from "../../shared/protocol";
import { CallSplitter } from "./undeclared";
import { ProviderError, type CallUsage, type ChatCall, type LlmMessage, type StreamChunk } from "./types";

/**
 * Request shaping per server dialect. Qwen4 on Strata: the effort goes through chat_template_kwargs (the template
 * renders it as the very first system line), sampling follows the Qwen4 model card, and return_progress asks for
 * llama.cpp-style prefill progress chunks.
 */
export function dialectBody(dialect: Dialect, effort: Effort): Record<string, unknown> {
  if (dialect === "qwen4-strata") {
    const thinking = effort !== "off";
    return {
      chat_template_kwargs: thinking ? { reasoning_effort: effort } : { enable_thinking: false },
      ...(thinking
        ? { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0, repetition_penalty: 1.0 }
        : { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5, repetition_penalty: 1.0 }),
      return_progress: true,
      // Keeps a checkpoint at the end of the system prompt, so that the next new conversation does not read it again.
      strata_prefix: { messages: 1 },
    };
  }
  const plain = effort === "off" ? {} : { reasoning_effort: effort === "xhigh" ? "high" : effort };
  // These servers hand the arguments to the model's own chat template; without that, thinking cannot be turned off.
  if (dialect === "qwen-template") return { ...plain, chat_template_kwargs: effort === "off" ? { enable_thinking: false } : { enable_thinking: true, reasoning_effort: effort }, return_progress: true };
  return plain;
}

/** What kind of server this is, by what it lists itself as. */
export function dialectOf(model: Record<string, unknown>): Dialect {
  const by = String(model.owned_by ?? "").toLowerCase();
  if (by === "strata") return "qwen4-strata";
  return /^(?:llama-?\.?cpp|llamacpp|vllm|sglang)$/.test(by) ? "qwen-template" : "openai";
}

export class Provider {
  status: ModelStatus = {
    online: false,
    baseUrl: config.llm.baseUrl,
    model: config.llm.model || null,
    contextLength: config.llm.contextFallback,
    dialect: config.llm.dialect === "auto" ? "qwen4-strata" : config.llm.dialect,
    launcher: config.llm.launcher || null,
    checkedAt: 0,
    prefillTps: config.llm.prefillTpsFallback,
    vision: false,
  };
  /** Looks up a stored image as a data URL. */
  image: (id: string) => string | undefined = () => undefined;

  constructor(
    private baseUrl = config.llm.baseUrl,
    /** Fixed for tests; otherwise the setting decides, or the server when that is "auto". */
    private fixed?: Dialect,
  ) {
    this.status.baseUrl = baseUrl;
    if (fixed) this.status.dialect = fixed;
  }

  private get dialect(): Dialect {
    return this.status.dialect as Dialect;
  }

  /** Points Locus at another model server. */
  configure(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.status = { ...this.status, baseUrl: this.baseUrl, online: false, checkedAt: 0 };
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (config.llm.apiKey) h.authorization = `Bearer ${config.llm.apiKey}`;
    return h;
  }

  async probe(): Promise<ModelStatus> {
    try {
      const res = await fetch(`${this.baseUrl}/models`, { headers: this.headers(), signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { data?: Array<Record<string, unknown>> };
      const first = body.data?.find((m) => !(m.architecture as { output_modalities?: string[] } | undefined)?.output_modalities?.includes("image")) ?? body.data?.[0];
      if (!first) throw new Error("the server lists no loaded model");
      const own = config.llm.dialect;
      const more = await this.more(String(first.id));
      const ctx = config.llm.context || more.context || Number(first.context_length ?? first.max_model_len ?? (first.meta as { n_ctx?: number } | undefined)?.n_ctx);
      this.status = {
        ...this.status,
        online: true,
        model: config.llm.model || String(first.id),
        dialect: this.fixed ?? (own === "auto" ? dialectOf(first) : own),
        launcher: config.llm.launcher || null,
        contextLength: Number.isFinite(ctx) && ctx > 0 ? ctx : config.llm.contextFallback,
        contextKnown: Number.isFinite(ctx) && ctx > 0,
        vision: more.vision || !!(first.architecture as { input_modalities?: string[] } | undefined)?.input_modalities?.includes("image"),
        error: undefined,
        checkedAt: Date.now(),
      };
    } catch (e) {
      this.status = { ...this.status, online: false, error: e instanceof Error ? e.message : String(e), checkedAt: Date.now() };
    }
    return this.status;
  }

  /** llama.cpp and LM Studio tell the loaded window and vision in places of their own. Asked once per model. */
  private asked: { key: string; found: { context?: number; vision?: boolean } } | null = null;
  private async more(model: string): Promise<{ context?: number; vision?: boolean }> {
    const key = `${this.baseUrl}\n${model}`;
    if (this.asked?.key === key) return this.asked.found;
    const root = this.baseUrl.replace(/\/v1$/, "");
    const get = async (path: string) => {
      const r = await fetch(root + path, { headers: this.headers(), signal: AbortSignal.timeout(2000) }).catch(() => null);
      return r?.ok ? ((await r.json().catch(() => null)) as Record<string, any> | null) : null;
    };
    const [props, studio] = await Promise.all([get("/props"), get("/api/v0/models")]);
    const mine = Array.isArray(studio?.data) ? studio.data.find((m: { id?: string }) => m.id === model) : undefined;
    const n = Number(props?.default_generation_settings?.n_ctx ?? mine?.loaded_context_length);
    const found = { context: Number.isFinite(n) && n > 0 ? n : undefined, vision: props?.modalities?.vision === true || mine?.type === "vlm" };
    this.asked = { key, found };
    return found;
  }

  /** Images live in their own table; a message carries only their ids until it is sent. */
  private wire(m: LlmMessage): unknown {
    if (m.role !== "user" || !m.images?.length) return m;
    const urls = this.status.vision ? m.images.map((id) => this.image(id)).filter((u) => u !== undefined) : [];
    const lost = m.images.length - urls.length;
    const text = lost ? `${m.content}\n\n[${lost} image${lost === 1 ? "" : "s"} not shown: ${this.status.vision ? "no longer stored" : "the loaded model cannot see images"}]` : m.content;
    return { role: "user", content: urls.length ? [...urls.map((url) => ({ type: "image_url", image_url: { url } })), { type: "text", text }] : text };
  }

  /** Streams one chat completion, with calls to unlisted tools taken out of the text. */
  async *stream(call: ChatCall): AsyncGenerator<StreamChunk> {
    if (!call.unlisted) return yield* this.raw(call);
    const split = new CallSplitter();
    for await (const c of this.raw(call)) {
      if (c.kind === "text") yield* split.feed(c.text);
      else {
        if (c.kind === "done") yield* split.end();
        yield c;
      }
    }
  }

  /** The server's stream as it comes. Throws ProviderError; an aborted signal ends the stream with code "aborted". */
  private async *raw(call: ChatCall): AsyncGenerator<StreamChunk> {
    const body = {
      model: this.status.model ?? config.llm.model ?? "default",
      messages: call.messages.map((m) => this.wire(m)),
      ...(call.tools?.length ? { tools: call.tools } : {}),
      stream: true,
      stream_options: { include_usage: true },
      ...(call.maxTokens ? { max_tokens: call.maxTokens } : {}),
      ...dialectBody(this.dialect, call.effort),
    };
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: call.signal,
      });
    } catch (e) {
      if (call.signal?.aborted) throw new ProviderError("aborted", undefined, "aborted");
      this.status = { ...this.status, online: false, error: String(e), checkedAt: Date.now() };
      throw new ProviderError(`The model server at ${this.baseUrl} is not reachable.`, undefined, "offline");
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      let message = text.slice(0, 500);
      try {
        const j = JSON.parse(text) as { error?: { message?: string } | string };
        message = typeof j.error === "string" ? j.error : (j.error?.message ?? message);
      } catch {
        // not JSON
      }
      throw new ProviderError(`Model server error ${res.status}: ${message}`, res.status, "http");
    }
    this.status.online = true;

    const started = Date.now();
    let firstTokenAt = 0;
    const calls = new Map<number, { id: string; name: string; announced: boolean }>();
    let finish = "stop";
    let usage: CallUsage | null = null;
    let timings: { predicted_per_second?: number; prompt_per_second?: number } | null = null;

    try {
      for await (const data of sseData(res.body, call.signal)) {
        if (data === "[DONE]") break;
        let obj: Record<string, any>;
        try {
          obj = JSON.parse(data);
        } catch {
          continue;
        }
        if (obj.error) throw new ProviderError(`Model server error: ${obj.error.message ?? JSON.stringify(obj.error)}`, undefined, "stream");
        if (obj.prompt_progress) {
          const p = obj.prompt_progress;
          yield { kind: "progress", processed: Number(p.processed) || 0, total: Number(p.total) || 0, cache: Number(p.cache) || 0 };
        }
        const choice = obj.choices?.[0];
        const delta = choice?.delta ?? {};
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === "string" && reasoning) {
          firstTokenAt ||= Date.now();
          yield { kind: "reasoning", text: reasoning };
        }
        if (typeof delta.content === "string" && delta.content) {
          firstTokenAt ||= Date.now();
          yield { kind: "text", text: delta.content };
        }
        if (Array.isArray(delta.tool_calls)) {
          firstTokenAt ||= Date.now();
          for (const tc of delta.tool_calls) {
            const index = Number(tc.index ?? 0);
            let c = calls.get(index);
            if (!c) {
              c = { id: tc.id || `call_${index}_${started.toString(36)}`, name: tc.function?.name ?? "", announced: false };
              calls.set(index, c);
            }
            if (!c.name && tc.function?.name) c.name = tc.function.name;
            if (!c.announced && c.name) {
              c.announced = true;
              yield { kind: "tool_start", index, id: c.id, name: c.name };
            }
            const args = tc.function?.arguments;
            if (typeof args === "string" && args) yield { kind: "tool_args", index, text: args };
          }
        }
        if (choice?.finish_reason) finish = choice.finish_reason;
        if (obj.usage) {
          usage = {
            promptTokens: obj.usage.prompt_tokens ?? 0,
            cachedTokens: obj.usage.prompt_tokens_details?.cached_tokens ?? 0,
            completionTokens: obj.usage.completion_tokens ?? 0,
            reasoningTokens: obj.usage.completion_tokens_details?.reasoning_tokens ?? 0,
          };
        }
        if (obj.timings) timings = obj.timings;
      }
    } catch (e) {
      if (call.signal?.aborted) throw new ProviderError("aborted", undefined, "aborted");
      if (e instanceof ProviderError) throw e;
      throw new ProviderError(`The stream from the model server broke: ${e instanceof Error ? e.message : String(e)}`, undefined, "stream");
    }

    if (usage) {
      const decodeMs = Date.now() - (firstTokenAt || started);
      usage.decodeTps = timings?.predicted_per_second ?? (decodeMs > 0 ? (usage.completionTokens * 1000) / decodeMs : undefined);
      const read = usage.promptTokens - usage.cachedTokens;
      const prefillMs = (firstTokenAt || Date.now()) - started;
      usage.prefillTps = timings?.prompt_per_second ?? (read > 512 && prefillMs > 0 ? (read * 1000) / prefillMs : undefined);
      // Only a sizeable read gives a meaningful speed for pricing cache misses; clamp so one odd sample cannot swing it.
      if (usage.prefillTps && read > 512) {
        const sample = Math.min(20_000, Math.max(50, usage.prefillTps));
        this.status.prefillTps = Math.round(0.7 * this.status.prefillTps + 0.3 * sample);
      }
    }
    yield { kind: "done", finish, usage };
  }
}

/** Yields the `data:` payloads of an SSE body. */
async function* sseData(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const onAbort = () => reader.cancel().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let m: RegExpExecArray | null;
      while ((m = /\r?\n\r?\n/.exec(buf))) {
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        const lines = block.split(/\r?\n/).filter((l) => l.startsWith("data:"));
        if (lines.length) yield lines.map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      }
    }
    if (buf.trim().startsWith("data:")) yield buf.trim().slice(5).trim();
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // a pending read after cancel keeps the lock; the stream is discarded anyway
    }
  }
}
