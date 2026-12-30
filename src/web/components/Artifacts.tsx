import { useEffect, useState } from "react";
import type { ArtifactCard, ArtifactKind } from "../../shared/protocol";
import { openArtifact, toast } from "../actions";
import { api } from "../api";
import { Icon } from "./icons";
import { DocView } from "./SidePanel";

const KINDS: { id: ArtifactKind | "all"; name: string }[] = [
  { id: "all", name: "All" },
  { id: "markdown", name: "Documents" },
  { id: "html", name: "Pages" },
  { id: "svg", name: "Graphics" },
  { id: "csv", name: "Sheets" },
  { id: "code", name: "Code" },
];

/** "3h ago" today, "Dec 19" this year, "Nov 5, 2025" before that. */
export function when(t: number, now = Date.now()): string {
  const mins = Math.floor((now - t) / 60_000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  if (mins < 24 * 60) return `${Math.floor(mins / 60)}h ago`;
  const d = new Date(t);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(d.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) });
}

/** The thing itself, small. A page is shown without its scripts and without loading anything. */
function Thumb({ a }: { a: ArtifactCard }) {
  if (a.kind === "html") {
    const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:">`;
    const doc = /<head[^>]*>/i.test(a.preview) ? a.preview.replace(/<head[^>]*>/i, (m) => m + csp) : csp + a.preview;
    return <iframe title="" aria-hidden="true" tabIndex={-1} sandbox="" loading="lazy" srcDoc={doc} />;
  }
  return (
    <div className="card__doc" inert>
      <DocView kind={a.kind} content={a.preview} language={a.language ?? undefined} mode="preview" />
    </div>
  );
}

export function Cards({ list }: { list: ArtifactCard[] }) {
  return (
    <ul className="cards">
      {list.map((a) => (
        <li key={a.id}>
          <button type="button" className={`card kind-${a.kind}`} title={a.conversationTitle ? `${a.title}, from "${a.conversationTitle}"` : a.title} onClick={() => void openArtifact(a)}>
            <span className="card__pic">
              <span className="card__sheet">
                <Thumb a={a} />
              </span>
            </span>
            <span className="card__foot">
              <span>{a.title}</span>
              <span className="muted">{when(a.updatedAt)}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Every artifact from every chat. */
export function ArtifactsPage() {
  const [all, setAll] = useState<ArtifactCard[] | null>(null);
  const [kind, setKind] = useState<ArtifactKind | "all">("all");
  const [query, setQuery] = useState("");
  useEffect(() => {
    api.allArtifacts().then(setAll, (e) => toast((e as Error).message));
  }, []);
  const q = query.trim().toLowerCase();
  const list = (all ?? []).filter((a) => (kind === "all" || a.kind === kind) && (!q || a.title.toLowerCase().includes(q) || a.conversationTitle?.toLowerCase().includes(q)));
  return (
    <div className="page">
      <div className="page__scroll">
        <div className="page__col plugins">
          <div className="plugins__title">
            <h1>Artifacts</h1>
          </div>
          <div className="plugins__bar">
            <label className="plugins__search">
              <Icon name="search" />
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search artifacts" aria-label="Search artifacts" />
            </label>
            <div className="seg is-boxed" role="group" aria-label="Show">
              {KINDS.filter((k) => k.id === "all" || k.id === kind || all?.some((a) => a.kind === k.id)).map((k) => (
                <button key={k.id} type="button" aria-pressed={kind === k.id} onClick={() => setKind(k.id)}>
                  {k.name}
                </button>
              ))}
            </div>
          </div>
          {all && !list.length && <p className="muted">{all.length ? "Nothing matches." : "Documents, pages, graphics and sheets that Locus makes in your chats are collected here. Ask for one to start."}</p>}
          <Cards list={list} />
        </div>
      </div>
    </div>
  );
}
