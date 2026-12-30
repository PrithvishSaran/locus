import { lexer, type Token, type Tokens } from "marked";

/**
 * Documents as Office files, made in the browser: markdown to Word and PowerPoint, CSV to Excel. The libraries are
 * large, so each is loaded only when a file is asked for.
 */

interface Style {
  bold?: boolean;
  italics?: boolean;
  strike?: boolean;
  code?: boolean;
  link?: string;
}
export interface Run extends Style {
  text: string;
  br?: boolean;
}

const plain = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** Inline markdown as runs of evenly styled text. */
export function runsOf(tokens: Token[] | undefined, style: Style = {}): Run[] {
  return (tokens ?? []).flatMap((t): Run[] => {
    const inner = (extra: Style) => runsOf((t as Tokens.Strong).tokens, { ...style, ...extra });
    if (t.type === "strong") return inner({ bold: true });
    if (t.type === "em") return inner({ italics: true });
    if (t.type === "del") return inner({ strike: true });
    if (t.type === "link") return inner({ link: (t as Tokens.Link).href });
    if (t.type === "codespan") return [{ ...style, code: true, text: plain((t as Tokens.Codespan).text) }];
    if (t.type === "br") return [{ text: "", br: true }];
    if (t.type === "image") return [{ ...style, text: (t as Tokens.Image).text }];
    if ("tokens" in t && t.tokens?.length) return runsOf(t.tokens, style);
    return "text" in t && t.type !== "html" && t.type !== "checkbox" ? [{ ...style, text: plain(String(t.text)).replace(/\n/g, " ") }] : [];
  });
}
const words = (runs: Run[]) => runs.map((r) => r.text).join("").trim();

export async function toDocx(markdown: string, title: string): Promise<Blob> {
  const d = await import("docx");
  type Child = InstanceType<typeof d.Paragraph> | InstanceType<typeof d.Table>;
  const LEVELS = [d.HeadingLevel.HEADING_1, d.HeadingLevel.HEADING_2, d.HeadingLevel.HEADING_3, d.HeadingLevel.HEADING_4, d.HeadingLevel.HEADING_5, d.HeadingLevel.HEADING_6];
  const text = (runs: Run[]) =>
    runs.map((r) => {
      if (r.br) return new d.TextRun({ break: 1 });
      const run = new d.TextRun({ text: r.text, bold: r.bold, italics: r.italics, strike: r.strike, ...(r.code ? { font: "Consolas", size: 20 } : {}), ...(r.link ? { style: "Hyperlink" } : {}) });
      return r.link && /^(?:https?|mailto):/i.test(r.link) ? new d.ExternalHyperlink({ link: r.link, children: [run] }) : run;
    });
  let lists = 0;
  const rule = { style: d.BorderStyle.SINGLE, size: 4, color: "BFBFBF" };

  const list = (l: Tokens.List, level: number, id: number): Child[] =>
    l.items.flatMap((item) => {
      const at = Math.min(level, 8);
      return item.tokens.flatMap((t, i): Child[] => {
        if (t.type === "list") return list(t as Tokens.List, level + 1, (t as Tokens.List).ordered ? ++lists : id);
        const mark = item.task ? [new d.TextRun(item.checked ? "☒ " : "☐ ")] : [];
        if (i === 0 || (i === 1 && item.tokens[0].type === "checkbox"))
          return t.type === "checkbox" ? [] : [new d.Paragraph({ children: [...mark, ...text(runsOf([t]))], spacing: { after: 60 }, ...(l.ordered ? { numbering: { reference: "numbers", level: at, instance: id } } : { bullet: { level: at } }) })];
        return blocks([t], { left: 720 * (at + 1) });
      });
    });

  const blocks = (tokens: Token[], indent?: { left: number }): Child[] =>
    tokens.flatMap((t): Child[] => {
      switch (t.type) {
        case "heading":
          return [new d.Paragraph({ heading: LEVELS[(t as Tokens.Heading).depth - 1], children: text(runsOf(t.tokens)) })];
        case "paragraph":
        case "text":
          return [new d.Paragraph({ children: text(runsOf([t])), indent, spacing: { after: 140 } })];
        case "list":
          return list(t as Tokens.List, 0, ++lists);
        case "blockquote":
          return blocks((t as Tokens.Blockquote).tokens, { left: 480 });
        case "code":
          return (t as Tokens.Code).text.split("\n").map((line) => new d.Paragraph({ children: [new d.TextRun({ text: line, font: "Consolas", size: 19 })], shading: { type: d.ShadingType.CLEAR, fill: "F3F3F3" }, spacing: { after: 0 }, indent }));
        case "hr":
          return [new d.Paragraph({ border: { bottom: rule }, spacing: { after: 160 } })];
        case "table": {
          const table = t as Tokens.Table;
          const cell = (c: Tokens.TableCell, i: number, head: boolean) =>
            new d.TableCell({
              margins: { top: 60, bottom: 60, left: 100, right: 100 },
              ...(head ? { shading: { type: d.ShadingType.CLEAR, fill: "EDEDED" } } : {}),
              children: [new d.Paragraph({ alignment: table.align[i] === "right" ? d.AlignmentType.RIGHT : table.align[i] === "center" ? d.AlignmentType.CENTER : d.AlignmentType.LEFT, children: text(runsOf(c.tokens, head ? { bold: true } : {})) })],
            });
          const row = (cells: Tokens.TableCell[], head: boolean) => new d.TableRow({ tableHeader: head, cantSplit: true, children: cells.map((c, i) => cell(c, i, head)) });
          return [
            new d.Table({ width: { size: 100, type: d.WidthType.PERCENTAGE }, borders: { top: rule, bottom: rule, left: rule, right: rule, insideHorizontal: rule, insideVertical: rule }, rows: [row(table.header, true), ...table.rows.map((r) => row(r, false))] }),
            new d.Paragraph({ spacing: { after: 120 } }),
          ];
        }
        default:
          return [];
      }
    });

  const children = blocks(lexer(markdown));
  const doc = new d.Document({
    title,
    creator: "Locus",
    styles: { default: { document: { run: { font: "Calibri", size: 22 }, paragraph: { spacing: { line: 276 } } } } },
    numbering: { config: [{ reference: "numbers", levels: Array.from({ length: 9 }, (_, level) => ({ level, format: d.LevelFormat.DECIMAL, text: `%${level + 1}.`, alignment: d.AlignmentType.START, style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } } })) }] },
    sections: [{ children }],
  });
  return d.Packer.toBlob(doc);
}

export interface Slide {
  title: string;
  /** The first slide, or one with a title and nothing below. */
  cover: boolean;
  lines: { runs: Run[]; level: number; bullet: boolean }[];
  table: Run[][][] | null;
  notes: string;
}

export const isDeck = (markdown: string) => lexer(markdown).filter((t) => t.type === "hr").length >= 1;

/** Slides are separated by ---; a "Notes:" paragraph becomes the speaker notes. */
export function slidesOf(markdown: string): Slide[] {
  const groups: Token[][] = [[]];
  for (const t of lexer(markdown)) {
    if (t.type === "hr") groups.push([]);
    else if (t.type !== "space") groups.at(-1)!.push(t);
  }
  return groups
    .filter((g) => g.length)
    .map((g, i) => {
      const s: Slide = { title: "", cover: false, lines: [], table: null, notes: "" };
      const list = (l: Tokens.List, level: number) => {
        for (const item of l.items)
          for (const t of item.tokens) {
            if (t.type === "list") list(t as Tokens.List, level + 1);
            else if (t.type !== "checkbox") s.lines.push({ runs: runsOf([t]), level, bullet: true });
          }
      };
      for (const t of g) {
        if (t.type === "heading" && !s.title) s.title = words(runsOf(t.tokens));
        else if (t.type === "list") list(t as Tokens.List, 0);
        else if (t.type === "table") s.table = [(t as Tokens.Table).header.map((c) => runsOf(c.tokens, { bold: true })), ...(t as Tokens.Table).rows.map((r) => r.map((c) => runsOf(c.tokens)))];
        else if (t.type === "code") s.lines.push({ runs: [{ text: (t as Tokens.Code).text, code: true }], level: 0, bullet: false });
        else {
          const runs = runsOf([t]);
          const said = /^notes?:\s*/i.exec(words(runs));
          if (said) s.notes = [s.notes, words(runs).slice(said[0].length)].filter(Boolean).join("\n");
          else if (words(runs)) s.lines.push({ runs, level: 0, bullet: false });
        }
      }
      s.cover = !s.table && !s.lines.some((l) => l.bullet) && s.lines.length <= 2 && (i === 0 || !s.lines.length);
      return s;
    });
}

export async function toPptx(markdown: string, title: string): Promise<Blob> {
  const { default: Pptx } = await import("pptxgenjs");
  const p = new Pptx();
  p.layout = "LAYOUT_WIDE"; // 13.33 x 7.5 inches
  p.title = title;
  p.author = "Locus";
  p.theme = { headFontFace: "Calibri", bodyFontFace: "Calibri" };
  const INK = "1F1F1F";
  const QUIET = "5F5F5F";
  const text = (runs: Run[], last: Record<string, unknown> = {}) =>
    runs.map((r, i) => ({ text: r.text, options: { bold: r.bold, italic: r.italics, strike: r.strike ? ("sngStrike" as const) : undefined, ...(r.code ? { fontFace: "Consolas" } : {}), ...(r.link && /^https?:/i.test(r.link) ? { hyperlink: { url: r.link } } : {}), ...(r.br ? { breakLine: true } : {}), ...(i === runs.length - 1 ? last : {}) } }));
  for (const s of slidesOf(markdown)) {
    const page = p.addSlide();
    page.background = { color: s.cover ? "1F2A37" : "FFFFFF" };
    if (s.cover) {
      page.addText(s.title || title, { x: 0.9, y: 2.3, w: 11.5, h: 1.7, fontSize: 44, bold: true, color: "FFFFFF", valign: "bottom", fit: "shrink" });
      if (s.lines.length) page.addText(s.lines.flatMap((l) => text(l.runs, { breakLine: true })), { x: 0.9, y: 4.15, w: 11.5, h: 1.2, fontSize: 20, color: "C9D3DF", valign: "top" });
    } else {
      page.addText(s.title, { x: 0.7, y: 0.45, w: 11.9, h: 1.15, fontSize: 30, bold: true, color: INK, valign: "middle", fit: "shrink" });
      const body = s.lines.length > 0;
      if (body) {
        const size = s.lines.length > 8 ? 16 : s.lines.length > 5 ? 19 : 22;
        page.addText(
          s.lines.flatMap((l) => {
            const [first, ...rest] = text(l.runs, { breakLine: true });
            const para = { indentLevel: l.level, paraSpaceAfter: 10, ...(l.bullet ? { bullet: true } : {}) };
            return first ? [first, ...rest].map((r) => ({ ...r, options: { ...r.options, ...para } })) : [];
          }),
          { x: 0.7, y: 1.75, w: 11.9, h: s.table ? 1.8 : 5.1, fontSize: size, color: INK, valign: "top", fit: "shrink" },
        );
      }
      if (s.table)
        page.addTable(
          s.table.map((r, i) => r.map((c) => ({ text: text(c), options: i ? {} : { fill: { color: "EEF1F4" } } }))),
          { x: 0.7, y: body ? 3.7 : 1.85, w: 11.9, fontSize: s.table.length > 9 ? 12 : 15, color: INK, border: { type: "solid", pt: 0.75, color: "D0D5DB" }, margin: 0.08, valign: "middle", autoPage: true },
        );
      page.addText(title, { x: 0.7, y: 7.02, w: 9, h: 0.3, fontSize: 10, color: QUIET });
      page.slideNumber = { x: 12.1, y: 7.02, w: 0.6, h: 0.3, fontSize: 10, color: QUIET };
    }
    if (s.notes) page.addNotes(s.notes);
  }
  return (await p.write({ outputType: "blob" })) as Blob;
}

export type Cell = { value: string | number | Date; type: typeof String | typeof Number | typeof Date | "Formula"; format?: string } | null;

/** What a CSV value is: a number, a date and a formula become those; codes with leading zeros stay text. */
export function cellOf(raw: string): Cell {
  const v = raw.trim();
  if (!v) return null;
  if (/^=[A-Z(]/i.test(v)) return { value: v.slice(1), type: "Formula" };
  if (/^-?(?:0|[1-9]\d{0,14})(?:\.\d+)?$/.test(v)) return { value: Number(v), type: Number };
  const day = /^(\d{4})-(\d\d)-(\d\d)$/.exec(v);
  const date = day && new Date(`${v}T00:00:00Z`);
  if (date && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(v)) return { value: date, type: Date, format: "yyyy-mm-dd" };
  return { value: raw, type: String };
}

export async function toXlsx(rows: string[][], title: string): Promise<Blob> {
  const { default: write } = await import("write-excel-file/browser");
  const width = Math.max(1, ...rows.map((r) => r.length));
  const data = rows.map((r, i) => Array.from({ length: width }, (_, j) => (i ? cellOf(r[j] ?? "") : r[j] ? { value: r[j], type: String, fontWeight: "bold" as const, backgroundColor: "#EDEDED" } : null)));
  const columns = Array.from({ length: width }, (_, j) => ({ width: Math.min(60, Math.max(9, ...rows.slice(0, 200).map((r) => (r[j] ?? "").length + 2))) }));
  // Excel allows 31 characters in a sheet's name, and not these.
  return write(data as never, { sheet: title.replace(/[\\/?*[\]:]/g, " ").trim().slice(0, 31) || "Sheet1", columns, stickyRowsCount: 1 } as never).toBlob();
}
