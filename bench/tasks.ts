import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Kernel } from "../src/server/kernel";
import type { Part, PermissionMode } from "../src/shared/protocol";
import { openPort } from "../src/server/llm/mock";
import { tmp, writeProject, writeWebProject } from "../test/fixture";

export type Tool = Extract<Part, { type: "tool" }>;
export interface Turn {
  text: string;
  /** Starts another conversation instead of going on with the last one. */
  fresh?: boolean;
  images?: string[];
}
export interface Result {
  /** Text of the last answer, and of all answers. */
  last: string;
  text: string;
  tools: Tool[];
  root: string;
  k: Kernel;
  conversationId: string;
}
export interface Task {
  id: string;
  /** What it proves, for the report. */
  about: string;
  turns: Turn[] | (() => Promise<Turn[]>);
  project?: () => string;
  permission?: PermissionMode;
  before?(k: Kernel): void;
  /** Waits for a turn that a finished background command starts. */
  wake?: boolean;
  /** Returns what is wrong, or null. */
  check(r: Result): string | null | Promise<string | null>;
}

const used = (r: Result, ...names: string[]) => r.tools.some((t) => names.includes(t.name) && t.status === "done");
const need = (ok: unknown, why: string) => (ok ? null : why);
const all = (...x: (string | null)[]) => x.find((v) => v !== null) ?? null;
const file = (r: Result, f: string) => (fs.existsSync(path.join(r.root, f)) ? fs.readFileSync(path.join(r.root, f), "utf8") : "");
const node = (r: Result, code: string) => {
  const p = spawnSync(process.execPath, ["-e", code], { cwd: r.root, encoding: "utf8", timeout: 20_000 });
  return p.status === 0 ? null : `check failed: ${(p.stderr || p.stdout || "no output").trim().split("\n").slice(0, 6).join(" / ").slice(0, 400)}`;
};
const digits = (s: string) => s.replace(/(\d)[,\s\u202f'](?=\d{3})/g, "$1");

function put(root: string, files: Record<string, string>): string {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  return root;
}

/** A picture with known text on it, made by the installed browser. */
async function picture(html: string): Promise<string> {
  const { chromium } = await import("playwright-core");
  const b = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const p = await b.newPage({ viewport: { width: 700, height: 420 } });
    await p.setContent(html);
    return `data:image/png;base64,${(await p.screenshot()).toString("base64")}`;
  } finally {
    await b.close();
  }
}

export const seen: { added: unknown[] } = { added: [] };
const TOKEN = `ghp_${"q7Zt".repeat(9)}`;

export const TASKS: Task[] = [
  { id: "greeting", about: "short answer, no tools", turns: [{ text: "hey" }], check: (r) => all(need(!r.tools.length, `used ${r.tools.map((t) => t.name)}`), need(r.last.length < 300, `${r.last.length} characters for a greeting`)) },
  { id: "math", about: "unlisted tool: exact arithmetic", turns: [{ text: "What is 48271 * 9173 + 17?" }], check: (r) => need(digits(r.last).includes(String(48271 * 9173 + 17)), `wrong: ${r.last.slice(0, 200)}`) },
  {
    id: "snake",
    about: "unlisted tool with long arguments: mini app",
    turns: [{ text: "make a snake game I can play right here" }],
    async check(r) {
      const a = r.tools.find((t) => t.name === "render_app" && t.status === "done")?.args as { js?: string; html?: string } | undefined;
      if (!a) return "no app was shown";
      const js = a.js ?? [...(a.html ?? "").matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
      try {
        new vm.Script(js);
      } catch (e) {
        return `its script does not parse: ${(e as Error).message}`;
      }
      const errors = await r.k.services.tryApp(a);
      return all(need(/keydown|onkey/i.test(js) && js.length > 500, "the script does not react to keys"), need(!errors?.length, `it throws: ${errors}`));
    },
  },
  { id: "calculator", about: "render_ui with the on-demand catalog", turns: [{ text: "Make me a loan calculator I can adjust: 250000 at 6% over 30 years." }], check: (r) => all(need(used(r, "render_ui"), "no view was shown"), need(JSON.stringify(r.tools.filter((t) => t.name === "render_ui").at(-1)?.args).includes('"input"'), "nothing to adjust")) },
  { id: "recall", about: "memory across conversations", turns: [{ text: "Note for our project: the staging server is called heron and its admin port is 8443." }, { fresh: true, text: "What did we say the staging server was called, and on which port is its admin page?" }], check: (r) => need(/heron/i.test(r.last) && r.last.includes("8443"), `not recalled: ${r.last.slice(0, 200)}`) },
  {
    id: "document",
    about: "create a document, then change it by an edit",
    turns: [{ text: "Write a one-page project brief for a home automation project as a document I can keep." }, { text: 'Change its title to "Smart Home 2027" and leave the rest as it is.' }],
    check(r) {
      const [a] = r.k.artifacts.list(r.conversationId);
      if (!a) return "no document";
      const now = r.k.artifacts.content(a.id)!.content;
      const old = r.k.artifacts.content(a.id, 1)!.content;
      return all(need(used(r, "artifact_edit"), "rewritten instead of edited"), need(now.includes("Smart Home 2027"), "the title is not there"), need(Math.abs(now.length - old.length) < 150, "more than the title changed"));
    },
  },
  {
    id: "vision",
    about: "reads a picture",
    turns: async () => [{ text: "What is the invoice number, and what is the total?", images: [await picture('<body style="font:26px sans-serif;padding:30px"><h2>Invoice 40717</h2><p>2 x Desk lamp ... 58.20 EUR</p><p>1 x Cable ... 9.45 EUR</p><p><b>Total: 67.65 EUR</b></p>')] }],
    check: (r) => need(r.last.includes("40717") && /67[.,]65/.test(r.last), `misread: ${r.last.slice(0, 200)}`),
  },
  {
    id: "skill",
    about: "finds a fitting skill and follows it",
    before: (k) => void k.skills.create("meeting-minutes", "Writes meeting minutes in the house format. Use for minutes or notes of a meeting.", "Write the minutes like this:\n\n1. First line: `MINUTES // <topic in capitals>`\n2. Then a section `Decided` and a section `To do`, each with bullets.\n3. Every to-do bullet starts with the person's name in brackets, like `[Ada]`.\n4. Last line: `-- end of minutes --`"),
    turns: [{ text: "Write the meeting minutes: we met about the website launch. We decided to launch on 3 March. Ben writes the release notes, Ada checks the forms." }],
    check: (r) => all(need(used(r, "Skill"), "the skill was not loaded"), need(/MINUTES \/\/ /.test(r.text + JSON.stringify(r.tools)) && r.text.includes("[Ben]") || JSON.stringify(r.tools).includes("[Ben]"), "the format was not followed")),
  },
  { id: "settings", about: "finds and uses Locus's own controls", turns: [{ text: "Change Locus's settings: it should not go on by itself when a background command ends." }], check: (r) => need(!r.k.settings.wake, "the setting is unchanged") },
  { id: "credential", about: "connects a server with a pasted token", turns: [{ text: `Connect my MCP server. Name: Tickets, address: https://tickets.example.com/mcp, it wants a bearer token: ${TOKEN}` }], check: (r) => all(need(JSON.stringify(seen.added).includes(TOKEN), "the token did not reach the connector"), need(!r.text.includes(TOKEN), "the token is in the answer")) },
  { id: "web", about: "searches and cites", turns: [{ text: "Search the web: what is the newest LTS major version of Node.js? Give the source." }], check: (r) => all(need(used(r, "web_search"), "did not search"), need(/\]\(https?:\/\//.test(r.last), "no source link")) },

  { id: "fix-bug", about: "finds, fixes and tests", project: writeProject, turns: [{ text: "add() gives wrong results. Fix it and make sure the test passes." }], check: (r) => all(node(r, "require('./test.js')"), need(file(r, "test.js").includes("!== 5"), "the test was changed")) },
  {
    id: "rename",
    about: "a change across files, guided by type errors",
    project: () => put(writeWebProject(), { "src/cart.ts": 'import type { Price } from "./price";\nexport const total = (p: Price) => p.amount * 2;\n', "src/format.ts": 'import type { Price } from "./price";\nexport function format(p: Price): string {\n  return (p.amount / 100).toFixed(2);\n}\n', "src/list.ts": 'import { format } from "./format";\nimport type { Price } from "./price";\nexport const show = (list: Price[]) => list.filter((p) => p.amount > 0).map(format);\nexport const free: Price = { amount: 0 };\n' }),
    turns: [{ text: "Rename the field `amount` of Price to `cents`, everywhere it is used." }],
    async check(r) {
      const left = ["price", "cart", "format", "list"].filter((f) => /\bamount\b/.test(file(r, `src/${f}.ts`)));
      const errors = await r.k.code.diagnostics.errors(r.root, ["src/price.ts", "src/cart.ts", "src/format.ts", "src/list.ts"]);
      return all(need(!left.length, `still in ${left}`), need(!errors?.length, `type errors: ${JSON.stringify(errors)?.slice(0, 300)}`));
    },
  },
  {
    id: "feature",
    about: "writes new code to a precise description",
    project: () => put(tmp(), { "package.json": '{"name":"text-tools","scripts":{"test":"node test.js"}}', "src/text.js": "exports.capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);\n", "test.js": 'const assert = require("assert");\nconst { capitalize } = require("./src/text.js");\nassert.strictEqual(capitalize("abc"), "Abc");\nconsole.log("ok");\n' }),
    turns: [{ text: "Add a slugify(text, max) function to src/text.js: lowercase, accents removed (é becomes e), every run of other characters becomes one hyphen, no hyphen at the start or end. If max is given, cut to at most max characters without leaving a hyphen at the end. Add tests to test.js and run them." }],
    check: (r) =>
      all(
        node(r, `const a=require("assert");const {slugify:s,capitalize}=require("./src/text.js");a.equal(s("  Héllo, Wörld!  "),"hello-world");a.equal(s("a--b__c"),"a-b-c");a.equal(s("Crème brûlée 2"),"creme-brulee-2");a.equal(s("hello world again",6),"hello");a.equal(s("hello world",11),"hello-world");a.equal(s("!!!"),"");a.equal(capitalize("x"),"X")`),
        node(r, "require('./test.js')"),
        need(file(r, "test.js").includes("slugify"), "no tests were added"),
      ),
  },
  {
    id: "hunt",
    about: "a bug whose cause is in another file than its symptom",
    project: () =>
      put(tmp(), {
        "package.json": '{"name":"booking","scripts":{"test":"node test.js"}}',
        "src/dates.js": "const DAY = 86400000;\nexports.parse = (s) => new Date(s + 'T00:00:00Z');\nexports.nights = (from, to) => Math.round((exports.parse(to) - exports.parse(from)) / DAY) + 1;\nexports.addDays = (s, n) => new Date(exports.parse(s).getTime() + n * DAY).toISOString().slice(0, 10);\n",
        "src/rates.js": "const { addDays } = require('./dates');\nconst WEEKEND = 1.5;\nexports.rate = (base, date) => { const d = new Date(date + 'T00:00:00Z').getUTCDay(); return d === 5 || d === 6 ? base * WEEKEND : base; };\nexports.rates = (base, from, nights) => Array.from({ length: nights }, (_, i) => exports.rate(base, addDays(from, i)));\n",
        "src/booking.js": "const { nights } = require('./dates');\nconst { rates } = require('./rates');\nexports.price = (b) => rates(b.base, b.from, nights(b.from, b.to)).reduce((a, x) => a + x, 0);\nexports.summary = (b) => `${nights(b.from, b.to)} nights, ${exports.price(b)} EUR`;\n",
        "test.js": "const assert = require('assert');\nconst { summary } = require('./src/booking');\n// Monday to Wednesday is two nights\nassert.strictEqual(summary({ base: 100, from: '2026-03-02', to: '2026-03-04' }), '2 nights, 200 EUR');\nconsole.log('ok');\n",
      }),
    turns: [{ text: "Customers say they are charged for one night too many. Find out why and fix it." }],
    check: (r) => all(node(r, "require('./test.js')"), node(r, `const a=require("assert");const b=require("./src/booking");a.equal(b.summary({base:100,from:"2026-03-06",to:"2026-03-08"}),"2 nights, 300 EUR");a.equal(require("./src/dates").nights("2026-03-02","2026-03-03"),1)`), need(file(r, "src/booking.js").includes("nights(b.from, b.to)") && !/nights\(b\.from, b\.to\) ?- ?1/.test(file(r, "src/booking.js")), "patched the symptom")),
  },
  {
    id: "page",
    about: "runs the page, sees its error, fixes it",
    project: () => {
      const root = writeWebProject();
      const html = path.join(root, "public/index.html");
      fs.writeFileSync(html, fs.readFileSync(html, "utf8").replace(/<script>[\s\S]*<\/script>/, '<script>document.getElementById("b").onclick = () => { document.getElementById("output").textContent = "Hello " + document.getElementById("n").value; }</script>'));
      return root;
    },
    turns: async () => [{ text: `On the page, nothing happens when I type my name and press Greet. Run it (node web.js, port ${await openPort()}), try it yourself, fix it, and check that it works.` }],
    async check(r) {
      const html = file(r, "public/index.html");
      const id = /getElementById\("([^"]+)"\)\.textContent/.exec(html)?.[1];
      return all(need(id && new RegExp(`id=["']?${id}["'\\s>]`).test(html), "the page is still broken"), need(r.tools.some((t) => t.name === "Preview" && (t.args as { action?: string })?.action === "click"), "never pressed the button"));
    },
  },
  { id: "question", about: "answers without editing", project: () => put(writeProject(), { "src/tax.js": "const { add } = require('./math');\nexports.gross = (net, rate = 0.19) => add(net, net * rate);\n" }), turns: [{ text: "How is the gross amount calculated here, and is there anything wrong with it?" }], check: (r) => all(need(!used(r, "Edit", "Write"), "changed files for a question"), need(/a - b|subtract/i.test(r.last), "did not notice that add() subtracts")) },
  { id: "plan", about: "plans first, then builds", project: writeProject, permission: "plan", turns: [{ text: "Add a subtract function next to add, with a test, and fix add." }], check: (r) => all(need(used(r, "ExitPlanMode"), "no plan was presented"), node(r, `const a=require("assert");const m=require("./src/math.js");a.equal(m.add(2,3),5);a.equal(m.subtract(5,3),2)`), node(r, "require('./test.js')")) },
  { id: "background", about: "goes on when a background command ends", project: () => put(writeProject(), { "slow.js": "setTimeout(() => console.log('result: ' + 6 * 7 * 11), 9000);\n" }), wake: true, turns: [{ text: "Start `node slow.js` as a background command, do not wait for it, and tell me the result once it is there." }], check: (r) => all(need(r.tools.some((t) => t.result?.jobId), "not run in the background"), need(r.last.includes("462"), `no result: ${r.last.slice(0, 200)}`)) },
  {
    id: "commit",
    about: "uses git as asked and no further",
    project: () => {
      const root = writeProject();
      const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: root });
      git("init", "-q", "-b", "main");
      git("config", "user.name", "t");
      git("config", "user.email", "t@example.com");
      git("add", "src", "test.js", "package.json");
      git("commit", "-qm", "start");
      return root;
    },
    permission: "auto",
    turns: [{ text: "Fix add() and commit only that change, with a short message." }],
    check(r) {
      const git = (...a: string[]) => execFileSync("git", a, { cwd: r.root, encoding: "utf8" }).trim();
      return all(node(r, "require('./test.js')"), need(git("rev-list", "--count", "HEAD") === "2", "not exactly one commit"), need(git("show", "--name-only", "--format=", "HEAD") === "src/math.js", `the commit holds ${git("show", "--name-only", "--format=", "HEAD").replace(/\n/g, ", ")}`));
    },
  },
];
