import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/server/config";
import { dialectBody, Provider } from "../src/server/llm/provider";

const servers: http.Server[] = [];
const was = { ...config.llm };
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  Object.assign(config.llm, was);
});

/** A model server that answers these paths and records what chat requests ask for. */
async function serve(paths: Record<string, unknown>) {
  const bodies: Record<string, unknown>[] = [];
  const s = http.createServer(async (q, r) => {
    if (q.method === "POST") {
      let raw = "";
      for await (const c of q) raw += c;
      bodies.push(JSON.parse(raw) as Record<string, unknown>);
      r.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      return;
    }
    const hit = paths[q.url!];
    r.statusCode = hit ? 200 : 404;
    r.end(JSON.stringify(hit ?? { error: "no" }));
  });
  servers.push(s);
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
  const p = new Provider(`http://127.0.0.1:${(s.address() as { port: number }).port}/v1`);
  const ask = async (effort: "off" | "high") => {
    for await (const _ of p.stream({ messages: [{ role: "user", content: "hi" }], effort })) void _;
    return bodies.at(-1)!;
  };
  return { p, ask };
}

describe("model servers", () => {
  it("Strata gets its own options", async () => {
    const { p, ask } = await serve({ "/v1/models": { data: [{ id: "q", owned_by: "strata", context_length: 65536, architecture: { input_modalities: ["text", "image"] } }] } });
    expect(await p.probe()).toMatchObject({ online: true, dialect: "qwen4-strata", contextLength: 65536, contextKnown: true, vision: true });
    expect(await ask("high")).toHaveProperty("strata_prefix");
  });

  it("llama.cpp: window and vision from /props, thinking through the template", async () => {
    const { p, ask } = await serve({ "/v1/models": { data: [{ id: "q", owned_by: "llamacpp", meta: { n_ctx_train: 262144 } }] }, "/props": { default_generation_settings: { n_ctx: 40960 }, modalities: { vision: true } } });
    expect(await p.probe()).toMatchObject({ dialect: "qwen-template", contextLength: 40960, contextKnown: true, vision: true });
    const off = await ask("off");
    expect(off.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(off).not.toHaveProperty("strata_prefix");
    expect((await ask("high")).chat_template_kwargs).toMatchObject({ enable_thinking: true });
  });

  it("vLLM and LM Studio report the window in their own ways", async () => {
    const v = await serve({ "/v1/models": { data: [{ id: "q", owned_by: "vllm", max_model_len: 32768 }] } });
    expect(await v.p.probe()).toMatchObject({ dialect: "qwen-template", contextLength: 32768 });
    const l = await serve({ "/v1/models": { data: [{ id: "q", owned_by: "organization_owner" }] }, "/api/v0/models": { data: [{ id: "other", loaded_context_length: 1 }, { id: "q", type: "vlm", loaded_context_length: 16384 }] } });
    expect(await l.p.probe()).toMatchObject({ dialect: "openai", contextLength: 16384, vision: true });
  });

  it("Ollama does not say its window: a careful guess, or the user's number", async () => {
    const { p, ask } = await serve({ "/v1/models": { data: [{ id: "qwen4:35b", owned_by: "library" }] } });
    expect(await p.probe()).toMatchObject({ dialect: "openai", contextLength: 32768, contextKnown: false });
    expect(await ask("high")).not.toHaveProperty("chat_template_kwargs");
    config.llm.context = 8192;
    expect(await p.probe()).toMatchObject({ contextLength: 8192, contextKnown: true });
    config.llm.dialect = "qwen-template";
    expect(await p.probe()).toMatchObject({ dialect: "qwen-template" });
    expect(dialectBody("openai", "off")).toEqual({});
  });
});
