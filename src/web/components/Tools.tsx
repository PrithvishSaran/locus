import { useEffect, useRef, useState } from "react";
import type { Part } from "../../shared/protocol";
import { respond } from "../actions";
import { store, useStore } from "../store";
import { Counts, Diff } from "./Diff";
import { Icon, type IconName } from "./icons";
import { Markdown } from "./Markdown";
import { Pictures } from "./Pictures";

export type ToolPart = Extract<Part, { type: "tool" }>;

const TOOLS: Record<string, { doing: string; done: string; icon: IconName }> = {
  web_search: { doing: "Searching the web", done: "Searched the web", icon: "globe" },
  web_fetch: { doing: "Reading a page", done: "Read a page", icon: "globe" },
  run_js: { doing: "Running code", done: "Ran code", icon: "terminal" },
  python: { doing: "Running Python", done: "Ran Python", icon: "terminal" },
  artifact_create: { doing: "Writing", done: "Created", icon: "doc" },
  artifact_edit: { doing: "Editing a document", done: "Edited", icon: "edit" },
  artifact_read: { doing: "Opening a document", done: "Opened", icon: "doc" },
  memory_search: { doing: "Checking memory", done: "Checked memory", icon: "memory" },
  memory_save: { doing: "Saving to memory", done: "Remembered", icon: "memory" },
  read_blob: { doing: "Reading stored output", done: "Read stored output", icon: "doc" },
  render_ui: { doing: "Building a view", done: "View", icon: "doc" },
  render_app: { doing: "Building", done: "App", icon: "doc" },
  image_search: { doing: "Finding pictures", done: "Found pictures", icon: "image" },
  project_search: { doing: "Searching the project files", done: "Searched the project files", icon: "search" },
  ask_user: { doing: "Asking you", done: "Asked you", icon: "alert" },
  ToolSearch: { doing: "Looking for a tool", done: "Looked for a tool", icon: "plug" },
  UseTool: { doing: "Using", done: "Used", icon: "plug" },
  Read: { doing: "Reading", done: "Read", icon: "file" },
  Glob: { doing: "Finding files", done: "Found files", icon: "search" },
  Grep: { doing: "Searching", done: "Searched", icon: "search" },
  Edit: { doing: "Editing", done: "Edited", icon: "edit" },
  Write: { doing: "Writing", done: "Wrote", icon: "edit" },
  Bash: { doing: "Running", done: "Ran", icon: "terminal" },
  BashOutput: { doing: "Checking a command", done: "Checked a command", icon: "terminal" },
  Preview: { doing: "Looking at the page", done: "Looked at the page", icon: "globe" },
  Skill: { doing: "Loading a skill", done: "Loaded skill", icon: "doc" },
  TodoWrite: { doing: "Updating the task list", done: "Updated the task list", icon: "list" },
  ExitPlanMode: { doing: "Writing the plan", done: "Plan", icon: "list" },
  project_check: { doing: "Running the project check", done: "Project check passed", icon: "shield" },
};
/** Tools of connected apps and Locus's own controls go by "app.tool". */
const isApp = (name: string) => name === "UseTool" || name.includes(".");
const info = (name: string) => TOOLS[isApp(name) ? "UseTool" : name] ?? { doing: `Using ${name}`, done: `Used ${name}`, icon: "gear" as IconName };

/** Locus's own tools that go through UseTool are named for what they do. */
const nameOf = (p: ToolPart) => {
  const inner = p.name === "UseTool" ? String((p.args as { tool?: string } | undefined)?.tool ?? "") : "";
  return inner in TOOLS ? inner : p.name;
};

/** Calls that show something themselves; all others fold into one line of the work log. */
export const SHOWN = new Set(["render_ui", "render_app", "ask_user", "ExitPlanMode", "artifact_create", "artifact_edit"]);

/** Opens what a search result is in. */
function useFound(ids: string[], open: () => void) {
  const focus = useStore((s) => (s.focus?.callId && ids.includes(s.focus.callId) ? s.focus : null));
  useEffect(() => void (focus && open()), [focus]);
}

export const isBusy = (p: ToolPart) => p.status === "streaming" || p.status === "running";

/** What a call is writing while its arguments still arrive: a file, a document, code. */
function writingOf(p: ToolPart): string {
  if (p.status !== "streaming") return "";
  const a = (p.args ?? {}) as Record<string, unknown>;
  if (p.name === "Edit" || p.name === "Write" || p.name === "artifact_create") return String(a.new_string ?? a.content ?? "");
  if (p.name === "artifact_edit") return String((a.edits as { new?: string }[] | undefined)?.at?.(-1)?.new ?? "");
  // Its style, markup and script come in whatever order the model likes: the last one is being written.
  if (p.name === "render_app") return Object.entries(a).flatMap(([k, v]) => (["css", "html", "js"].includes(k) && typeof v === "string" ? [v] : [])).at(-1) ?? "";
  return p.name === "python" ? String(a.code ?? "") : "";
}

function subject(p: ToolPart): string {
  const outer = (p.args ?? {}) as Record<string, unknown>;
  const a = nameOf(p) !== p.name && outer.arguments && typeof outer.arguments === "object" ? (outer.arguments as Record<string, unknown>) : outer;
  if (p.result?.summary && p.name !== "Edit" && p.name !== "Write") return p.result.summary;
  return String(p.result?.path ?? a.file_path ?? a.command ?? a.pattern ?? a.query ?? a.url ?? a.description ?? a.title ?? a.skill ?? a.tool ?? "");
}

export function ToolTrace({ p }: { p: ToolPart }) {
  const r = p.result;
  const busy = isBusy(p);
  const failed = p.status === "error";
  const isShell = p.name === "Bash" || p.name === "project_check";
  const isEdit = p.name === "Edit" || p.name === "Write";
  const diffLines = r?.diff ? r.diff.split("\n").length : 0;
  // Short diffs show at once: they are what the user wants to check. Failures of a check open too.
  const [open, setOpen] = useState<boolean | null>(null);
  useFound([p.id], () => setOpen(true));
  const shown = open ?? ((!!r?.images?.length && p.name !== "python") || (!!r?.diff && diffLines <= 24) || (p.name === "project_check" && failed));
  const t = info(nameOf(p));
  const label = busy ? t.doing : p.name === "project_check" && failed ? "Project check failed" : t.done;
  const args = (p.args ?? {}) as Record<string, unknown>;

  if (p.ask?.kind === "approval") return <Approval p={p} />;
  if (p.ask?.kind === "form") return <AppForm p={p} />;
  if (r?.link)
    return (
      <div className="approve">
        <div className="approve__head">
          <Icon name="plug" />
          <strong>{r.summary}</strong>
        </div>
        <div className="approve__foot">
          <a className="primary" href={r.link.url} target="_blank" rel="noopener noreferrer">
            {r.link.label}
          </a>
          <span className="muted">Come back here when it is done.</span>
        </div>
      </div>
    );
  return (
    <div className={`trace status-${p.status}`} data-call={p.id}>
      <button type="button" className="trace__row" aria-expanded={shown} onClick={() => (r?.artifact ? store.set({ panel: { tab: "artifacts", artifactId: r.artifact.id } }) : setOpen(!shown))}>
        <span className="trace__mark">{busy ? <span className="spinner" /> : <Icon name={failed && !isShell ? "alert" : t.icon} />}</span>
        <span className="trace__verb">{label}</span>
        <span className={`trace__subject${isShell ? " is-code" : ""}`}>{subject(p)}</span>
        {isEdit && r?.diff && <Counts added={r.added ?? 0} removed={r.removed ?? 0} />}
        {!!r?.problems?.length && <span className="trace__exit">{r.problems.length === 1 ? "1 new error" : `${r.problems.length} new errors`}</span>}
        {isShell && !busy && r?.exitCode !== undefined && r.exitCode !== 0 && <span className="trace__exit">{r.exitCode === null ? "timed out" : `exit ${r.exitCode}`}</span>}
        {failed && !isShell && <span className="trace__exit">{r?.error?.startsWith("Declined") ? "declined" : "failed"}</span>}
        {r?.artifact && <span className="trace__open">Open</span>}
      </button>
      {p.live && busy && <LiveOutput text={p.live} />}
      <LiveOutput text={writingOf(p)} />
      {shown && !busy && (
        <div className="trace__body">
          {r?.error && <p className="tone-error">{r.error}</p>}
          {!!r?.images?.length && p.name !== "python" && <Pictures ids={r.images} />}
          {r?.diff && r.path && (
            <>
              <Diff patch={r.diff} path={r.path} />
              {!!r.problems?.length && (
                <div className="trace__problems">
                  <strong>New type errors</strong>
                  {r.problems.map((x, i) => (
                    <code key={i}>{x}</code>
                  ))}
                </div>
              )}
            </>
          )}
          {isShell && typeof args.command === "string" && args.command !== r?.summary && <pre className="trace__detail">{args.command}</pre>}
          {!!r?.sources?.length && (
            <ol className="sources">
              {r.sources.map((s, i) => (
                <li key={i}>
                  <a href={s.url} target="_blank" rel="noopener noreferrer">
                    {s.title || s.url}
                  </a>
                  <span className="muted"> {hostOf(s.url)}</span>
                </li>
              ))}
            </ol>
          )}
          {r?.detail ? <pre className="trace__detail">{r.detail}</pre> : isShell && !r?.error ? <p className="muted">No output.</p> : null}
          {["Read", "Edit", "Write"].includes(p.name) && r?.path && (
            <button type="button" className="link" onClick={() => store.set({ panel: { tab: "files", path: r.path } })}>
              Open {r.path}
            </button>
          )}
          {!r && p.argsText && <pre className="trace__detail">{p.argsText}</pre>}
        </div>
      )}
    </div>
  );
}

/** The last lines of output while something runs. */
function LiveOutput({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text]);
  const tail = text.trimEnd().split("\n").slice(-60).join("\n");
  return tail ? (
    <pre className="trace__live" ref={ref}>
      {tail}
    </pre>
  ) : null;
}

/** "Read 3 files, edited math.js, ran a command +2, 1 failed" */
function summary(tools: ToolPart[]): string {
  const of = (...names: string[]) => tools.filter((t) => names.includes(t.name));
  const n = (count: number, one: string, many: string) => (count === 1 ? one : many.replace("#", String(count)));
  const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
  const reads = new Set(of("Read").map(subject));
  const edits = new Set(of("Edit", "Write").map(subject));
  const apps = tools.filter((t) => isApp(nameOf(t)));
  const known = ["Read", "Edit", "Write", "Bash", "Glob", "Grep", "web_search", "web_fetch", "project_check"];
  const phrases = [
    ...(reads.size ? [n(reads.size, "read a file", "read # files")] : []),
    ...(of("Glob", "Grep").length ? ["searched the project"] : []),
    ...(edits.size ? [edits.size === 1 ? `edited ${base([...edits][0])}` : `edited ${edits.size} files`] : []),
    ...(of("Bash").length ? [n(of("Bash").length, "ran a command", "ran # commands")] : []),
    ...(of("web_search", "web_fetch").length ? ["looked on the web"] : []),
    ...(of("project_check").length ? ["ran the project check"] : []),
    ...(apps.length ? [n(apps.length, subject(apps[0]) || "used an app", "used apps # times")] : []),
    ...new Set(tools.filter((t) => !known.includes(t.name) && !isApp(nameOf(t))).map((t) => info(nameOf(t)).done.toLowerCase())),
  ];
  const declined = tools.filter((t) => t.result?.error?.startsWith("Declined")).length;
  const failed = tools.filter((t) => t.status === "error").length - declined;
  const text = phrases.slice(0, 3).join(", ") + (phrases.length > 3 ? ` +${phrases.length - 3}` : "") + (declined ? `, ${tools.length === 1 ? "" : `${declined} `}declined` : "") + (failed ? `, ${failed} failed` : "");
  return text[0].toUpperCase() + text.slice(1);
}

/** A run of tool calls and the thoughts between them, as one line that opens into the single steps. */
export function WorkGroup({ parts, live, thought }: { parts: Part[]; live: boolean; thought: (p: Extract<Part, { type: "reasoning" }>) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const tools = parts.filter((p): p is ToolPart => p.type === "tool" && p.name !== "TodoWrite");
  useFound(tools.map((t) => t.id), () => setOpen(true));
  if (!tools.length) return null;
  const current = live ? tools.findLast(isBusy) : undefined;
  const writing = current ? writingOf(current) : "";
  return (
    <div className="log">
      <button type="button" className={`log__line${current ? " is-live" : ""}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{current ? `${info(nameOf(current)).doing} ${subject(current)}` : summary(tools)}</span>
        <Icon name={open ? "down" : "chevron"} size={12} />
      </button>
      {!open && current && (current.live || writing) && <LiveOutput text={current.live ?? writing} />}
      {open && <div className="log__steps">{parts.map((p, i) => (p.type === "tool" ? p.name !== "TodoWrite" && <ToolTrace key={p.id} p={p} /> : p.type === "reasoning" ? <div key={i}>{thought(p)}</div> : null))}</div>}
    </div>
  );
}

/** A connected app asks for a confirmation or for details before it goes on. */
function AppForm({ p }: { p: ToolPart }) {
  const ask = p.ask!;
  const { app, fields } = ask.form!;
  const [values, setValues] = useState<Record<string, string | number | boolean>>(() => Object.fromEntries(fields.flatMap((f) => (f.initial !== undefined ? [[f.name, f.initial]] : f.type === "boolean" ? [[f.name, false]] : []))));
  const [sent, setSent] = useState(false);
  const answer = (x: string) => {
    if (sent) return;
    setSent(true);
    void respond(p.id, x);
  };
  const set = (name: string, v: string | number | boolean) => setValues((cur) => ({ ...cur, [name]: v }));
  return (
    <form
      className="approve"
      aria-label={`${app} asks`}
      onSubmit={(e) => {
        e.preventDefault();
        answer(JSON.stringify(Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ""))));
      }}
    >
      <div className="approve__head">
        <Icon name="plug" />
        <strong>{app} asks</strong>
      </div>
      <p className="approve__msg">{ask.question}</p>
      {fields.map((f) => (
        <label key={f.name} className={`field${f.type === "boolean" ? " is-check" : ""}`}>
          <span>{f.label}</span>
          {f.type === "boolean" ? (
            <input type="checkbox" checked={!!values[f.name]} onChange={(e) => set(f.name, e.target.checked)} />
          ) : f.type === "choice" ? (
            <select value={String(values[f.name] ?? "")} required={f.required} onChange={(e) => set(f.name, e.target.value)}>
              <option value="" disabled>
                Choose
              </option>
              {f.options!.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          ) : (
            <input type={f.type === "number" ? "number" : "text"} step="any" required={f.required} value={String(values[f.name] ?? "")} onChange={(e) => set(f.name, f.type === "number" && e.target.value !== "" ? Number(e.target.value) : e.target.value)} />
          )}
          {f.description && <small>{f.description}</small>}
        </label>
      ))}
      <div className="approve__foot">
        <button type="submit" className="primary" disabled={sent}>
          Confirm
        </button>
        <button type="button" className="ghost" disabled={sent} onClick={() => answer("deny")}>
          Decline
        </button>
      </div>
    </form>
  );
}

function Approval({ p }: { p: ToolPart }) {
  const ask = p.ask!;
  const a = ask.approval!;
  const [sent, setSent] = useState(false);
  const [why, setWhy] = useState("");
  const allow = useRef<HTMLButtonElement>(null);
  const answer = (x: string) => {
    if (sent) return;
    setSent(true);
    void respond(p.id, x);
  };
  useEffect(() => {
    // Ready for Enter, but never while the user is typing somewhere.
    if (!(document.activeElement instanceof HTMLTextAreaElement) && !(document.activeElement instanceof HTMLInputElement)) allow.current?.focus();
  }, []);
  const purpose = (p.args as { description?: string } | undefined)?.description;
  return (
    <div className="approve" role="group" aria-label={ask.question}>
      <div className="approve__head">
        <Icon name="shield" />
        <strong>{ask.question}</strong>
        <span className="muted">{a.reason}</span>
      </div>
      {a.command && <pre className="approve__cmd">{a.command}</pre>}
      {a.input && a.input !== "{}" && <pre className={`approve__cmd${a.tool === "locus" ? " is-tall" : ""}`}>{a.input}</pre>}
      {a.command && purpose && <p className="approve__why">The model says: {purpose}</p>}
      {a.diff && <Diff patch={a.diff} path={a.path ?? ""} />}
      <form
        className="approve__foot"
        onSubmit={(e) => {
          e.preventDefault();
          answer(why.trim() ? `deny:${why.trim()}` : "deny");
        }}
      >
        <button type="button" ref={allow} className="primary" disabled={sent} onClick={() => answer("allow")}>
          Allow once
        </button>
        {a.rule && (
          <button type="button" className="ghost" disabled={sent} onClick={() => answer("always")} title={`Saves the rule ${a.rule} for this project`}>
            Always allow <code>{a.rule.replace(/^Bash\(([\s\S]*)\)$/, "$1").slice(0, 60)}</code>
          </button>
        )}
        <input value={why} onChange={(e) => setWhy(e.target.value)} placeholder="Or say what to do instead" aria-label="What to do instead" disabled={sent} />
        <button type="submit" className="ghost" disabled={sent}>
          Decline
        </button>
      </form>
    </div>
  );
}

export function PlanCard({ p }: { p: ToolPart }) {
  const plan = String((p.args as { plan?: string } | undefined)?.plan ?? "");
  const waiting = p.status === "waiting";
  const [sent, setSent] = useState(false);
  const [text, setText] = useState("");
  const answer = (x: string) => {
    if (sent) return;
    setSent(true);
    void respond(p.id, x);
  };
  if (p.status === "error" || (p.result && !p.result.answer)) return <ToolTrace p={p} />;
  return (
    <div className={`plan${waiting ? " is-waiting" : ""}`}>
      <div className="plan__head">
        <Icon name="list" />
        <strong>Plan</strong>
        <span className="muted">{p.status === "streaming" ? "Writing…" : waiting ? "Nothing has been changed yet" : p.result?.answer === "Approved" ? "Approved" : "You asked for changes"}</span>
      </div>
      <Markdown text={plan} streaming={p.status === "streaming"} />
      {p.result?.answer && p.result.answer !== "Approved" && <p className="muted">You said: {p.result.answer}</p>}
      {waiting && (
        <form
          className="approve__foot"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) answer(`deny:${text.trim()}`);
          }}
        >
          <button type="button" className="primary" disabled={sent} onClick={() => answer("allow:acceptEdits")}>
            Build it
          </button>
          <button type="button" className="ghost" disabled={sent} onClick={() => answer("allow:default")}>
            Build it, ask before each edit
          </button>
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Or say what to change" aria-label="What to change in the plan" disabled={sent} />
          <button type="submit" className="ghost" disabled={sent || !text.trim()}>
            Revise
          </button>
        </form>
      )}
    </div>
  );
}

function hostOf(u: string) {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}
