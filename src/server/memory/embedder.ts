import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/** Turns text into vectors of equal length, normalized, so a dot product measures how close two meanings are. */
export interface Embedder {
  id: string;
  embed(texts: string[], kind: "query" | "document"): Promise<Float32Array[]>;
}

const RUNTIME = "@huggingface/transformers@4.3.2";
const MODEL = "onnx-community/embeddinggemma-2-ONNX";
const DIMS = 256;

/** What turning meaning search on fetches, told to the user before it happens. */
export const DOWNLOAD_NOTE = "a text model from Hugging Face (EmbeddingGemma 2, about 175 MB) and the program that runs it from npm (Transformers.js with ONNX Runtime, about 320 MB on disk)";

/** Vectors are cut to their first 256 numbers (the model is trained for that) and normalized again. */
export function shorten(v: ArrayLike<number>, dims = DIMS): Float32Array {
  const out = Float32Array.from({ length: Math.min(dims, v.length) }, (_, i) => v[i]);
  let n = 0;
  for (const x of out) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
}

/**
 * EmbeddingGemma 2 on the CPU, in Locus's own folder. Nothing is fetched until the user turns meaning search on;
 * after that it works without a network.
 */
export async function loadLocalEmbedder(dataDir: string, report: (detail: string) => void): Promise<Embedder> {
  const dir = path.join(dataDir, "semantic");
  fs.mkdirSync(dir, { recursive: true });
  const require = createRequire(path.join(dir, "package.json"));
  const installed = () => fs.existsSync(path.join(dir, "node_modules", "@huggingface", "transformers", "package.json"));
  if (!installed()) {
    report("Fetching the program that runs the model");
    fs.writeFileSync(path.join(dir, "package.json"), '{"private":true}\n');
    const npm = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (!fs.existsSync(npm)) throw new Error("npm was not found next to Node.js");
    await new Promise<void>((resolve, reject) =>
      execFile(process.execPath, [npm, "install", RUNTIME, "--no-audit", "--no-fund", "--prefix", dir], { cwd: dir, windowsHide: true, timeout: 15 * 60_000, maxBuffer: 10_000_000 }, (e, _out, err) => (e ? reject(new Error(`npm could not install it: ${err.trim().split("\n").slice(-3).join(" ") || e.message}`)) : resolve())),
    );
  }
  const t = (await import(pathToFileURL(require.resolve("@huggingface/transformers")).href)) as {
    env: { cacheDir: string };
    pipeline(task: string, model: string, o: Record<string, unknown>): Promise<(texts: string[], o: Record<string, unknown>) => Promise<{ tolist(): number[][] }>>;
  };
  t.env.cacheDir = path.join(dir, "models");
  report("Fetching the text model");
  const run = await t.pipeline("feature-extraction", MODEL, {
    dtype: "q4",
    device: "cpu",
    // A few threads only: the language model's own CPU work must not stall.
    session_options: { intraOpNumThreads: 4 },
    progress_callback: (p: { status?: string; progress?: number }) => p.status === "progress" && p.progress !== undefined && report(`Fetching the text model, ${Math.round(p.progress)}%`),
  });
  return {
    id: `${MODEL}:q4:${DIMS}`,
    async embed(texts, kind) {
      const prefixed = texts.map((x) => (kind === "query" ? `task: search result | query: ${x}` : `title: none | text: ${x}`));
      return (await run(prefixed, { pooling: "mean", normalize: true })).tolist().map((v) => shorten(v));
    },
  };
}
