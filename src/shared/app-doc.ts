import { DESIGN_CSS, IMPORTMAP, LIBRARY_HOSTS } from "./open-ui";

/**
 * The page a render_app answer runs in. Shared, so that the server can try an app in exactly the frame the user gets.
 * Sizing and export follow OpenIntelligentUI's generative UI renderer (see open-ui.ts).
 */
export interface AppArgs {
  title?: string;
  height?: number;
  css?: string;
  html?: string;
  js?: string;
}

const HOSTS = LIBRARY_HOSTS.join(" ");
const CSP_RUN = `default-src 'none'; script-src 'unsafe-inline' ${HOSTS}; style-src 'unsafe-inline' ${HOSTS}; img-src data: blob: https:; media-src data: blob: https:; font-src data: https:; connect-src ${HOSTS}`;
export const MAX_HEIGHT = 4000;
const DEFAULT_HEIGHT = 320;

/** Where an app's localStorage is kept in its saved state. */
export const STORAGE_KEY = "localStorage";
export const APP_SANDBOX = "allow-scripts allow-forms";

/**
 * Reports the content's height whenever it changes. A page that sizes itself by the window's height would grow with every
 * answer to its own report, so growth that only echoes our resizing is followed three times and then ignored.
 */
const SIZING = `let last = 0, echoes = 0, resizedAt = 0, late = 0;
  const report = (settled) => {
    if (!document.body) return;
    const cs = getComputedStyle(document.body);
    clearTimeout(late);
    let h = Math.ceil(document.body.scrollHeight + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0));
    // No height: not painted yet, or everything is positioned. Only the second lasts, and then the intended height holds.
    // The body gets it too, or a stage that is 100% high stays 0 high and hides what is in it.
    if (h < 24 && document.body.childElementCount) {
      if (settled !== true) { late = setTimeout(report, 400, true); return; }
      h = window.__height || ${DEFAULT_HEIGHT};
      document.body.style.setProperty("height", h + "px", "important");
      dispatchEvent(new Event("resize"));
    }
    if (h === last) return;
    if (h > last && Date.now() - resizedAt < 400 && ++echoes > 3) { document.documentElement.style.overflowY = "auto"; return; }
    last = h;
    document.documentElement.style.overflowY = h > ${MAX_HEIGHT} ? "auto" : "hidden";
    parent.postMessage({ locus: 1, method: "resize", params: { height: h } }, "*");
  };
  addEventListener("resize", () => { resizedAt = Date.now(); requestAnimationFrame(report); });
  for (const e of ["pointerdown", "keydown", "input"]) addEventListener(e, () => { echoes = 0; }, true);
  let watching = false;
  const watch = () => { if (watching) return; watching = true; new ResizeObserver(report).observe(document.body); report(); };
  document.body ? watch() : addEventListener("DOMContentLoaded", watch); addEventListener("load", report);`;

// Runs inside the sandbox (opaque origin). Every call goes through postMessage; the host validates it.
const BRIDGE = `(() => {
  let n = 0; const pending = new Map();
  const call = (method, params) => new Promise((resolve, reject) => { const id = ++n; pending.set(id, { resolve, reject }); parent.postMessage({ locus: 1, id, method, params }, "*"); });
  addEventListener("message", (e) => { if (e.source !== parent) return; const d = e.data; if (!d || d.locus !== 1 || !pending.has(d.id)) return; const p = pending.get(d.id); pending.delete(d.id); d.error ? p.reject(new Error(d.error)) : p.resolve(d.result); });
  window.locus = { sendPrompt: (text) => call("sendPrompt", { text: String(text) }), openLink: (url) => call("openLink", { url: String(url) }), state: { get: (key) => call("state.get", { key: String(key) }), set: (key, value) => call("state.set", { key: String(key), value }) } };
  // A sandboxed page has no storage, and touching it throws. Generated code does so out of habit, so it gets one that works.
  const seed = window.__stored || {}; delete window.__stored;
  const make = (data, changed) => {
    const api = { getItem: (k) => (Object.hasOwn(data, k) ? data[k] : null), setItem: (k, v) => { data[k] = String(v); changed(); }, removeItem: (k) => { delete data[k]; changed(); }, clear: () => { for (const k of Object.keys(data)) delete data[k]; changed(); }, key: (i) => Object.keys(data)[i] ?? null };
    return new Proxy(data, { get: (t, k) => (k === "length" ? Object.keys(t).length : typeof k === "string" && Object.hasOwn(api, k) ? api[k] : t[k]), set: (t, k, v) => { api.setItem(k, v); return true; }, deleteProperty: (t, k) => { api.removeItem(k); return true; } });
  };
  let timer = 0;
  const keep = () => { clearTimeout(timer); timer = setTimeout(() => call("state.set", { key: "localStorage", value: { ...seed } }).catch(() => {}), 200); };
  Object.defineProperty(window, "localStorage", { value: make(seed, keep) });
  Object.defineProperty(window, "sessionStorage", { value: make({}, () => {}) });
  ${SIZING}
  const fail = (m) => parent.postMessage({ locus: 1, method: "error", params: { message: String(m).slice(0, 500) } }, "*");
  addEventListener("error", (e) => fail(e.message || e.error)); addEventListener("unhandledrejection", (e) => fail((e.reason && e.reason.message) || e.reason));
})();`;

const safeScript = (js: string) => js.replace(/<\/script/gi, "<\\/script");
const safeStyle = (css: string) => css.replace(/<\/style/gi, "<\\/style");
/** The frame is as tall as its content, so a share of the window's height has to mean a share of the intended height. */
const fixedHeights = (css: string) => css.replace(/(\d*\.?\d+)[sld]?vh\b/g, "calc($1*var(--vh))");
const fixedMarkup = (html: string) => html.replace(/<style\b[^>]*>[\s\S]*?<\/style>|\bstyle\s*=\s*(?:"[^"]*"|'[^']*')/gi, fixedHeights);

const styles = (a: AppArgs, vars: string) => `<style>${vars}:root{--vh:${(a.height ?? DEFAULT_HEIGHT) / 100}px}\n${DESIGN_CSS}</style><style id="app-css">${safeStyle(fixedHeights(a.css ?? ""))}</style>`;
const page = (head: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${head}</head><body>${body}</body></html>`;

/**
 * Runs the app's script once the frame has a size. A sandboxed frame can start before the browser has laid it out, and
 * then every measurement is 0: canvases come out empty. When the wait outlasts the page's own load events, those are
 * sent again for the app, which has only now begun to listen.
 */
const starter = (js: string) => `<script>(() => {
  const js = ${JSON.stringify(js).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")};
  const run = () => { const s = document.createElement("script"); s.textContent = js; document.body.append(s); };
  const sized = () => document.body.getBoundingClientRect().width > 0;
  if (sized()) return run();
  const since = Date.now();
  const timer = setInterval(() => {
    if (!sized() && Date.now() - since < 2000) return;
    clearInterval(timer);
    const late = document.readyState;
    run();
    if (late !== "loading") document.dispatchEvent(new Event("DOMContentLoaded", { bubbles: true }));
    if (late === "complete") window.dispatchEvent(new Event("load"));
  }, 20);
})();</script>`;

/** `vars`: the theme as a CSS rule. `stored`: what the app kept in localStorage last time. */
export function buildDoc(a: AppArgs, vars: string, stored: unknown = {}): string {
  const start = `<script>window.__height=${Number(a.height) || DEFAULT_HEIGHT};window.__stored=${JSON.stringify(stored ?? {}).replace(/</g, "\\u003c")}</script><script>${BRIDGE}</script>`;
  return page(`<meta http-equiv="Content-Security-Policy" content="${CSP_RUN}">${IMPORTMAP}${styles(a, vars)}${start}`, `${fixedMarkup(a.html ?? "")}${a.js ? starter(a.js) : ""}`);
}

/** The app as a file that works on its own: the bridge's calls do what they can without Locus. */
export function standaloneDoc(a: AppArgs, vars: string): string {
  const stub = `window.locus={sendPrompt:async()=>{},openLink:async(u)=>{if(/^https:/.test(u))open(u,"_blank","noopener")},state:{get:async(k)=>JSON.parse(localStorage.getItem("locus."+k)),set:async(k,v)=>{localStorage.setItem("locus."+k,JSON.stringify(v))}}};`;
  const title = (a.title ?? "App").replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
  return page(`<title>${title}</title>${IMPORTMAP}${styles(a, vars)}<style>html{background:var(--bg)}body{max-width:760px;margin:24px auto;padding:0 16px}</style><script>${stub}addEventListener("load",()=>setTimeout(()=>{const b=document.body;if(b.scrollHeight<24&&b.childElementCount){b.style.setProperty("height","${Number(a.height) || DEFAULT_HEIGHT}px","important");dispatchEvent(new Event("resize"))}},50))</script>`, `${fixedMarkup(a.html ?? "")}${a.js ? `<script>${safeScript(a.js)}</script>` : ""}`);
}
