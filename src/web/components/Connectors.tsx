import { useCallback, useEffect, useRef, useState } from "react";
import type { CatalogEntry, ConnectorsView, ConnectorView, ToolPolicy } from "../../shared/protocol";
import { toast } from "../actions";
import { api } from "../api";

/** Google's own page that creates a client for one person's account, with the right APIs and settings already chosen. */
const GOOGLE_SETUP = "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true";

export const STATUS: Record<ConnectorView["status"], string> = { ready: "Connected", signin: "Sign in needed", client: "Needs a client ID", error: "Not working", new: "Not connected" };

/** The connectors as the server has them, and a way to run actions that may need a sign-in page. */
export function useConnectors(onDone: () => void) {
  const [view, setView] = useState<ConnectorsView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const waiting = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(() => api.connectors().then(setView, (e) => toast((e as Error).message)), []);
  useEffect(() => {
    void load();
    // Coming back from a sign-in tab: show the result at once.
    window.addEventListener("focus", load);
    return () => {
      window.removeEventListener("focus", load);
      if (waiting.current) clearInterval(waiting.current);
    };
  }, [load]);

  /** Runs an action that may need a sign-in page. The tab is opened during the click, or the browser would block it. */
  const go = async (key: string, action: () => Promise<{ authUrl?: string }>, mayOpen = true): Promise<boolean> => {
    if (busy) return false;
    setBusy(key);
    const tab = mayOpen ? window.open("about:blank", "_blank") : null;
    try {
      const { authUrl } = await action();
      if (authUrl) {
        if (tab) {
          tab.opener = null;
          tab.location.replace(authUrl);
        } else window.open(authUrl, "_blank", "noopener");
        if (waiting.current) clearInterval(waiting.current);
        let n = 0;
        waiting.current = setInterval(() => (++n > 100 ? clearInterval(waiting.current!) : void load()), 3000);
      } else tab?.close();
      onDone();
      return true;
    } catch (e) {
      tab?.close();
      toast((e as Error).message);
      return false;
    } finally {
      setBusy(null);
      void load();
    }
  };

  return { view, busy, go, load };
}

export type Go = (key: string, action: () => Promise<{ authUrl?: string }>, mayOpen?: boolean) => Promise<boolean>;

export function Connector({ c, busy, go, reload, onRemoved, redirectUrl }: { c: ConnectorView; busy: boolean; go: Go; reload: () => Promise<void>; onRemoved: () => void; redirectUrl: string }) {
  const [filter, setFilter] = useState("");
  const [client, setClient] = useState({ id: "", secret: "" });
  const patch = (p: Parameters<typeof api.patchConnector>[1]) => api.patchConnector(c.id, p).then(reload, (e) => toast((e as Error).message));
  const shown = c.tools.filter((t) => `${t.name} ${t.title} ${t.description}`.toLowerCase().includes(filter.toLowerCase()));
  return (
    <div>
      <div className="conns__row">
        <span className={`conns__status is-${c.enabled ? c.status : "off"}`}>
          {c.enabled ? STATUS[c.status] : "Off"}
          {c.enabled && c.status === "ready" && `, ${c.tools.length} tools`}
        </span>
        {c.enabled && c.status !== "ready" && c.status !== "client" && (
          <button type="button" className="primary" disabled={busy} onClick={() => void go(c.id, () => api.connectConnector(c.id), c.kind === "http")}>
            {busy ? "Connecting…" : c.status === "signin" ? "Sign in" : "Try again"}
          </button>
        )}
      </div>
      {c.error && c.enabled && <pre className="conns__error">{c.error}</pre>}
      {c.status === "client" && (
        <form
          className="conns__form"
          onSubmit={(e) => {
            e.preventDefault();
            void go(c.id, () => api.connectConnector(c.id, { id: client.id, secret: client.secret || undefined }));
          }}
        >
          <p className="muted">
            Use <code>{redirectUrl}</code> as the redirect address when you create it.
          </p>
          <label className="field">
            <span>Client ID</span>
            <input value={client.id} onChange={(e) => setClient({ ...client, id: e.target.value })} required autoComplete="off" spellCheck={false} />
          </label>
          <label className="field">
            <span>Client secret, if there is one</span>
            <input type="password" value={client.secret} onChange={(e) => setClient({ ...client, secret: e.target.value })} autoComplete="off" />
          </label>
          <div className="row-wrap">
            <button type="submit" className="primary" disabled={busy}>
              Sign in
            </button>
          </div>
        </form>
      )}
        <div className="conns__body">
          <p className="muted conns__target">{c.target}</p>
          {!!c.tools.length && (
            <>
              <div className="conns__bar">
                {c.tools.length > 8 ? <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find a tool" aria-label="Find a tool" /> : <span />}
                <span className="muted">
                  Set all:{" "}
                  {(["allow", "ask", "block"] as ToolPolicy[]).map((p) => (
                    <button key={p} type="button" className="link" onClick={() => void patch({ policy: { tool: null, policy: p } })}>
                      {POLICY[p]}
                    </button>
                  ))}
                </span>
              </div>
              <ul className="tools">
                {shown.map((t) => (
                  <li key={t.name}>
                    <div title={t.description}>
                      <span>{t.title}</span>
                      {t.changed && <span className="tag is-changed">changed by the service</span>}
                      <small>{t.description}</small>
                    </div>
                    <div className="seg" role="radiogroup" aria-label={t.title}>
                      {(["allow", "ask", "block"] as ToolPolicy[]).map((p) => (
                        <button key={p} type="button" role="radio" aria-checked={t.policy === p} aria-pressed={t.policy === p} onClick={() => void patch({ policy: { tool: t.name, policy: p } })}>
                          {POLICY[p]}
                        </button>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="row-wrap">
            <button type="button" className="ghost" onClick={() => void patch({ enabled: !c.enabled })}>
              {c.enabled ? "Turn off" : "Turn on"}
            </button>
            {c.status === "ready" && (
              <button type="button" className="ghost" disabled={busy} onClick={() => void go(c.id, () => api.connectConnector(c.id), false)}>
                Reload tools
              </button>
            )}
            <button type="button" className="ghost" onClick={() => confirm(`Remove ${c.name}? Its saved sign-in and permissions are deleted.`) && void api.removeConnector(c.id).then(() => (onRemoved(), reload()))}>
              Remove
            </button>
          </div>
        </div>
    </div>
  );
}

const POLICY: Record<ToolPolicy, string> = { allow: "Allow", ask: "Ask", block: "Block" };

export function GoogleSetup({ items, view, busy, onGo, onCancel }: { items: CatalogEntry[]; view: ConnectorsView; busy: boolean; onGo: (services: string[], client?: { id: string; secret: string }) => Promise<boolean>; onCancel: () => void }) {
  const current = view.connectors.map((c) => c.catalogId);
  const [on, setOn] = useState<Set<string>>(() => new Set(items.some((i) => current.includes(i.id)) ? items.filter((i) => current.includes(i.id)).map((i) => i.id) : ["gmail", "google-calendar", "google-drive"]));
  const [replace, setReplace] = useState(!view.google.hasClient);
  const [client, setClient] = useState({ id: "", secret: "" });
  return (
    <form
      className="conns__form"
      onSubmit={(e) => {
        e.preventDefault();
        void onGo([...on], replace ? client : undefined);
      }}
    >
      <fieldset>
        <legend>What to connect</legend>
        {items.map((i) => (
          <label key={i.id} className="check">
            <input
              type="checkbox"
              checked={on.has(i.id)}
              onChange={(e) => {
                const n = new Set(on);
                if (e.target.checked) n.add(i.id);
                else n.delete(i.id);
                setOn(n);
              }}
            />
            <span>{i.name}</span>
            <span className="muted">{i.description}</span>
          </label>
        ))}
      </fieldset>
      {replace ? (
        <>
          <p>Google asks everyone who runs their own app to create a free key for it. You do this once, and the key works only for your account:</p>
          <ol className="steps">
            <li>
              Open{" "}
              <a href={GOOGLE_SETUP} target="_blank" rel="noopener noreferrer">
                Google's setup page
              </a>{" "}
              and sign in with the account you want to connect.
            </li>
            <li>
              Create a new project, name it Locus, and keep <strong>Desktop app</strong> and <strong>Use this client for an AI-powered agent</strong> selected.
            </li>
            <li>Accept Google's policy, press Continue, and copy the client ID and secret into the boxes here.</li>
          </ol>
          <label className="field">
            <span>Client ID</span>
            <input value={client.id} onChange={(e) => setClient({ ...client, id: e.target.value })} placeholder="….apps.googleusercontent.com" required autoComplete="off" spellCheck={false} />
          </label>
          <label className="field">
            <span>Client secret</span>
            <input type="password" value={client.secret} onChange={(e) => setClient({ ...client, secret: e.target.value })} required autoComplete="off" />
          </label>
        </>
      ) : (
        <p className="muted">
          Your Google client is saved.{" "}
          <button type="button" className="link" onClick={() => setReplace(true)}>
            Use another one
          </button>
        </p>
      )}
      <div className="row-wrap">
        <button type="submit" className="primary" disabled={busy || !on.size}>
          {busy ? "Opening Google…" : "Sign in with Google"}
        </button>
        <button type="button" className="ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function TokenForm({ c, busy, onSave, onCancel }: { c: CatalogEntry; busy: boolean; onSave: (token: string) => Promise<boolean>; onCancel: () => void }) {
  const [token, setToken] = useState("");
  return (
    <form
      className="conns__form"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave(token);
      }}
    >
      <p>
        {c.tokenHelp}{" "}
        {c.tokenUrl && (
          <a href={c.tokenUrl} target="_blank" rel="noopener noreferrer">
            Create a {c.name} token
          </a>
        )}
      </p>
      <label className="field">
        <span>Token</span>
        <input type="password" value={token} onChange={(e) => setToken(e.target.value)} required autoFocus autoComplete="off" />
      </label>
      <div className="row-wrap">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Connecting…" : "Connect"}
        </button>
        <button type="button" className="ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);
const toPairs = (s: string, sep: RegExp) => Object.fromEntries(lines(s).flatMap((l) => (sep.test(l) ? [[l.slice(0, l.search(sep)).trim(), l.slice(l.search(sep) + 1).trim()]] : [])));

export function Custom({ busy, onCancel, go, start = "url" }: { busy: boolean; onCancel: () => void; go: Go; start?: "url" | "program" | "json" }) {
  const [kind, setKind] = useState(start);
  const [f, setF] = useState({ name: "", url: "", headers: "", command: "", args: "", env: "", json: "" });
  const field = (k: keyof typeof f) => ({ value: f[k], onChange: (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value }), spellCheck: false, autoComplete: "off" });
  const submit = () => {
    if (kind === "json")
      return go(
        "custom",
        async () => {
          const { added } = await api.importConnectors(f.json);
          toast(`Added ${added.join(", ")}.`);
          return {};
        },
        false,
      );
    return go("custom", () => api.addCustomConnector(kind === "url" ? { name: f.name, url: f.url, headers: toPairs(f.headers, /:/) } : { name: f.name, command: f.command, args: lines(f.args), env: toPairs(f.env, /=/) }), kind === "url");
  };
  return (
    <form
      className="conns__form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="seg" role="group" aria-label="Kind of server">
        {(
          [
            ["url", "Web address"],
            ["program", "Program on this computer"],
            ["json", "Paste configuration"],
          ] as const
        ).map(([k, label]) => (
          <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>
            {label}
          </button>
        ))}
      </div>
      {kind !== "json" && (
        <label className="field">
          <span>Name</span>
          <input {...field("name")} required maxLength={60} />
        </label>
      )}
      {kind === "url" && (
        <>
          <label className="field">
            <span>Address</span>
            <input {...field("url")} required placeholder="https://example.com/mcp" />
            <small>If it needs a sign-in, the page opens by itself.</small>
          </label>
          <label className="field">
            <span>Headers, if it needs a key</span>
            <textarea {...field("headers")} rows={2} placeholder="Authorization: Bearer …" />
          </label>
        </>
      )}
      {kind === "program" && (
        <>
          <p className="notice tone-warning">This program runs with your rights as soon as you add it. Add only ones you trust.</p>
          <label className="field">
            <span>Command</span>
            <input {...field("command")} required placeholder="npx" />
          </label>
          <label className="field">
            <span>Arguments, one per line</span>
            <textarea {...field("args")} rows={3} placeholder={"-y\n@modelcontextprotocol/server-filesystem\nC:\\Users\\me\\Documents"} />
          </label>
          <label className="field">
            <span>Environment, one per line</span>
            <textarea {...field("env")} rows={2} placeholder="API_KEY=…" />
          </label>
        </>
      )}
      {kind === "json" && (
        <label className="field">
          <span>Configuration</span>
          <textarea {...field("json")} rows={8} required placeholder={'{\n  "mcpServers": {\n    "files": { "command": "npx", "args": ["-y", "…"] }\n  }\n}'} />
          <small>The format of claude_desktop_config.json and .mcp.json. Programs in it start with your rights right away.</small>
        </label>
      )}
      <div className="row-wrap">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Connecting…" : "Add"}
        </button>
        <button type="button" className="ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
