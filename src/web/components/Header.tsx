import { useState } from "react";
import { compact, moveChat, openProject, remove, rename, setMode, togglePin } from "../actions";
import { isHome, store, useStore } from "../store";
import { useWorkspace } from "./CodePanels";
import { Icon } from "./icons";
import { Menu } from "./Menu";
import { openSearch } from "./Search";

export function toggleRail() {
  if (window.innerWidth <= 860) return store.set((s) => ({ railOverlay: !s.railOverlay }));
  const railHidden = !store.get().railHidden;
  localStorage.setItem("locus.rail", railHidden ? "0" : "1");
  store.set({ railHidden });
}

export function toggleEnv() {
  const envOpen = !store.get().envOpen;
  localStorage.setItem("locus.env", envOpen ? "1" : "0");
  store.set({ envOpen, ...(envOpen ? { panel: null } : {}) });
}

/** Sidebar switch, back and forward, and the chat/code switch: in the sidebar, or in the header while it is hidden. */
export function NavControls() {
  const mode = useStore((s) => s.mode);
  return (
    <div className="nav">
      <button type="button" className="icon" title="Show or hide the sidebar" aria-label="Show or hide the sidebar" onClick={toggleRail}>
        <Icon name="sidebar" />
      </button>
      {mode === "chat" ? (
        <span className="wordmark">Locus</span>
      ) : (
        <>
      <button type="button" className="icon" title="Back" aria-label="Back" onClick={() => history.back()}>
        <Icon name="left" />
      </button>
      <button type="button" className="icon" title="Forward" aria-label="Forward" onClick={() => history.forward()}>
        <Icon name="chevron" />
      </button>
        </>
      )}
      <div className="modes" role="tablist" aria-label="Mode">
        <button type="button" role="tab" aria-selected={mode === "chat"} aria-label="Chat" title="Chat" onClick={() => setMode("chat")}>
          <Icon name="chat" />
        </button>
        <button type="button" role="tab" aria-selected={mode === "code"} aria-label="Code" title="Code" onClick={() => setMode("code")}>
          <Icon name="code" />
        </button>
      </div>
    </div>
  );
}

export function Header() {
  const view = useStore((s) => s.view);
  const currentId = useStore((s) => s.currentId);
  const page = useStore((s) => s.page);
  const railHidden = useStore((s) => s.railHidden);
  const envOpen = useStore((s) => s.envOpen);
  const panel = useStore((s) => s.panel);
  const mode = useStore((s) => s.mode);
  const home = useStore(isHome) && !page;
  const incognito = useStore((s) => s.incognitoNext);
  const ws = useWorkspace();
  const c = view && view.conversation.id === currentId ? view.conversation : null;
  const [editing, setEditing] = useState<string | null>(null);

  const project = useStore((s) => s.projects.find((p) => p.id === c?.projectId));
  const save = () => {
    const t = editing?.trim();
    setEditing(null);
    if (c && t && t !== c.title) void rename(c.id, t);
  };
  const act = (id: string) => {
    if (!c) return;
    if (id === "rename") setEditing(c.title ?? "");
    else if (id === "pin") void togglePin(c.id, !c.pinned);
    else if (id === "compact") void compact();
    else if (id === "search") openSearch();
    else if (id === "move") store.set({ dialog: { kind: "move", conversation: c } });
    else if (id === "out") void moveChat(c.id, null);
    else if (id === "export") location.href = `/api/conversations/${c.id}/export`;
    else if (id === "delete" && confirm(`Delete "${c.title ?? "Untitled"}"? This removes its messages and documents and can't be undone.`)) void remove(c.id);
  };
  return (
    <header className={`head${railHidden ? " has-nav" : ""}${home ? " is-home" : ""}`}>
      <NavControls />
      {page || home ? null : editing !== null ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <input value={editing} onChange={(e) => setEditing(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === "Escape" && setEditing(null)} autoFocus aria-label="Title" maxLength={120} />
        </form>
      ) : (
        <>
        {project && (
          <button type="button" className="head__crumb" title="Open the project" onClick={() => openProject(project.id)}>
            {project.name}
            <span aria-hidden="true">/</span>
          </button>
        )}
        <h1>{c?.title ?? (currentId ? "" : mode === "code" ? "New task" : "New chat")}</h1>
        </>
      )}
      {c && !page && editing === null && (
        <Menu
          icon="dots"
          iconOnly
          title="More actions"
          label="More actions"
          value=""
          below
          items={[
            { id: "rename", name: "Rename" },
            { id: "pin", name: c.pinned ? "Unpin" : "Pin" },
            { id: "search", name: "Search this chat", hint: "Ctrl Shift F" },
            { id: "compact", name: "Compact", hint: "Summarize it to free context" },
            ...(c.mode === "chat" ? [{ id: "move", name: c.projectId ? "Move to another project" : "Move to a project" }, ...(c.projectId ? [{ id: "out", name: "Take out of the project" }] : [])] : []),
            { id: "export", name: "Export", hint: "As a Markdown file" },
            { id: "delete", name: "Delete" },
          ]}
          onPick={act}
        />
      )}
      {c?.incognito && <span className="tag">Not remembered</span>}
      <span className="grow" />
      {home && (
        <button type="button" className="icon" aria-pressed={incognito} title={incognito ? "Incognito: Locus neither learns from this chat nor uses what it knows about you" : "Start an incognito chat"} aria-label="Incognito chat" onClick={() => store.set({ incognitoNext: !incognito })}>
          <Icon name="ghost" />
        </button>
      )}
      {!page && !home && (
        <>
          <button type="button" className="icon" aria-pressed={envOpen && !panel} title="Environment" aria-label="Environment" onClick={() => (panel ? store.set({ panel: null, envOpen: true }) : toggleEnv())}>
            <Icon name="list" />
          </button>
          <button
            type="button"
            className="icon"
            aria-pressed={!!panel}
            title={mode === "code" ? "Changes, files and terminal" : "Documents and files"}
            aria-label="Side panel"
            disabled={mode === "code" && !ws}
            onClick={() => store.set({ panel: panel ? null : { tab: mode === "code" ? "changes" : "artifacts" } })}
          >
            <Icon name="panel" />
          </button>
        </>
      )}
      {page && page !== "projects" && (
        <button type="button" className="icon" aria-label="Close" title="Close" onClick={() => store.set({ page: null })}>
          <Icon name="close" />
        </button>
      )}
    </header>
  );
}
