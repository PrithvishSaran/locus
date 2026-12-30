import { Fragment, useEffect, useLayoutEffect, useRef } from "react";
import { useStore, type Focus } from "../store";
import { AssistantMessage, Compacted, UserMessage } from "./Message";
import { Pictures } from "./Pictures";
import { Composer } from "./Composer";
import { SlotText, useSlot } from "./SlotMeter";
import { CodeHome } from "./CodeHome";
import { Home } from "./Home";
import { useWorkspace } from "./CodePanels";
import { Icon } from "./icons";
import type { MessageView, Part, TodoItem } from "../../shared/protocol";
import type { Draft } from "../../shared/reducer";

export function Thread() {
  const view = useStore((s) => s.view);
  const currentId = useStore((s) => s.currentId);
  const pending = useStore((s) => s.pending);
  const drafts = useStore((s) => s.drafts);
  const runs = useStore((s) => s.runs);
  const loading = useStore((s) => s.loadingView);
  const status = useStore((s) => s.status);
  const tick = useStore((s) => s.tick);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastTop = useRef(0);

  const conversation = view && view.conversation.id === currentId ? view.conversation : null;
  const messages = view && view.conversation.id === currentId ? view.messages : [];
  const run = Object.values(runs).find((r) => r.conversationId === currentId);
  const busy = !!run || (!!pending && pending.conversationId === currentId);
  const liveDraft = run ? drafts[run.assistantMessageId] : undefined;

  // Only the newest summary is in what the model reads; it covers the older ones.
  const summarized = messages.findLast((m) => m.summary)?.id;

  // Stay pinned to the bottom while an answer streams, unless the reader scrolled up.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [tick, messages.length, pending]);
  // A new chat, or a message just sent, always shows the bottom.
  useEffect(() => {
    pinned.current = true;
  }, [currentId, pending]);

  // A search result: its message comes into view with the words marked.
  const focus = useStore((s) => s.focus);
  useEffect(() => {
    if (!focus) return void markWords(null, []);
    pinned.current = false;
    // Tool calls that were folded open first.
    const t = setTimeout(() => reveal(scroller.current, focus), 80);
    return () => clearTimeout(t);
  }, [focus]);

  const code = useStore((s) => s.mode === "code");
  const ws = useWorkspace();
  const slot = useSlot(liveDraft, conversation?.contextTokens ?? 0);
  const todos = code ? latestTodos(messages, drafts, !!run) : null;
  const offline = status && !status.model.online;

  const offlineNote = offline && (
      <div className="offline" role="alert">
        <p>
          The model isn't running. Start {status.model.launcher ? <>it with <code>{status.model.launcher}</code></> : "your model server"}; Locus connects on its own once{" "}
          <code>{status.model.baseUrl}</code> answers.
        </p>
        {status.model.launcher && (
          <button type="button" className="ghost small" onClick={() => void navigator.clipboard.writeText(status.model.launcher!)}>
            Copy path
          </button>
        )}
      </div>
    );

  if (!code && !currentId && !pending)
    return (
      <Home>
        {offlineNote}
        <Composer conversation={null} busy={false} />
      </Home>
    );
  return (
    <div className="thread">
      <div
        className="thread__scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          // Text that arrives between our scrolling and this event also leaves a gap: only going up means the reader left.
          const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          if (near || el.scrollTop < lastTop.current - 2) pinned.current = near;
          lastTop.current = el.scrollTop;
        }}
      >
        <div className="thread__col">
          {!currentId && !pending && code && <CodeHome ws={ws} />}
          {loading && <p className="muted">Loading…</p>}
          {messages.map((m, i) =>
            m.role === "user" ? (
              <UserMessage key={m.id} m={m} busy={busy} />
            ) : (
              <Fragment key={m.id}>
                <AssistantMessage m={m} draft={drafts[m.id]} user={messages[i - 1]?.role === "user" ? messages[i - 1] : undefined} busy={busy} />
                {m.summary && m.id === summarized && <Compacted m={m} busy={busy} />}
              </Fragment>
            ),
          )}
          {pending && pending.conversationId === currentId && (
            <div className="turn turn--user is-pending">
              <div className="user-block">
                {!!pending.images.length && <Pictures srcs={pending.images} />}
                {pending.text && <div className="user-text">{pending.text}</div>}
              </div>
            </div>
          )}
          {todos && <Todos items={todos} />}
          {slot.mode !== "idle" && slot.mode !== "off" && <SlotText {...slot} />}
        </div>
      </div>

      <div className="thread__foot">
        {offlineNote}
        <Composer key={code ? "code" : "chat"} conversation={conversation} busy={busy} />
      </div>
    </div>
  );
}

/** Marks words without touching the page's elements, and tells where the first one is. */
function markWords(root: Element | null, words: string[]): Range | undefined {
  const ranges: Range[] = [];
  if (root && words.length) {
    const find = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n && ranges.length < 500; n = walk.nextNode())
      for (const m of (n.nodeValue ?? "").matchAll(find)) {
        const r = document.createRange();
        r.setStart(n, m.index);
        r.setEnd(n, m.index + m[0].length);
        if (r.getClientRects().length) ranges.push(r);
      }
  }
  CSS.highlights?.set("found", new Highlight(...ranges));
  return ranges[0];
}

function reveal(scroller: HTMLElement | null, f: Focus) {
  const turn = scroller?.querySelector(`[data-mid="${CSS.escape(f.messageId)}"]`);
  if (!scroller || !turn) return;
  const call = f.callId ? turn.querySelector(`[data-call="${CSS.escape(f.callId)}"]`) : null;
  const first = markWords(call ?? turn, f.words);
  const top = (first ?? call ?? turn).getBoundingClientRect().top;
  scroller.scrollTop += top - scroller.getBoundingClientRect().top - scroller.clientHeight / 3;
}

/** The task list of the current turn, until everything on it is done. */
function latestTodos(messages: MessageView[], drafts: Record<string, Draft>, running: boolean): TodoItem[] | null {
  const m = messages[messages.length - 1];
  if (m?.role !== "assistant") return null;
  const parts: Part[] = drafts[m.id]?.parts ?? m.parts;
  const p = parts.findLast((x) => x.type === "tool" && x.name === "TodoWrite" && x.status === "done");
  const items = p?.type === "tool" ? (p.args as { todos?: TodoItem[] } | undefined)?.todos : undefined;
  return items?.length && (running || items.some((t) => t.status !== "completed")) ? items : null;
}

/** The model's task list, as a card at the end of the conversation. */
function Todos({ items }: { items: TodoItem[] }) {
  const done = items.filter((t) => t.status === "completed").length;
  return (
    <div className="todos">
      <p>
        <strong>
          {done} of {items.length} steps done
        </strong>
      </p>
      <ol>
        {items.map((t, i) => (
          <li key={i} className={`is-${t.status}`}>
            <i aria-hidden="true">{t.status === "completed" && <Icon name="check" size={10} />}</i>
            {t.content}
          </li>
        ))}
      </ol>
    </div>
  );
}
