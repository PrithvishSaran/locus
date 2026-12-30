import { useEffect, useMemo, useRef, useState } from "react";
import type { ConversationSummary, WorkspaceView } from "../../shared/protocol";
import { goTo, newChat, openConversation, openProject, pickWorkspace, refreshList, remove, setTheme, togglePin } from "../actions";
import { isHome, store, useStore } from "../store";
import { NavControls } from "./Header";
import { Icon } from "./icons";
import { Marked, openSearch } from "./Search";

interface Group {
  key: string;
  name: string;
  items: ConversationSummary[];
}

/** Code tasks by project, the most recently used project first. */
function byProject(list: ConversationSummary[], projects: WorkspaceView[]): Group[] {
  const groups = new Map<string, Group>();
  for (const c of [...list].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const key = c.workspaceId ?? "gone";
    const g = groups.get(key) ?? { key, name: projects.find((w) => w.id === key)?.name ?? "Removed projects", items: [] };
    g.items.push(c);
    groups.set(key, g);
  }
  return [...groups.values()];
}

function recent(list: ConversationSummary[]): Group[] {
  const groups: Group[] = ["Pinned", "Recents"].map((name) => ({ key: name, name, items: list.filter((c) => c.pinned === (name === "Pinned")) }));
  return groups.filter((g) => g.items.length);
}

export function Sidebar() {
  const all = useStore((s) => s.conversations);
  const mode = useStore((s) => s.mode);
  const projects = useStore((s) => s.workspaces);
  const page = useStore((s) => s.page);
  const everyProject = useStore((s) => s.projects);
  const projectId = useStore((s) => s.projectId);
  const chatProjects = everyProject.filter((p) => p.pinned && !p.archivedAt);
  const currentId = useStore((s) => s.currentId);
  const search = useStore((s) => s.search);
  const status = useStore((s) => s.status);
  const home = useStore(isHome);
  const theme = useStore((s) => s.theme);
  const runs = useStore((s) => s.runs);
  const overlay = useStore((s) => s.railOverlay);
  const [searching, setSearching] = useState(false);
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const searchRef = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const code = mode === "code";
  const groups = useMemo(() => {
    const list = all.filter((c) => c.mode === mode);
    return code ? byProject(list, projects) : recent(list);
  }, [all, mode, code, projects]);
  const working = new Set(Object.values(runs).map((r) => r.conversationId));
  const model = status?.model;

  useEffect(() => {
    const focus = () => {
      setSearching(true);
      requestAnimationFrame(() => searchRef.current?.focus());
    };
    window.addEventListener("locus:focus-search", focus);
    return () => window.removeEventListener("locus:focus-search", focus);
  }, []);

  const query = (q: string) => {
    store.set({ search: q });
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void refreshList(), 250);
  };
  const go = (fn: () => void) => () => {
    fn();
    store.set({ railOverlay: false });
  };

  return (
    <nav className={`rail${overlay ? " is-open" : ""}`} aria-label="Sidebar">
      <NavControls />
      <div className="rail__scroll">
        <div className="rail__nav">
          <button
            type="button"
            aria-current={home && !page ? "page" : undefined}
            onClick={go(() => {
              newChat();
              window.dispatchEvent(new Event("locus:focus-composer"));
            })}
          >
            <Icon name="plus" />
            New
          </button>
          {searching ? (
            <div className="rail__search">
              <Icon name="search" />
              <input
                ref={searchRef}
                value={search}
                placeholder={code ? "Search tasks" : "Search chats"}
                aria-label="Search"
                onChange={(e) => query(e.target.value)}
                onBlur={() => !store.get().search && setSearching(false)}
                onKeyDown={(e) => {
                  if (e.key !== "Escape") return;
                  query("");
                  setSearching(false);
                }}
              />
            </div>
          ) : (
            <button type="button" title="Ctrl K" onClick={() => window.dispatchEvent(new Event("locus:focus-search"))}>
              <Icon name="search" />
              Search
            </button>
          )}
          <button type="button" aria-current={page === "projects" ? "page" : undefined} onClick={go(() => (code ? pickWorkspace(null) : openProject(null)))}>
            <Icon name="projects" />
            Projects
          </button>
          <button type="button" aria-current={page === "artifacts" ? "page" : undefined} onClick={go(() => store.set({ page: "artifacts" }))}>
            <Icon name="artifacts" />
            Artifacts
          </button>
          <button type="button" aria-current={page === "plugins" ? "page" : undefined} onClick={go(() => store.set({ page: "plugins" }))}>
            <Icon name="plug" />
            Plugins
          </button>
          <button type="button" onClick={go(() => store.set({ dialog: { kind: "memory" } }))}>
            <Icon name="memory" />
            Memory
          </button>
        </div>

        {!code && !search && !!chatProjects.length && (
          <section>
            <p className="rail__group is-plain">Pinned projects</p>
            <ul>
              {chatProjects.map((p) => (
                <li key={p.id} className={page === "projects" && projectId === p.id ? "is-current" : ""}>
                  <button type="button" className="rail__item has-icon" onClick={go(() => openProject(p.id))} title={p.name}>
                    <Icon name="projects" />
                    <span>{p.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {search.trim() && (
          <button type="button" className="rail__more" onClick={go(() => openSearch(search, true))}>
            Search tool calls and results too
          </button>
        )}
        {!groups.length && <p className="rail__empty">{search ? "Nothing matches." : code ? "Your tasks appear here, by project." : "Your chats appear here."}</p>}
        {groups.map((g) => {
          const open = !closed.has(g.key);
          return (
            <section key={g.key}>
              <button
                type="button"
                className="rail__group"
                aria-expanded={open}
                onClick={() => {
                  const n = new Set(closed);
                  if (open) n.add(g.key);
                  else n.delete(g.key);
                  setClosed(n);
                }}
              >
                {g.name}
                <Icon name={open ? "down" : "chevron"} size={12} />
              </button>
              {open && (
                <ul>
                  {g.items.map((c) => (
                    <li key={c.id} className={c.id === currentId && !page ? "is-current" : ""}>
                      <button type="button" className="rail__item" onClick={go(() => void (c.hit ? goTo({ conversationId: c.id, messageId: c.hit, snippet: c.snippet ?? "" }) : openConversation(c.id)))} title={c.title ?? undefined}>
                        <span>{c.title ?? "Untitled"}</span>
                        {c.projectId && !c.snippet && <small className="rail__in">{everyProject.find((p) => p.id === c.projectId)?.name}</small>}
                        {c.snippet && <small><Marked text={c.snippet} /></small>}
                      </button>
                      {working.has(c.id) && <i className="live-dot" aria-label="Working" />}
                      <div className="rail__menu">
                        <button type="button" className="icon" title={c.pinned ? "Unpin" : "Pin"} aria-label={c.pinned ? "Unpin" : "Pin"} aria-pressed={c.pinned} onClick={() => void togglePin(c.id, !c.pinned)}>
                          <Icon name="pin" size={14} />
                        </button>
                        <button type="button" className="icon" title="Delete" aria-label="Delete" onClick={() => confirm(`Delete "${c.title ?? "Untitled"}"? This removes its messages and documents and can't be undone.`) && void remove(c.id)}>
                          <Icon name="trash" size={14} />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>

      <div className="rail__foot" title={model?.error ?? model?.baseUrl}>
        <span className="mark" aria-hidden="true">
          L
        </span>
        <span className="rail__who">
          Locus <span className="muted">· {model?.online ? "Local" : "Offline"}</span>
        </span>
        <button type="button" className="icon" aria-pressed={page === "settings"} title="Settings" aria-label="Settings" onClick={go(() => store.set({ page: "settings" }))}>
          <Icon name="sliders" />
        </button>
        <button type="button" className="icon" title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"} aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
          <Icon name={theme === "dark" ? "sun" : "moon"} />
        </button>
      </div>
    </nav>
  );
}

/** How full the conversation's context is; it turns while the model works. */
export function Ring({ value, busy, title }: { value: number; busy?: boolean; title: string }) {
  const c = 2 * Math.PI * 6;
  const part = Math.min(1, Math.max(value, busy ? 0.25 : 0));
  return (
    <svg className={`ring${busy ? " is-busy" : ""}`} width="16" height="16" viewBox="0 0 16 16" role="img" aria-label={title}>
      <title>{title}</title>
      <circle cx="8" cy="8" r="6" />
      <circle cx="8" cy="8" r="6" strokeDasharray={`${part * c} ${c}`} transform="rotate(-90 8 8)" />
    </svg>
  );
}
