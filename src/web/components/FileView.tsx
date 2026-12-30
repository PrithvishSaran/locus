import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { extOf, viewOf, type ViewKind } from "../../shared/view";
import { highlight, languageOf } from "../markdown";
import type { Deck, SheetView, Workbook } from "../ooxml";
import { store, useStore, type OpenFile } from "../store";
import { CsvTable, parseCsv, separatorOf, SheetGrid } from "./Grid";
import { Icon } from "./icons";
import { Markdown } from "./Markdown";
import { Slides } from "./Slides";

/** Text beyond this is not loaded; Office files beyond that are not opened. */
const MAX_TEXT = 1_000_000;
const MAX_OFFICE = 40_000_000;

export const sizeText = (n: number) => (n < 1000 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1000)} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(2)} GB`);
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
/** A picture without a name gets the one the server gives it. */
const saveAs = (name: string) => (name === "Picture" ? "" : baseName(name));
const withQuery = (url: string, q: string) => `${url}${url.includes("?") ? "&" : "?"}${q}`;

const NAMES: Record<ViewKind, string> = { pdf: "PDF document", docx: "Word document", xlsx: "Excel workbook", pptx: "PowerPoint presentation", csv: "Table", markdown: "Markdown", html: "Web page", image: "Picture", video: "Video", audio: "Audio", text: "Text", unknown: "File" };
const typeName = (f: OpenFile, kind: ViewKind) => {
  const ext = extOf(f.name);
  return kind === "unknown" && ext && ext !== baseName(f.name).toLowerCase() ? `${ext.toUpperCase()} file` : NAMES[kind];
};

interface Info {
  size: number;
  modified: string | null;
  /** Changes when the content does. */
  version: string;
}

async function ask(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (res.ok || res.status === 416) return res;
  const j = (await fetch(url).then((r) => r.json(), () => null)) as { error?: string } | null;
  throw new Error(j?.error ?? `The file could not be read (HTTP ${res.status})`);
}

/** The start of a file as text; null when it is not text. */
async function readText(url: string): Promise<string | null> {
  const res = await ask(url, { headers: { range: `bytes=0-${MAX_TEXT - 1}` } });
  if (res.status === 416) return "";
  const data = new Uint8Array(await res.arrayBuffer()).subarray(0, MAX_TEXT);
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data);
  if (data.subarray(0, 8192).includes(0)) return null;
  try {
    // The last character may be cut in two: "stream" leaves it out instead of calling the file damaged.
    return new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: true });
  } catch {
    return new TextDecoder("windows-1252").decode(data);
  }
}

type Loaded<T> = { value?: T; error?: string };
function useLoad<T>(load: () => Promise<T>, deps: unknown[]): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({});
  useEffect(() => {
    let gone = false;
    load().then(
      (value) => !gone && setState({ value }),
      (e) => !gone && setState({ error: (e as Error).message }),
    );
    return () => {
      gone = true;
    };
  }, deps);
  return state;
}

/** Any file in the side panel. What it holds is shown, never run in this page. */
export function FileView({ file }: { file: OpenFile }) {
  const tick = useStore((s) => s.changeTick);
  const [source, setSource] = useState(false);
  const [wrong, setWrong] = useState<string | null>(null);
  const info = useLoad<Info>(async () => {
    if (file.local) return { size: file.local.size, modified: new Date(file.local.lastModified).toUTCString(), version: "" };
    const r = await ask(file.url, { method: "HEAD" });
    return { size: Number(r.headers.get("content-length") ?? 0), modified: r.headers.get("last-modified"), version: r.headers.get("etag") ?? "" };
  }, [file.url, tick]);
  const kind = file.kind ?? viewOf(file.name).kind;
  const v = info.value;
  useEffect(() => (setSource(false), setWrong(null)), [file.url]);

  // The version in the address makes a changed picture or document load again, and an unchanged video play on.
  const url = file.local || !v ? file.url : withQuery(file.url, `v=${encodeURIComponent(v.version)}`);
  const save = file.local ? file.url : withQuery(file.url, "download=1");
  const fail = (why: string) => setWrong(why);
  const other = (why: string) => <Unsupported file={file} kind={kind} info={v} why={why} save={save} />;

  let body: ReactNode;
  if (info.error) body = <p className="panel__empty muted">{info.error}</p>;
  else if (!v) body = <p className="panel__empty muted">Opening…</p>;
  else if (wrong) body = other(wrong);
  else if (kind === "pdf") body = navigator.pdfViewerEnabled ? <iframe className="fileview__fill" title={file.name} src={url} /> : other("This browser has no PDF viewer.");
  else if (kind === "image" && !source) body = <div className="fileview__media"><img src={url} alt={baseName(file.name)} onError={() => fail("The browser can't show this picture.")} /></div>;
  else if (kind === "video") body = <div className="fileview__media"><video key={url} src={url} controls preload="metadata" onError={() => fail("The browser can't play this kind of video.")} /></div>;
  else if (kind === "audio") body = <div className="fileview__media"><audio key={url} src={url} controls preload="metadata" onError={() => fail("The browser can't play this kind of audio.")} /></div>;
  else if (kind === "docx" || kind === "xlsx" || kind === "pptx") body = v.size > MAX_OFFICE ? other(`It is larger than ${sizeText(MAX_OFFICE)}, too large to show here.`) : <Office key={url} kind={kind} url={url} name={file.name} onFail={fail} />;
  else body = <TextFile key={url} kind={kind} url={url} name={file.name} size={v.size} source={source} onFail={fail} />;

  const canSource = kind === "markdown" || kind === "html" || kind === "csv" || extOf(file.name) === "svg";
  return (
    <div className="fileview">
      <div className="panel__bar">
        <button type="button" className="icon" title="All files" aria-label="All files" onClick={() => store.set({ panel: { tab: "files" } })}>
          <Icon name="left" />
        </button>
        <span className="change__path" title={file.name}>
          <bdi>{file.name}</bdi>
        </span>
        {v && <span className="muted num fileview__size">{sizeText(v.size)}</span>}
        {canSource && !wrong && (
          <button type="button" className="ghost small" onClick={() => setSource(!source)}>
            {source ? "Preview" : "Source"}
          </button>
        )}
        {!file.local && ["pdf", "image", "video", "audio"].includes(kind) && (
          <a className="icon" href={file.url} target="_blank" rel="noopener noreferrer" title="Open in a new tab" aria-label="Open in a new tab">
            <Icon name="out" />
          </a>
        )}
        <a className="icon" href={save} download={saveAs(file.name)} title="Download" aria-label="Download">
          <Icon name="save" />
        </a>
      </div>
      {file.note && <p className="fileview__note muted small">{file.note}</p>}
      {body}
    </div>
  );
}

function Unsupported({ file, kind, info, why, save }: { file: OpenFile; kind: ViewKind; info: Info | undefined; why: string; save: string }) {
  const rows = [
    ["Type", typeName(file, kind)],
    ["Size", info ? `${sizeText(info.size)} (${info.size.toLocaleString()} bytes)` : ""],
    ["Changed", info?.modified ? new Date(info.modified).toLocaleString() : ""],
  ].filter(([, x]) => x);
  return (
    <div className="fileview__none">
      <Icon name="file" size={28} />
      <h2>{baseName(file.name)}</h2>
      <p className="muted">{why}</p>
      <dl>
        {rows.map(([k, x]) => (
          <div key={k}>
            <dt className="muted">{k}</dt>
            <dd>{x}</dd>
          </div>
        ))}
      </dl>
      <a className="primary" href={save} download={saveAs(file.name)}>
        Download
      </a>
    </div>
  );
}

function Lines({ text, name }: { text: string; name: string }) {
  // Colouring a very long file would stall the page.
  const html = useMemo(() => highlight(text, text.length < 300_000 ? languageOf(name) : undefined), [text, name]);
  return (
    <div className="filebox__body">
      <pre className="filebox__nos" aria-hidden="true">
        {text.replace(/\n$/, "").split("\n").map((_, i) => i + 1).join("\n")}
      </pre>
      <pre className="filebox__code">
        <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
      </pre>
    </div>
  );
}

function TextFile({ kind, url, name, size, source, onFail }: { kind: ViewKind; url: string; name: string; size: number; source: boolean; onFail: (why: string) => void }) {
  const { value, error } = useLoad(() => readText(url), [url]);
  useEffect(() => void (value === null && onFail("There is no preview for this kind of file.")), [value]);
  const text = useMemo(() => {
    if (!value || extOf(name) !== "json" || value.trim().split("\n").length > 2) return value ?? "";
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }, [value, name]);
  if (error) return <p className="panel__empty muted">{error}</p>;
  if (value === undefined || value === null) return <p className="panel__empty muted">Opening…</p>;
  if (!value) return <p className="panel__empty muted">This file is empty.</p>;
  const cut = size > MAX_TEXT && <p className="fileview__note muted small">The first {sizeText(MAX_TEXT)} of {sizeText(size)} are shown.</p>;
  if (!source && kind === "html") return <iframe className="fileview__fill is-page" title={name} sandbox="allow-scripts" srcDoc={value} />;
  return (
    <>
      {cut}
      {source || (kind !== "markdown" && kind !== "csv") ? (
        <Lines text={text} name={name} />
      ) : (
        <div className="doc__body">{kind === "markdown" ? <Markdown text={value} /> : <CsvTable rows={parseCsv(value, separatorOf(value))} />}</div>
      )}
    </>
  );
}

type Opened = { kind: "docx"; html: string; width: number } | { kind: "xlsx"; book: Workbook } | { kind: "pptx"; deck: Deck };

function Office({ kind, url, name, onFail }: { kind: "docx" | "xlsx" | "pptx"; url: string; name: string; onFail: (why: string) => void }) {
  const { value, error } = useLoad<Opened>(async () => {
    const [lib, res] = await Promise.all([import("../ooxml"), ask(url)]);
    const data = new Uint8Array(await res.arrayBuffer());
    if (kind === "docx") return { kind, ...(await lib.openDocument(data)) };
    return kind === "xlsx" ? { kind, book: lib.openWorkbook(data) } : { kind, deck: lib.openDeck(data) };
  }, [url]);
  useEffect(() => void (error && onFail(`It could not be opened: ${error}.`)), [error]);
  useEffect(() => (value?.kind === "pptx" ? value.deck.close : undefined), [value]);
  if (!value) return <p className="panel__empty muted">Opening…</p>;
  if (value.kind === "docx") return <Page html={value.html} width={value.width} title={name} />;
  if (value.kind === "xlsx") return <Sheets book={value.book} />;
  return (
    <>
      <p className="fileview__note muted small">Simplified view: charts, effects and animations are left out.</p>
      <Slides deck={value.deck} />
    </>
  );
}

/** A laid-out page, made narrower with the panel. Its frame runs no scripts, so the frame itself is scaled. */
function Page({ html, width, title }: { html: string; width: number; title: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const fit = new ResizeObserver(([e]) => setScale(Math.min(1, e.contentRect.width / (width + 50))));
    fit.observe(box.current!);
    return () => fit.disconnect();
  }, [width]);
  return (
    <div className="fileview__page" ref={box}>
      <iframe title={title} sandbox="allow-popups allow-popups-to-escape-sandbox" srcDoc={html} style={{ width: `${100 / scale}%`, height: `${100 / scale}%`, transform: `scale(${scale})` }} />
    </div>
  );
}

function Sheets({ book }: { book: Workbook }) {
  const [at, setAt] = useState(0);
  const sheet = useMemo((): SheetView | { error: string } => {
    try {
      return book.read(at);
    } catch (e) {
      return { error: (e as Error).message };
    }
  }, [book, at]);
  if (!book.sheets.length) return <p className="panel__empty muted">This workbook has no sheets to show.</p>;
  return (
    <>
      {"error" in sheet ? <p className="panel__empty muted">This sheet could not be read: {sheet.error}.</p> : sheet.rows.length ? <SheetGrid key={at} rows={sheet.rows} /> : <p className="panel__empty muted">This sheet is empty.</p>}
      {"cut" in sheet && sheet.cut && <p className="fileview__note muted small">The first {sheet.rows.length.toLocaleString()} rows are shown. Download the file for the rest.</p>}
      {book.sheets.length > 1 && (
        <div className="grid__tabs" role="tablist" aria-label="Sheets">
          {book.sheets.map((s, i) => (
            <button key={i} type="button" role="tab" aria-selected={i === at} onClick={() => setAt(i)}>
              {s}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
