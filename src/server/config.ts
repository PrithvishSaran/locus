import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const env = process.env;

/** How requests are shaped: for Qwen4 on Strata, for Qwen on llama.cpp, vLLM or SGLang, or plain OpenAI (LM Studio, Ollama, others). */
export type Dialect = "qwen4-strata" | "qwen-template" | "openai";
export const DIALECTS: Dialect[] = ["qwen4-strata", "qwen-template", "openai"];

export const config = {
  root,
  port: Number(env.LOCUS_PORT ?? 7420),
  /** Loopback only: the API has no accounts, so nothing else may reach it. */
  host: "127.0.0.1",
  dataDir: path.resolve(env.LOCUS_DATA ?? path.join(root, "data")),
  webDist: path.join(root, "dist", "web"),
  llm: {
    baseUrl: (env.LOCUS_LLM_URL ?? "http://127.0.0.1:8080/v1").replace(/\/+$/, ""),
    /** Empty: use the first id the server lists. */
    model: env.LOCUS_LLM_MODEL ?? "",
    apiKey: env.LOCUS_LLM_KEY ?? "",
    /** auto: told from what the server says about itself. */
    dialect: (env.LOCUS_LLM_DIALECT ?? "auto") as Dialect | "auto",
    /** Used until /v1/models reports the real window. */
    contextFallback: 32_768,
    /** The user's own number, for servers that do not report the window they loaded the model with. 0: ask the server. */
    context: Number(env.LOCUS_CONTEXT ?? 0),
    /** Prefill speed used to price cache misses before one is measured (tokens/s). */
    prefillTpsFallback: 850,
    launcher: env.LOCUS_LAUNCHER ?? "",
  },
  search: {
    searxngUrl: (env.LOCUS_SEARXNG_URL ?? "").replace(/\/+$/, ""),
  },
  agent: {
    maxSteps: 10,
    /** With Research on: many searches that build on each other. */
    researchSteps: 40,
    /** Coding runs are long: published harness runs average 60 to 100 model calls on this model. */
    codeMaxSteps: 120,
    /** When old tool results are cleared during a run, this many recent ones stay. */
    keepResults: 8,
    /** After a reply that leaves this share of the window in use, older messages are summarized. 0: not by itself (agent/usage.ts). */
    compactAt: 0.7,
    /** Tool output above this many characters is offloaded to the blob store. */
    offloadChars: 6000,
    /** Effort switches mid-conversation are automatic only if the predicted re-read is shorter than this. */
    autoSwitchBudgetMs: 4000,
  },
};
