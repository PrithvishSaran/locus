import { useEffect, useMemo, useRef, useState } from "react";
import { APP_SANDBOX, buildDoc, MAX_HEIGHT, standaloneDoc, STORAGE_KEY, type AppArgs } from "../../shared/app-doc";
import { toast } from "../actions";
import { api, debouncedSaver } from "../api";
import { Menu } from "../components/Menu";

function themeCss(): string {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string) => cs.getPropertyValue(name).trim();
  const vars: Record<string, string> = {
    "--bg": v("--bg"),
    "--surface": v("--surface"),
    "--surface-2": v("--surface-2"),
    "--text": v("--text"),
    "--muted": v("--muted"),
    "--border": v("--border"),
    "--accent": v("--accent"),
    "--radius": "8px",
    "--font": v("--font-sans"),
  };
  for (let i = 1; i <= 8; i++) vars[`--series-${i}`] = v(`--series-${i}`);
  return `:root{color-scheme:${document.documentElement.dataset.theme === "light" ? "light" : "dark"};${Object.entries(vars)
    .map(([k, val]) => `${k}:${val}`)
    .join(";")}}`;
}

const ACTIONS = [
  { id: "restart", name: "Restart" },
  { id: "copy", name: "Copy as HTML" },
  { id: "download", name: "Download as HTML", hint: "One file that opens in any browser" },
];

function download(html: string, title: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  a.download = `${title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "") || "app"}.html`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/**
 * A finished render_app answer, after OpenIntelligentUI's renderer: a sandboxed frame (scripts only, opaque origin: no
 * cookies, storage or access to this page) wired to a validated bridge. While it is written, the work log shows it.
 */
export function AppFrame({ surfaceId, args, theme, onPrompt }: { surfaceId: string; args: AppArgs; theme: string; onPrompt: (t: string) => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(Math.min(1600, Math.max(120, args.height ?? 320)));
  const [error, setError] = useState<string | null>(null);
  const [run, setRun] = useState(0);
  const fit = useRef((h: number) => setHeight(Math.min(MAX_HEIGHT, Math.max(60, h)))).current;
  const state = useRef<Record<string, unknown> | null>(null);
  const stateReady = useRef<Promise<void> | null>(null);
  /** The saved state is read before the app starts: its localStorage must answer at once. */
  const [loaded, setLoaded] = useState(false);
  const save = useRef(debouncedSaver(surfaceId));

  // Keyed on the content, not the args object; theme and run rebuild it.
  const { css, html, js, title } = args;
  const hint = args.height;
  const doc = useMemo(() => (loaded ? buildDoc({ css, html, js, title, height: hint }, themeCss(), state.current?.[STORAGE_KEY]) : ""), [css, html, js, title, hint, loaded, theme, run]);

  useEffect(() => {
    stateReady.current ??= api
      .uiState(surfaceId)
      .then((s) => void (state.current = s))
      .catch(() => void (state.current = {}))
      .finally(() => setLoaded(true));
  }, [surfaceId]);

  useEffect(() => {
    const onMessage = async (e: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || e.source !== win) return;
      const d = e.data as { locus?: number; id?: number; method?: string; params?: Record<string, unknown> };
      if (!d || d.locus !== 1 || typeof d.method !== "string") return;
      const reply = (result?: unknown, err?: string) => d.id && win.postMessage({ locus: 1, id: d.id, result, error: err }, "*");
      const p = d.params ?? {};
      // Calls that act outside the frame need a real click (transient activation propagates up from the iframe).
      const clicked = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive ?? true;
      switch (d.method) {
        case "resize":
          fit(Number(p.height) || 0);
          break;
        case "error":
          setError(String(p.message ?? "unknown error"));
          break;
        case "sendPrompt": {
          const text = String(p.text ?? "").trim();
          if (!text || text.length > 4000) return reply(undefined, "sendPrompt: text must be 1 to 4000 characters");
          if (!clicked) return reply(undefined, "sendPrompt only works from a user click");
          onPrompt(text);
          return reply({ ok: true });
        }
        case "openLink": {
          let url: URL | null = null;
          try {
            url = new URL(String(p.url));
          } catch {
            url = null;
          }
          if (!url || url.protocol !== "https:") return reply(undefined, "openLink: only https URLs");
          if (!clicked) return reply(undefined, "openLink only works from a user click");
          window.open(url.toString(), "_blank", "noopener,noreferrer");
          return reply({ ok: true });
        }
        case "state.get":
          await stateReady.current;
          return reply((state.current ?? {})[String(p.key)] ?? null);
        case "state.set": {
          await stateReady.current;
          const next = { ...(state.current ?? {}), [String(p.key)]: p.value };
          if (JSON.stringify(next).length > 256_000) return reply(undefined, "state is limited to 256 KB");
          state.current = next;
          save.current(next);
          return reply({ ok: true });
        }
        default:
          return reply(undefined, `unknown method ${d.method}`);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onPrompt]);

  const act = (id: string) => {
    if (id === "restart") return setError(null), setRun((r) => r + 1);
    const file = standaloneDoc(args, themeCss());
    if (id === "download") return download(file, args.title ?? "");
    void navigator.clipboard.writeText(file).then(() => toast("Copied"), () => toast("The browser did not allow copying"));
  };

  return (
    <figure className="app-frame" aria-label={args.title ?? "Generated app"}>
      <div className="app-frame__menu">
        <Menu label="" icon="dots" iconOnly below align="right" title="App options" items={ACTIONS} value="" onPick={act} />
      </div>
      <div className="app-frame__view" style={{ height }}>
        {loaded && <iframe ref={frame} title={args.title ?? "Generated app"} sandbox={APP_SANDBOX} srcDoc={doc} style={{ height }} referrerPolicy="no-referrer" />}
      </div>
      {error && (
        <div className="app-frame__error" role="alert">
          <span>The app hit an error: {error}</span>
          <button type="button" className="ghost small" onClick={() => onPrompt(`The app "${args.title ?? "app"}" shows this error: ${error}. Fix it.`)}>
            Ask to fix it
          </button>
        </div>
      )}
    </figure>
  );
}
