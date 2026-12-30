// Sets Locus up on this computer: checks what it needs, installs, finds the model server, tests it and connects to it.
//   node scripts/setup.mjs [--url http://127.0.0.1:8080/v1] [--context 32768] [--check]
// Exit code 0: ready. 1: something has to be fixed first; the lines marked FIX say what. Safe to run again.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : (process.argv[i + 1] ?? "");
};
const win = process.platform === "win32";
let broken = 0;
const ok = (t) => console.log(`  OK    ${t}`);
const note = (t) => console.log(`  NOTE  ${t}`);
const fix = (t) => (broken++, console.log(`  FIX   ${t}`));
const stop = () => {
  console.log(`\nNot ready yet: ${broken} thing${broken === 1 ? "" : "s"} to fix. Then run this again.`);
  process.exit(1);
};

console.log("\n1. This computer");
const [major, minor] = process.versions.node.split(".").map(Number);
if (major > 22 || (major === 22 && minor >= 13)) ok(`Node ${process.versions.node}`);
else {
  fix(`Node ${process.versions.node} is too old. Install Node 22 LTS or newer from https://nodejs.org`);
  stop();
}
const has = (files) => files.some((f) => f && fs.existsSync(f));
const env = process.env;
const programs = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean);
const browser = win
  ? has(programs.flatMap((p) => [`${p}\\Microsoft\\Edge\\Application\\msedge.exe`, `${p}\\Google\\Chrome\\Application\\chrome.exe`]))
  : process.platform === "darwin"
    ? has(["/Applications/Google Chrome.app", "/Applications/Microsoft Edge.app"])
    : has(["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome", "/usr/bin/microsoft-edge", "/opt/microsoft/msedge/msedge"]);
if (browser) ok("Edge or Chrome (runs Python and page previews)");
else note("No Edge or Chrome found. Everything works except Python in chat and page previews");
if (win) {
  const git = has([...programs.flatMap((p) => [`${p}\\Git\\bin\\bash.exe`, `${p}\\Programs\\Git\\bin\\bash.exe`])]) || spawnSync("where", ["git"]).status === 0;
  if (git) ok("Git for Windows (code mode runs its commands in Git Bash)");
  else note("Git for Windows is missing. Chat works; code mode needs it to run commands: https://git-scm.com/download/win");
}

const checkOnly = process.argv.includes("--check");
if (!checkOnly) {
  console.log("\n2. Installing");
  const npm = (args) => spawnSync(win ? "npm.cmd" : "npm", args, { cwd: root, stdio: "inherit", shell: win }).status;
  const lock = path.join(root, "package-lock.json");
  const done = path.join(root, "node_modules", ".package-lock.json");
  if (fs.existsSync(done) && fs.statSync(done).mtimeMs > fs.statSync(lock).mtimeMs) ok("Libraries are installed");
  else if (npm(["ci", "--no-fund", "--no-audit"]) === 0) ok("Libraries installed");
  else {
    fix("npm ci failed; its message is above. Usual causes: no internet, or a Locus that is still running (close it first)");
    stop();
  }
  if (spawnSync(process.execPath, [path.join(root, "scripts", "fresh.mjs")]).status === 0) ok("The build is up to date");
  else if (npm(["run", "build"]) === 0) ok("Built");
  else {
    fix("npm run build failed; its message is above");
    stop();
  }
}

console.log("\n3. The model server");
const headers = { "content-type": "application/json", ...(env.LOCUS_LLM_KEY ? { authorization: `Bearer ${env.LOCUS_LLM_KEY}` } : {}) };
const get = async (url, ms = 2500) => {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
};
const tidy = (u) => {
  const bare = u.trim().replace(/\/+$/, "");
  const s = /^https?:\/\//i.test(bare) ? bare : `http://${bare}`;
  return /\/v\d+$/.test(s) ? s : `${s}/v1`;
};
const usual = [8080, 1234, 11434, 8000, 30000, 5000, 5001, 8081].map((p) => `http://127.0.0.1:${p}/v1`);
const given = arg("url") ?? env.LOCUS_LLM_URL;
let url = null;
let models = [];
for (const u of given ? [tidy(given)] : usual) {
  const list = (await get(`${u}/models`))?.data;
  if (!Array.isArray(list) || !list.length) continue;
  url = u;
  models = list;
  break;
}
if (!url) {
  fix(given ? `Nothing answers at ${tidy(given)}/models. Is the server running, and is that its address?` : `No model server found on the usual ports (${usual.map((u) => new URL(u).port).join(", ")}). Start it, or pass its address: node scripts/setup.mjs --url http://127.0.0.1:PORT/v1`);
  stop();
}
const wanted = arg("model");
const model = models.find((m) => m.id === wanted) ?? models.find((m) => /qwen/i.test(m.id)) ?? models[0];
ok(`${url} has ${models.length === 1 ? "the model" : `${models.length} models; using`} ${model.id}`);
if (models.length > 1) note(`Another one: --model NAME (${models.slice(0, 8).map((m) => m.id).join(", ")})`);

const base = url.replace(/\/v\d+$/, "");
const props = await get(`${base}/props`);
const studio = (await get(`${base}/api/v0/models`))?.data?.find?.((m) => m.id === model.id);
const said = Number(props?.default_generation_settings?.n_ctx ?? studio?.loaded_context_length ?? model.context_length ?? model.max_model_len ?? model.meta?.n_ctx) || 0;
const context = Number(arg("context")) || 0;
const window = context || said;
if (!window) note("The server does not say how large its context window is (Ollama never does). Locus assumes 32768. Pass the real number: --context 32768");
else if (window < 16_000) fix(`The context window is ${window} tokens; Locus needs 16000 and works best with 32000 or more. llama.cpp: -c 65536. Ollama: set OLLAMA_CONTEXT_LENGTH=32768. LM Studio: the context length slider. vLLM: --max-model-len`);
else ok(`Context window: ${window} tokens`);

const ask = async (body, ms) => {
  const r = await fetch(`${url}/chat/completions`, { method: "POST", headers, body: JSON.stringify({ model: model.id, stream: false, ...body }), signal: AbortSignal.timeout(ms) });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text).choices?.[0]?.message ?? {};
};
console.log("        Asking the model to use a tool. The first answer can take a few minutes while it loads...");
try {
  const t0 = Date.now();
  const tools = [{ type: "function", function: { name: "get_weather", description: "Current weather in a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }];
  const m = await ask({ messages: [{ role: "user", content: "What is the weather in Paris right now? Use the tool." }], tools, max_tokens: 2048 }, 300_000);
  const call = m.tool_calls?.[0]?.function;
  if (call?.name === "get_weather" && /paris/i.test(String(call.arguments))) ok(`Tool calls work (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  else if (/<tool_call>|<function=|"name"\s*:\s*"get_weather"/.test(`${m.content}${m.reasoning_content ?? ""}`)) fix("The model calls tools, but the server hands them over as plain text, so nearly every feature of Locus would fail. llama.cpp: start it with --jinja. vLLM: --enable-auto-tool-choice --tool-call-parser with the parser for this Qwen version (see the vLLM docs). Ollama and LM Studio: update, and use a model build whose template supports tools");
  else fix(`The model answered without calling the tool: "${String(m.content ?? "").replace(/\s+/g, " ").slice(0, 160)}". Run this again; if it repeats, the server ignores tools or the model is too small for them`);
} catch (e) {
  fix(`The test request failed: ${e.message}`);
}
if (broken) stop();
if (checkOnly) {
  console.log("\nThe model server is fine.");
  process.exit(0);
}

console.log("\n4. Connecting Locus");
const locked = ["LOCUS_LLM_URL", "LOCUS_CONTEXT", "LOCUS_LLM_MODEL"].filter((n) => env[n]);
const port = await new Promise((done) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const { port: p } = s.address();
    s.close(() => done(p));
  });
});
// The app itself saves the settings, so they pass its own checks.
const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(root, "dist", "server", "main.mjs")], { cwd: root, env: { ...env, LOCUS_PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
for (const s of [server.stdout, server.stderr]) s.on("data", (d) => (log += d));
const at = `http://127.0.0.1:${port}/api`;
try {
  const until = async (test, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) {
      const v = await test();
      if (v) return v;
      if (server.exitCode !== null) break;
    }
    return null;
  };
  if (!(await until(() => get(`${at}/status`), 30_000))) throw new Error(`Locus did not start:\n${log.slice(-1500)}`);
  const changes = { ...(env.LOCUS_LLM_URL ? {} : { "model.url": url }), ...(env.LOCUS_CONTEXT ? {} : { "model.context": context }), ...(env.LOCUS_LLM_MODEL ? {} : { "model.name": models.length > 1 ? model.id : "" }) };
  const r = await fetch(`${at}/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ changes }) });
  if (!r.ok) throw new Error(`the settings were refused: ${(await r.text()).slice(0, 300)}`);
  const s = await until(async () => {
    const x = await get(`${at}/status`);
    return x?.model.online && x.model.baseUrl === url ? x : null;
  }, 20_000);
  if (!s) throw new Error("Locus saved the address but could not reach the model there");
  ok(`Connected: ${s.model.model}, ${s.model.contextLength} tokens, images ${s.model.vision ? "yes" : "no"}, server type ${s.model.dialect}`);
  if (locked.length) note(`${locked.join(", ")} set in the environment win over the app's settings`);
} catch (e) {
  fix(e.message);
} finally {
  server.kill();
}
if (broken) stop();
console.log(`\nReady. Start Locus with ${win ? "start-locus.bat" : "./start-locus.sh"}, then open http://127.0.0.1:${env.LOCUS_PORT ?? 7420}\n`);
process.exit(0);
