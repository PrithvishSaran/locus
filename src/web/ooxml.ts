import { strFromU8, unzipSync } from "fflate";

/**
 * Reads Word, Excel and PowerPoint files for the side panel. Loaded when the first one is opened. Files are not
 * trusted: only text, numbers, positions and pictures are taken out of them, never markup.
 */

/** Unpacks the parts that are asked for. A small file can hold gigabytes, so the unpacked size of all parts is limited. */
function unzip(data: Uint8Array, want: (name: string) => boolean): Record<string, Uint8Array> {
  let total = 0;
  return unzipSync(data, {
    filter: (f) => {
      total += f.originalSize;
      if (total > 250_000_000) throw new Error("it unpacks to more than 250 MB");
      return want(f.name);
    },
  });
}

const xml = (s: string) => {
  const d = new DOMParser().parseFromString(s, "application/xml");
  if (d.getElementsByTagName("parsererror").length) throw new Error("the file is damaged");
  return d.documentElement;
};
const kids = (e: Element | null | undefined, ...names: string[]) => [...(e?.children ?? [])].filter((c) => names.includes(c.localName));
/** The element at a path of child names. */
const at = (e: Element | null | undefined, ...path: string[]): Element | undefined => {
  let cur = e ?? undefined;
  for (const n of path) cur = kids(cur, n)[0];
  return cur;
};
const all = (e: Element, name: string) => [...e.getElementsByTagNameNS("*", name)];
const num = (e: Element | undefined, a: string) => (e?.hasAttribute(a) ? Number(e.getAttribute(a)) : undefined);
const relId = (e: Element | undefined, name = "id") => [...(e?.attributes ?? [])].find((a) => a.localName === name && a.prefix)?.value ?? "";

/** What a part refers to, by id, as paths inside the file. */
function relations(files: Record<string, Uint8Array>, part: string): Record<string, { path: string; type: string }> {
  const cut = part.lastIndexOf("/") + 1;
  const f = files[`${part.slice(0, cut)}_rels/${part.slice(cut)}.rels`];
  if (!f) return {};
  return Object.fromEntries(
    kids(xml(strFromU8(f)), "Relationship")
      .filter((r) => r.getAttribute("TargetMode") !== "External")
      .map((r) => {
        const target = r.getAttribute("Target") ?? "";
        const path: string[] = [];
        for (const s of (target.startsWith("/") ? target.slice(1) : part.slice(0, cut) + target).split("/")) {
          if (s === "..") path.pop();
          else if (s && s !== ".") path.push(s);
        }
        return [r.getAttribute("Id") ?? "", { path: path.join("/"), type: (r.getAttribute("Type") ?? "").split("/").pop()! }];
      }),
  );
}

/* ---- Excel ---- */

export interface Cell {
  text: string;
  /** Numbers and dates stand on the right. */
  right?: boolean;
}
export interface SheetView {
  rows: Cell[][];
  /** Rows the sheet has beyond those read. */
  cut: boolean;
}
export interface Workbook {
  sheets: string[];
  read(sheet: number): SheetView;
}
const MAX_ROWS = 2000;
const MAX_COLS = 200;

const BUILT_IN: Record<number, string> = { 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%", 11: "0.00E+00", 14: "yyyy-mm-dd", 15: "yyyy-mm-dd", 16: "yyyy-mm-dd", 17: "yyyy-mm-dd", 18: "h:mm", 19: "h:mm:ss", 20: "h:mm", 21: "h:mm:ss", 22: "yyyy-mm-dd h:mm", 37: "#,##0", 38: "#,##0", 39: "#,##0.00", 40: "#,##0.00", 45: "mm:ss", 46: "h:mm:ss", 47: "mm:ss" };

/** A number as its cell shows it: dates, percent, decimals, thousands and currency. Rarer formats fall back to the number. */
export function formatNumber(n: number, format: string | undefined, date1904 = false): string {
  const plain = String(Number(n.toPrecision(12)));
  const f = (format ?? "General").split(";")[n < 0 && (format ?? "").split(";")[1] ? 1 : 0];
  if (/^general$/i.test(f)) return plain;
  const bare = f.replace(/"[^"]*"|\\.|\[[^\]]*\]|_.|\*./g, "");
  if (/[ymdhs]/i.test(bare)) {
    const d = new Date(Math.round((n + (date1904 ? 1462 : 0) - 25569) * 86_400_000));
    if (Number.isNaN(d.getTime())) return plain;
    const iso = d.toISOString();
    const day = /[yd]/i.test(bare);
    const time = /[hs]/i.test(bare);
    return [day || !time ? iso.slice(0, 10) : "", time ? iso.slice(11, /s/i.test(bare) ? 19 : 16) : ""].filter(Boolean).join(" ");
  }
  if (!/[0#?]/.test(bare) || /[E/]/.test(bare)) return plain;
  const digits = /\.([0#?]+)/.exec(bare)?.[1] ?? "";
  const s = Math.abs(bare.includes("%") ? n * 100 : n).toLocaleString("en-US", { minimumFractionDigits: digits.replace(/[^0]/g, "").length, maximumFractionDigits: Math.min(20, digits.length), useGrouping: /[#0],[#0]/.test(bare) });
  // Text around the number: currency signs, units, brackets of negative numbers.
  const shown = f.replace(/\[\$([^\]-]*)[^\]]*\]/g, '"$1"').replace(/\[[^\]]*\]/g, "").replace(/_./g, "").replace(/\*./g, "");
  const m = /^((?:"[^"]*"|\\.|[^0#?"\\])*)[0#?.,]+((?:"[^"]*"|\\.|[^"\\])*)$/.exec(shown);
  const lit = (x = "") => x.replace(/"([^"]*)"|\\(.)/g, "$1$2");
  const own = (format ?? "").split(";")[1] && n < 0;
  return `${n < 0 && !own ? "-" : ""}${lit(m?.[1])}${s}${lit(m?.[2]) || (bare.includes("%") ? "%" : "")}`;
}

export function openWorkbook(data: Uint8Array): Workbook {
  const files = unzip(data, (n) => /^xl\/(?:workbook\.xml|sharedStrings\.xml|styles\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/i.test(n));
  if (!files["xl/workbook.xml"]) throw new Error("this is not an Excel workbook");
  const book = xml(strFromU8(files["xl/workbook.xml"]));
  const rel = relations(files, "xl/workbook.xml");
  const sheets = kids(at(book, "sheets"), "sheet").filter((s) => (s.getAttribute("state") ?? "visible") === "visible" && files[rel[relId(s)]?.path]);
  const date1904 = ["1", "true"].includes(at(book, "workbookPr")?.getAttribute("date1904") ?? "");
  const text = (e: Element) => all(e, "t").filter((t) => t.parentElement?.localName !== "rPh").map((t) => t.textContent ?? "").join("");
  const shared = files["xl/sharedStrings.xml"] ? kids(xml(strFromU8(files["xl/sharedStrings.xml"])), "si").map(text) : [];
  const styles = files["xl/styles.xml"] ? xml(strFromU8(files["xl/styles.xml"])) : null;
  const custom = new Map(kids(at(styles, "numFmts"), "numFmt").map((f) => [num(f, "numFmtId"), f.getAttribute("formatCode") ?? ""]));
  const formats = kids(at(styles, "cellXfs"), "xf").map((x) => custom.get(num(x, "numFmtId")) ?? BUILT_IN[num(x, "numFmtId") ?? 0]);

  const read = (i: number): SheetView => {
    let source = strFromU8(files[rel[relId(sheets[i])].path]);
    // Only the first rows become a document tree: that of a whole large sheet would take gigabytes.
    let end = 0;
    let n = 0;
    for (const m of source.matchAll(/<\/((?:\w+:)?)row>/g)) {
      end = m.index + m[0].length;
      if (++n === MAX_ROWS) break;
    }
    const cut = n === MAX_ROWS && /<(?:\w+:)?row[\s>]/.test(source.slice(end));
    if (cut) {
      const prefix = /<((?:\w+:)?)worksheet[\s>]/.exec(source)?.[1] ?? "";
      source = `${source.slice(0, end)}</${prefix}sheetData></${prefix}worksheet>`;
    }
    const rows: Cell[][] = [];
    for (const r of kids(at(xml(source), "sheetData"), "row")) {
      const line: Cell[] = [];
      for (const c of kids(r, "c")) {
        let col = 0;
        for (const ch of /^[A-Z]+/.exec(c.getAttribute("r") ?? "")?.[0] ?? "") col = col * 26 + ch.charCodeAt(0) - 64;
        col = col ? col - 1 : line.length;
        if (col >= MAX_COLS) break;
        const type = c.getAttribute("t") ?? "n";
        const v = at(c, "v")?.textContent ?? "";
        while (line.length < col) line.push({ text: "" });
        line[col] =
          // A workbook written by a program holds formulas that nobody has calculated yet.
          !v && at(c, "f") ? { text: `=${at(c, "f")!.textContent}` }
          : type === "s" ? { text: shared[Number(v)] ?? "" }
          : type === "inlineStr" ? { text: text(c) }
          : type === "b" ? { text: v === "1" ? "TRUE" : "FALSE" }
          : type === "n" && v !== "" ? { text: formatNumber(Number(v), formats[num(c, "s") ?? 0], date1904), right: true }
          : { text: v };
      }
      const y = (num(r, "r") ?? rows.length + 1) - 1;
      // Empty rows in between count too, but a lone cell in the last row must not make a million of them.
      while (rows.length < Math.min(y, MAX_ROWS)) rows.push([]);
      if (rows.length < MAX_ROWS) rows.push(line);
    }
    return { rows, cut };
  };
  return { sheets: sheets.map((s) => s.getAttribute("name") ?? "Sheet"), read };
}

/* ---- PowerPoint ---- */

export interface TextRun {
  text: string;
  /** In points. */
  size: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  color?: string;
}
export interface Paragraph {
  runs: TextRun[];
  align: "left" | "center" | "right" | "justify";
  level: number;
  bullet: string | null;
}
/** Lengths are shares of the slide's width and height. */
export interface Shape {
  x: number;
  y: number;
  w: number;
  h: number;
  turn: number;
  fill?: string;
  line?: string;
  round?: boolean;
  image?: string;
  text?: Paragraph[];
  anchor?: "start" | "center" | "end";
  table?: Paragraph[][][];
  /** Something not drawn here, such as a chart. */
  missing?: string;
}
export interface Deck {
  /** Width over height. */
  ratio: number;
  /** Width in points. */
  width: number;
  slides: { background?: string; shapes: Shape[] }[];
  /** Pictures are handed out as addresses that hold memory until this is called. */
  close(): void;
}

const PICTURES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp", svg: "image/svg+xml", webp: "image/webp" };
const POINT = 12_700;
interface Frame {
  /** Where child coordinates start and how they are scaled, for groups. */
  x: number;
  y: number;
  sx: number;
  sy: number;
}

export function openDeck(data: Uint8Array): Deck {
  const files = unzip(data, (n) => /^ppt\/(?:presentation\.xml|_rels\/|slides\/|slideLayouts\/|slideMasters\/|theme\/|media\/)/i.test(n));
  if (!files["ppt/presentation.xml"]) throw new Error("this is not a PowerPoint file");
  const parsed = new Map<string, Element>();
  const part = (p: string | undefined) => {
    if (!p || !files[p]) return undefined;
    if (!parsed.has(p)) parsed.set(p, xml(strFromU8(files[p])));
    return parsed.get(p);
  };
  const show = part("ppt/presentation.xml")!;
  const size = at(show, "sldSz");
  const W = num(size, "cx") ?? 12_192_000;
  const H = num(size, "cy") ?? 6_858_000;
  const rels = relations(files, "ppt/presentation.xml");
  const urls = new Map<string, string>();
  const picture = (p: string) => {
    const type = PICTURES[p.slice(p.lastIndexOf(".") + 1).toLowerCase()];
    if (!type || !files[p]) return undefined;
    if (!urls.has(p)) urls.set(p, URL.createObjectURL(new Blob([files[p] as Uint8Array<ArrayBuffer>], { type })));
    return urls.get(p);
  };

  const slides = kids(at(show, "sldIdLst"), "sldId").flatMap((id) => {
    const path = rels[relId(id)]?.path;
    const slide = part(path);
    if (!path || !slide) return [];
    const near = relations(files, path);
    const refer = (from: Record<string, { path: string; type: string }>, type: string) => Object.values(from).find((r) => r.type === type)?.path;
    const layoutPath = refer(near, "slideLayout");
    const layout = part(layoutPath);
    const layoutRels = layoutPath ? relations(files, layoutPath) : {};
    const masterPath = refer(layoutRels, "slideMaster");
    const master = part(masterPath);
    const masterRels = masterPath ? relations(files, masterPath) : {};
    const scheme = at(part(refer(masterRels, "theme")), "themeElements", "clrScheme");
    const map = at(master, "clrMap");

    /** A solid colour: written out, or a name from the theme, made lighter or darker. */
    const color = (holder: Element | undefined): string | undefined => {
      const c = holder?.children[0];
      if (!c) return undefined;
      let hex = c.localName === "srgbClr" ? c.getAttribute("val") : c.localName === "sysClr" ? c.getAttribute("lastClr") : null;
      if (c.localName === "schemeClr") {
        const name = c.getAttribute("val") ?? "";
        const named = at(scheme, map?.getAttribute(name) ?? name)?.children[0];
        hex = named?.getAttribute("lastClr") ?? named?.getAttribute("val") ?? null;
      }
      if (!hex || !/^[0-9a-f]{6}$/i.test(hex)) return undefined;
      const mod = (num(at(c, "lumMod"), "val") ?? 100_000) / 100_000;
      const off = (num(at(c, "lumOff"), "val") ?? 0) / 100_000;
      const alpha = (num(at(c, "alpha"), "val") ?? 100_000) / 100_000;
      const rgb = [0, 2, 4].map((i) => Math.round(Math.min(255, Math.max(0, parseInt(hex.slice(i, i + 2), 16) * mod + 255 * off))));
      return `rgb(${rgb.join(" ")} / ${alpha})`;
    };
    const fillOf = (pr: Element | undefined) => {
      if (!pr) return undefined;
      const stops = kids(at(pr, "gradFill", "gsLst"), "gs");
      return color(at(pr, "solidFill")) ?? color(stops[0]);
    };

    /** The same placeholder on the layout and the master: it gives position and text style when the slide does not. */
    const ancestors = (sp: Element): Element[] => {
      const ph = at(sp, "nvSpPr", "nvPr", "ph") ?? at(sp, "nvPicPr", "nvPr", "ph");
      if (!ph) return [];
      const type = ph.getAttribute("type") ?? "body";
      const idx = ph.getAttribute("idx");
      const kin = (t: string) => (t === "ctrTitle" ? "title" : ["subTitle", "obj"].includes(t) ? "body" : t);
      const holders = (root: Element | undefined) => (root ? all(root, "ph") : []);
      const up = (p: Element) => p.parentElement?.parentElement?.parentElement ?? undefined;
      const l = holders(layout).find((p) => idx !== null && p.getAttribute("idx") === idx) ?? holders(layout).find((p) => kin(p.getAttribute("type") ?? "body") === kin(type));
      const m = holders(master).find((p) => kin(p.getAttribute("type") ?? "body") === kin(l?.getAttribute("type") ?? type));
      return [l, m].flatMap((p) => (p ? (up(p) ?? []) : []));
    };

    const paragraphs = (body: Element | undefined, sp: Element | null, base?: { color?: string }): Paragraph[] => {
      const from = sp ? ancestors(sp) : [];
      const ph = sp && at(sp, "nvSpPr", "nvPr", "ph");
      const type = ph?.getAttribute("type") ?? "body";
      const style = !ph ? "otherStyle" : /title/i.test(type) && type !== "subTitle" ? "titleStyle" : "bodyStyle";
      const shrink = (num(at(body, "bodyPr", "normAutofit"), "fontScale") ?? 100_000) / 100_000;
      return kids(body, "p").map((p) => {
        const own = at(p, "pPr");
        const level = num(own, "lvl") ?? 0;
        const lvl = `lvl${level + 1}pPr`;
        // From the nearest source of a property to the farthest.
        const chain = [own, at(body, "lstStyle", lvl), ...from.map((a) => at(a, "txBody", "lstStyle", lvl)), at(master, "txStyles", style, lvl), at(show, "defaultTextStyle", lvl)].filter((x): x is Element => !!x);
        const runs = kids(p, "r", "br", "fld").map((r): TextRun => {
          const props = [at(r, "rPr"), ...chain.map((c) => at(c, "defRPr"))];
          const first = (a: string) => props.find((x) => x?.hasAttribute(a))?.getAttribute(a);
          const paint = props.map((x) => fillOf(x)).find(Boolean) ?? base?.color;
          const on = (v: string | null | undefined) => v === "1" || v === "true";
          return { text: r.localName === "br" ? "\n" : (at(r, "t")?.textContent ?? ""), size: (Number(first("sz") ?? 1800) / 100) * shrink, bold: on(first("b")), italic: on(first("i")), underline: !["none", undefined, null].includes(first("u")), color: paint };
        });
        const algn = chain.find((c) => c.hasAttribute("algn"))?.getAttribute("algn");
        const mark = chain.map((c) => kids(c, "buNone", "buChar", "buAutoNum")[0]).find(Boolean);
        const bullet = mark?.localName === "buChar" ? (mark.getAttribute("char") ?? "•") : mark?.localName === "buAutoNum" ? "#" : null;
        return { runs, level, align: algn === "ctr" ? "center" : algn === "r" ? "right" : algn === "just" ? "justify" : "left", bullet: runs.some((r) => r.text.trim()) ? (bullet && /[\u2022-\u25ff\-–#o*]/.test(bullet) ? bullet : bullet && "•") : null };
      });
    };
    /** Numbers of a list, counted per level. */
    const numbered = (ps: Paragraph[]) => {
      const n: number[] = [];
      for (const p of ps) {
        n.length = Math.min(n.length, p.level + 1);
        if (p.bullet === "#") p.bullet = `${(n[p.level] = (n[p.level] ?? 0) + 1)}.`;
      }
      return ps;
    };

    const place = (xfrm: Element | undefined, f: Frame) => {
      const off = at(xfrm, "off");
      const ext = at(xfrm, "ext");
      return { x: (f.x + (num(off, "x") ?? 0) * f.sx) / W, y: (f.y + (num(off, "y") ?? 0) * f.sy) / H, w: ((num(ext, "cx") ?? 0) * f.sx) / W, h: ((num(ext, "cy") ?? 0) * f.sy) / H, turn: (num(xfrm, "rot") ?? 0) / 60_000 };
    };

    const shapes = (tree: Element | undefined, f: Frame, rel: Record<string, { path: string; type: string }>, decoration: boolean): Shape[] =>
      kids(tree, "sp", "pic", "graphicFrame", "grpSp", "cxnSp", "AlternateContent").flatMap((e): Shape[] => {
        if (e.localName === "AlternateContent") return shapes(at(e, "Fallback") ?? at(e, "Choice"), f, rel, decoration);
        if (e.localName === "grpSp") {
          const x = at(e, "grpSpPr", "xfrm");
          const sx = (num(at(x, "ext"), "cx") ?? 1) / (num(at(x, "chExt"), "cx") || num(at(x, "ext"), "cx") || 1);
          const sy = (num(at(x, "ext"), "cy") ?? 1) / (num(at(x, "chExt"), "cy") || num(at(x, "ext"), "cy") || 1);
          const inner = { sx: f.sx * sx, sy: f.sy * sy, x: 0, y: 0 };
          inner.x = f.x + (num(at(x, "off"), "x") ?? 0) * f.sx - (num(at(x, "chOff"), "x") ?? 0) * inner.sx;
          inner.y = f.y + (num(at(x, "off"), "y") ?? 0) * f.sy - (num(at(x, "chOff"), "y") ?? 0) * inner.sy;
          return shapes(e, inner, rel, decoration);
        }
        // Empty placeholders of a layout say "Click to add a title"; only its decoration belongs on the slide.
        if (decoration && all(e, "ph").length) return [];
        if (e.localName === "graphicFrame") {
          const box = place(at(e, "xfrm"), f);
          const tbl = all(e, "tbl")[0];
          if (!tbl) return [{ ...box, missing: all(e, "chart").length ? "Chart" : "Diagram" }];
          return [{ ...box, table: kids(tbl, "tr").map((tr) => kids(tr, "tc").map((tc) => paragraphs(at(tc, "txBody"), null))) }];
        }
        const pr = at(e, "spPr");
        const from = ancestors(e);
        const xfrm = at(pr, "xfrm") ?? from.map((a) => at(a, "spPr", "xfrm")).find(Boolean);
        if (!xfrm) return [];
        const box = place(xfrm, f);
        const stroke = at(pr, "ln") && !at(pr, "ln", "noFill") ? color(at(pr, "ln", "solidFill")) : undefined;
        if (e.localName === "pic") {
          const image = picture(rel[relId(at(e, "blipFill", "blip"), "embed")]?.path ?? "");
          return [image ? { ...box, image } : { ...box, missing: "Picture" }];
        }
        const styled = at(e, "style");
        const none = at(pr, "noFill");
        const fill = none ? undefined : (fillOf(pr) ?? from.map((a) => fillOf(at(a, "spPr"))).find(Boolean) ?? (num(at(styled, "fillRef"), "idx") ? color(at(styled, "fillRef")) : undefined));
        const text = numbered(paragraphs(at(e, "txBody"), e, { color: color(at(styled, "fontRef")) }));
        const bodies = [e, ...from].map((a) => at(a, "txBody", "bodyPr"));
        const anchor = bodies.find((b) => b?.hasAttribute("anchor"))?.getAttribute("anchor");
        const shape = at(pr, "prstGeom")?.getAttribute("prst");
        return [{ ...box, fill, line: stroke ?? (e.localName === "cxnSp" ? (color(at(styled, "lnRef")) ?? "currentColor") : undefined), round: shape === "ellipse", ...(text.some((p) => p.runs.length) ? { text } : {}), anchor: anchor === "ctr" ? "center" : anchor === "b" ? "end" : "start" }];
      });

    const whole: Frame = { x: 0, y: 0, sx: 1, sy: 1 };
    const tree = (root: Element | undefined) => at(root, "cSld", "spTree");
    const back = [slide, layout, master].map((r) => at(r, "cSld", "bg")).find(Boolean);
    const showMaster = slide.getAttribute("showMasterSp") !== "0";
    return [
      {
        background: fillOf(at(back, "bgPr")) ?? color(at(back, "bgRef")),
        shapes: [...(showMaster && layout?.getAttribute("showMasterSp") !== "0" ? shapes(tree(master), whole, masterRels, true) : []), ...(showMaster ? shapes(tree(layout), whole, layoutRels, true) : []), ...shapes(tree(slide), whole, near, false)],
      },
    ];
  });
  return { ratio: W / H, width: W / POINT, slides, close: () => urls.forEach((u) => URL.revokeObjectURL(u)) };
}

/* ---- Word ---- */

/**
 * A Word document as one page of HTML for a frame that runs no scripts and loads nothing, and the width it is laid
 * out for in pixels.
 */
export async function openDocument(data: Uint8Array): Promise<{ html: string; width: number }> {
  // The library itself unpacks without a limit: this checks the sizes first.
  if (!unzip(data, (n) => n === "word/document.xml")["word/document.xml"]) throw new Error("this is not a Word document");
  const lib = await import("docx-preview");
  const options = { useBase64URL: true, renderAltChunks: false, renderComments: false, experimental: true, className: "doc" };
  const nodes = await lib.renderDocument(await lib.parseAsync(new Blob([data as Uint8Array<ArrayBuffer>]), options), options);
  const page = document.implementation.createHTMLDocument("");
  page.body.append(...nodes.map((n) => page.adoptNode(n)));
  let width = 0;
  for (const s of page.querySelectorAll<HTMLElement>("section")) width = Math.max(width, (parseFloat(s.style.width) || 0) * (s.style.width.endsWith("pt") ? 96 / 72 : 1));
  for (const a of page.querySelectorAll("a")) {
    const to = a.getAttribute("href") ?? "";
    if (/^(?:https?|mailto):/i.test(to)) (a.setAttribute("target", "_blank"), a.setAttribute("rel", "noopener noreferrer"));
    else if (!to.startsWith("#")) a.removeAttribute("href");
  }
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'"><style>body{margin:0;background:#e4e4e4}.doc-wrapper{background:transparent!important;padding:16px!important}.doc-wrapper>section.doc{box-shadow:0 1px 6px #0003!important;margin-bottom:16px!important}</style></head><body>${page.body.innerHTML}</body></html>`;
  return { html, width: width || 816 };
}
