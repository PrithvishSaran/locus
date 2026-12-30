import { useEffect, useState } from "react";
import { api, type FolderListing } from "../api";
import { openFolder, pickWorkspace, send, toast } from "../actions";
import { useStore } from "../store";
import type { WorkspaceView } from "../../shared/protocol";
import { Icon } from "./icons";

/** Code mode with no task open: pick a project, or start in the one that is picked. */
export function CodeHome({ ws }: { ws: WorkspaceView | undefined }) {
  const all = useStore((s) => s.workspaces);
  const [browsing, setBrowsing] = useState(false);
  if (ws?.available)
    return (
      <div className="empty">
        <h2>{ws.name}</h2>
        <p className="muted">{ws.path}</p>
        <ul className="starters">
          {starters(ws).map((t) => (
            <li key={t}>
              <button type="button" onClick={() => void send(t)}>
                {t}
              </button>
            </li>
          ))}
        </ul>
        <button type="button" className="link" onClick={() => pickWorkspace(null)}>
          Work in another project
        </button>
      </div>
    );
  return (
    <div className="empty">
      <h2>Open a project</h2>
      <p className="muted">The model can read and change files in the folder you choose. Every reply's changes can be reviewed and undone.</p>
      {!!all.length && (
        <ul className="projects">
          {all.map((w) => (
            <li key={w.id}>
              <button type="button" disabled={!w.available} onClick={() => pickWorkspace(w.id)}>
                <Icon name="folder" />
                <strong>{w.name}</strong>
                <span className="muted">{w.available ? w.path : "This folder is gone"}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {browsing ? (
        <FolderPicker />
      ) : (
        <button type="button" className={all.length ? "ghost" : "primary"} onClick={() => setBrowsing(true)}>
          Choose a folder
        </button>
      )}
    </div>
  );
}

function starters(ws: WorkspaceView): string[] {
  return ["Explain how this project is put together", ws.suggestedCheck ? `Run ${ws.suggestedCheck} and fix what fails` : "Find a likely bug and fix it", ...(ws.instructions.length ? [] : ["Write a CLAUDE.md with the build commands and conventions of this project"])];
}

function FolderPicker() {
  const [at, setAt] = useState<FolderListing | null>(null);
  const [text, setText] = useState("");
  const go = (path?: string) =>
    api.folders(path).then(
      (f) => {
        setAt(f);
        setText(f.path);
      },
      (e) => toast((e as Error).message),
    );
  useEffect(() => void go(), []);
  const open = (path: string) => openFolder(path).catch((e) => toast((e as Error).message));
  return (
    <div className="folders">
      <form
        className="folders__bar"
        onSubmit={(e) => {
          e.preventDefault();
          void go(text);
        }}
      >
        <button type="button" className="icon" aria-label="Up one folder" title="Up one folder" disabled={!at?.parent} onClick={() => at?.parent && void go(at.parent)}>
          <Icon name="up" />
        </button>
        <input value={text} onChange={(e) => setText(e.target.value)} aria-label="Folder path" spellCheck={false} autoFocus />
        <button type="button" className="primary" disabled={!at} onClick={() => void open(text)}>
          Open this folder
        </button>
      </form>
      <ul>
        {at?.folders.map((f) => (
          <li key={f.path}>
            <button type="button" onClick={() => void go(f.path)}>
              <Icon name="folder" />
              {f.name}
              {f.project && <span className="tag">project</span>}
            </button>
            {f.project && (
              <button type="button" className="link" onClick={() => void open(f.path)}>
                Open
              </button>
            )}
          </li>
        ))}
        {at && !at.folders.length && <li className="muted folders__none">No folders in here.</li>}
      </ul>
      {at && at.drives.length > 1 && (
        <div className="folders__drives">
          {at.drives.map((d) => (
            <button key={d} type="button" className="link" onClick={() => void go(d)}>
              {d}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
