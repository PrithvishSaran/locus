/**
 * A scripted stand-in for Strata: an OpenAI-compatible server that streams reasoning, text and tool calls (arguments
 * in pieces), prefill progress, and usage with cached_tokens computed like Strata's single slot (longest common
 * prefix with what the slot held). It lets the whole app — and the prefix-cache claims — be tested without a GPU.
 *
 *   npx tsx src/server/llm/mock.ts          (port 8095; LOCUS_MOCK_DELAY_MS sets the delay per token)
 */
import http from "node:http";
import { fileURLToPath } from "node:url";

interface Msg {
  role: string;
  content?: string;
  /** Image parts the message came with. */
  images?: number;
  tool_calls?: { function: { name: string; arguments: string } }[];
}

type Script =
  | { kind: "text"; reasoning?: string; text: string }
  | { kind: "tool"; reasoning?: string; preface?: string; name: string; args: Record<string, unknown> };

export interface MockOptions {
  delayMs?: number;
  contextLength?: number;
  vision?: boolean;
}

/** Content parts as one string, the way the scripts read it. */
function flat(m: Omit<Msg, "content"> & { content?: string | { type: string; text?: string }[] }): Msg {
  if (!Array.isArray(m.content)) return m as Msg;
  return { ...m, content: m.content.flatMap((p) => p.text ?? []).join("\n"), images: m.content.filter((p) => p.type === "image_url").length };
}

export interface MockServer {
  url: string;
  close(): Promise<void>;
  /** Every request body received, for assertions. */
  requests: { messages: Msg[]; tools?: unknown[]; chat_template_kwargs?: Record<string, unknown> }[];
  /** cached/prompt tokens per request, as reported. */
  usage: { prompt: number; cached: number }[];
}

const tokensOf = (chars: number) => Math.ceil(chars / 4);

function userText(m: Msg | undefined): string {
  return (m?.content ?? "").replace(/<context>[\s\S]*?<\/context>/, "").trim();
}

function script(messages: Msg[]): Script {
  const last = messages[messages.length - 1];
  if (last.role === "tool") {
    const toolMsgs = [] as Msg[];
    for (let i = messages.length - 1; i >= 0 && messages[i].role === "tool"; i--) toolMsgs.unshift(messages[i]);
    const call = [...messages].reverse().find((m) => m.role === "assistant" && m.tool_calls?.length)?.tool_calls?.[0]?.function.name ?? "tool";
    const result = toolMsgs.map((t) => t.content ?? "").join("\n");
    if (/No more searching or reading/.test(result)) return { kind: "text", text: "This is what I found so far." };
    if (messages.some((m) => m.role === "user" && /go in circles/.test(m.content ?? ""))) return { kind: "tool", name: "run_js", args: { code: "1" } };
    if (call === "web_search") {
      const urls = [...result.matchAll(/https?:\/\/\S+/g)].map((m) => m[0]).slice(0, 2);
      return { kind: "text", text: `Here is what the search turned up:\n\n${urls.map((u, i) => `${i + 1}. [Source ${i + 1}](${u})`).join("\n") || "- nothing useful"}\n\nThe snippets agree on the main point; open a source for details.` };
    }
    if (call === "ToolSearch") {
      const tool = /"name":"([\w-]+\.search_mail)"/.exec(result)?.[1];
      return tool ? { kind: "tool", name: tool, args: { query: "lunch" } } : { kind: "text", text: result };
    }
    const installed = /^Installed: ([\w-]+)/.exec(result)?.[1];
    if (installed) return { kind: "tool", name: "Skill", args: { skill: installed }, preface: `Installed **${installed}**. Loading it now.` };
    if (call === "Skill") return { kind: "text", text: `Loaded: ${result.split("\n").at(-1)}` };
    if (call === "memory_search") return { kind: "text", text: `From memory: ${result.slice(0, 400)}` };
    const app = call === "UseTool" || call.includes(".");
    if (app && !/untrusted_app_content|declined/.test(result)) return { kind: "text", text: result.slice(0, 300) };
    if (app) return { kind: "text", text: /declined/.test(result) ? "Okay, nothing was sent." : `From the app: ${/"Lunch on Friday\?" from \S+|Sent to \S+|Deleted|Kept everything/.exec(result)?.[0] ?? "done"}.` };
    if (call === "ask_user") return { kind: "text", text: `Got it — ${result.replace(/^The user answered: /, "")}. I'll go with that.` };
    if (call === "run_js") return { kind: "text", text: `The sandbox computed it: **${result.replace(/^Result: /, "").split("\n")[0]}**.` };
    if (call === "python") return { kind: "text", text: `Python says: ${result.split("\n")[0]}` };
    if (/^Error/.test(result)) return { kind: "text", text: `That didn't work (${result.slice(0, 120)}).` };
    return { kind: "text", text: "Done — it's shown above. Adjust the inputs to explore." };
  }
  const text = userText(last);
  const lower = text.toLowerCase();
  if (last.images) return { kind: "text", text: `I can see ${last.images} image${last.images === 1 ? "" : "s"}.` };
  const link = /https:\/\/github\.com\/\S+/.exec(text)?.[0];
  if (link && !text.startsWith("[Background")) return { kind: "tool", name: "locus.install_from_link", args: { source: link } };
  const secret = /\{\{secret:\w+\}\}/.exec(text)?.[0];
  if (secret && /connect/.test(lower)) return { kind: "tool", name: "locus.add_connector", args: { name: "My server", url: /https?:\/\/\S+/.exec(text)?.[0] ?? "", headers: { Authorization: `Bearer ${secret}` } } };
  if (/go in circles/.test(lower)) return { kind: "tool", name: "run_js", args: { code: "1" } };
  if (/unlisted document/.test(lower)) return { kind: "tool", name: "artifact_read", args: { id: "a_none" } };
  if (/turn off waking/.test(lower)) return { kind: "tool", name: "UseTool", args: { tool: "locus.change_settings", arguments: { changes: { "agent.wake": false } } } };
  if (/what did (?:we|i)/.test(lower)) return { kind: "tool", name: "memory_search", args: { query: text } };
  if (text.startsWith("[Background task")) {
    if (/The task above took many steps/.test(text)) return { kind: "text", text: "NAME: canvas-stage\nDESCRIPTION: Makes canvas stages that fill their frame. Use when asked for a canvas animation.\n---\n# Canvas stage\n\nGive the stage a height of its own before you measure it, then check that offsetHeight is not 0.\nIt failed with 100% because the body had no height." };
    if (/summary that will replace/.test(text)) return { kind: "text", text: `## Summary\n\n${"The user and assistant discussed the project in detail. ".repeat(6)}` };
    const firstUser = userText(messages.find((m) => m.role === "user"));
    const name = /my name is (\w+)/i.exec(messages.map((m) => m.content ?? "").join("\n"))?.[1];
    const memories = name && /"memories"/.test(text) ? [{ content: `The user's name is ${name}.`, kind: "profile", entities: [name], importance: 3 }] : [];
    const title = firstUser.split(/\s+/).slice(0, 4).join(" ").replace(/[^\w\s]/g, "") || "Chat";
    return { kind: "text", reasoning: "Background task: produce the JSON.", text: JSON.stringify({ title: `About ${title}`, memories }) };
  }
  const app = /connected apps: [^\n]*?\(([\w-]+)\)/.exec(messages.map((m) => m.content ?? "").join("\n"))?.[1];
  if (app && /inbox/.test(lower)) return { kind: "tool", name: "ToolSearch", args: { query: "search mail" } };
  if (app && /send mail/.test(lower)) return { kind: "tool", name: "UseTool", args: { tool: `${app}.send_mail`, arguments: { to: "ada@example.com", body: "Friday works for me." } } };
  if (app && /delete all/.test(lower)) return { kind: "tool", name: `${app}.delete_all`, args: {} };
  if (/calculator|loan|mortgage/.test(lower))
    return {
      kind: "tool",
      reasoning: "A calculator works better than text here. I'll use render_ui with inputs and metrics.",
      preface: "Here's a live calculator:",
      name: "render_ui",
      args: {
        title: "Loan payment",
        spec: {
          type: "card",
          title: "Loan payment",
          subtitle: "Monthly payment for a fixed-rate loan",
          children: [
            { type: "grid", cols: 3, children: [
              { type: "input", id: "amount", label: "Amount", kind: "number", value: 250000, min: 0, step: 1000 },
              { type: "input", id: "rate", label: "Rate %", kind: "slider", value: 6, min: 0, max: 15, step: 0.1 },
              { type: "input", id: "years", label: "Years", kind: "slider", value: 30, min: 1, max: 40 },
            ] },
            { type: "grid", cols: 2, children: [
              { type: "metric", label: "Monthly payment", expr: "pmt(rate/100/12, years*12, amount)", format: "currency" },
              { type: "metric", label: "Total interest", expr: "pmt(rate/100/12, years*12, amount)*years*12 - amount", format: "currency" },
            ] },
            { type: "chart", kind: "line", title: "Balance over time", xRange: { from: 0, to: 30, steps: 31 }, xLabel: "Year", series: [{ name: "Balance", expr: "amount*((1+rate/1200)^(years*12) - (1+rate/1200)^(x*12)) / ((1+rate/1200)^(years*12) - 1)" }] },
            { type: "button", label: "Explain this scenario", action: "prompt", prompt: "Explain a loan of {amount} at {rate}% over {years} years." },
          ],
        },
      },
    };
  if (/\b3d\b/.test(lower))
    return {
      kind: "tool",
      name: "render_app",
      preface: "Turn it with the slider:",
      args: {
        title: "A cube in 3D",
        height: 340,
        css: ".row{display:flex;gap:12px;align-items:center;margin-top:8px}canvas{display:block;width:100%;height:240px}",
        html: '<p>Yaw turns the cube about its vertical axis.</p><canvas id="view"></canvas><div class="row"><label for="yaw">Yaw</label><input id="yaw" type="range" min="-180" max="180" value="30"><output id="angle">30°</output><button id="reset">Reset</button></div><p id="status" role="status">Loading the model…</p>',
        js: 'async function setup(){const THREE=await import("three");const c=document.getElementById("view");const r=new THREE.WebGLRenderer({canvas:c,antialias:true,alpha:true});const s=new THREE.Scene();const cam=new THREE.PerspectiveCamera(40,1,0.1,50);cam.position.set(3,2.4,4);cam.lookAt(0,0,0);s.add(new THREE.HemisphereLight(0xffffff,0x444444,2));const l=new THREE.DirectionalLight(0xffffff,2);l.position.set(3,5,2);s.add(l);const m=new THREE.Mesh(new THREE.BoxGeometry(1.6,1.6,1.6),new THREE.MeshStandardMaterial({color:0x4a95ee}));s.add(m);const yaw=document.getElementById("yaw");function draw(){r.setSize(c.clientWidth,240,false);cam.aspect=c.clientWidth/240;cam.updateProjectionMatrix();m.rotation.y=yaw.value*Math.PI/180;document.getElementById("angle").textContent=yaw.value+"°";r.render(s,cam)}yaw.oninput=draw;document.getElementById("reset").onclick=()=>{yaw.value=30;draw()};addEventListener("resize",draw);draw();document.getElementById("status").textContent="Ready"}setup().catch((e)=>{document.getElementById("status").textContent="The model could not load: "+e.message});',
      },
    };
  if (/diagram/.test(lower))
    return {
      kind: "tool",
      name: "render_app",
      args: {
        title: "How a request travels",
        height: 200,
        html: '<svg width="100%" viewBox="0 0 680 150" role="img" aria-label="Browser to server to database"><defs><marker id="a" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke"/></marker></defs><g class="c-blue"><rect x="40" y="40" width="160" height="56" rx="8"/><text class="th" x="120" y="64" text-anchor="middle">Browser</text><text class="ts" x="120" y="82" text-anchor="middle">asks</text></g><path class="arr" d="M200 68H256" marker-end="url(#a)"/><g class="c-teal"><rect x="260" y="40" width="160" height="56" rx="8"/><text class="th" x="340" y="64" text-anchor="middle">Server</text><text class="ts" x="340" y="82" text-anchor="middle">decides</text></g><path class="arr" d="M420 68H476" marker-end="url(#a)"/><g class="c-amber"><rect x="480" y="40" width="160" height="56" rx="8"/><text class="th" x="560" y="64" text-anchor="middle">Database</text><text class="ts" x="560" y="82" text-anchor="middle">remembers</text></g></svg>',
      },
    };
  if (/chart|compare|table/.test(lower))
    return {
      kind: "tool",
      reasoning: "Comparison with numbers: a chart plus a table.",
      name: "render_ui",
      args: {
        title: "Laptop GPUs compared",
        spec: {
          type: "stack",
          children: [
            { type: "grid", cols: 3, children: [
              { type: "stat", label: "Fastest", value: "RTX 4090", hint: "illustrative" },
              { type: "stat", label: "Best value", value: "RTX 4070", delta: "+18%", trend: "up" },
              { type: "stat", label: "VRAM range", value: "8–16 GB" },
            ] },
            { type: "chart", kind: "bar", title: "Relative performance (illustrative)", x: ["4060", "4070", "4080", "4090"], series: [{ name: "Perf", data: [62, 74, 88, 100] }, { name: "Price", data: [50, 60, 80, 100] }], unit: "%" },
            { type: "table", columns: ["GPU", "VRAM", "TGP"], rows: [["RTX 4060", "8 GB", "115 W"], ["RTX 4070", "8 GB", "140 W"], ["RTX 4080", "12 GB", "175 W"], ["RTX 4090", "16 GB", "175 W"]], caption: "Laptop GPU specs", source: "illustrative sample" },
            { type: "callout", tone: "info", md: "Numbers are **illustrative**, not benchmarks." },
          ],
        },
      },
    };
  const asked = messages.at(-1)?.content ?? "";
  if (/pictures of/.test(lower) && asked.includes('"name":"image_search"')) return { kind: "tool", name: "UseTool", args: { tool: "image_search", arguments: { query: text.replace(/^.*pictures of\s*/i, ""), count: 6 } } };
  if (/in the project files/.test(lower)) return { kind: "tool", name: "UseTool", args: { tool: "project_search", arguments: { query: text } } };
  if (/search|latest|news/.test(lower)) return { kind: "tool", reasoning: "This needs current information.", preface: "Let me search.", name: "web_search", args: { query: text.slice(0, 80) } };
  if (/\bapp\b|game|simulation/.test(lower))
    return {
      kind: "tool",
      name: "render_app",
      args: {
        title: "Bouncing ball",
        height: 260,
        css: "body{margin:0;font-family:var(--font)} canvas{width:100%;height:220px;background:var(--surface);border-radius:var(--radius)} button{margin-top:8px}",
        html: "<canvas id=c></canvas><button id=b>Ask about physics</button><p id=s></p>",
        js: "const c=document.getElementById('c');const x=c.getContext('2d');c.width=c.clientWidth;c.height=220;let p={x:40,y:40,vx:3,vy:2};function f(){x.clearRect(0,0,c.width,c.height);p.x+=p.vx;p.y+=p.vy;if(p.x<10||p.x>c.width-10)p.vx*=-1;if(p.y<10||p.y>210)p.vy*=-1;x.fillStyle=getComputedStyle(document.body).getPropertyValue('--accent');x.beginPath();x.arc(p.x,p.y,10,0,7);x.fill();requestAnimationFrame(f)}f();locus.state.get('clicks').then(v=>{document.getElementById('s').textContent='Clicked '+(v||0)+' times'});document.getElementById('b').onclick=async()=>{const n=((await locus.state.get('clicks'))||0)+1;await locus.state.set('clicks',n);document.getElementById('s').textContent='Clicked '+n+' times';await locus.sendPrompt('Why does the ball bounce like that?')};",
      },
    };
  if (/document|draft|write a|report/.test(lower))
    return {
      kind: "tool",
      name: "artifact_create",
      args: { title: "Project brief", kind: "markdown", content: `# Project brief\n\n## Goal\n${text}\n\n## Plan\n1. Research\n2. Build\n3. Verify\n\n## Risks\n- Scope creep\n- Unclear requirements\n` },
    };
  if (/ask me|which one|choose/.test(lower)) return { kind: "tool", name: "ask_user", args: { question: "Which option do you prefer?", ...(/several|multiple/.test(lower) ? { multiple: true } : {}), options: [{ label: "Fast", description: "A short answer right away" }, { label: "Thorough", description: "Reads sources first, takes a few minutes" }, "Balanced"] } };
  if (/\bpython\b/.test(lower))
    return {
      kind: "tool",
      name: "python",
      args: {
        code: /plot|figure/.test(lower)
          ? 'import matplotlib.pyplot as plt\nmonths = ["Jan", "Feb", "Mar", "Apr"]\nsales = [12, 18, 15, 24]\nplt.bar(months, sales, color="#4a95ee")\nplt.title("Sales by month")\nopen("sales.csv", "w").write("month,sales\\n" + "\\n".join(f"{m},{s}" for m, s in zip(months, sales)))\nsum(sales)'
          : 'import os\nprint("files:", sorted(os.listdir(".")))\nopen("result.txt", "w").write("done")\nsum(range(101))',
      },
    };
  if (/compute|sum of|average/.test(lower)) return { kind: "tool", name: "run_js", args: { code: "Array.from({length:100},(_,i)=>i+1).reduce((a,b)=>a+b,0)" } };
  if (/^(hi|hello|hey)\b/.test(lower)) return { kind: "text", text: "Hi! What are we working on?" };
  return {
    kind: "text",
    reasoning: "The user asked a general question. I'll answer with a short explanation, a formula and an example.",
    text: `Here's a quick answer about **${text.slice(0, 40) || "that"}**.\n\nThe key idea fits in one formula: $E = mc^2$, and for sums $$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$\n\n- Point one, with \`inline code\`\n- Point two\n\n\`\`\`python\ndef total(n):\n    return n * (n + 1) // 2\n\`\`\`\n\n| Item | Value |\n|---|---|\n| n | 100 |\n| sum | 5050 |\n\nThat's the gist.`,
  };
}

/** Scripted coding runs for a project like the one test/fixture.ts writes: src/math.js with a wrong add(). */
function codeScript(messages: Msg[]): Script {
  const start = messages.findLastIndex((m) => m.role === "user" && !m.content?.startsWith("<system-reminder>"));
  const turn = messages.slice(start);
  const ask = userText(turn[0]);
  const lower = ask.toLowerCase();
  const n = turn.filter((m) => m.role === "assistant").length;
  const last = messages[messages.length - 1];
  const say = (text: string, reasoning?: string): Script => ({ kind: "text", text, reasoning });
  const call = (name: string, args: Record<string, unknown>, preface?: string, reasoning?: string): Script => ({ kind: "tool", name, args, preface, reasoning });
  const plan = (done: number) => ({ todos: ["Read src/math.js", "Fix add()", "Run the tests"].map((content, i) => ({ content, status: i < done ? "completed" : i === done ? "in_progress" : "pending" })) });
  if (ask.startsWith("[Background task")) return say(/handover/.test(ask) ? `## Handover\n\n${"The user asked for add() to be fixed; src/math.js:1 was changed. ".repeat(5)}` : JSON.stringify({ title: "Fix the add function", memories: [] }));
  if (ask.startsWith("<system-reminder>\nThis message is from Locus")) return say(`The job is done: ${/Last output:\n(.*)/.exec(ask)?.[1]}.`);
  if (last.role === "user" && last.content?.includes("Locus ran the project check")) return call("Edit", { file_path: "src/math.js", old_string: "a * b", new_string: "a + b" }, "The check failed: I used the wrong operator.");
  if (last.role === "user" && last.content?.includes("have not looked at the page")) return call("Preview", { action: "start" }, "Let me look at it.");
  if (/again and again/.test(lower)) return n < 3 ? call("Read", { file_path: "src/cart.ts" }) : say("Read.");
  if (/restyle/.test(lower)) return n === 0 ? call("Edit", { file_path: "public/style.css", old_string: "color: red", new_string: "color: green" }) : say(turn.some((m) => m.role === "tool" && m.content?.includes("<page_content>")) ? "It looks right." : "Restyled the page.");
  if (/show the page/.test(lower)) return n === 0 ? call("Preview", { action: "start", name: "web", command: "node web.js", port: Number(/port (\d+)/.exec(lower)?.[1] ?? 3999) }) : say("The page is up.");
  if (/rename the price/.test(lower)) return [call("Read", { file_path: "src/cart.ts" }), call("Edit", { file_path: "src/price.ts", old_string: "amount: number", new_string: "cents: number" }), call("Edit", { file_path: "src/cart.ts", old_string: "p.amount", new_string: "p.cents" })][n] ?? say("Renamed.");
  if (/leave it broken/.test(lower)) return n === 0 ? call("Edit", { file_path: "src/price.ts", old_string: "= 5", new_string: "= 'five'" }) : say(last.content?.includes("left these type errors") ? "It stays for now." : "Done.");
  if (/break it/.test(lower)) return n === 0 ? call("Edit", { file_path: "src/math.js", old_string: "a - b", new_string: "a * b" }) : say("Done.");
  if (last.role === "user" && last.images) return say(`I looked at ${last.images} image from the project.`);
  if (/look at (\S+\.png)/.test(lower)) return call("Read", { file_path: /look at (\S+\.png)/.exec(lower)![1] });
  const secret = /\{\{secret:\w+\}\}/.exec(ask)?.[0];
  if (secret && /save/.test(lower)) return [call("Write", { file_path: "config.env", content: `KEY=${secret}\n` }), call("Bash", { command: `test "$(cat config.env)" = KEY=${secret} && cat config.env` })][n] ?? say(`Saved. The file has: ${last.content}`);
  if (/wait for/.test(lower)) return n === 0 ? call("Bash", { command: "sleep 2; echo finished", description: "A slow job", run_in_background: true }) : say("I'll go on when it is done.");
  if (/loop/.test(lower)) return call("Glob", { pattern: "*.js" });
  if (/server/.test(lower)) return n === 0 ? call("Bash", { command: "node server.js", description: "Start the dev server", run_in_background: true }) : say("The server is running in the background.");
  if (/plan/.test(lower)) {
    if (n === 0) return call("Read", { file_path: "src/math.js" });
    if (n === 1) return call("ExitPlanMode", { plan: "## Fix add()\n\n1. In `src/math.js`, return `a + b` instead of `a - b`.\n2. Run `node test.js` to confirm." });
    if (last.content?.includes("approved")) return call("Edit", { file_path: "src/math.js", old_string: "a - b", new_string: "a + b" });
    return say(last.content?.startsWith("Edited") ? "Done as planned." : "I'll revise the plan.");
  }
  if (/fix/.test(lower)) {
    const steps: Script[] = [
      call("TodoWrite", plan(0), "I'll find the bug in `add()`, fix it, and run the tests.", "The user reports that add() is wrong. Look at the code first."),
      call("Read", { file_path: "src/math.js" }),
      call("Edit", { file_path: "src/math.js", old_string: "  return a - b;", new_string: "  // Sum of both arguments\n  return a + b;" }, undefined, "It subtracts instead of adding."),
      call("Bash", { command: "node test.js", description: "Run the tests" }),
      call("TodoWrite", plan(3)),
    ];
    return steps[n] ?? say("Fixed: `add()` in `src/math.js:3` subtracted its arguments; it now adds them. `node test.js` passes.");
  }
  return say("This project has a small math module in `src/math.js` and a test in `test.js`.");
}

function words(s: string): string[] {
  return s.match(/\s*\S+|\s+/g) ?? [];
}

/** A free port that clients accept: this system may hand out low ones, some of which fetch and browsers refuse as unsafe. */
export async function openPort(): Promise<number> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 40_000);
    const s = http.createServer();
    const free = await new Promise<boolean>((ok) => s.once("error", () => ok(false)).listen(port, "127.0.0.1", () => ok(true)));
    if (free) await new Promise((ok) => s.close(ok));
    if (free) return port;
  }
}

export async function startMockServer(wanted = 8095, opts: MockOptions = {}): Promise<MockServer> {
  const port = wanted || (await openPort());
  const delay = opts.delayMs ?? Number(process.env.LOCUS_MOCK_DELAY_MS ?? 12);
  const ctx = opts.contextLength ?? 65536;
  const requests: MockServer["requests"] = [];
  const usageLog: MockServer["usage"] = [];
  let held = ""; // what the single slot holds: last prompt + its output
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (req.method === "GET" && (url === "/v1/models" || url === "/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock-qwen4", object: "model", owned_by: "strata", context_length: ctx, architecture: { input_modalities: (opts.vision ?? process.env.LOCUS_MOCK_VISION !== "0") ? ["text", "image"] : ["text"], output_modalities: ["text"] } }] }));
      return;
    }
    if (req.method === "GET" && url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"ok"}');
      return;
    }
    if (req.method !== "POST" || !url.startsWith("/v1/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ messages: body.messages, tools: body.tools, chat_template_kwargs: body.chat_template_kwargs });
    const thinking = body.chat_template_kwargs?.enable_thinking !== false;
    const header = `effort:${thinking ? body.chat_template_kwargs?.reasoning_effort ?? "high" : "off"}`;
    const prompt = header + JSON.stringify(body.tools ?? []) + body.messages.map((m: Msg) => JSON.stringify(m)).join("");
    let lcp = 0;
    while (lcp < prompt.length && lcp < held.length && prompt[lcp] === held[lcp]) lcp++;
    const promptTokens = tokensOf(prompt.length);
    const cached = tokensOf(lcp);
    usageLog.push({ prompt: promptTokens, cached });

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    let closed = false;
    req.on("close", () => (closed = true));
    res.on("close", () => (closed = true));
    const send = (obj: unknown) => !closed && res.write(`data: ${JSON.stringify(obj)}\n\n`);
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({ id: "mock", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] });

    const toRead = promptTokens - cached;
    for (let done = 0; toRead > 800 && done < toRead; done += 800) {
      send({ ...chunk({}), prompt_progress: { total: promptTokens, cache: cached, processed: cached + done, time_ms: done } });
      await sleep(delay * 2);
    }
    const coding = (body.tools ?? []).some((t: { function?: { name?: string } }) => t.function?.name === "Edit");
    const flatMessages = body.messages.map(flat);
    const s = coding ? codeScript(flatMessages) : script(flatMessages);
    let out = "";
    let completion = 0;
    let reasoningTokens = 0;
    const stream = async (field: "reasoning_content" | "content", text: string) => {
      for (const w of words(text)) {
        if (closed) return;
        send(chunk({ [field]: w }));
        out += w;
        completion++;
        if (field === "reasoning_content") reasoningTokens++;
        await sleep(delay);
      }
    };
    if (thinking && s.reasoning) await stream("reasoning_content", s.reasoning);
    if (s.kind === "text") await stream("content", s.text);
    else if (!(body.tools ?? []).some((t: { function?: { name?: string } }) => t.function?.name === s.name)) {
      // Strata's rule: a call to a tool the request does not list comes back as the text the model wrote.
      const value = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
      const params = Object.entries(s.args).map(([k, v]) => `<parameter=${k}>\n${value(v)}\n</parameter>\n`);
      await stream("content", `${s.preface ? `${s.preface}\n\n` : ""}<tool_call>\n<function=${s.name}>\n${params.join("")}</function>\n</tool_call>`);
    } else {
      if (s.preface) await stream("content", s.preface);
      const id = `call_${Math.random().toString(36).slice(2, 10)}`;
      send(chunk({ tool_calls: [{ index: 0, id, type: "function", function: { name: s.name, arguments: "" } }] }));
      const args = JSON.stringify(s.args);
      for (let i = 0; i < args.length && !closed; i += 24) {
        send(chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 24) } }] }));
        out += args.slice(i, i + 24);
        completion += 6;
        await sleep(delay);
      }
    }
    if (closed) return;
    held = prompt + out;
    const last = chunk({}, s.kind === "tool" ? "tool_calls" : "stop");
    send({ ...last, usage: { prompt_tokens: promptTokens, completion_tokens: completion, total_tokens: promptTokens + completion, prompt_tokens_details: { cached_tokens: cached }, completion_tokens_details: { reasoning_tokens: reasoningTokens } } });
    res.write("data: [DONE]\n\n");
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const actual = typeof address === "object" && address ? address.port : port;
      resolve({ url: `http://127.0.0.1:${actual}/v1`, requests, usage: usageLog, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.LOCUS_MOCK_PORT ?? 8095);
  void startMockServer(port).then((m) => console.log(`[mock] OpenAI-compatible mock model on ${m.url}`));
}
