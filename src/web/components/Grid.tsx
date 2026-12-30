import { useState } from "react";
import type { Cell } from "../ooxml";

const STEP = 500;

export function parseCsv(text: string, separator = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === separator) row.push(cell), (cell = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  return rows;
}

/** What separates the columns: the sign the first line has most of. */
export function separatorOf(text: string): string {
  const line = text.slice(0, 5000).split(/\r?\n/).find((l) => l.trim()) ?? "";
  return [",", ";", "\t", "|"].map((s) => ({ s, n: line.split(s).length })).sort((a, b) => b.n - a.n)[0].s;
}

function More({ left, onClick }: { left: number; onClick: () => void }) {
  return left > 0 ? (
    <button type="button" className="ghost small grid__more" onClick={onClick}>
      Show {Math.min(STEP, left)} more of {left.toLocaleString()} rows
    </button>
  ) : null;
}

/** Text rows with the first one as the heading. */
export function CsvTable({ rows }: { rows: string[][] }) {
  const [shown, setShown] = useState(STEP);
  return (
    <div className="s-table-wrap">
      <table className="s-table">
        <thead>
          <tr>
            {(rows[0] ?? []).map((h, i) => (
              <th key={i}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(1, shown + 1).map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <More left={rows.length - 1 - shown} onClick={() => setShown(shown + STEP)} />
    </div>
  );
}

const letters = (n: number): string => (n < 0 ? "" : letters(Math.floor(n / 26) - 1) + String.fromCharCode(65 + (n % 26)));

/** A worksheet with its column letters and row numbers. */
export function SheetGrid({ rows }: { rows: Cell[][] }) {
  const [shown, setShown] = useState(STEP);
  const cols = rows.reduce((n, r) => Math.max(n, r.length), 0);
  return (
    <div className="grid">
      <table>
        <thead>
          <tr>
            <th />
            {Array.from({ length: cols }, (_, i) => (
              <th key={i}>{letters(i)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, shown).map((r, i) => (
            <tr key={i}>
              <th>{i + 1}</th>
              {Array.from({ length: cols }, (_, j) => (
                <td key={j} className={r[j]?.right ? "num" : undefined}>
                  {r[j]?.text}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <More left={rows.length - shown} onClick={() => setShown(shown + STEP)} />
    </div>
  );
}
