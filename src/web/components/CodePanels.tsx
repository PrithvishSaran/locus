import { useEffect, useRef, useState } from "react";
import { api, type FileEntry } from "../api";
import { openFile, openStored, pickWorkspace, refreshWorkspaces, toast } from "../actions";
import { store, useStore, type OpenFile } from "../store";
import { viewOf } from "../../shared/view";
import type { FileChange, FileView as FileInfo, JobView, Part, WorkspaceView } from "../../shared/protocol";
import { Counts, Diff } from "./Diff";
import { FileView, sizeText } from "./FileView";
import { Icon } from "./icons";

const fail = (e: unknown) => toast((e as Error).message);

export function useWorkspace(): WorkspaceView | undefined {
  const own = useStore((s) => (s.view && s.view.conversation.id === s.currentId ? s.view.conversation.workspaceId : null));
  const next = useStore((s) => s.workspaceId);
  const all = useStore((s) => s.workspaces);
  return all.find((w) => w.id === (own ?? next));
}

/* ---- Changes ---- */

export function Changes({ messageId }: { messageId?: string }) {
  const id = useStore((s) => s.currentId);
  const tick = useStore((s) => s.changeTick);
  const [files, setFiles] = useState<FileChange[] | null>(null);
  const [closed, setClosed] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!id) return setFiles([]);
    let gone = false;
    api.changes(id, messageId).then((f) => !gone && setFiles(f), (e) => !gone && (setFiles([]), fail(e)));
    return () => {
      gone = true;
    };
  }, [id, messageId, tick]);

  if (!files) return <p className="panel__empty muted">Comparing files…</p>;
  const sum = files.reduce((n, f) => ({ added: n.added + f.added, removed: n.removed + f.removed }), { added: 0, removed: 0 });
  return (
    <div className="changes">
      <div className="panel__bar">
        <div className="seg" role="group" aria-label="Which changes">
          <button type="button" aria-pressed={!messageId} onClick={() => store.set({ panel: { tab: "changes" } })}>
            Whole conversation
          </button>
          {messageId && (
            <button type="button" aria-pressed>
              One reply
            </button>
          )}
        </div>
        {!!files.length && <Counts {...sum} />}
      </div>
      {!files.length && <p className="panel__empty muted">No changes yet. Everything the model changes in the project shows up here, including through commands.</p>}
      {files.map((f) => {
        const open = !closed.has(f.path);
        return (
          <section key={f.path} className="change">
            <button
              type="button"
              className="change__head"
              aria-expanded={open}
              onClick={() =>
                setClosed((c) => {
                  const n = new Set(c);
                  if (open) n.add(f.path);
                  else n.delete(f.path);
                  return n;
                })
              }
            >
              <Icon name={open ? "down" : "chevron"} size={12} />
              <span className="change__path" title={f.path}>
                <bdi>{f.path}</bdi>
              </span>
              {f.status !== "modified" && <span className={`tag is-${f.status}`}>{f.status === "added" ? "new" : "deleted"}</span>}
              <Counts added={f.added} removed={f.removed} />
            </button>
            {open && (f.patch ? <Diff patch={f.patch} path={f.path} /> : <p className="muted change__none">Binary or very large: no preview.</p>)}
          </section>
        );
      })}
    </div>
  );
}

/* ---- Files ---- */

export function Files({ ws, path, file }: { ws?: WorkspaceView; path?: string; file?: OpenFile }) {
  const tick = useStore((s) => s.changeTick);
  const pick = useRef<HTMLInputElement>(null);
  if (file) return <FileView file={file} />;
  if (ws && path) return <FileView file={{ name: path, url: api.rawFile(ws.id, path) }} />;
  return (
    <div className="tree">
      <div className="panel__bar">
        <button type="button" className="ghost small" title="Shows a file here. It is not sent to the model" onClick={() => pick.current?.click()}>
          Open a file
        </button>
        <input
          ref={pick}
          type="file"
          hidden
          onChange={(e) => {
            const f = e.currentTarget.files?.[0];
            if (f) openLocal(f);
          }}
        />
      </div>
      {ws ? <Folder ws={ws.id} path="." depth={0} tick={tick} /> : <ChatFiles />}
    </div>
  );
}

let lent = "";
/** A file from this computer, shown from where it is: a video of any size plays without being copied. */
function openLocal(f: File) {
  URL.revokeObjectURL(lent);
  // The browser would guess a type from the name; a page must not get one that runs.
  lent = URL.createObjectURL(f.slice(0, f.size, viewOf(f.name).mime));
  openFile({ name: f.name, url: lent, local: f, note: "From this computer. The model has not been given this file." });
}

/** What was attached to a chat and what Python made in it. */
function ChatFiles() {
  const id = useStore((s) => s.currentId);
  const tick = useStore((s) => s.changeTick);
  const [files, setFiles] = useState<FileInfo[] | null>(null);
  useEffect(() => {
    if (!id) return setFiles([]);
    let gone = false;
    api.chatFiles(id).then((f) => !gone && setFiles(f), fail);
    return () => {
      gone = true;
    };
  }, [id, tick]);
  if (files && !files.length) return <p className="panel__empty muted">Files you attach and files the model makes in this chat open here: documents, tables, slides, pictures, video and audio.</p>;
  return (
    <ul>
      {files?.map((f) => (
        <li key={f.id}>
          <button type="button" onClick={() => openStored(f)}>
            <Icon name="file" size={14} />
            {f.name}
            <span className="muted num">{sizeText(f.size)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Folder({ ws, path, depth, tick }: { ws: string; path: string; depth: number; tick: number }) {
  const [items, setItems] = useState<FileEntry[]>([]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  useEffect(() => {
    let gone = false;
    api.files(ws, path).then((f) => !gone && setItems(f), fail);
    return () => {
      gone = true;
    };
  }, [ws, path, tick]);
  return (
    <ul>
      {items.map((e) => (
        <li key={e.path}>
          <button
            type="button"
            style={{ paddingLeft: 12 + depth * 16 }}
            aria-expanded={e.dir ? open.has(e.path) : undefined}
            onClick={() => {
              if (!e.dir) return store.set({ panel: { tab: "files", path: e.path } });
              const n = new Set(open);
              if (!n.delete(e.path)) n.add(e.path);
              setOpen(n);
            }}
          >
            <Icon name={e.dir ? (open.has(e.path) ? "down" : "chevron") : "file"} size={e.dir ? 12 : 14} />
            {e.name}
          </button>
          {e.dir && open.has(e.path) && <Folder ws={ws} path={e.path} depth={depth + 1} tick={tick} />}
        </li>
      ))}
    </ul>
  );
}

/* ---- Terminal ---- */

type ToolPart = Extract<Part, { type: "tool" }>;

export function Terminal() {
  const id = useStore((s) => s.currentId);
  const view = useStore((s) => s.view);
  const drafts = useStore((s) => s.drafts);
  useStore((s) => s.tick);
  const [jobs, setJobs] = useState<JobView[]>([]);
  useEffect(() => {
    if (!id) return setJobs([]);
    let gone = false;
    const load = () => api.jobs(id).then((j) => !gone && setJobs(j), () => {});
    void load();
    const t = setInterval(load, 2000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [id]);
  const ran = (view?.conversation.id === id ? view!.messages : [])
    .flatMap((m) => drafts[m.id]?.parts ?? m.parts)
    .filter((p): p is ToolPart => p.type === "tool" && (p.name === "Bash" || p.name === "project_check") && !p.result?.jobId && !p.result?.error?.startsWith("Declined"));
  if (!ran.length && !jobs.length) return <p className="panel__empty muted">Commands the model runs, and servers it leaves running, appear here.</p>;
  return (
    <div className="term">
      {jobs.map((j) => (
        <section key={j.id} className={`term__job is-${j.status}`}>
          <header>
            {j.status === "running" ? <i className="live-dot" /> : <Icon name="terminal" />}
            <code>{j.command}</code>
            <span className="muted">{j.status === "exited" ? `exit ${j.exitCode}` : j.status}</span>
            {j.status === "running" && (
              <button type="button" className="link" onClick={() => void api.stopJob(j.id).then(() => api.jobs(id!).then(setJobs), fail)}>
                Stop
              </button>
            )}
          </header>
          {j.output && <pre>{j.output.slice(-8000)}</pre>}
        </section>
      ))}
      {ran.map((p) => {
        const code = p.result?.exitCode;
        return (
          <div key={p.id} className="term__run">
            <p>
              <span className="term__prompt" aria-hidden="true">
                $
              </span>{" "}
              {String((p.args as { command?: string } | undefined)?.command ?? "")}
            </p>
            <pre>{p.live ?? p.result?.detail ?? ""}</pre>
            {code !== undefined && code !== 0 && <p className="tone-error">{code === null ? "Timed out" : `Exit code ${code}`}</p>}
          </div>
        );
      })}
    </div>
  );
}

/* ---- Project ---- */

export function Project({ ws }: { ws: WorkspaceView }) {
  const [check, setCheck] = useState(ws.checkCommand ?? "");
  useEffect(() => setCheck(ws.checkCommand ?? ""), [ws.id, ws.checkCommand]);
  const patch = (p: Parameters<typeof api.patchWorkspace>[1]) => api.patchWorkspace(ws.id, p).then(refreshWorkspaces, fail);
  const suggestion = ws.suggestedCheck && ws.suggestedCheck !== check ? ws.suggestedCheck : null;
  return (
    <div className="project">
      <p className="project__path">{ws.path}</p>

      <section>
        <h3>Check after changes</h3>
        <p className="muted">Locus runs this when the model says it is done with an edit, and sends failures back to it, up to three times.</p>
        <form
          className="project__check"
          onSubmit={(e) => {
            e.preventDefault();
            void patch({ checkCommand: check.trim() || null, checkEnabled: !!check.trim() });
          }}
        >
          <input value={check} onChange={(e) => setCheck(e.target.value)} placeholder="For example: npm test" aria-label="Check command" spellCheck={false} />
          <button type="submit" className="ghost" disabled={check.trim() === (ws.checkCommand ?? "")}>
            Save
          </button>
        </form>
        {suggestion && (
          <button type="button" className="link" onClick={() => void patch({ checkCommand: suggestion, checkEnabled: true })}>
            Use <code>{suggestion}</code>
          </button>
        )}
        {ws.checkCommand && (
          <label className="switch">
            <input type="checkbox" role="switch" checked={ws.checkEnabled} onChange={(e) => void patch({ checkEnabled: e.target.checked })} />
            Run it automatically
          </label>
        )}
      </section>

      <section>
        <h3>Always allowed commands</h3>
        {ws.allow.length ? (
          <ul className="project__rules">
            {ws.allow.map((r) => (
              <li key={r}>
                <code>{r}</code>
                <button type="button" className="icon" aria-label={`Remove ${r}`} title="Remove" onClick={() => void patch({ allow: ws.allow.filter((x) => x !== r) })}>
                  <Icon name="close" size={14} />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">None yet. Choosing "Always allow" on a command adds it here.</p>
        )}
      </section>

      {ws.settingsFile && (
        <section>
          <h3>Settings in this folder</h3>
          <p className="muted">
            <code>.locus/settings.json</code> wants to run or allow the following. {ws.settingsFile.trusted ? "You trusted this version; any change turns it off again." : "It has no effect until you trust it."}
          </p>
          <ul className="project__rules">
            {[...ws.settingsFile.hooks, ...ws.settingsFile.allow].map((x) => (
              <li key={x}>
                <code>{x}</code>
              </li>
            ))}
          </ul>
          <button type="button" className="ghost" onClick={() => void patch({ trust: !ws.settingsFile!.trusted })}>
            {ws.settingsFile.trusted ? "Stop trusting" : "Trust this file"}
          </button>
        </section>
      )}

      <section>
        <h3>Instructions and skills</h3>
        <p className="muted">
          {ws.instructions.length ? (
            <>
              New conversations start with <code>{ws.instructions[0]}</code>.
            </>
          ) : (
            <>
              Add a <code>CLAUDE.md</code> or <code>AGENTS.md</code> to tell the model how this project works.
            </>
          )}
        </p>
        {ws.skills.map((s) => (
          <p key={s.name}>
            <code>/{s.name}</code> <span className="muted">{s.description}</span>
          </p>
        ))}
      </section>

      <section>
        <button
          type="button"
          className="ghost"
          onClick={() => {
            if (!confirm(`Remove "${ws.name}" from Locus? The folder and its files stay as they are. Its conversations can still be read but not continued.`)) return;
            void api.removeWorkspace(ws.id).then(() => {
              pickWorkspace(null);
              void refreshWorkspaces();
            }, fail);
          }}
        >
          Remove from Locus
        </button>
      </section>
    </div>
  );
}
