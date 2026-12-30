import { Marked, type Token, type Tokens, type TokensList } from "marked";
import DOMPurify from "dompurify";
import katex from "katex";
import hljs from "highlight.js/lib/core";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import python from "highlight.js/lib/languages/python";
import bash from "highlight.js/lib/languages/bash";
import powershell from "highlight.js/lib/languages/powershell";
import json from "highlight.js/lib/languages/json";
import css from "highlight.js/lib/languages/css";
import xml from "highlight.js/lib/languages/xml";
import rust from "highlight.js/lib/languages/rust";
import go from "highlight.js/lib/languages/go";
import java from "highlight.js/lib/languages/java";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import sql from "highlight.js/lib/languages/sql";
import yaml from "highlight.js/lib/languages/yaml";
import diff from "highlight.js/lib/languages/diff";
import markdown from "highlight.js/lib/languages/markdown";
import ini from "highlight.js/lib/languages/ini";

for (const [name, lang, aliases] of [
  ["javascript", javascript, ["js", "jsx", "mjs"]],
  ["typescript", typescript, ["ts", "tsx"]],
  ["python", python, ["py"]],
  ["bash", bash, ["sh", "shell", "zsh"]],
  ["powershell", powershell, ["ps1", "pwsh"]],
  ["json", json, ["jsonc"]],
  ["css", css, []],
  ["xml", xml, ["html", "svg"]],
  ["rust", rust, ["rs"]],
  ["go", go, ["golang"]],
  ["java", java, []],
  ["c", c, ["h"]],
  ["cpp", cpp, ["c++", "hpp", "cc"]],
  ["sql", sql, []],
  ["yaml", yaml, ["yml"]],
  ["diff", diff, ["patch"]],
  ["markdown", markdown, ["md"]],
  ["ini", ini, ["toml"]],
] as const) {
  hljs.registerLanguage(name, lang);
  if (aliases.length) hljs.registerAliases([...aliases], { languageName: name });
}

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function tex(src: string, display: boolean): string {
  try {
    return katex.renderToString(src, { displayMode: display, throwOnError: false, output: "htmlAndMathml", strict: "ignore" });
  } catch {
    return `<code>${esc(src)}</code>`;
  }
}

const LANGUAGES: Record<string, string> = { mts: "typescript", cts: "typescript", cjs: "javascript", vue: "xml", svelte: "xml", scss: "css", cs: "java", kt: "java", txt: "", lock: "" };

/** The highlighter's language for a file name. */
export function languageOf(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return LANGUAGES[ext] ?? ext;
}

export function highlight(code: string, lang: string | undefined): string {
  const language = (lang ?? "").trim().split(/\s/)[0].toLowerCase();
  if (language && hljs.getLanguage(language)) return hljs.highlight(code, { language, ignoreIllegals: true }).value;
  return esc(code);
}

const md = new Marked({ gfm: true });
md.use({
  extensions: [
    {
      name: "mathBlock",
      level: "block",
      start: (src: string) => src.match(/\$\$|\\\[/)?.index,
      tokenizer(src: string) {
        const m = /^\$\$([\s\S]+?)\$\$/.exec(src) ?? /^\\\[([\s\S]+?)\\\]/.exec(src);
        if (m) return { type: "mathBlock", raw: m[0], text: m[1].trim() };
        return undefined;
      },
      renderer: (t: Tokens.Generic) => `<div class="math-block">${tex(String(t.text), true)}</div>`,
    },
    {
      name: "mathInline",
      level: "inline",
      start: (src: string) => src.match(/\$|\\\(/)?.index,
      tokenizer(src: string) {
        // $x$ but not prices like $5 or $5 and $10: no space inside the delimiters, no digit right after the closer.
        const m = /^\$(?![\s$])((?:\\.|[^\\$\n])+?)(?<!\s)\$(?!\d)/.exec(src) ?? /^\\\(([\s\S]+?)\\\)/.exec(src);
        if (m) return { type: "mathInline", raw: m[0], text: m[1] };
        return undefined;
      },
      renderer: (t: Tokens.Generic) => tex(String(t.text), false),
    },
  ],
  renderer: {
    code({ text, lang }: Tokens.Code) {
      const label = (lang ?? "").trim().split(/\s/)[0] || "text";
      return `<div class="code"><div class="code-bar"><span>${esc(label)}</span><button type="button" class="code-copy" data-copy>Copy</button></div><pre><code class="hljs">${highlight(text, lang)}</code></pre></div>`;
    },
  },
});

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

const sanitize = (html: string) => DOMPurify.sanitize(html, { ADD_ATTR: ["target"] });

const blockCache = new Map<string, string>();

/** Renders markdown as top-level blocks, each cached by its source: while text streams, only the last block re-renders. */
export function renderBlocks(text: string): string[] {
  const tokens: TokensList = md.lexer(text);
  return tokens
    .filter((t: Token) => t.type !== "space")
    .map((t: Token) => {
      const hit = blockCache.get(t.raw);
      if (hit !== undefined) return hit;
      const html = sanitize(md.parser(Object.assign([t], { links: tokens.links }) as TokensList));
      if (blockCache.size > 800) blockCache.clear();
      blockCache.set(t.raw, html);
      return html;
    });
}

export function renderMarkdown(text: string): string {
  return sanitize(md.parse(text, { async: false }));
}

export function renderInline(text: string): string {
  return sanitize(md.parseInline(text, { async: false }));
}

/** Click handler for rendered markdown: the copy buttons of code blocks. */
export function onMarkdownClick(e: React.MouseEvent) {
  const btn = (e.target as HTMLElement).closest("[data-copy]");
  if (!btn) return;
  const code = btn.closest(".code")?.querySelector("code")?.textContent ?? "";
  void navigator.clipboard.writeText(code).then(() => {
    btn.textContent = "Copied";
    setTimeout(() => (btn.textContent = "Copy"), 1500);
  });
}
