import { useEffect, useRef, useState } from "react";
import type { ProjectFile, ProjectView } from "../../shared/protocol";
import { openConversation, openFile, openProject, refreshList, refreshProjects, toast } from "../actions";
import { api } from "../api";
import { store, useStore } from "../store";
import { when } from "./Artifacts";
import { Composer } from "./Composer";
import { Icon } from "./icons";
import { Menu } from "./Menu";

const fail = (e: unknown) => toast((e as Error).message);
const sizeText = (n: number) => (n < 1000 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`);

const isReading = (f: ProjectFile) => !f.readable && /\.pdf$/i.test(f.name) && Date.now() - f.createdAt < 120_000;

export function ProjectsPage() {
  const id = useStore((s) => s.projectId);
  return id ? <ProjectPage key={id} id={id} /> : <ProjectList />;
}

function ProjectList() {
  const all = useStore((s) => s.projects);
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const q = query.trim().toLowerCase();
  const list = all.filter((p) => !!p.archivedAt === archived && (!q || p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q)));
  const create = () => store.set({ dialog: { kind: "project" } });
  return (
    <div className="page">
      <div className="page__scroll">
        <div className="page__col plugins">
          <div className="plugins__title">
            <h1>Projects</h1>
            <button type="button" className="primary" onClick={create}>
              New project
            </button>
          </div>
          {!all.length ? (
            <div className="projects-none">
              <Icon name="projects" size={28} />
              <h2>Keep what belongs together in one place</h2>
              <p className="muted">A project gives all its chats the same instructions and files, and a memory of its own.</p>
              <button type="button" className="primary" onClick={create}>
                Create your first project
              </button>
            </div>
          ) : (
            <>
              <div className="plugins__bar">
                <label className="plugins__search">
                  <Icon name="search" />
                  <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search projects" aria-label="Search projects" />
                </label>
                {(archived || all.some((p) => p.archivedAt)) && (
                  <div className="seg is-boxed" role="group" aria-label="Show">
                    <button type="button" aria-pressed={!archived} onClick={() => setArchived(false)}>
                      Active
                    </button>
                    <button type="button" aria-pressed={archived} onClick={() => setArchived(true)}>
                      Archived
                    </button>
                  </div>
                )}
              </div>
              <ul className="project-cards">
                {list.map((p) => (
                  <li key={p.id}>
                    <button type="button" onClick={() => openProject(p.id)}>
                      <strong>
                        {p.name}
                        {p.pinned && <Icon name="pin" size={13} />}
                      </strong>
                      <span className="muted project-cards__about">{p.description}</span>
                      <span className="muted project-cards__foot">
                        {p.chats} {p.chats === 1 ? "chat" : "chats"}, {p.files} {p.files === 1 ? "file" : "files"}
                        <span>{when(p.updatedAt)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {!list.length && <p className="muted">{q ? "Nothing matches." : archived ? "No archived projects." : "All projects are archived."}</p>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const read = (f: File) =>
  new Promise<string>((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).slice(String(r.result).indexOf(",") + 1));
    r.onerror = () => no(r.error);
    r.readAsDataURL(f);
  });

function ProjectPage({ id }: { id: string }) {
  const [v, setV] = useState<ProjectView | null>(null);
  const summary = useStore((s) => s.projects.find((p) => p.id === id));
  const remembered = useStore((s) => s.status?.memory.count);
  const online = useStore((s) => s.status?.model.online ?? true);
  useEffect(() => {
    api.project(id).then(setV, (e) => (fail(e), openProject(null)));
  }, [id, summary?.updatedAt, summary?.instructions, remembered]);
  // The text of a PDF is taken out in the background.
  const reading = v?.files.some(isReading);
  useEffect(() => {
    if (!reading) return;
    const t = setInterval(() => void api.project(id).then(setV, () => {}), 2500);
    return () => clearInterval(t);
  }, [id, reading]);
  if (!v) return <div className="page" />;
  const p = v.project;
  const change = (json: Parameters<typeof api.patchProject>[1]) => api.patchProject(id, json).then((r) => (setV(r), void refreshProjects()), fail);
  const act = (what: string) => {
    if (what === "edit") store.set({ dialog: { kind: "project", project: p } });
    else if (what === "archive") void change({ archived: !p.archivedAt });
    else if (what === "delete" && confirm(`Delete "${p.name}"?\n\nThis deletes its ${p.chats} ${p.chats === 1 ? "chat" : "chats"}, ${p.files} ${p.files === 1 ? "file" : "files"}, instructions and memory for good. To keep them, archive the project instead.`))
      void api.deleteProject(id).then(() => (openProject(null), void refreshList()), fail);
  };
  return (
    <div className="page">
      <div className="page__scroll">
        <div className="project">
          <div className="project__main">
            <button type="button" className="project__back" onClick={() => openProject(null)}>
              <Icon name="left" size={14} />
              All projects
            </button>
            <header className="project__head">
              <h1>{p.name}</h1>
              <button type="button" className="icon" aria-pressed={p.pinned} title={p.pinned ? "Unpin from the sidebar" : "Pin to the sidebar"} aria-label={p.pinned ? "Unpin" : "Pin"} onClick={() => void change({ pinned: !p.pinned })}>
                <Icon name="pin" />
              </button>
              <Menu
                icon="dots"
                iconOnly
                below
                align="right"
                title="Project actions"
                label="Project actions"
                value=""
                items={[
                  { id: "edit", name: "Edit details" },
                  { id: "archive", name: p.archivedAt ? "Unarchive" : "Archive" },
                  { id: "delete", name: "Delete" },
                ]}
                onPick={act}
              />
            </header>
            {p.description && <p className="muted project__about">{p.description}</p>}
            {p.archivedAt ? (
              <p className="notice">
                This project is archived. <button type="button" className="link" onClick={() => void change({ archived: false })}>Unarchive it</button> to start new chats.
              </p>
            ) : (
              <>
                {!online && <p className="notice tone-warning">The model isn't running. You can still set up the project.</p>}
                <Composer conversation={null} busy={false} />
              </>
            )}
            <section className="project__chats">
              <h2>Chats</h2>
              {!v.chats.length && <p className="muted">Chats you start here appear in this list. You can also move an existing chat here from its menu.</p>}
              <ul>
                {v.chats.map((c) => (
                  <li key={c.id}>
                    <button type="button" onClick={() => void openConversation(c.id)}>
                      <span>{c.title ?? "Untitled"}</span>
                      <span className="muted">{when(c.updatedAt)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          </div>
          <aside className="project__side" aria-label="What its chats know">
            <section>
              <header>
                <h2>Instructions</h2>
                <button type="button" className="icon" title={p.instructions ? "Edit instructions" : "Add instructions"} aria-label={p.instructions ? "Edit instructions" : "Add instructions"} onClick={() => store.set({ dialog: { kind: "instructions", project: p } })}>
                  <Icon name={p.instructions ? "edit" : "plus"} />
                </button>
              </header>
              <p className={p.instructions ? "project__text" : "muted"}>{p.instructions || "Tell the model how to work in this project."}</p>
            </section>
            <section>
              <header>
                <h2>Memory</h2>
                <button type="button" className="icon" title="Open the project's memory" aria-label="Open the project's memory" onClick={() => store.set({ dialog: { kind: "memory", projectId: id } })}>
                  <Icon name="memory" />
                </button>
              </header>
              <p className="muted">{v.memories ? `${v.memories} ${v.memories === 1 ? "thing" : "things"} remembered from its chats.` : "Fills up as you chat here."}</p>
              <div className="split__switch">
                <span>
                  Use general memory
                  <small className="muted">What Locus knows about you from other chats</small>
                </span>
                <button type="button" className="toggle" role="switch" aria-checked={p.accountMemory} aria-label="Use general memory" onClick={() => void change({ accountMemory: !p.accountMemory })}>
                  <i />
                </button>
              </div>
            </section>
            <FilesCard v={v} onChange={(x) => (setV(x), void refreshProjects())} />
          </aside>
        </div>
      </div>
    </div>
  );
}

function FilesCard({ v, onChange }: { v: ProjectView; onChange: (v: ProjectView) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState("");
  const [paste, setPaste] = useState(false);
  const id = v.project.id;
  const { chars, budget, searched } = v.capacity;
  const add = async (list: FileList | null) => {
    for (const f of Array.from(list ?? [])) {
      if (f.size > 20_000_000) {
        toast(`${f.name} is larger than 20 MB.`);
        continue;
      }
      setBusy(f.name);
      try {
        const isText = f.type.startsWith("text/") || /\.(?:md|csv|json|ya?ml|toml|log|[jt]sx?|py|rs|go|java|c|h|cpp|cs|rb|php|sh|ps1|sql|tex)$/i.test(f.name);
        onChange(await api.addProjectFile(id, isText && f.size < 5_000_000 ? { name: f.name, text: await f.text() } : { name: f.name, data: await read(f) }));
      } catch (e) {
        fail(e);
      }
    }
    setBusy("");
  };
  const open = (f: ProjectFile) => openFile({ name: f.name, url: `/api/project-files/${f.id}/raw` });
  const share = Math.min(1, chars / budget);
  return (
    <section
      className={drag ? "is-drop" : ""}
      onDragOver={(e) => {
        e.preventDefault();
        setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        void add(e.dataTransfer.files);
      }}
    >
      <header>
        <h2>Files</h2>
        <Menu
          icon="plus"
          iconOnly
          below
          align="right"
          title="Add files"
          label="Add files"
          value=""
          items={[
            { id: "upload", name: "Upload from this computer" },
            { id: "text", name: "Add text" },
          ]}
          onPick={(x) => (x === "upload" ? input.current?.click() : setPaste(true))}
        />
      </header>
      <input ref={input} type="file" multiple hidden onChange={(e) => void add(e.currentTarget.files).then(() => input.current && (input.current.value = ""))} />
      {paste && (
        <TextForm
          cancel={() => setPaste(false)}
          save={(name, text) =>
            void api.addProjectFile(id, { name: /\.\w+$/.test(name) ? name : `${name}.md`, text }).then((x) => {
              onChange(x);
              setPaste(false);
            }, fail)
          }
        />
      )}
      {!v.files.length && !paste && <p className="muted">Documents, notes, data or code that every chat here should know. Drop them here.</p>}
      {!!v.files.length && (
        <>
          <div className="project__room" title={`${chars.toLocaleString()} of ${budget.toLocaleString()} characters`}>
            <i style={{ width: `${Math.max(1.5, share * 100)}%` }} className={searched ? "is-full" : ""} />
          </div>
          <p className="muted small">{searched ? "Too much to read whole: the model searches the files for what it needs." : `${Math.round(share * 100)}% of the room for files. The model reads them whole.`}</p>
          <ul className="project__files">
            {v.files.map((f) => (
              <li key={f.id}>
                <button type="button" onClick={() => open(f)} title={f.name}>
                  <Icon name="file" />
                  <span>{f.name}</span>
                  <small className="muted">{f.readable ? sizeText(f.size) : `${sizeText(f.size)}, ${isReading(f) ? "reading…" : "opened with Python"}`}</small>
                </button>
                <button type="button" className="icon" aria-label={`Remove ${f.name}`} title="Remove" onClick={() => confirm(`Remove ${f.name} from the project?`) && void api.removeProjectFile(id, f.id).then(onChange, fail)}>
                  <Icon name="close" size={13} />
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {busy && (
        <p className="muted small project__busy">
          <span className="spinner" /> Adding {busy}
        </p>
      )}
    </section>
  );
}

function TextForm({ save, cancel }: { save: (name: string, text: string) => void; cancel: () => void }) {
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  return (
    <form
      className="project__paste"
      onSubmit={(e) => {
        e.preventDefault();
        save(name.trim(), text);
      }}
    >
      <input className="field-box" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label="Name" maxLength={100} autoFocus />
      <textarea className="field-box" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste or write the text" aria-label="Text" />
      <div className="row">
        <button type="button" className="ghost small" onClick={cancel}>
          Cancel
        </button>
        <button type="submit" className="primary small" disabled={!name.trim() || !text.trim()}>
          Add
        </button>
      </div>
    </form>
  );
}

