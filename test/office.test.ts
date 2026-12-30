import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { cellOf, isDeck, slidesOf, toDocx, toPptx } from "../src/web/office";

const open = async (b: Blob) => JSZip.loadAsync(await b.arrayBuffer());

describe("documents as Office files", () => {
  it("Word: headings, styled text, nested lists, tables, links and code", async () => {
    const md = "# Plan & goals\n\nSome **bold**, *slanted* and `code` with a [link](https://example.com).\n\n1. One\n   - inner\n2. Two\n\n- [x] done\n\nA\n\n1. Restarted\n\n| Owner | Due |\n|---|--:|\n| Ada | 3 |\n\n```\nx = 1\ny = 2\n```\n\n> quoted";
    const zip = await open(await toDocx(md, "Plan"));
    const xml = await zip.file("word/document.xml")!.async("string");
    const text = [...xml.matchAll(/<w:t[^>]*>([^<]*)/g)].map((m) => m[1]).join("|");
    for (const t of ["Plan &amp; goals", "bold", "slanted", "inner", "Restarted", "Owner", "Ada", "x = 1", "y = 2", "quoted", "☒"]) expect(text, t).toContain(t);
    expect(xml).toContain('w:val="Heading1"');
    expect(xml).toMatch(/<w:b\/>.*?bold/);
    expect(await zip.file("word/_rels/document.xml.rels")!.async("string")).toContain("https://example.com");
    // Each list counts from 1 again.
    const used = [...xml.matchAll(/<w:numId w:val="(\d+)"/g)].map((m) => m[1]);
    expect(new Set(used).size).toBeGreaterThanOrEqual(3);
  }, 20_000);

  it("PowerPoint: one slide per section, with cover, bullets, table and speaker notes", async () => {
    const md = "# Quarter\nHow it went\n\n---\n\n## Sales grew 12%\n- North led\n  - by far\n- South held\n\nNotes: thank the team\n\n---\n\n## The numbers\n\n| Region | Sales |\n|---|---|\n| North | 12 |\n";
    expect(isDeck(md)).toBe(true);
    expect(isDeck("# One\n\ntext")).toBe(false);
    const s = slidesOf(md);
    expect(s.map((x) => [x.title, x.cover, x.lines.length, !!x.table, x.notes])).toEqual([
      ["Quarter", true, 1, false, ""],
      ["Sales grew 12%", false, 3, false, "thank the team"],
      ["The numbers", false, 0, true, ""],
    ]);
    expect(s[1].lines[1].level).toBe(1);
    const zip = await open(await toPptx(md, "Quarter"));
    expect(Object.keys(zip.files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))).toHaveLength(3);
    expect(await zip.file("ppt/slides/slide2.xml")!.async("string")).toContain("North led");
    expect(await zip.file("ppt/slides/slide3.xml")!.async("string")).toContain("Region");
    expect(await zip.file("ppt/notesSlides/notesSlide2.xml")!.async("string")).toContain("thank the team");
  }, 20_000);

  it("Excel: numbers, dates and formulas are recognised, codes stay text", () => {
    expect(cellOf("12.5")).toMatchObject({ value: 12.5, type: Number });
    expect(cellOf("-3")).toMatchObject({ value: -3 });
    expect(cellOf("007")).toMatchObject({ value: "007", type: String });
    expect(cellOf("12345678901234567")).toMatchObject({ type: String });
    expect(cellOf("2026-02-30")).toMatchObject({ type: String });
    expect(cellOf("2026-02-28")).toMatchObject({ type: Date });
    expect(cellOf("=SUM(B2:B3)")).toEqual({ value: "SUM(B2:B3)", type: "Formula" });
    expect(cellOf("=")).toMatchObject({ type: String });
    expect(cellOf(" ")).toBeNull();
  });
});
