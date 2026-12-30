import { useMemo, useState } from "react";
import { parsePatch } from "../../shared/diff";
import { highlight, languageOf } from "../markdown";

const FIRST = 300;

/** A unified patch with old and new line numbers. Long ones open on request. */
export function Diff({ patch, path }: { patch: string; path: string }) {
  const [all, setAll] = useState(false);
  const hunks = useMemo(() => parsePatch(patch), [patch]);
  const total = hunks.reduce((n, h) => n + h.lines.length, 0);
  const lang = languageOf(path);
  let shown = 0;
  return (
    <div className="diff" role="table" aria-label={`Changes in ${path}`}>
      {hunks.map((h, i) => {
        if (!all && shown >= FIRST) return null;
        const lines = all ? h.lines : h.lines.slice(0, FIRST - shown);
        shown += lines.length;
        return (
          <div key={i} className="diff__hunk" role="rowgroup">
            {i > 0 && <div className="diff__gap" aria-hidden="true" />}
            {lines.map((l, j) => (
              <div key={j} className={`diff__line is-${l.kind}`} role="row">
                <span className="diff__no" role="cell">
                  {l.kind === "del" ? l.oldNo : l.newNo}
                </span>
                <span className="diff__sign" role="cell">
                  {l.kind === "add" ? "+" : l.kind === "del" ? "−" : ""}
                </span>
                <code role="cell" dangerouslySetInnerHTML={{ __html: highlight(l.text, lang) || " " }} />
              </div>
            ))}
          </div>
        );
      })}
      {!all && total > FIRST && (
        <button type="button" className="diff__more" onClick={() => setAll(true)}>
          Show {total - FIRST} more lines
        </button>
      )}
    </div>
  );
}

export function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="counts num">
      <span className="is-add">+{added}</span> <span className="is-del">−{removed}</span>
    </span>
  );
}
