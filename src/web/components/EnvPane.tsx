import { useEffect, useState } from "react";
import type { ConnectorsView, JobView } from "../../shared/protocol";
import { openProject, refreshStatus, refreshWorkspaces, toast } from "../actions";
import { api } from "../api";
import { store, useStore } from "../store";
import { useWorkspace } from "./CodePanels";
import { Counts } from "./Diff";
import { Icon, type IconName } from "./icons";

const fail = (e: unknown) => toast((e as Error).message);

/** What the model is working with right now: where it runs, what it may use, and what is still running. */
export function EnvPane() {
  const code = useStore((s) => s.mode === "code");
  const model = useStore((s) => s.status?.model);
  const memory = useStore((s) => s.status?.memory);
  const view = useStore((s) => (s.view && s.view.conversation.id === s.currentId ? s.view : null));
  const documents = useStore((s) => s.artifacts);
  const ws = useWorkspace();
  const changes = view?.messages.findLast((m) => m.meta.changes && !m.meta.undoneAt);
  const tokens = view?.conversation.contextTokens ?? 0;
  const project = useStore((s) => s.projects.find((p) => p.id === view?.conversation.projectId));
  const parent = ws?.path.slice(0, -ws.name.length);

  return (
    <aside className="env" aria-label="Environment">
      <section>
        <h2>Environment</h2>
        <Row icon="laptop" label="Local">
          <span className={model?.online ? "muted" : "warn"}>{model?.online ? model.model : "Model offline"}</span>
        </Row>
        {code && ws && (
          <Row icon="folder" label={ws.name} note={parent && parent.length < 24 ? parent : undefined} title={ws.path} onClick={() => store.set({ panel: { tab: "files" } })} />
        )}
        {code && ws?.branch && <Row icon="branch" label={ws.branch} />}
        {code && ws && (
          <Row icon="note" label="Instructions" onClick={() => (ws.instructions[0] ? store.set({ panel: { tab: "files", path: ws.instructions[0] } }) : window.dispatchEvent(new CustomEvent("locus:draft", { detail: "Write a CLAUDE.md with the build commands and conventions of this project" })))}>
            <span className="muted">{ws.instructions[0] ?? "Add"}</span>
          </Row>
        )}
        <Row icon="memory" label="Memory" onClick={() => store.set({ dialog: { kind: "memory" } })}>
          {!!memory?.count && <span className="muted">{memory.count}</span>}
        </Row>
        {project && (
          <Row icon="projects" label={project.name} title="Project" onClick={() => openProject(project.id)}>
            <span className="muted">Project</span>
          </Row>
        )}
        <Row icon="think" label="Remember across chats">
          <Switch label="Remember across chats" on={!!memory?.enabled} onChange={(on) => void api.setMemoryEnabled(on).then(refreshStatus, fail)} />
        </Row>
        {code && ws && (
          <Row icon="shield" label="Check after changes" sub={ws.checkCommand ?? ws.suggestedCheck ?? "Set a command first"} onClick={() => store.set({ panel: { tab: "project" } })}>
            <Switch
              label="Check after changes"
              on={ws.checkEnabled && !!ws.checkCommand}
              disabled={!ws.checkCommand && !ws.suggestedCheck}
              onChange={(on) => void api.patchWorkspace(ws.id, { checkEnabled: on, checkCommand: ws.checkCommand ?? ws.suggestedCheck }).then(refreshWorkspaces, fail)}
            />
          </Row>
        )}
        {!!tokens && (
          <Row icon="gauge" label="Context">
            <span className="muted num">
              {(tokens / 1000).toFixed(1)}k of {Math.round((model?.contextLength ?? 65536) / 1024)}k
            </span>
          </Row>
        )}
      </section>

      <ConnectorList />

      {!!changes && (
        <section>
          <h2>Changes</h2>
          <Row icon="edit" label="Last reply" onClick={() => store.set({ panel: { tab: "changes", messageId: changes.id } })}>
            <Counts added={changes.meta.changes!.added} removed={changes.meta.changes!.removed} />
          </Row>
          <Row icon="diff" label="Whole conversation" onClick={() => store.set({ panel: { tab: "changes" } })} />
        </section>
      )}
      {!code && !!documents.length && (
        <section>
          <h2>Documents</h2>
          {documents.slice(0, 5).map((d) => (
            <Row key={d.id} icon="doc" label={d.title} onClick={() => store.set({ panel: { tab: "artifacts", artifactId: d.id } })} />
          ))}
        </section>
      )}
      {code && <JobList />}
    </aside>
  );
}

function Row({ icon, badge, label, note, sub, title, onClick, children }: { icon?: IconName; badge?: string; label: string; note?: string; sub?: string; title?: string; onClick?: () => void; children?: React.ReactNode }) {
  const text = (
    <>
      {icon ? <Icon name={icon} /> : <span className="env__badge">{badge}</span>}
      <span className="env__label">
        {label}
        {note && <span className="muted"> · {note}</span>}
        {sub && <small>{sub}</small>}
      </span>
    </>
  );
  return (
    <div className="env__row" title={title}>
      {onClick ? (
        <button type="button" onClick={onClick}>
          {text}
        </button>
      ) : (
        <div>{text}</div>
      )}
      {children}
    </div>
  );
}

function Switch({ label, on, disabled, onChange }: { label: string; on: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <button type="button" className="toggle" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)}>
      <i />
    </button>
  );
}

function ConnectorList() {
  const [view, setView] = useState<ConnectorsView | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    const load = () => void api.connectors().then(setView, () => {});
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, []);
  if (!view) return null;
  const mine = view.connectors.filter((c) => c.enabled);
  const more = view.catalog.filter((c) => !view.connectors.some((x) => x.catalogId === c.id));
  const open = () => store.set({ page: "plugins" });
  const rows = [
    ...mine.map((c) => (
      <Row key={c.id} badge={c.name[0].toUpperCase()} label={c.name} onClick={open}>
        {c.status !== "ready" && (
          <button type="button" className="warn" onClick={open}>
            {c.status === "signin" ? "Sign in" : "Fix"}
          </button>
        )}
      </Row>
    )),
    ...more.map((c) => (
      <Row key={c.id} badge={c.name[0]} label={c.name}>
        <button type="button" className="warn" onClick={open}>
          Connect
        </button>
      </Row>
    )),
  ];
  const first = Math.max(3, mine.length);
  return (
    <section>
      <h2>Connectors</h2>
      {all ? rows : rows.slice(0, first)}
      {rows.length > first && (
        <button type="button" className="env__more" onClick={() => setAll(!all)}>
          {all ? "Show less" : "Show more"}
        </button>
      )}
    </section>
  );
}

function JobList() {
  const id = useStore((s) => s.currentId);
  const [jobs, setJobs] = useState<JobView[]>([]);
  useEffect(() => {
    if (!id) return setJobs([]);
    let gone = false;
    const load = () => api.jobs(id).then((j) => !gone && setJobs(j), () => {});
    void load();
    const t = setInterval(load, 2000);
    return () => {
      gone = true;
      clearInterval(t);
    };
  }, [id]);
  if (!jobs.length) return null;
  const running = jobs.filter((j) => j.status === "running");
  const done = jobs.length - running.length;
  const age = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`);
  const open = () => store.set({ panel: { tab: "terminal" } });
  return (
    <section>
      <h2>Background commands</h2>
      {running.map((j) => (
        <Row key={j.id} icon="terminal" label={j.command} onClick={open}>
          <span className="muted num">{age(Date.now() - j.startedAt)}</span>
          <button type="button" className="env__stop" aria-label={`Stop ${j.command}`} title="Stop" onClick={() => void api.stopJob(j.id).then(() => api.jobs(id!).then(setJobs), fail)} />
        </Row>
      ))}
      {!!done && <Row icon="check" label={`${done} finished`} onClick={open} />}
    </section>
  );
}
