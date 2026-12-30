import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CatalogEntry, ConnectorView, SkillPreview, SkillView } from "../../shared/protocol";
import { refreshSkills, toast } from "../actions";
import { api } from "../api";
import { store, useStore } from "../store";
import { Connector, Custom, GoogleSetup, STATUS, TokenForm, useConnectors } from "./Connectors";
import { Icon } from "./icons";
import { Menu } from "./Menu";

/** Public collections worth knowing. Nothing is read from them until the user opens one. */
const COLLECTIONS = [
  { source: "https://github.com/anthropics/skills", name: "Anthropic skills", by: "Anthropic", description: "Word, Excel, PowerPoint and PDF files, design, web apps" },
  { source: "https://github.com/obra/superpowers", name: "Superpowers", by: "Jesse Vincent", description: "Planning, test-driven work and debugging for coding tasks" },
  { source: "https://github.com/vercel-labs/agent-skills", name: "Vercel skills", by: "Vercel", description: "React, web interface and deployment guidance" },
];

type Show = "all" | "connectors" | "skills";
type Open = { kind: "connector"; id: string } | { kind: "google" } | { kind: "token"; item: CatalogEntry } | { kind: "custom"; start: "url" | "program" | "json" } | { kind: "skill"; skill: SkillView } | { kind: "install"; source: string } | { kind: "write" } | null;

const ORIGIN: Record<SkillView["origin"], string> = { project: "Skill in this project", installed: "Skill", claude: "Skill from your Claude folder", plugin: "Skill from a Claude plugin", bundled: "Comes with Locus" };
const has = (q: string, ...text: (string | undefined)[]) => q.toLowerCase().split(/\s+/).every((w) => text.join(" ").toLowerCase().includes(w));

/** A coloured initial: the colour is fixed by the name, so a plugin always looks the same. */
function Tile({ name, skill }: { name: string; skill?: boolean }) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return (
    <span className="tile" style={skill ? undefined : { background: `oklch(0.52 0.11 ${h})`, color: "#fff" }} aria-hidden="true">
      {skill ? <Icon name="spark" /> : name[0].toUpperCase()}
    </span>
  );
}

export function Plugins() {
  const [open, setOpen] = useState<Open>(null);
  const { view, busy, go, load } = useConnectors(() => setOpen(null));
  const skills = useStore((s) => s.skills);
  const [query, setQuery] = useState("");
  const [show, setShow] = useState<Show>("all");
  const [from, setFrom] = useState("any");
  const [all, setAll] = useState(false);
  useEffect(() => void refreshSkills(), []);

  const q = query.trim();
  const catalog = view?.catalog ?? [];
  const googleIds = new Set(catalog.filter((c) => c.auth === "google").map((c) => c.id));
  const entry = (c: ConnectorView) => catalog.find((x) => x.id === c.catalogId);
  const connectors = (view?.connectors ?? []).filter((c) => show !== "skills" && has(q, c.name, entry(c)?.description) && (from === "any" || (from === "attention" ? c.enabled && c.status !== "ready" : from === "locus")));
  const mine = skills.filter((s) => show !== "connectors" && has(q, s.name, s.description) && (from === "any" || (from === "locus" ? s.origin === "installed" || s.origin === "bundled" : from === "claude" ? s.origin === "claude" || s.origin === "plugin" : from === "project" ? s.origin === "project" : false)));
  // Locus's own skills come first; Claude's can be hundreds and wait behind "Show all".
  const ordered = useMemo(() => [...mine].sort((a, b) => Number(a.origin === "claude" || a.origin === "plugin") - Number(b.origin === "claude" || b.origin === "plugin")), [mine]);
  const own = ordered.filter((s) => s.origin === "installed" || s.origin === "project" || s.origin === "bundled").length;
  const room = Math.max(show === "skills" ? 8 : 3, 6 - connectors.length);
  const shown = all || q ? ordered.slice(0, 400) : ordered.slice(0, own > room ? room : Math.max(own, show === "skills" ? room : Math.min(room, own + 2)));
  const rest = ordered.slice(shown.length);
  const popular = catalog.filter((c) => show !== "skills" && from === "any" && has(q, c.name, c.description, c.by) && !view?.connectors.some((x) => x.catalogId === c.id));
  const collections = COLLECTIONS.filter((c) => show !== "connectors" && from === "any" && has(q, c.name, c.description, c.by));

  const add = (c: CatalogEntry) => {
    if (busy) return;
    if (c.auth === "google") setOpen({ kind: "google" });
    else if (c.auth === "token") setOpen({ kind: "token", item: c });
    else void go(c.id, () => api.addConnector(c.id), c.auth === "oauth");
  };
  const patch = (c: ConnectorView, enabled: boolean) => void api.patchConnector(c.id, { enabled }).then(load, (e) => toast((e as Error).message));
  const removeConnector = (c: ConnectorView) => confirm(`Remove ${c.name}? Its saved sign-in and permissions are deleted.`) && void api.removeConnector(c.id).then(load);
  const removeSkill = (s: SkillView) => confirm(`Remove the skill ${s.name}? Its files are deleted.`) && void api.removeSkill(s.name).then(refreshSkills, (e) => toast((e as Error).message));
  const current = open?.kind === "connector" ? view?.connectors.find((c) => c.id === open.id) : undefined;

  return (
    <div className="page">
      <div className="page__scroll">
        <div className="page__col plugins">
          <div className="plugins__title">
            <h1>Plugins</h1>
            <Menu
              icon="dots"
              iconOnly
              below
              align="right"
              title="More"
              label="More"
              value=""
              items={[{ id: "reload", name: "Reload" }, { id: "settings", name: "Settings and credentials" }, ...(view?.google.signedIn ? [{ id: "google", name: "Sign out of Google" }] : [])]}
              onPick={(id) => {
                if (id === "settings") store.set({ page: "settings" });
                else if (id === "google") void api.googleSignOut().then(load);
                else void Promise.all([load(), refreshSkills()]);
              }}
            />
          </div>
          <div className="plugins__bar">
            <label className="plugins__search">
              <Icon name="search" />
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search plugins" aria-label="Search plugins" />
            </label>
            <div className="seg is-boxed" role="group" aria-label="Show">
              {(["all", "connectors", "skills"] as Show[]).map((x) => (
                <button key={x} type="button" aria-pressed={show === x} onClick={() => setShow(x)}>
                  {x[0].toUpperCase() + x.slice(1)}
                </button>
              ))}
            </div>
            <Menu
              icon="filter"
              iconOnly
              below
              align="right"
              tone={from === "any" ? undefined : "warn"}
              title="Filter"
              label="Filter"
              value={from}
              items={[
                { id: "any", name: "Everything" },
                { id: "attention", name: "Needs attention" },
                { id: "locus", name: "Added in Locus" },
                { id: "claude", name: "From Claude" },
                { id: "project", name: "In this project" },
              ]}
              onPick={setFrom}
            />
            <div className="plugins__add">
              <Menu
                below
                align="right"
                title="Add a plugin"
                label={
                  <>
                    Add <Icon name="down" size={12} />
                  </>
                }
                value=""
                items={[
                  { id: "install", name: "Skill from a link", hint: "GitHub, skills.sh or a SKILL.md" },
                  { id: "write", name: "Write a skill", hint: "Your own instructions" },
                  { id: "url", name: "Connector by address", hint: "A remote MCP server" },
                  { id: "program", name: "Connector as a program", hint: "An MCP server on this computer" },
                  { id: "json", name: "Paste a configuration", hint: "From Claude or a README" },
                ]}
                onPick={(id) => setOpen(id === "install" ? { kind: "install", source: "" } : id === "write" ? { kind: "write" } : { kind: "custom", start: id as "url" })}
              />
            </div>
          </div>

          {(!!connectors.length || !!ordered.length) && (
            <section>
              <h2>Your plugins</h2>
              <ul className="plug">
                {connectors.map((c) => {
                  const e = entry(c);
                  return (
                    <Row
                      key={c.id}
                      name={c.name}
                      tag={!c.enabled ? "Off" : e?.included ? "Included" : undefined}
                      note={`${e?.included ? "Built-in" : c.kind === "stdio" ? "Local MCP server" : "Connector"}${e ? ` · By ${e.by}` : ""}`}
                      state={c.enabled && c.status !== "ready" ? STATUS[c.status] : undefined}
                      onOpen={() => setOpen({ kind: "connector", id: c.id })}
                      menu={[{ id: "toggle", name: c.enabled ? "Turn off" : "Turn on" }, { id: "open", name: "Tools and permissions" }, { id: "remove", name: "Remove" }]}
                      onMenu={(id) => (id === "toggle" ? patch(c, !c.enabled) : id === "open" ? setOpen({ kind: "connector", id: c.id }) : removeConnector(c))}
                    />
                  );
                })}
                {shown.map((s) => (
                  <Row
                    key={s.name}
                    skill
                    name={s.name}
                    note={`${ORIGIN[s.origin]}${s.from && s.from !== "Locus" ? ` · ${s.from.replace(/^https?:\/\/(?:www\.)?/, "").replace(/\/tree\/.*$/, "")}` : ""}`}
                    title={s.description}
                    onOpen={() => setOpen({ kind: "skill", skill: s })}
                    menu={[{ id: "open", name: "Read it" }, ...(s.origin === "installed" ? [...(s.from?.startsWith("http") ? [{ id: "update", name: "Check for an update" }] : []), { id: "remove", name: "Remove" }] : [])]}
                    onMenu={(id) => (id === "remove" ? removeSkill(s) : setOpen(id === "update" ? { kind: "install", source: s.from! } : { kind: "skill", skill: s }))}
                  />
                ))}
                {!!rest.length && (
                  <li className="plug__rest">
                    <span className="tile" aria-hidden="true">
                      <Icon name="spark" />
                    </span>
                    <span>
                      {rest.slice(0, 2).map((s) => s.name).join(", ")}
                      {rest.length > 2 && ` and ${rest.length - 2} more`}
                    </span>
                    <button type="button" className="link" onClick={() => setAll(true)}>
                      Show all
                    </button>
                  </li>
                )}
              </ul>
              {all && !q && (
                <button type="button" className="link" onClick={() => setAll(false)}>
                  Show fewer
                </button>
              )}
            </section>
          )}

          {(!!popular.length || !!collections.length) && (
            <section>
              <h2>Popular plugins</h2>
              <ul className="shop">
                {popular.map((c) => (
                  <Offer key={c.id} name={c.name} text={c.description} note={`${c.included ? "Included" : "Connector"} · By ${c.by}`} busy={busy === c.id} onAdd={() => add(c)} />
                ))}
                {collections.map((c) => (
                  <Offer key={c.source} skill name={c.name} text={c.description} note={`Skills · By ${c.by}`} onAdd={() => setOpen({ kind: "install", source: c.source })} />
                ))}
              </ul>
            </section>
          )}
          {view && !connectors.length && !ordered.length && !popular.length && !collections.length && (
            <p className="muted plugins__none">
              Nothing matches.{" "}
              <button type="button" className="link" onClick={() => (setQuery(""), setFrom("any"), setShow("all"))}>
                Show everything
              </button>
            </p>
          )}
        </div>
      </div>

      {current && view && (
        <Sheet title={current.name} onClose={() => setOpen(null)}>
          {entry(current) && <p className="muted">{entry(current)!.description}</p>}
          {googleIds.has(current.catalogId ?? "") && (
            <button type="button" className="link" onClick={() => setOpen({ kind: "google" })}>
              Choose which Google services to connect
            </button>
          )}
          <Connector c={current} busy={busy === current.id} go={go} reload={load} onRemoved={() => setOpen(null)} redirectUrl={view.redirectUrl} />
        </Sheet>
      )}
      {open?.kind === "google" && view && (
        <Sheet title="Connect Google" onClose={() => setOpen(null)}>
          <GoogleSetup items={catalog.filter((c) => c.auth === "google")} view={view} busy={busy === "google"} onCancel={() => setOpen(null)} onGo={(services, client) => go("google", () => api.connectGoogle(services, client))} />
        </Sheet>
      )}
      {open?.kind === "token" && (
        <Sheet title={`Connect ${open.item.name}`} onClose={() => setOpen(null)}>
          <TokenForm c={open.item} busy={busy === open.item.id} onCancel={() => setOpen(null)} onSave={(t) => go(open.item.id, () => api.addConnector(open.item.id, t), false)} />
        </Sheet>
      )}
      {open?.kind === "custom" && (
        <Sheet title="Add a connector" onClose={() => setOpen(null)}>
          <Custom busy={busy === "custom"} start={open.start} onCancel={() => setOpen(null)} go={go} />
        </Sheet>
      )}
      {open?.kind === "skill" && (
        <Sheet title={open.skill.name} onClose={() => setOpen(null)}>
          <SkillText skill={open.skill} />
        </Sheet>
      )}
      {open?.kind === "install" && (
        <Sheet title="Install skills" onClose={() => setOpen(null)}>
          <Install start={open.source} onDone={() => setOpen(null)} />
        </Sheet>
      )}
      {open?.kind === "write" && (
        <Sheet title="Write a skill" onClose={() => setOpen(null)}>
          <Write onDone={() => setOpen(null)} />
        </Sheet>
      )}
    </div>
  );
}

function Row({ name, tag, note, state, title, skill, onOpen, menu, onMenu }: { name: string; tag?: string; note: string; state?: string; title?: string; skill?: boolean; onOpen: () => void; menu: { id: string; name: string }[]; onMenu: (id: string) => void }) {
  return (
    <li title={title}>
      <button type="button" className="plug__open" onClick={onOpen}>
        <Tile name={name} skill={skill} />
        <strong>{name}</strong>
        {tag && <span className="tag">{tag}</span>}
        {state && <span className="plug__state">{state}</span>}
        <span className="plug__note">{note}</span>
      </button>
      <Menu icon="dots" iconOnly below align="right" title={`Actions for ${name}`} label={name} value="" items={menu} onPick={onMenu} />
    </li>
  );
}

function Offer({ name, text, note, skill, busy, onAdd }: { name: string; text: string; note: string; skill?: boolean; busy?: boolean; onAdd: () => void }) {
  return (
    <li>
      <button type="button" onClick={onAdd} aria-busy={busy}>
        <Tile name={name} skill={skill} />
        <span className="shop__text">
          <strong>
            {name}
            {!skill && <Icon name="verified" size={14} />}
          </strong>
          <span>{text}</span>
          <small>{busy ? "Connecting…" : note}</small>
        </span>
      </button>
    </li>
  );
}

/** A dialog over the page. The browser's own element: it keeps the focus inside and closes on Escape. */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="sheet"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="sheet__box">
        <header>
          <h2>{title}</h2>
          <button type="button" className="icon" aria-label="Close" onClick={onClose}>
            <Icon name="close" />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

function SkillText({ skill }: { skill: SkillView }) {
  const ws = useStore((s) => (s.mode === "code" ? s.workspaceId : null));
  const [d, setD] = useState<{ text: string; dir: string; files: string[] } | null>(null);
  useEffect(() => void api.skill(skill.name, ws).then(setD, (e) => toast((e as Error).message)), [skill.name, ws]);
  return (
    <>
      <p>{skill.description}</p>
      <p className="muted">
        {ORIGIN[skill.origin]}. Use it by asking for it, or type <code>/{skill.name}</code> in the message box.
      </p>
      {d && (
        <>
          <pre className="sheet__text">{d.text}</pre>
          {!!d.files.length && <p className="muted">Other files: {d.files.join(", ")}</p>}
          <p className="conns__target muted">{d.dir}</p>
        </>
      )}
    </>
  );
}

function Install({ start, onDone }: { start: string; onDone: () => void }) {
  const [source, setSource] = useState(start);
  const [found, setFound] = useState<SkillPreview | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = async (names?: string[]) => {
    setBusy(true);
    setError(null);
    try {
      const p = await api.previewSkills(source, names);
      setFound(p);
      setPicked(new Set(p.skills.filter((s) => s.state !== "installed").map((s) => s.name)));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (start) void read();
    // Only for the link the dialog was opened with.
  }, []);
  const toggle = (n: string) =>
    setPicked((cur) => {
      const s = new Set(cur);
      if (!s.delete(n)) s.add(n);
      return s;
    });
  const choosing = !!found && !found.skills.length && !!found.others.length;
  const install = async () => {
    if (!found) return;
    setBusy(true);
    try {
      const { installed } = await api.installSkills(found.id, [...picked], found.skills.some((s) => picked.has(s.name) && s.state === "other"));
      await refreshSkills();
      toast(`Installed ${installed.join(", ")}.`);
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <>
      <form
        className="sheet__line"
        onSubmit={(e) => {
          e.preventDefault();
          void read();
        }}
      >
        <input value={source} onChange={(e) => (setSource(e.target.value), setFound(null))} placeholder="https://github.com/owner/repo" aria-label="Link to a skill" autoFocus={!start} spellCheck={false} />
        <button type="submit" className={found ? "ghost" : "primary"} disabled={busy || source.trim().length < 3}>
          {busy && !found ? "Reading…" : "Look"}
        </button>
      </form>
      {error && <p className="tone-error">{error}</p>}
      {choosing && (
        <>
          <p className="muted">{found.others.length} skills are there. Choose the ones you want to look at.</p>
          <div className="sheet__checks">
            {found.others.map((n) => (
              <label key={n}>
                <input type="checkbox" checked={picked.has(n)} onChange={() => toggle(n)} /> {n}
              </label>
            ))}
          </div>
          <div className="row-wrap">
            <button type="button" className="primary" disabled={busy || !picked.size} onClick={() => void read([...picked])}>
              {busy ? "Reading…" : `Look at ${picked.size || "the chosen"}`}
            </button>
            <button type="button" className="ghost" disabled={busy} onClick={() => setPicked(new Set(found.others))}>
              Choose all
            </button>
          </div>
        </>
      )}
      {found && !found.skills.length && !found.others.length && (
        <>
          <p>There are no skills at this link.{found.mcpServers && " It describes an MCP server; you can add it under Add, Paste a configuration:"}</p>
          {found.mcpServers && <pre className="sheet__text">{found.mcpServers}</pre>}
        </>
      )}
      {!!found?.skills.length && (
        <>
          <p className="muted">The model follows these instructions when it uses a skill. Read what you don't know. Nothing in them runs when you install.</p>
          {found.skills.map((s) => (
            <details key={s.name} className="found" open={found.skills.length === 1}>
              <summary>
                <input type="checkbox" checked={picked.has(s.name)} disabled={s.state === "installed"} onChange={() => toggle(s.name)} aria-label={`Install ${s.name}`} onClick={(e) => e.stopPropagation()} />
                <strong>{s.name}</strong>
                <span className="muted">
                  {s.state === "installed" ? "Installed" : s.state === "update" ? "Update" : s.state === "other" ? "Replaces another skill of this name" : `${s.files} ${s.files === 1 ? "file" : "files"}`}
                </span>
                {!!s.warnings.length && <span className="plug__state">{s.warnings.length === 1 ? "1 warning" : `${s.warnings.length} warnings`}</span>}
              </summary>
              <p>{s.description}</p>
              {s.warnings.map((w) => (
                <p key={w} className="notice tone-warning">
                  {w}
                </p>
              ))}
              {!!s.scripts.length && <p className="muted">Programs in it: {s.scripts.join(", ")}</p>}
              <pre className="sheet__text">{s.text}</pre>
            </details>
          ))}
          <div className="row-wrap">
            <button type="button" className="primary" disabled={busy || !picked.size} onClick={() => void install()}>
              {busy ? "Installing…" : picked.size === 1 ? "Install" : `Install ${picked.size}`}
            </button>
            <span className="muted">Version {found.commit.slice(0, 8)}</span>
          </div>
        </>
      )}
    </>
  );
}

function Write({ onDone }: { onDone: () => void }) {
  const [f, setF] = useState({ name: "", description: "", instructions: "" });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: k === "name" ? e.target.value.toLowerCase().replace(/[^a-z0-9-]+/g, "-") : e.target.value });
  return (
    <form
      className="conns__form is-plain"
      onSubmit={(e) => {
        e.preventDefault();
        void api.createSkill({ ...f, name: f.name.replace(/^-+|-+$/g, "") }).then(
          () => (void refreshSkills(), onDone()),
          (x) => toast((x as Error).message),
        );
      }}
    >
      <label className="field">
        <span>Name</span>
        <input value={f.name} onChange={set("name")} required maxLength={64} placeholder="weekly-report" autoFocus spellCheck={false} />
      </label>
      <label className="field">
        <span>What it does and when to use it</span>
        <textarea value={f.description} onChange={set("description")} required minLength={10} maxLength={1024} rows={2} placeholder="Writes my weekly report. Use when I ask for a status update." />
        <small>The model finds the skill by this text.</small>
      </label>
      <label className="field">
        <span>Instructions</span>
        <textarea value={f.instructions} onChange={set("instructions")} required minLength={20} rows={10} placeholder="Steps, rules and examples, in markdown" />
      </label>
      <div className="row-wrap">
        <button type="submit" className="primary">
          Save skill
        </button>
      </div>
    </form>
  );
}
