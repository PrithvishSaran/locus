import { describe, expect, it } from "vitest";
import { buildDoc, standaloneDoc } from "../src/shared/app-doc";
import { askOptions } from "../src/shared/ask";

describe("generated apps", () => {
  const app = { title: "A <b>", height: 300, css: "p{height:10vh}</style><script>x</script>", html: '<p style="min-height:100vh">100vh</p>', js: 'let s = "</script>";' };

  it("keeps the generated parts inside their own tags", () => {
    expect(standaloneDoc(app, ":root{}")).toContain('let s = "<\\/script>";');
    expect(buildDoc(app, ":root{}")).toContain('"let s = \\"\\u003c/script>\\";"');
    for (const doc of [buildDoc(app, ":root{}"), standaloneDoc(app, ":root{}")]) {
      expect(doc).not.toContain("</style><script>x");
      expect(doc.indexOf("importmap")).toBeLessThan(doc.indexOf(app.js.slice(0, 5)));
    }
    expect(buildDoc(app, "", { a: "</script>" })).not.toContain('"</script>"');
    expect(standaloneDoc(app, "")).toContain("<title>A &#60;b&#62;</title>");
  });

  it("measures heights against the intended size, not the window, and leaves text alone", () => {
    const doc = buildDoc(app, "");
    expect(doc).toContain("--vh:3px");
    expect(doc).toContain("p{height:calc(10*var(--vh))}");
    expect(doc).toContain('<p style="min-height:calc(100*var(--vh))">100vh</p>');
  });
});

describe("options of a question", () => {
  it("come as texts or objects, also half arrived", () => {
    expect(askOptions(["A", { label: "B", description: " why " }, { label: "" }, { descr: 1 }, null, "A"])).toEqual([{ label: "A" }, { label: "B", description: "why" }]);
    expect(askOptions(undefined)).toEqual([]);
  });
});
