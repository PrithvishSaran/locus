import { z } from "zod";
import { getQuickJS, shouldInterruptAfterDeadline, type QuickJSWASMModule } from "quickjs-emscripten";
import { defineTool } from "./types";

let quickjs: Promise<QuickJSWASMModule> | null = null;

/**
 * Runs JavaScript in QuickJS compiled to WASM: no filesystem, network, timers or host objects, 64 MB of memory and a
 * 3 s deadline. The value of the last expression is the result; console.log output is captured.
 */
export async function runSandboxedJs(code: string, timeoutMs = 3000) {
  quickjs ??= getQuickJS();
  const qjs = await quickjs;
  const runtime = qjs.newRuntime();
  runtime.setMemoryLimit(64 * 1024 * 1024);
  runtime.setMaxStackSize(1024 * 1024);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + timeoutMs));
  const vm = runtime.newContext();
  const logs: string[] = [];
  try {
    const consoleObj = vm.newObject();
    for (const level of ["log", "info", "warn", "error"]) {
      const fn = vm.newFunction(level, (...args) => {
        if (logs.length < 500) logs.push(args.map((a) => format(vm.dump(a))).join(" "));
      });
      vm.setProp(consoleObj, level, fn);
      fn.dispose();
    }
    vm.setProp(vm.global, "console", consoleObj);
    consoleObj.dispose();
    const started = Date.now();
    const result = vm.evalCode(code, "input.js");
    const ms = Date.now() - started;
    if (result.error) {
      const err = vm.dump(result.error) as { name?: string; message?: string; stack?: string } | string;
      result.error.dispose();
      const message = typeof err === "string" ? err : `${err.name ?? "Error"}: ${err.message ?? JSON.stringify(err)}`;
      return { ok: false as const, error: message, logs, ms };
    }
    const value = vm.dump(result.value);
    result.value.dispose();
    return { ok: true as const, value, logs, ms };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

function format(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export const runJs = defineTool({
  name: "run_js",
  description:
    "Run JavaScript and get the last expression's value. Use it for every calculation, never compute in your head. No network or files.",
  schema: z.object({
    code: z.string().min(1).max(20000),
  }),
  parallel: true,
  async run({ code }) {
    const r = await runSandboxedJs(code);
    const logs = r.logs.length ? `\nconsole:\n${r.logs.join("\n").slice(0, 4000)}` : "";
    if (!r.ok) return { content: `Error: ${r.error}${logs}`, error: true, view: { error: r.error, detail: r.logs.join("\n") } };
    const shown = r.value === undefined ? "undefined" : format(r.value);
    return {
      content: `Result: ${shown.slice(0, 6000)}${logs}`,
      view: { summary: `→ ${shown.slice(0, 80)}${shown.length > 80 ? "…" : ""} (${r.ms} ms)`, detail: `${code}\n\n// result\n${shown}${logs}` },
    };
  },
});
