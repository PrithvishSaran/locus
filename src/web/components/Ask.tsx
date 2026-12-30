import { useEffect, useState } from "react";
import { askOptions, SKIPPED } from "../../shared/ask";
import { respond } from "../actions";
import { Icon } from "./icons";
import type { ToolPart } from "./Tools";

/** A question from the model: pick one option (or its number), tick several, type something else, or skip. */
export function AskCard({ p }: { p: ToolPart }) {
  const args = (p.args ?? {}) as { question?: string; options?: unknown; multiple?: boolean };
  const options = askOptions(args.options);
  const multiple = args.multiple === true && options.length > 1;
  const waiting = p.status === "waiting";
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const answer = p.result?.answer;

  const submit = (a: string) => {
    if (!a || sent) return;
    setSent(true);
    void respond(p.id, a).then((ok) => !ok && setSent(false));
  };
  const toggle = (label: string) => setPicked((now) => (now.includes(label) ? now.filter((x) => x !== label) : [...now, label]));
  // In the order the options are listed, whatever order they were ticked in.
  const chosen = [...options.map((o) => o.label).filter((l) => picked.includes(l)), ...(text.trim() ? [text.trim()] : [])].join(", ");

  useEffect(() => {
    if (!waiting || sent) return;
    const onKey = (e: KeyboardEvent) => {
      const at = e.target as HTMLElement;
      const o = options[Number(e.key) - 1];
      if (!o || e.ctrlKey || e.metaKey || e.altKey || at.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(at.tagName)) return;
      e.preventDefault();
      if (multiple) toggle(o.label);
      else submit(o.label);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!waiting && !(sent && p.status === "running"))
    return (
      <div className="ask is-done">
        <p className="ask__q">{args.question ?? "…"}</p>
        {p.status === "streaming" || p.status === "running" ? null : <p className="ask__a">{answer ?? "Not answered"}</p>}
      </div>
    );
  return (
    <form
      className="ask"
      aria-label="Question from Locus"
      onSubmit={(e) => {
        e.preventDefault();
        submit(multiple ? chosen : text.trim());
      }}
    >
      <p className="ask__q">{args.question}</p>
      {multiple && <p className="ask__hint muted">Pick any that apply.</p>}
      {!!options.length && (
        <div className="ask__options" role="group" aria-label={args.question}>
          {options.map((o, i) => {
            const on = picked.includes(o.label);
            return (
              <button key={o.label} type="button" className={`ask__option${on ? " is-on" : ""}`} aria-pressed={multiple ? on : undefined} disabled={sent} onClick={() => (multiple ? toggle(o.label) : submit(o.label))}>
                <span className="ask__key" aria-hidden="true">
                  {on ? <Icon name="check" size={12} /> : i + 1}
                </span>
                <span className="ask__text">
                  <strong>{o.label}</strong>
                  {o.description && <span className="muted">{o.description}</span>}
                </span>
              </button>
            );
          })}
        </div>
      )}
      <div className="ask__foot">
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder={options.length ? "Something else" : "Your answer"} aria-label={options.length ? "Something else" : "Your answer"} disabled={sent} />
        <button type="button" className="ghost" disabled={sent} onClick={() => submit(SKIPPED)}>
          Skip
        </button>
        <button type="submit" className="primary" disabled={sent || !(multiple ? chosen : text.trim())}>
          Answer
        </button>
      </div>
    </form>
  );
}
