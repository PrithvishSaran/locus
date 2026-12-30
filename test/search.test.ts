import { describe, expect, it } from "vitest";
import { parseBing } from "../src/server/tools/images";
import { dateOf, fuse, parseDuckDuckGo, parseMwmbl, passages, type Hit } from "../src/server/tools/web";

const hit = (url: string): Hit => ({ title: url, url, snippet: "" });

describe("web search", () => {
  it("reads DuckDuckGo's page: real addresses, no ads", () => {
    const html = `<div class="result result--ad"><a class="result__a" href="https://ad.example">Ad</a></div>
      <div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen">Node</a><a class="result__snippet">A runtime</a></div>`;
    expect(parseDuckDuckGo(html)).toEqual([{ title: "Node", url: "https://nodejs.org/en", snippet: "A runtime" }]);
  });
  it("reads Mwmbl's answer", () => {
    expect(parseMwmbl([{ url: "https://a.example", title: [{ value: "Fast " }, { value: "SQL" }], extract: [{ value: "text" }] }, { url: "ftp://x" }])).toEqual([{ title: "Fast SQL", url: "https://a.example", snippet: "text" }]);
    expect(parseMwmbl(null)).toEqual([]);
  });
  it("joins lists: agreement first, one entry per page, at most two of a site before the others", () => {
    const a = ["https://a.com/1", "https://a.com/2", "https://a.com/3", "https://b.com/x"].map(hit);
    const b = ["https://www.b.com/x/", "https://c.com/"].map(hit);
    const urls = fuse([a, b], 10).map((h) => h.url);
    expect(urls[0]).toBe("https://b.com/x");
    expect(urls).toHaveLength(5);
    expect(urls.at(-1)).toBe("https://a.com/3");
    expect(fuse([a, b], 2)).toHaveLength(2);
  });
  it("finds the part of a page that answers, without link addresses", () => {
    const page = `${"Cookies help us improve the site. ".repeat(40)}\n\nThe [warranty](https://x.example/w) of the kettle[\\[5\\]](#cite) lasts seven years.\n\n${"Follow us for more news. ".repeat(60)}`;
    const p = passages(page, "how long is the kettle warranty", 300, 1);
    expect(p).toContain("seven years");
    expect(p).not.toMatch(/x\.example|cite/);
    expect(p.length).toBeLessThan(320);
  });
  it("knows when a page is from", () => {
    expect(dateOf('<meta property="article:published_time" content="2026-11-03T08:00">')).toBe("2026-11-03");
    expect(dateOf('{"datePublished":"2025-01-09"}')).toBe("2025-01-09");
    expect(dateOf('{"datePublished":"2009-01-09","dateModified":"2026-12-01"}')).toBe("2026-12-01");
    expect(dateOf("<p>2020-01-01</p>")).toBeUndefined();
  });
});

describe("image search", () => {
  it("reads Bing's page and skips what is not a web address", () => {
    const m = (o: object) => JSON.stringify(o).replace(/"/g, "&quot;");
    const ok = { murl: "https://x.example/a.jpg", purl: "https://x.example/page", turl: "https://ts1.mm.bing.net/th?id=1", t: "A \ue000red\ue001 panda" };
    const html = `<a class="iusc" href="/images/search?view=detail&expw=1200&exph=800" m="${m(ok)}"></a><a class="iusc" href="/x" m="${m({ ...ok, murl: "javascript:alert(1)" })}"></a><a class="iusc" href="/x" m="broken"></a>`;
    expect(parseBing(html)).toEqual([{ title: "A red panda", page: ok.purl, url: ok.murl, width: 1200, height: 800, small: ok.turl }]);
  });
});
