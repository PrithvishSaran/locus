import { useEffect, useState } from "react";
import type { SearchHit } from "../../shared/protocol";
import { goTo, openFile } from "../actions";
import { api } from "../api";
import { store, useStore } from "../store";
import { when } from "./Artifacts";
import { Icon } from "./icons";

/** A search result's text with the words that matched. */
export function Marked({ text }: { text: string }) {
  return <>{text.split(/(\u0001[^\u0002]*\u0002)/).map((t, i) => (i % 2 ? <mark key={i}>{t.slice(1, -1)}</mark> : t))}</>;
}

const FROM = [
  { id: "", name: "Everything" },
  { id: "user", name: "You" },
  { id: "assistant", name: "Answers" },
  { id: "tools", name: "Tools" },
];
const who = (h: SearchHit) => ({ user: "You", assistant: "Answer", call: `${h.tool} call`, result: `${h.tool ?? "Tool"} result`, event: "Locus" })[h.role];

/** Keyword search over the word-for-word record of the chats: also what the model has only a summary of. */
export function Search({ query, everywhere }: { query?: string; everywhere?: boolean }) {
  const currentId = useStore((s) => s.currentId);
  const tick = useStore((s) => s.changeTick);
  const [q, setQ] = useState(query ?? "");
  const [all, setAll] = useState(!!everywhere);
  const [from, setFrom] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [error, setError] = useState("");
  const wide = all || !currentId;

  useEffect(() => void (query !== undefined && setQ(query)), [query]);
  useEffect(() => setAll(!!everywhere), [everywhere]);
  useEffect(() => {
    if (!q.trim()) return setHits(null);
    let gone = false;
    const t = setTimeout(
      () =>
        api.search(q, wide ? null : currentId, from).then(
          // In one chat the order of the conversation is easier to follow than the order of relevance.
          (h) => !gone && (setError(""), setHits(wide ? h : h.sort((a, b) => b.id - a.id))),
          (e) => !gone && setError((e as Error).message),
        ),
      200,
    );
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [q, wide, currentId, from, tick]);

  return (
    <div className="search">
      <div className="search__box">
        <Icon name="search" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={wide ? "Search all chats" : "Search this chat"} aria-label="Search messages" autoFocus spellCheck={false} />
      </div>
      <div className="search__how">
        <div className="seg" role="group" aria-label="From">
          {FROM.map((f) => (
            <button key={f.id} type="button" aria-pressed={from === f.id} onClick={() => setFrom(f.id)}>
              {f.name}
            </button>
          ))}
        </div>
        {currentId && (
          <label>
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> All chats
          </label>
        )}
      </div>
      {error && <p className="panel__empty tone-error">{error}</p>}
      {!hits && !error && <p className="panel__empty muted">Every message, tool call and result is kept word for word, also after older messages were summarized for the model. Use quotes for an exact phrase.</p>}
      {hits && !hits.length && <p className="panel__empty muted">Nothing matches.</p>}
      <ul>
        {hits?.map((h) => (
          <li key={h.id}>
            <button type="button" className="search__hit" onClick={() => (store.set({ dialog: null }), void goTo(h))}>
              <span className="search__who">
                <strong>{who(h)}</strong>
                <span className="muted">{wide ? `${h.title ?? "Untitled"}, ` : ""}{when(h.createdAt)}</span>
              </span>
              <span className="search__text">
                <Marked text={h.snippet} />
              </span>
            </button>
            {(h.role === "result" || h.role === "call" || h.role === "event") && (
              <button type="button" className="link" onClick={() => openFile({ name: who(h), url: `/api/transcript/${h.id}`, kind: "text", note: `From ${h.title ?? "a chat"}, ${when(h.createdAt)}` })}>
                Full text
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export const openSearch = (query?: string, everywhere = false) => store.set({ dialog: { kind: "search", query, everywhere } });
