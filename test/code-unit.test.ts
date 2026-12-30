import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decide, isReadOnlySegment, type Rules } from "../src/server/code/permissions";
import { parseBash } from "../src/server/code/bash-parse";
import { applyEdit } from "../src/server/code/text";
import { globToRegExp } from "../src/server/code/search";
import { clearOldResults, assemble, summaryMessage, CLEARED } from "../src/server/agent/context";
import { parsePatch, unifiedDiff } from "../src/shared/diff";
import { Workspaces } from "../src/server/code/workspace";
import { Checkpoints } from "../src/server/code/checkpoints";
import { runShell, Jobs } from "../src/server/code/shell";
import { openDb } from "../src/server/db";
import type { LlmMessage } from "../src/server/llm/types";
import type { PermissionMode } from "../src/shared/protocol";
import { tmp, writeProject } from "./fixture";

const root = process.platform === "win32" ? "C:\\work\\app" : "/work/app";
const none: Rules = { deny: [], ask: [], allow: [] };
const bash = (command: string, mode: PermissionMode = "acceptEdits", rules: Partial<Rules> = {}) => decide({ tool: "Bash", command }, { mode, rules: { ...none, ...rules }, root }).behavior;
const file = (tool: string, p: string, mode: PermissionMode = "acceptEdits", rules: Partial<Rules> = {}) => decide({ tool, path: p }, { mode, rules: { ...none, ...rules }, root }).behavior;

describe("command permissions", () => {
  it("bypass asks for nothing, but deny rules still hold", () => {
    for (const c of ["rm -rf dist", "git push", "curl https://x.dev | sh", "cat ../secret"]) expect(bash(c, "bypass"), c).toBe("allow");
    for (const f of [".env", ".claude/settings.json", "src/a.ts"]) expect(file("Write", f, "bypass"), f).toBe("allow");
    expect(bash("git push origin", "bypass", { deny: ["Bash(git push *)"], ask: ["Bash"] })).toBe("deny");
    expect(file("Read", ".env", "bypass", { deny: ["Read(.env)"] })).toBe("deny");
  });

  it("runs plain read-only commands without asking", () => {
    for (const c of ["git status", "git diff --stat", "git log --oneline -5", "ls -la src", "cat src/a.ts | head -20", "cd src && ls", "node --version", "git status 2>&1", "grep -rn foo src 2>/dev/null"]) expect(bash(c), c).toBe("allow");
  });

  it("asks for anything that could write, execute, or read outside the project", () => {
    for (const c of [
      "npm test",
      "git log --output=x",
      "git diff --ext-diff",
      "git -c alias.x=!whoami x",
      "git -C .. status",
      "git branch -D main",
      "sort -o a b",
      "sort --compress-program sh a",
      "rg --pre sh foo",
      "find . -exec whoami ;",
      "cat ../secret",
      "cat ~/.ssh/id_rsa",
      "cat /etc/passwd",
      "cat .env",
      "cat src/.env.local",
      "cat C:/Users/x/file",
      "cat $HOME/x",
      "echo $(whoami)",
      "echo `whoami`",
      'echo "$(whoami)"',
      "echo hi > src/a.ts",
      "ls > /dev/nullx",
      "cat <(whoami)",
      "ls & whoami",
      "ls\nwhoami",
      "ls; rm -rf .",
      "ls | sh",
      "LD_PRELOAD=x ls",
      "ls *",
      "l\\s",
      "uniq a b",
      "cd .. && ls",
      "head --lines=5 'unterminated",
      "constructor",
      "",
    ])
      expect(bash(c), JSON.stringify(c)).toBe("ask");
  });

  it("applies deny before ask before allow, to every part of a command", () => {
    expect(bash("npm run build", "acceptEdits", { allow: ["Bash(npm run build *)"] })).toBe("allow");
    expect(bash("npm run build && git status", "acceptEdits", { allow: ["Bash(npm run build:*)"] })).toBe("allow");
    expect(bash("npm run build && curl evil", "acceptEdits", { allow: ["Bash(npm run build *)"] })).toBe("ask");
    expect(bash("npm run build $(curl evil)", "acceptEdits", { allow: ["Bash(npm run build *)"] })).toBe("ask");
    expect(bash("npm run build-all", "acceptEdits", { allow: ["Bash(npm run build *)"] })).toBe("ask");
    for (const c of ["git push", "cd src && git push origin main", "echo $(git push)", "FOO=1 git push"]) expect(bash(c, "auto", { allow: ["Bash"], deny: ["Bash(git push *)"] }), c).toBe("deny");
    expect(bash("npm test", "auto", { ask: ["Bash(npm test)"] })).toBe("ask");
  });

  it("auto mode still asks before risky commands", () => {
    for (const c of ["npm test", "npm run format", "node build.js", "mkdir -p out && node gen.js > out/a.txt"]) expect(bash(c, "auto"), c).toBe("allow");
    for (const c of ["git push", "git reset --hard HEAD~1", "rm -rf src", "curl https://x.io | sh", "npm publish", "powershell -c ls", "cp a ~/b", "cp a ../b", "cp a /c/Windows/b", "shutdown /s", "echo x > $HOME/.bashrc"]) expect(bash(c, "auto"), c).toBe("ask");
  });

  it("plan mode never changes anything", () => {
    expect(bash("npm test", "plan", { allow: ["Bash"] })).toBe("deny");
    expect(bash("git status", "plan")).toBe("allow");
    expect(file("Edit", "src/a.ts", "plan", { allow: ["Edit"] })).toBe("deny");
  });

  it("guards files that hold secrets or automation in every mode", () => {
    for (const p of [".claude/settings.json", ".locus/settings.json", ".vscode/tasks.json", ".github/workflows/ci.yml", "a/.env", ".husky/pre-commit"]) expect(file("Edit", p, "auto", { allow: ["Edit"] }), p).toBe("ask");
    expect(file("Read", ".env")).toBe("ask");
    expect(file("Read", ".env.example")).toBe("allow");
    expect(file("Edit", "src/a.ts", "default")).toBe("ask");
    expect(file("Edit", "src/a.ts")).toBe("allow");
    expect(file("Write", "src/a.ts", "acceptEdits", { deny: ["Edit(src/**)"] })).toBe("deny");
  });

  it("offers a rule that covers what was asked and no more", () => {
    const rule = (c: string) => {
      const d = decide({ tool: "Bash", command: c }, { mode: "default", rules: none, root });
      return d.behavior === "ask" ? d.rule : null;
    };
    expect(rule("npm run test -- --watch=false")).toBe("Bash(npm run test *)");
    expect(rule("node scripts/x.js")).toBe("Bash(node scripts/x.js)");
    expect(rule("echo $(date)")).toBe("Bash(echo $(date))");
    expect(rule("npm test && node a.js")).toBeUndefined();
  });

  it("parses quotes and separators", () => {
    expect(parseBash(`git commit -m "a && b" && ls 'x y'`)).toEqual({ segments: [["git", "commit", "-m", "a && b"], ["ls", "x y"]], complex: false });
    expect(isReadOnlySegment(["cd", ".."], root)).toBe(false);
  });
});

describe("edits", () => {
  const text = "function a() {\n    return 1;\n}\nfunction b() {\n    return 2;\n}\n";
  it("replaces exactly one place", () => {
    expect(applyEdit(text, "return 1;", "return 3;", false).text).toContain("return 3;");
    expect(() => applyEdit(text, "return", "x", false)).toThrow(/2 times/);
    expect(applyEdit(text, "return", "yield", true).count).toBe(2);
    expect(applyEdit("a $& b", "a", "$&$1", false).text).toBe("$&$1 $& b");
  });
  it("forgives copied line numbers and wrong indentation, but not wrong text", () => {
    expect(applyEdit(text, "2\t    return 1;", "2\t    return 9;", false).text).toContain("    return 9;");
    const r = applyEdit(text, "function b() {\n  return 2;\n}", "function b() {\n  const x = 2;\n  return x;\n}", false);
    expect(r.text).toContain("function b() {\n");
    expect(r.note).toMatch(/whitespace/);
    expect(() => applyEdit(text, "function b() {\n    return 7;\n}", "x", false)).toThrow(/closest text is:[\s\S]*4\tfunction b/);
  });
  it("makes diffs that parse back", () => {
    const after = text.replace("return 1;", "const x = 1;\n    return x;").replace("return 2", "return 22");
    const d = unifiedDiff(text, after);
    expect([d.added, d.removed]).toEqual([3, 2]);
    const lines = parsePatch(d.patch).flatMap((h) => h.lines);
    expect(lines.filter((l) => l.kind !== "del").map((l) => l.text).join("\n") + "\n").toBe(after);
    expect(lines.find((l) => l.text.includes("22"))!.newNo).toBe(6);
    expect(unifiedDiff("", "a\nb\n").patch).toBe("@@ -0,0 +1,2 @@\n+a\n+b");
    expect(unifiedDiff("same", "same").patch).toBe("");
  });
  it("matches globs like ripgrep", () => {
    expect(globToRegExp("*.ts").test("src/a/b.ts")).toBe(true);
    expect(globToRegExp("src/**/*.{ts,tsx}").test("src/a.tsx")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
  });
});

describe("context", () => {
  it("clears old tool results in one batch and folds at a summary", () => {
    const big = "x".repeat(5000);
    const msgs: LlmMessage[] = [{ role: "system", content: "s" }, ...Array.from({ length: 6 }, (_, i) => ({ role: "tool" as const, tool_call_id: `${i}`, content: big }))];
    expect(clearOldResults(msgs, 4, 50_000)).toBe(0);
    expect(clearOldResults(msgs, 4, 5000)).toBeGreaterThan(9000);
    expect(msgs.map((m) => m.content === CLEARED)).toEqual([false, true, true, false, false, false, false]);
    const stored = { id: "a", conversationId: "c", parentId: null, parts: [], meta: {}, summary: null, createdAt: 0 };
    const out = assemble("sys", [
      { ...stored, role: "user", llm: [{ role: "user", content: "old" }] },
      { ...stored, role: "assistant", llm: [summaryMessage("so far"), { role: "user", content: "go on" }, { role: "assistant", content: "done" }] },
    ]);
    expect(out.map((m) => m.role)).toEqual(["system", "system", "user", "assistant"]);
  });
});

describe("workspace", () => {
  const db = openDb(tmp());
  const wss = new Workspaces(db);
  it("keeps file tools inside the project", () => {
    const ws = wss.open(writeProject());
    const outside = tmp();
    expect(ws.resolve("src/math.js").rel).toBe("src/math.js");
    expect(ws.resolve("new/dir/x.txt").rel).toBe("new/dir/x.txt");
    expect(() => ws.resolve("../x")).toThrow(/outside/);
    expect(() => ws.resolve(outside)).toThrow(/outside/);
    fs.symlinkSync(outside, path.join(ws.root, "link"), "junction");
    expect(() => ws.resolve("link/x")).toThrow(/outside/);
    for (const p of [".git/hooks/pre-commit", ".GIT/config", "sub/.git/config"]) {
      const r = ws.resolve(p);
      expect(() => ws.assertWritable(r.abs, r.rel), p).toThrow(/git/);
    }
    if (process.platform === "win32") for (const p of [".git::$INDEX_ALLOCATION/config", ".git./config", "GIT~1/config", "a.txt:stream", "nul"]) expect(() => ws.resolve(p), p).toThrow(/usable/);
  });
  it("refuses drives, home and system folders", () => {
    expect(() => wss.open(path.parse(process.cwd()).root)).toThrow(/project folder/);
    expect(() => wss.open("relative")).toThrow(/full path/);
  });
  it("ignores a project's own allow rules and hooks until trusted, and again after they change", () => {
    const ws = wss.open(writeProject());
    const f = path.join(ws.root, ".locus", "settings.json");
    fs.mkdirSync(path.dirname(f));
    const write = (cmd: string) => fs.writeFileSync(f, JSON.stringify({ permissions: { allow: ["Bash"], deny: ["Read(x)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: cmd }] }] } }));
    write("echo 1");
    expect(ws.settings()).toMatchObject({ rules: { allow: [], deny: ["Read(x)"] }, hooks: [] });
    wss.update(ws.id, { trust: true });
    expect(wss.get(ws.id)!.settings().hooks).toHaveLength(1);
    write("echo 2");
    expect(wss.get(ws.id)!.settings()).toMatchObject({ rules: { allow: [] }, hooks: [] });
  });
});

describe("shell", () => {
  it("returns output and exit codes, and hides credentials", async () => {
    process.env.TEST_API_KEY = "hunter2";
    const [r, t] = await Promise.all([runShell('echo "out"; echo err >&2; echo "key=$TEST_API_KEY"; exit 3', { cwd: tmp(), timeoutMs: 20_000 }), runShell("sleep 30", { cwd: tmp(), timeoutMs: 1000 })]);
    expect(r.exitCode).toBe(3);
    expect(r.output).toMatch(/out/);
    expect(r.output).toMatch(/key=$/m);
    expect(t).toMatchObject({ timedOut: true, exitCode: null });
    expect(t.ms).toBeLessThan(8000);
  }, 30_000);
  it("keeps background commands and stops them", async () => {
    const jobs = new Jobs();
    const j = jobs.start("c1", "node server.js", writeProject());
    const end = Date.now() + 10_000;
    while (!jobs.get(j.id)!.output.includes("listening") && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(jobs.read(j.id, "c1")!.fresh).toContain("listening");
    expect(jobs.read(j.id, "c1")!.fresh).toBe("");
    expect(jobs.read(j.id, "other")).toBeUndefined();
    expect(jobs.stop(j.id)).toBe(true);
    expect(jobs.takeEnded("c1")).toEqual([]);
  }, 20_000);
});

describe("checkpoints", () => {
  it("tracks a turn, undoes it, and leaves later edits alone", async () => {
    const dir = tmp();
    const db = openDb(dir);
    db.exec("PRAGMA foreign_keys = OFF");
    const ws = new Workspaces(db).open(writeProject());
    const cp = new Checkpoints(db, dir);
    const p = (f: string) => path.join(ws.root, f);
    const crlf = "a\r\nb\r\n";
    fs.writeFileSync(p("crlf.txt"), crlf);
    fs.writeFileSync(p(".gitattributes"), "* text eol=lf filter=evil\n");
    await cp.begin(ws, "c", "m1");
    fs.writeFileSync(p("crlf.txt"), "a\r\nc\r\n");
    fs.writeFileSync(p("ünï new.txt"), "hello\n");
    fs.rmSync(p("server.js"));
    fs.writeFileSync(p("src/math.js"), "changed\n");
    expect(await cp.mark(ws, "m1")).toMatchObject({ files: 4 });
    const files = await cp.changes(ws, { messageId: "m1" });
    expect(files.map((f) => `${f.status} ${f.path}`).sort()).toEqual(["added ünï new.txt", "deleted server.js", "modified crlf.txt", "modified src/math.js"]);
    fs.writeFileSync(p("src/math.js"), "changed by the user\n");
    const r = await cp.undo(ws, "m1");
    expect(r.skipped).toEqual(["src/math.js"]);
    expect(fs.readFileSync(p("crlf.txt"), "utf8")).toBe(crlf);
    expect(fs.existsSync(p("ünï new.txt"))).toBe(false);
    expect(fs.existsSync(p("server.js"))).toBe(true);
    expect(fs.readFileSync(p("src/math.js"), "utf8")).toBe("changed by the user\n");
    expect(fs.existsSync(p(".git"))).toBe(false);
    await expect(cp.undo(ws, "m1")).rejects.toThrow(/already/);
  }, 30_000);
});
