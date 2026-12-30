import { useEffect, useRef, useState, type ReactNode } from "react";
import { MEMORY_KINDS, type HistoryStatus, type MemoryItem, type MemoryKind, type ProjectSummary, type StyleView } from "../../shared/protocol";
import { moveChat, openConversation, openProject, pickStyle, refreshProjects, refreshStatus, refreshStyles, toast } from "../actions";
import { api } from "../api";
import { store, useStore, type DialogState } from "../store";
import { when } from "./Artifacts";
import { Lightbox } from "./Gallery";
import { Icon } from "./icons";
import { Search } from "./Search";

export const closeDialog = () => store.set({ dialog: null });
const fail = (e: unknown) => toast((e as Error).message);

/** A window over the page. The page behind it is inert (App), so the focus stays in here; Escape and a click beside it close it. */
export function Dialog({ title, note, size = "", children }: { title: string; note?: ReactNode; size?: "is-small" | "is-wide" | ""; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    if (!box.current?.contains(document.activeElement)) box.current?.focus();
    return () => before?.focus?.();
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && closeDialog();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  return (
    <div className="over" onPointerDown={(e) => e.target === e.currentTarget && closeDialog()}>
      <div className={`dialog ${size}`} ref={box} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
        <header className="dialog__head">
          <div>
            <h2>{title}</h2>
            {note && <p className="muted">{note}</p>}
          </div>
          <button type="button" className="icon" aria-label="Close" title="Close" onClick={closeDialog}>
            <Icon name="close" />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}

export function Dialogs({ dialog: d }: { dialog: DialogState }) {
  if (d.kind === "memory") return <MemoryDialog projectId={d.projectId} />;
  if (d.kind === "styles") return <StylesDialog />;
  if (d.kind === "project") return <ProjectDialog project={d.project} />;
  if (d.kind === "instructions") return <InstructionsDialog project={d.project} />;
  if (d.kind === "move") return <MoveDialog conversationId={d.conversation.id} from={d.conversation.projectId} />;
  if (d.kind === "pictures") return <Lightbox list={d.list} at={d.at} />;
  return (
    <Dialog title="Search messages">
      <Search query={d.query} everywhere={d.everywhere} />
    </Dialog>
  );
}

function Switch({ label, hint, on, onChange }: { label: string; hint?: ReactNode; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="split__switch">
      <span>
        {label}
        {hint && <small className="muted">{hint}</small>}
      </span>
      <button type="button" className="toggle" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}>
        <i />
      </button>
    </div>
  );
}

/* ---- memory ---- */

const ALWAYS: MemoryKind[] = ["profile", "preference", "instruction"];
const KIND_NAMES: Record<MemoryKind, string> = { profile: "About you", preference: "Preference", instruction: "Instruction", project: "Ongoing work", fact: "Fact", event: "Event" };

function MemoryDialog({ projectId }: { projectId?: string }) {
  const projects = useStore((s) => s.projects);
  const count = useStore((s) => s.status?.memory.count);
  const [items, setItems] = useState<MemoryItem[] | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [past, setPast] = useState<{ h: HistoryStatus; download: string } | null>(null);
  const [at, setAt] = useState<string>("");
  const [filter, setFilter] = useState("");
  const load = () =>
    api.memory().then((r) => {
      setItems(r.items);
      setEnabled(r.enabled);
      setPast({ h: r.history, download: r.download });
      return r.items;
    }, fail);
  useEffect(() => void load(), [count]);
  const moving = past?.h.semantic === "downloading" || past?.h.semantic === "indexing";
  useEffect(() => {
    if (!moving) return;
    const t = setInterval(load, 1500);
    return () => clearInterval(t);
  }, [moving]);

  const want = filter.trim().toLowerCase();
  const shown = (items ?? []).filter((m) => (!projectId || m.projectId === projectId) && (!want || m.content.toLowerCase().includes(want)));
  const always = (m: MemoryItem) => m.pinned || ALWAYS.includes(m.kind);
  const groups: [string, MemoryItem[]][] = projectId
    ? [["In this project", shown]]
    : [["In every new chat", shown.filter((m) => !m.projectId && always(m))], ["Recalled when relevant", shown.filter((m) => !m.projectId && !always(m))], ...projects.map((p): [string, MemoryItem[]] => [p.name, shown.filter((m) => m.projectId === p.id)])];
  const current = shown.find((m) => m.id === at) ?? (at === "" ? groups.flatMap(([, g]) => g)[0] : undefined);
  const name = projects.find((p) => p.id === projectId)?.name;
  return (
    <Dialog title={name ? `Memory of ${name}` : "Memory"} note={name ? "Used only by the chats of this project, and recalled in chats outside of projects." : "What Locus remembers about you. It stays on this computer."} size="is-wide">
      <div className="split">
        <div className="split__list">
          <div className="split__top">
            <label className="plugins__search">
              <Icon name="search" />
              <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find" aria-label="Find in memory" />
            </label>
            <button type="button" className="icon" title="Add a memory" aria-label="Add a memory" aria-pressed={at === "new"} onClick={() => setAt("new")}>
              <Icon name="plus" />
            </button>
          </div>
          <nav aria-label="Memories">
            {groups.map(
              ([title, list]) =>
                !!list.length && (
                  <section key={title}>
                    <h3>{title}</h3>
                    {list.map((m) => (
                      <button key={m.id} type="button" aria-current={current?.id === m.id} onClick={() => setAt(m.id)}>
                        {m.content}
                      </button>
                    ))}
                  </section>
                ),
            )}
            {items && !shown.length && <p className="muted split__none">{want ? "Nothing matches." : "Nothing remembered yet."}</p>}
            {!projectId && past && enabled && (
              <section>
                <h3>Word for word</h3>
                <button type="button" aria-current={at === "past"} onClick={() => setAt("past")}>
                  Past conversations
                </button>
              </section>
            )}
          </nav>
          {!projectId && <Switch label="Memory" hint={enabled ? "Locus notes lasting facts after a reply" : "Nothing is noted or recalled"} on={enabled} onChange={(on) => void api.setMemoryEnabled(on).then((r) => (setEnabled(r.enabled), void refreshStatus()), fail)} />}
        </div>
        <div className="split__detail">
          {at === "new" ? (
            <MemoryForm key="new" projectId={projectId ?? null} done={(id) => void load().then(() => setAt(id ?? ""))} />
          ) : at === "past" && past ? (
            <PastConversations h={past.h} download={past.download} reload={load} />
          ) : current ? (
            <MemoryDetail key={current.id + current.content} m={current} project={projects.find((p) => p.id === current.projectId)} reload={load} gone={() => (setAt(""), void load())} />
          ) : (
            items && <p className="muted split__none">Tell Locus something to remember, in a chat or with the plus button.</p>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function MemoryDetail({ m, project, reload, gone }: { m: MemoryItem; project?: ProjectSummary; reload: () => void; gone: () => void }) {
  const [edit, setEdit] = useState(false);
  const [sure, setSure] = useState(false);
  if (edit) return <MemoryForm m={m} projectId={m.projectId} done={() => (setEdit(false), reload())} />;
  return (
    <>
      <h3>{KIND_NAMES[m.kind]}</h3>
      <p className="muted split__meta">
        Saved {when(m.validFrom).toLowerCase()}
        {project && <>, in {project.name}</>}
        {m.sourceConversationId && (
          <>
            {" "}
            <button type="button" className="link" onClick={() => void openConversation(m.sourceConversationId!)}>
              Open the chat it is from
            </button>
          </>
        )}
      </p>
      <div className="row-wrap split__do">
        <button type="button" className="ghost" onClick={() => setEdit(true)}>
          Edit
        </button>
        <button type="button" className={sure ? "danger" : "ghost"} onBlur={() => setSure(false)} onClick={() => (sure ? void api.deleteMemory(m.id).then(gone, fail) : setSure(true))}>
          {sure ? "Forget it for good" : "Forget"}
        </button>
      </div>
      <div className="split__card">
        <p>{m.content}</p>
        {!!m.entities.length && (
          <div className="row-wrap">
            {m.entities.map((e) => (
              <span key={e} className="tag">
                {e}
              </span>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

function MemoryForm({ m, projectId, done }: { m?: MemoryItem; projectId: string | null; done: (id?: string) => void }) {
  const [text, setText] = useState(m?.content ?? "");
  const [kind, setKind] = useState<MemoryKind>(m?.kind ?? "fact");
  const save = () =>
    m
      ? api.patchMemory(m.id, { content: text.trim(), kind }).then(() => done(m.id), fail)
      : api.addMemory(text.trim(), kind, projectId).then((r) => (r.item ? done(r.item.id) : toast("Locus remembers that already.")), fail);
  return (
    <form
      className="split__form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3>{m ? "Edit memory" : "New memory"}</h3>
      <textarea className="field-box" value={text} onChange={(e) => setText(e.target.value)} rows={5} maxLength={600} autoFocus aria-label="What to remember" placeholder="One fact in one sentence, for example: The user's dog is called Biscuit." />
      <label className="split__field">
        <span>Kind</span>
        <select value={kind} onChange={(e) => setKind(e.target.value as MemoryKind)}>
          {MEMORY_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_NAMES[k]}
            </option>
          ))}
        </select>
        <small className="muted">{ALWAYS.includes(kind) ? "Part of every new chat" : "Recalled when a message is about it"}</small>
      </label>
      <div className="row">
        <button type="button" className="ghost" onClick={() => done(m?.id)}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={text.trim().length < 4}>
          Save
        </button>
      </div>
    </form>
  );
}

function PastConversations({ h, download, reload }: { h: HistoryStatus; download: string; reload: () => void }) {
  return (
    <>
      <h3>Past conversations</h3>
      <p className="muted split__meta">
        {h.exchanges.toLocaleString()} {h.exchanges === 1 ? "exchange" : "exchanges"} kept
      </p>
      <div className="split__card">
        <p>Every question and answer is kept word for word. The model looks through them when a message is about something you discussed before. Chats of a project are only found from within that project.</p>
        <Switch
          label="Find them by meaning too"
          hint={h.semantic === "off" ? "Now they are found by their words. By meaning, “car” also finds “automobile”." : h.semantic === "ready" ? "On. Runs on this computer." : h.semantic === "indexing" ? `Reading old conversations while the model is idle: ${h.done} of ${h.total}` : h.detail}
          on={h.semantic !== "off" && h.semantic !== "error"}
          onChange={(on) => {
            if (on && !confirm(`Turning this on downloads ${download}. It runs on this computer, and afterwards works offline.`)) return;
            void api.setSemantic(on).then(reload, fail);
          }}
        />
      </div>
      <button type="button" className="ghost" onClick={() => store.set({ dialog: { kind: "search", everywhere: true } })}>
        Search all messages
      </button>
    </>
  );
}

/* ---- styles ---- */

function StylesDialog() {
  const styles = useStore((s) => s.styles);
  const used = useStore((s) => (s.view && s.view.conversation.id === s.currentId ? s.view.conversation.style : s.styleNext));
  const [at, setAt] = useState(used);
  const [edit, setEdit] = useState(false);
  const cur = styles.find((s) => s.id === at) ?? styles[0];
  const list = (title: string, some: StyleView[]) =>
    !!some.length && (
      <section>
        <h3>{title}</h3>
        {some.map((s) => (
          <button key={s.id} type="button" aria-current={!edit && cur?.id === s.id} onClick={() => (setAt(s.id), setEdit(false))}>
            {s.name}
            {s.id === used && <Icon name="check" size={14} />}
          </button>
        ))}
      </section>
    );
  return (
    <Dialog title="Styles" note="How Locus writes, from your next message on." size="is-wide">
      <div className="split">
        <div className="split__list">
          <nav aria-label="Styles">
            {list("Presets", styles.filter((s) => s.preset))}
            {list("Yours", styles.filter((s) => !s.preset))}
          </nav>
          <button type="button" className="ghost split__add" onClick={() => (setAt(""), setEdit(true))}>
            <Icon name="plus" />
            New style
          </button>
        </div>
        <div className="split__detail">
          {edit ? (
            <StyleForm key={at} s={at ? cur : undefined} done={(id) => (setEdit(false), setAt(id ?? used))} />
          ) : (
            cur && (
              <>
                <h3>{cur.name}</h3>
                <p className="muted split__meta">{cur.preset ? cur.hint : "Your own style"}</p>
                <div className="row-wrap split__do">
                  <button type="button" className="primary" disabled={cur.id === used} onClick={() => (pickStyle(cur.id), closeDialog())}>
                    {cur.id === used ? "In use" : "Use this style"}
                  </button>
                  {!cur.preset && (
                    <>
                      <button type="button" className="ghost" onClick={() => setEdit(true)}>
                        Edit
                      </button>
                      <button
                        type="button"
                        className="ghost"
                        onClick={() =>
                          confirm(`Delete the style "${cur.name}"? Chats that use it go back to Normal.`) &&
                          void api.deleteStyle(cur.id).then(() => {
                            if (cur.id === used) pickStyle("normal");
                            setAt("normal");
                            return refreshStyles();
                          }, fail)
                        }
                      >
                        Delete
                      </button>
                    </>
                  )}
                </div>
                <div className="split__card">
                  <p>{cur.instructions || "No extra instructions: Locus answers in its own way."}</p>
                </div>
              </>
            )
          )}
        </div>
      </div>
    </Dialog>
  );
}

function StyleForm({ s, done }: { s?: StyleView; done: (id?: string) => void }) {
  const [name, setName] = useState(s?.name ?? "");
  const [text, setText] = useState(s?.instructions ?? "");
  const [from, setFrom] = useState<"sample" | "describe">("describe");
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);
  const online = useStore((x) => x.status?.model.online ?? false);
  const draft = () => {
    setBusy(true);
    void api
      .draftStyle({ [from]: source.trim() })
      .then((r) => setText(r.instructions), fail)
      .finally(() => setBusy(false));
  };
  return (
    <form
      className="split__form"
      onSubmit={(e) => {
        e.preventDefault();
        void api.saveStyle({ name: name.trim(), instructions: text.trim() }, s?.id).then((r) => refreshStyles().then(() => done(r.id)), fail);
      }}
    >
      <h3>{s ? "Edit style" : "New style"}</h3>
      <input className="field-box" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label="Name" maxLength={40} autoFocus />
      <fieldset>
        <legend>Let the model write it</legend>
        <div className="seg is-boxed" role="group" aria-label="From">
          <button type="button" aria-pressed={from === "describe"} onClick={() => setFrom("describe")}>
            From a description
          </button>
          <button type="button" aria-pressed={from === "sample"} onClick={() => setFrom("sample")}>
            From your writing
          </button>
        </div>
        <textarea className="field-box" rows={3} value={source} onChange={(e) => setSource(e.target.value)} maxLength={20000} aria-label={from === "sample" ? "A sample of your writing" : "What it should be like"} placeholder={from === "sample" ? "Paste something you wrote, at least a few sentences" : "Like a friendly senior engineer in a code review"} />
        <button type="button" className="ghost" disabled={busy || !online || source.trim().length < (from === "sample" ? 80 : 3)} title={online ? undefined : "The model is offline"} onClick={draft}>
          {busy ? "Writing…" : "Write the instructions"}
        </button>
      </fieldset>
      <label className="split__stack">
        <span>Instructions</span>
        <textarea className="field-box" rows={6} value={text} onChange={(e) => setText(e.target.value)} maxLength={4000} />
      </label>
      <div className="row">
        <button type="button" className="ghost" onClick={() => done(s?.id)}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={!name.trim() || text.trim().length < 3}>
          Save
        </button>
      </div>
    </form>
  );
}

/* ---- projects ---- */

function ProjectDialog({ project }: { project?: ProjectSummary }) {
  const [name, setName] = useState(project?.name ?? "");
  const [description, setDescription] = useState(project?.description ?? "");
  const save = async () => {
    try {
      if (project) await api.patchProject(project.id, { name: name.trim(), description: description.trim() });
      const id = project?.id ?? (await api.createProject({ name: name.trim(), description: description.trim() })).project.id;
      await refreshProjects();
      openProject(id);
    } catch (e) {
      fail(e);
    }
  };
  return (
    <Dialog title={project ? "Edit details" : "New project"} note="The name and description are for you. The model reads only the instructions and files." size="is-small">
      <form
        className="dialog__form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label className="split__stack">
          <span>Name</span>
          <input className="field-box" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoFocus />
        </label>
        <label className="split__stack">
          <span>What is it about? (optional)</span>
          <textarea className="field-box" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} />
        </label>
        <div className="row">
          <button type="button" className="ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!name.trim()}>
            {project ? "Save" : "Create project"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function InstructionsDialog({ project }: { project: ProjectSummary }) {
  const [text, setText] = useState(project.instructions);
  return (
    <Dialog title="Project instructions" note="Followed in every chat of this project, also in open ones from the next message on.">
      <form
        className="dialog__form"
        onSubmit={(e) => {
          e.preventDefault();
          void api.patchProject(project.id, { instructions: text.trim() }).then(() => (closeDialog(), refreshProjects()), fail);
        }}
      >
        <textarea className="field-box" rows={12} value={text} onChange={(e) => setText(e.target.value)} maxLength={20000} autoFocus aria-label="Project instructions" placeholder="For example: You help me write the handbook of our climbing club. Readers are beginners. Use short sentences and metric units, and base safety rules only on the files here." />
        <div className="row">
          <button type="button" className="ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={text.trim() === project.instructions}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function MoveDialog({ conversationId, from }: { conversationId: string; from: string | null }) {
  const projects = useStore((s) => s.projects).filter((p) => !p.archivedAt && p.id !== from);
  const [filter, setFilter] = useState("");
  const list = projects.filter((p) => p.name.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <Dialog title="Move chat" note="The chat gets the project's instructions, files and memory." size="is-small">
      <div className="dialog__form">
        <label className="plugins__search">
          <Icon name="search" />
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find a project" aria-label="Find a project" autoFocus />
        </label>
        <ul className="picks">
          {list.map((p) => (
            <li key={p.id}>
              <button type="button" onClick={() => (closeDialog(), void moveChat(conversationId, p.id))}>
                <Icon name="projects" />
                <span>{p.name}</span>
                {p.description && <small className="muted">{p.description}</small>}
              </button>
            </li>
          ))}
        </ul>
        {!list.length && <p className="muted">{projects.length ? "Nothing matches." : "There is no other project yet."}</p>}
        <div className="row">
          <button type="button" className="ghost" onClick={() => store.set({ dialog: { kind: "project" } })}>
            New project
          </button>
        </div>
      </div>
    </Dialog>
  );
}
