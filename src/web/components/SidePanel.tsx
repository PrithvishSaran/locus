import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { store, useStore, type PanelTab } from "../store";
import { Changes, Files, Project, Terminal, useWorkspace } from "./CodePanels";
import { CsvTable, parseCsv } from "./Grid";
import { Preview } from "./Preview";
import { Icon } from "./icons";
import { Menu } from "./Menu";
import { toast } from "../actions";
import { Markdown } from "./Markdown";
import { highlight } from "../markdown";
import { IMPORTMAP } from "../../shared/open-ui";
import { baseNameOf, extensionOf } from "../../shared/files";
import type { ArtifactKind, ArtifactVersion, Mode } from "../../shared/protocol";

const LABELS: Record<PanelTab, string> = { artifacts: "Artifacts", changes: "Changes", preview: "Preview", files: "Files", terminal: "Terminal", project: "Project" };
const TABS: Record<Mode, PanelTab[]> = { chat: ["artifacts", "files"], code: ["changes", "preview", "files", "terminal", "project"] };

export function SidePanel() {
  const panel = useStore((s) => s.panel);
  const mode = useStore((s) => s.mode);
  const ws = useWorkspace();
  if (!panel) return null;
  const tabs = TABS[mode];
  return (
    <aside className="panel" aria-label={LABELS[panel.tab]}>
      <Resizer />
      <header className="panel__head">
        <div role="tablist">
          {tabs.map((t) => (
            <button key={t} type="button" role="tab" aria-selected={panel.tab === t} onClick={() => store.set({ panel: { tab: t } })}>
              {LABELS[t]}
            </button>
          ))}
        </div>
        <button type="button" className="icon" aria-label="Close panel" title="Close panel" onClick={() => store.set({ panel: null })}>
          <Icon name="close" />
        </button>
      </header>
      <div className="panel__body">
        {panel.tab === "artifacts" && <Artifacts selected={panel.artifactId} />}
        {panel.tab === "changes" && <Changes messageId={panel.messageId} />}
        {panel.tab === "terminal" && <Terminal />}
        {panel.tab === "files" && <Files ws={mode === "code" ? ws : undefined} path={panel.path} file={panel.file} />}
        {panel.tab === "preview" && ws && <Preview key={ws.id} ws={ws} />}
        {panel.tab === "project" && ws && <Project ws={ws} />}
        {["project", "preview"].includes(panel.tab) && !ws && <p className="panel__empty muted">Open a project first.</p>}
      </div>
    </aside>
  );
}

const WIDTH_KEY = "locus.panel";
const setWidth = (px: number) => document.documentElement.style.setProperty("--panel-w", `${Math.round(Math.min(Math.max(px, 340), window.innerWidth * 0.62))}px`);
const saved = Number(localStorage.getItem(WIDTH_KEY));
if (saved) setWidth(saved);

/** Drag, or arrow keys, to make the panel wider or narrower. */
function Resizer() {
  const width = () => document.querySelector(".panel")?.getBoundingClientRect().width ?? 480;
  const keep = () => localStorage.setItem(WIDTH_KEY, String(Math.round(width())));
  return (
    <div
      className="panel__grip"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize panel"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        setWidth(width() + (e.key === "ArrowLeft" ? 40 : -40));
        keep();
      }}
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && setWidth(window.innerWidth - e.clientX)}
      onPointerUp={keep}
    />
  );
}

/** Lets a page import three, d3, gsap and chart.js by name, unless it brings its own list of names. */
const withLibraries = (html: string) => (!/<script[^>]*\bimport\b|\bimport\s*[({"'*\w]/.test(html) || /type=["']?importmap/i.test(html) ? html : /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + IMPORTMAP) : html.replace(/^(\s*<!doctype[^>]*>)?/i, (m) => m + IMPORTMAP));

/** Prints one element with the page's own styles, on white. "Save as PDF" is one of the printers. */
function printElement(el: Element | null | undefined, title: string) {
  if (!el) return toast("Switch to the preview first");
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;visibility:hidden";
  document.body.append(frame);
  const doc = frame.contentDocument!;
  doc.documentElement.dataset.theme = "light";
  doc.title = title;
  for (const s of document.querySelectorAll('style, link[rel="stylesheet"]')) doc.head.append(doc.importNode(s, true));
  const own = doc.createElement("style");
  own.textContent = "@page{margin:20mm}html,body{height:auto;background:#fff}.md{font-size:11pt}.code-copy{display:none}pre,table,blockquote{break-inside:avoid}h1,h2,h3{break-after:avoid}";
  doc.head.append(own);
  doc.body.append(doc.importNode(el, true));
  frame.contentWindow!.addEventListener("afterprint", () => setTimeout(() => frame.remove(), 500));
  // Stylesheets that were linked need a moment to load.
  setTimeout(() => frame.contentWindow!.print(), 400);
}

function Artifacts({ selected }: { selected?: string }) {
  const list = useStore((s) => s.artifacts);
  const id = selected ?? list[0]?.id;
  const summary = list.find((a) => a.id === id);
  const [versions, setVersions] = useState<ArtifactVersion[]>([]);
  const [version, setVersion] = useState<number | null>(null);
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!id) return setVersions([]);
    let gone = false;
    api
      .artifact(id)
      .then((r) => {
        if (gone) return;
        setVersions(r.versions);
        setVersion(null);
      })
      .catch((e) => toast((e as Error).message));
    return () => {
      gone = true;
    };
  }, [id, summary?.version]);

  if (!summary) return <p className="panel__empty muted">Documents, code and pages that Locus writes for this chat open here, with every version kept.</p>;

  const cur = versions.find((v) => v.version === (version ?? summary.version)) ?? versions[versions.length - 1];
  const name = baseNameOf(summary.title);
  const own = extensionOf(summary);
  const formats = [
    ...(summary.kind === "markdown" ? [{ id: "docx", name: "Word", hint: ".docx" }, { id: "pptx", name: "PowerPoint", hint: "One slide per --- section" }, { id: "print", name: "Print or save as PDF" }] : []),
    ...(summary.kind === "csv" ? [{ id: "xlsx", name: "Excel", hint: ".xlsx" }] : []),
    { id: "file", name: summary.kind === "markdown" ? "Markdown" : `As it is`, hint: `.${own}` },
  ];
  const download = async (id: string) => {
    if (!cur) return;
    if (id === "print") return printElement(body.current?.querySelector(".md"), summary.title);
    try {
      const office = id === "file" ? null : await import("../office");
      const blob = !office
        ? new Blob([cur.content], { type: summary.kind === "html" ? "text/html" : summary.kind === "svg" ? "image/svg+xml" : "text/plain" })
        : id === "docx"
          ? await office.toDocx(cur.content, summary.title)
          : id === "pptx"
            ? await office.toPptx(cur.content, summary.title)
            : await office.toXlsx(parseCsv(cur.content), summary.title);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${name}.${id === "file" ? own : id}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (e) {
      toast(`The file could not be made: ${(e as Error).message}`);
    }
  };

  return (
    <div className="doc">
      {list.length > 1 && (
        <select className="doc__pick" value={summary.id} onChange={(e) => store.set({ panel: { tab: "artifacts", artifactId: e.target.value } })} aria-label="Document">
          {list.map((a) => (
            <option key={a.id} value={a.id}>
              {a.title}
            </option>
          ))}
        </select>
      )}
      <div className="doc__head">
        <h2>{summary.title}</h2>
        <div className="row-wrap">
          {versions.length > 1 && (
            <select value={cur?.version} onChange={(e) => setVersion(Number(e.target.value))} aria-label="Version">
              {versions.map((v) => (
                <option key={v.version} value={v.version}>
                  Version {v.version}
                  {v.note && v.note !== "created" ? `: ${v.note}` : ""}
                </option>
              ))}
            </select>
          )}
          {summary.kind !== "code" && summary.kind !== "csv" && (
            <button type="button" className="ghost small" onClick={() => setMode(mode === "preview" ? "source" : "preview")}>
              {mode === "preview" ? "Source" : "Preview"}
            </button>
          )}
          <button type="button" className="ghost small" onClick={() => cur && void navigator.clipboard.writeText(cur.content)}>
            Copy
          </button>
          {formats.length > 1 ? (
            <Menu below title="Download" label={<>Download <Icon name="down" size={12} /></>} items={formats} value="" onPick={(id) => void download(id)} />
          ) : (
            <button type="button" className="ghost small" onClick={() => void download("file")}>
              Download
            </button>
          )}
          <button type="button" className="icon" title="Full screen" aria-label="Full screen" onClick={() => void body.current?.requestFullscreen().catch(() => toast("The browser did not allow full screen"))}>
            <Icon name="expand" />
          </button>
        </div>
      </div>
      <div className="doc__body" ref={body}>{cur && <DocView kind={summary.kind} content={cur.content} language={summary.language ?? undefined} mode={mode} />}</div>
    </div>
  );
}

export function DocView({ kind, content, language, mode }: { kind: ArtifactKind; content: string; language?: string; mode: "preview" | "source" }) {
  const csv = useMemo(() => (kind === "csv" ? parseCsv(content) : []), [kind, content]);
  if (mode === "source" || kind === "code")
    return (
      <pre className="doc__code">
        <code className="hljs" dangerouslySetInnerHTML={{ __html: highlight(content, kind === "code" ? language : kind === "html" || kind === "svg" ? "xml" : kind) }} />
      </pre>
    );
  if (kind === "markdown") return <Markdown text={content} />;
  if (kind === "html") return <iframe className="doc__frame" title="Page preview" sandbox="allow-scripts allow-forms allow-modals" srcDoc={withLibraries(content)} />;
  if (kind === "svg") return <img className="doc__svg" alt="SVG preview" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`} />;
  return <CsvTable rows={csv} />;
}
