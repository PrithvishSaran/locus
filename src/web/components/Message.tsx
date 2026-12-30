import { useEffect, useState } from "react";
import type { MessageView, Part } from "../../shared/protocol";
import type { Draft } from "../../shared/reducer";
import { Markdown } from "./Markdown";
import { AskCard } from "./Ask";
import { Surface } from "../genui/Surface";
import { AppFrame } from "../genui/AppFrame";
import { editAndResend, openAttachment, openStored, regenerate, send, switchBranch, undoCompact, undoTurn } from "../actions";
import { store, useStore } from "../store";
import { tokens } from "./ContextRing";
import { Counts } from "./Diff";
import { sizeText } from "./FileView";
import { Icon } from "./icons";
import { Pictures } from "./Pictures";
import { Gallery } from "./Gallery";
import { openSearch } from "./Search";
import { isBusy, PlanCard, SHOWN, ToolTrace, WorkGroup, type ToolPart } from "./Tools";

function plainText(parts: Part[]) {
  return parts
    .filter((p): p is Extract<Part, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n\n");
}

function BranchNav({ m }: { m: MessageView }) {
  if (m.siblings.length < 2) return null;
  const i = m.siblings.indexOf(m.id);
  return (
    <span className="branch" aria-label={`Version ${i + 1} of ${m.siblings.length}`}>
      <button type="button" className="icon" disabled={i <= 0} onClick={() => switchBranch(m.siblings[i - 1])} aria-label="Previous version">
        ‹
      </button>
      <span className="num">
        {i + 1}/{m.siblings.length}
      </span>
      <button type="button" className="icon" disabled={i >= m.siblings.length - 1} onClick={() => switchBranch(m.siblings[i + 1])} aria-label="Next version">
        ›
      </button>
    </span>
  );
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="ghost small"
      onClick={() =>
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        })
      }
    >
      {done ? "Copied" : "Copy"}
    </button>
  );
}

/** Shows a saved credential as its name instead of the placeholder text. */
function Secrets({ text }: { text: string }) {
  return <>{text.split(/(\{\{secret:\w+\}\})/g).map((t, i) => (i % 2 ? <span key={i} className="secret"><Icon name="lock" size={12} />{t.slice(9, -2)}</span> : t))}</>;
}

export function UserMessage({ m, busy }: { m: MessageView; busy: boolean }) {
  const [editing, setEditing] = useState(false);
  const text = plainText(m.parts);
  const [draft, setDraft] = useState(text);
  // A turn that something else started, such as a background command that ended.
  if (m.parts.length && m.parts.every((p) => p.type === "notice"))
    return (
      <div className="turn turn--event" data-mid={m.id}>
        {m.parts.map((p, i) => p.type === "notice" && <PartView key={i} p={p} live={false} streamingText={false} />)}
      </div>
    );
  if (editing)
    return (
      <div className="turn turn--user">
        <div className="user-edit">
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={Math.min(12, draft.split("\n").length + 1)} autoFocus />
          <div className="row">
            <button type="button" className="ghost" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              disabled={!draft.trim() || busy}
              onClick={() => {
                setEditing(false);
                void editAndResend(m, draft);
              }}
            >
              Send as new version
            </button>
          </div>
        </div>
      </div>
    );
  return (
    <div className="turn turn--user" data-mid={m.id}>
      <div className="user-block">
        {!!m.meta.images?.length && <Pictures ids={m.meta.images} />}
        {text && <div className="user-text"><Secrets text={text} /></div>}
        {!!m.meta.attachments?.length && (
          <ul className="attachments">
            {m.meta.attachments.map((a) => (
              <li key={a.name}>
                <button type="button" onClick={() => void openAttachment(a)}>
                {a.name} <span className="muted">({a.bytes ? `${Math.max(1, Math.round(a.bytes / 1000))} KB` : `${Math.round(a.chars / 1000)}k chars`})</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="turn__actions">
        {!!m.meta.secrets?.length && <span className="usage muted">Saved encrypted. The model sees only the name</span>}
        <BranchNav m={m} />
        <CopyButton text={text} />
        {!busy && (
          <button type="button" className="ghost small" onClick={() => (setDraft(text), setEditing(true))}>
            Edit
          </button>
        )}
      </div>
    </div>
  );
}

export function AssistantMessage({ m, draft, user, busy }: { m: MessageView; draft: Draft | undefined; user: MessageView | undefined; busy: boolean }) {
  useStore((s) => (draft ? s.tick : 0));
  const parts = draft ? draft.parts : m.parts;
  const live = !!draft && (draft.status === "running" || draft.status === "waiting");
  const usage = draft?.usage ?? m.meta.usage;
  const text = plainText(parts);
  const lastText = [...parts].reverse().find((p) => p.type === "text");
  return (
    <div className="turn turn--assistant" aria-busy={live} data-mid={m.id}>
      {logOf(parts).map((item) =>
        item.group ? (
          <WorkGroup key={item.at} parts={item.group} live={live && item.at + item.group.length === parts.length} thought={(p) => <Reasoning p={p} />} />
        ) : (
          <PartView key={item.at} p={item.part} live={live} streamingText={live && item.part === lastText && item.at === parts.length - 1} />
        ),
      )}
      {live && !parts.length && <p className="muted pulse">{draft?.progress?.phase === "queued" ? "Waiting for the model…" : "Reading the conversation…"}</p>}
      {draft?.error && <p className="notice tone-error">{draft.error}</p>}
      {!live && !!m.meta.changes?.files && <TurnChanges m={m} busy={busy} />}
      {!live && (
        <div className="turn__actions">
          <BranchNav m={m} />
          {text && <CopyButton text={text} />}
          {user && !busy && (
            <button type="button" className="ghost small" onClick={() => void regenerate(user)}>
              Retry
            </button>
          )}
          {usage && usage.completionTokens > 0 && (
            <span className="usage muted" title="Tokens generated, decode speed, prompt tokens served from the model's cache, wall time">
              {usage.completionTokens.toLocaleString()} tokens{usage.decodeTps ? `, ${usage.decodeTps} tok/s` : ""}
              {usage.promptTokens ? `, ${Math.round((usage.cachedTokens / Math.max(1, usage.promptTokens)) * 100)}% cached` : ""}, {(usage.ms / 1000).toFixed(1)} s
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** Where the model's reading begins: what came before, it knows from the summary. */
export function Compacted({ m, busy }: { m: MessageView; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const c = m.meta.compacted!;
  return (
    <div className="compacted">
      <button type="button" className="compacted__line" aria-expanded={open} onClick={() => setOpen(!open)} title={`${tokens(c.before)} to about ${tokens(c.after)} tokens`}>
        <span>Messages above are summarized for the model</span>
        <Icon name={open ? "down" : "chevron"} size={12} />
      </button>
      {open && (
        <div className="compacted__text">
          <Markdown text={m.summary!} />
          <p className="muted">
            {c.focus && <>You asked to keep: {c.focus}. </>}
            {tokens(c.before)} to about {tokens(c.after)} tokens.{" "}
            {!busy && (
              <button type="button" className="link" onClick={() => void undoCompact()}>
                Undo, let it read everything again
              </button>
            )}{" "}
            <button type="button" className="link" onClick={() => openSearch()}>
              Search the full messages
            </button>
          </p>
        </div>
      )}
    </div>
  );
}

type LogItem = { at: number; group: Part[]; part?: undefined } | { at: number; part: Part; group?: undefined };

/** Folds each run of tool calls, and the thoughts between them, into one entry. */
function logOf(parts: Part[]): LogItem[] {
  const out: LogItem[] = [];
  for (let i = 0; i < parts.length; ) {
    let end = i;
    let tools = 0;
    for (let j = i; j < parts.length; j++) {
      const p = parts[j];
      if (p.type === "tool" && !SHOWN.has(p.name) && !p.ask && !p.result?.link && !p.result?.pictures && !(p.name === "python" && (p.result?.images || p.result?.files))) {
        tools++;
        end = j + 1;
      } else if (p.type !== "reasoning") break;
    }
    if (tools) {
      out.push({ at: i, group: parts.slice(i, end) });
      i = end;
    } else {
      out.push({ at: i, part: parts[i] });
      i++;
    }
  }
  return out;
}

/** What a code turn did to the project, with a way to look at it and to take it back. */
function TurnChanges({ m, busy }: { m: MessageView; busy: boolean }) {
  const c = m.meta.changes!;
  const [sure, setSure] = useState(false);
  return (
    <div className="turn-changes">
      <Icon name="edit" />
      <span>
        {m.meta.undoneAt ? "Undone: " : "Changed "}
        {c.files} {c.files === 1 ? "file" : "files"}
      </span>
      <Counts added={c.added} removed={c.removed} />
      <span className="grow" />
      <button type="button" className="link" onClick={() => store.set({ panel: { tab: "changes", messageId: m.id } })}>
        Review
      </button>
      {!m.meta.undoneAt && !busy && (
        <button
          type="button"
          className={sure ? "link tone-error" : "link"}
          onBlur={() => setSure(false)}
          onClick={() => (sure ? void undoTurn(m.id) : setSure(true))}
          title="Puts back the files this turn changed. Files you changed since are kept."
        >
          {sure ? "Really undo?" : "Undo"}
        </button>
      )}
    </div>
  );
}

function PartView({ p, live, streamingText }: { p: Part; live: boolean; streamingText: boolean }) {
  switch (p.type) {
    case "text":
      return <Markdown text={p.text} streaming={streamingText} />;
    case "reasoning":
      return <Reasoning p={p} />;
    case "notice":
      return <p className={`notice tone-${p.tone}`}>{p.text}</p>;
    case "steer":
      return (
        <div className="steer">
          <span className="muted">You added</span> {p.text}
        </div>
      );
    case "tool":
      return <ToolView p={p} live={live} />;
  }
}

function Reasoning({ p }: { p: Extract<Part, { type: "reasoning" }> }) {
  const thinking = p.endedAt === undefined;
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!thinking) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [thinking]);
  const secs = Math.max(0, Math.round(((p.endedAt ?? now) - p.startedAt) / 1000));
  const tail = p.text.trim().split("\n").slice(-3).join("\n");
  return (
    <div className={`thinking${thinking ? " is-live" : ""}`}>
      <button type="button" className="thinking__head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {thinking ? `Thinking ${secs} s` : secs < 1 ? "Thought briefly" : `Thought for ${secs} s`}
        <Icon name={open ? "down" : "chevron"} size={12} />
      </button>
      {open ? <Markdown text={p.text} /> : thinking && tail ? <p className="thinking__tail">{tail}</p> : null}
    </div>
  );
}

const onPrompt = (text: string) => {
  if (Object.values(store.get().runs).some((r) => r.conversationId === store.get().currentId)) return;
  void send(text);
};

function ToolView({ p, live }: { p: ToolPart; live: boolean }) {
  const args = (p.args ?? {}) as Record<string, unknown>;
  const streaming = p.status === "streaming";
  const theme = useStore((s) => s.theme);
  if (p.name === "render_ui") {
    if (p.status === "error" && !live) return <ToolTrace p={p} />;
    return (
      <>
        <Surface surfaceId={p.id} title={args.title as string | undefined} spec={args.spec} live={streaming} onPrompt={onPrompt} />
        {p.status === "error" && <ToolTrace p={p} />}
      </>
    );
  }
  // An app that failed its trial run is followed by a repaired one.
  if (p.name === "render_app" && p.status === "error") return <ToolTrace p={p} />;
  // An app shows once it runs: half of one is only loose text.
  if (p.name === "render_app" && live && isBusy(p)) return <WorkGroup parts={[p]} live thought={() => null} />;
  if (p.name === "render_app") return <AppFrame surfaceId={p.id} args={args} theme={theme} onPrompt={onPrompt} />;
  if (p.name === "ExitPlanMode") return <PlanCard p={p} />;
  if (p.name === "TodoWrite" && p.status !== "error") return null; // shown above the composer
  if (p.name === "python" && (p.result?.images || p.result?.files))
    return (
      <div className="made">
        <ToolTrace p={p} />
        {!!p.result.images?.length && <Pictures ids={p.result.images} />}
        {!!p.result.files?.length && (
          <ul className="made__files">
            {p.result.files.map((f) => (
              <li key={f.id}>
                <button type="button" onClick={() => openStored(f)}>
                  <Icon name="file" />
                  <span>{f.name}</span>
                  <span className="muted">{sizeText(f.size)}</span>
                </button>
                <a className="icon" href={`/api/files/${f.id}`} download={f.name.split("/").pop()} title={`Download ${f.name}`} aria-label={`Download ${f.name}`}>
                  <Icon name="save" />
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  if (p.result?.pictures) return <Gallery list={p.result.pictures} title={p.result.summary} />;
  if (p.name === "ask_user") return <AskCard p={p} />;
  // A document is written like a file in code mode; the side panel opens when it is done.
  if (p.name.startsWith("artifact_") && live && isBusy(p)) return <WorkGroup parts={[p]} live thought={() => null} />;
  return <ToolTrace p={p} />;
}
