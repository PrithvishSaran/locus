import { useCallback, useEffect, useRef, useState } from "react";
import type { PreviewView, WorkspaceView } from "../../shared/protocol";
import { toast } from "../actions";
import { api } from "../api";
import { useStore } from "../store";
import { Icon } from "./icons";
import { Menu } from "./Menu";

const SIZES = [
  { id: "fit", name: "Fill the panel", width: 0, height: 0 },
  { id: "desktop", name: "Desktop", hint: "1280 × 800", width: 1280, height: 800 },
  { id: "tablet", name: "Tablet", hint: "768 × 1024", width: 768, height: 1024 },
  { id: "phone", name: "Phone", hint: "390 × 844", width: 390, height: 844 },
];

/** The project's own page, live. The model looks at the same server in a browser of its own. */
export function Preview({ ws }: { ws: WorkspaceView }) {
  const conversationId = useStore((s) => s.currentId);
  const tick = useStore((s) => s.changeTick);
  const [v, setV] = useState<PreviewView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<{ command: string; port: string } | null>(null);
  const [path, setPath] = useState("/");
  const [typed, setTyped] = useState("/");
  const [load, setLoad] = useState(0);
  const [size, setSize] = useState("fit");
  const [logs, setLogs] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });

  const refresh = useCallback(() => api.preview(ws.id).then(setV, () => {}), [ws.id]);
  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, [refresh]);
  // Servers with hot reload update the page themselves; for the others it is loaded again after an edit.
  const hot = v?.server?.hot;
  useEffect(() => {
    if (tick && hot === false) setLoad((n) => n + 1);
  }, [tick, hot]);
  const ready = v?.server?.state === "ready";
  useEffect(() => {
    if (!stage.current) return;
    const o = new ResizeObserver(([e]) => setRoom({ width: e.contentRect.width, height: e.contentRect.height }));
    o.observe(stage.current);
    return () => o.disconnect();
  }, [ready, logs]);

  const run = async (action: () => Promise<PreviewView>) => {
    setBusy(true);
    setError(null);
    try {
      setV(await action());
      setForm(null);
      setLoad((n) => n + 1);
    } catch (e) {
      setError((e as Error).message);
      void refresh();
    } finally {
      setBusy(false);
    }
  };
  const start = (json: { name?: string; command?: string; port?: number }) => void run(() => api.startPreview(ws.id, { ...json, conversationId: conversationId ?? undefined }));

  if (!v) return null;
  const s = v.server;
  if (!s || s.state !== "ready") {
    const waiting = busy || s?.state === "starting";
    const f = form ?? (v.configs.length ? null : { command: v.suggestion?.command ?? "", port: String(v.suggestion?.port ?? 3000) });
    return (
      <div className="preview__empty">
        <h3>{waiting ? "Starting…" : "See the page while you work"}</h3>
        <p className="muted">{waiting ? "Waiting for the server to answer." : "Start the project's dev server. The model can then look at the page too, click through it and read its errors."}</p>
        {(error ?? v.error) && <pre className="conns__error">{error ?? v.error}</pre>}
        {!waiting &&
          v.configs.map((c) => (
            <div key={c.name} className="preview__server">
              <div>
                <strong>{c.name}</strong>
                <code>{c.command}</code>
              </div>
              <button type="button" className="primary" onClick={() => start({ name: c.name })}>
                Start
              </button>
            </div>
          ))}
        {!waiting && !v.error && f && (
          <form
            className="conns__form is-plain"
            onSubmit={(e) => {
              e.preventDefault();
              start({ name: "web", command: f.command, port: Number(f.port) });
            }}
          >
            <label className="field">
              <span>Command</span>
              <input value={f.command} onChange={(e) => setForm({ ...f, command: e.target.value })} required placeholder="npm run dev" spellCheck={false} />
            </label>
            <label className="field">
              <span>Port</span>
              <input value={f.port} onChange={(e) => setForm({ ...f, port: e.target.value })} required type="number" min={1} max={65535} />
            </label>
            <div className="row-wrap">
              <button type="submit" className="primary">
                Save and start
              </button>
              <span className="muted">Saved to .claude/launch.json</span>
            </div>
          </form>
        )}
        {(waiting || !!error) && v.log && <pre className="preview__log">{v.log.slice(-4000)}</pre>}
      </div>
    );
  }

  const fixed = SIZES.find((x) => x.id === size)!;
  const scale = fixed.width ? Math.min(1, (room.width - 24) / fixed.width, (room.height - 24) / fixed.height) : 1;
  return (
    <div className="preview">
      <div className="preview__bar">
        <button type="button" className="icon" title="Reload" aria-label="Reload" onClick={() => setLoad(load + 1)}>
          <Icon name="reload" />
        </button>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const to = `/${typed.trim().replace(/^https?:\/\/[^/]*/, "").replace(/^\/+/, "")}`;
            setTyped(to);
            setPath(to);
            setLoad(load + 1);
          }}
        >
          <span className="muted">{s.url.replace("http://", "")}</span>
          <input value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Path" spellCheck={false} />
        </form>
        <Menu icon="laptop" iconOnly below align="right" title="Window size" label="Window size" value={size} items={SIZES} onPick={setSize} />
        <button type="button" className="icon" aria-pressed={logs} title="Server output" aria-label="Server output" onClick={() => setLogs(!logs)}>
          <Icon name="terminal" />
        </button>
        <a className="icon" href={s.url + path} target="_blank" rel="noopener noreferrer" title="Open in the browser" aria-label="Open in the browser">
          <Icon name="out" />
        </a>
        <button type="button" className="icon" disabled={busy} title={s.own ? "Stop the server" : "Close the preview"} aria-label={s.own ? "Stop the server" : "Close the preview"} onClick={() => void api.stopPreview(ws.id).then(setV, (e) => toast((e as Error).message))}>
          <Icon name="stop" />
        </button>
      </div>
      <div className={`preview__stage${fixed.width ? " is-framed" : ""}`} ref={stage}>
        {/* No top navigation: the page may not take Locus's own tab somewhere else. */}
        <iframe
          key={load}
          title={`${s.name} preview`}
          src={s.url + path}
          sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"
          style={fixed.width ? { width: fixed.width, height: fixed.height, transform: `scale(${scale})`, marginRight: -fixed.width * (1 - scale), marginBottom: -fixed.height * (1 - scale) } : undefined}
        />
      </div>
      {logs && <pre className="preview__log">{v.log.trim() || (s.own ? "The server wrote nothing yet." : "This server was already running, so its output is not here.")}</pre>}
    </div>
  );
}
