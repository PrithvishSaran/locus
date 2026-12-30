import type { StreamChunk } from "./types";

const OPEN = "<tool_call>";
const NAME = /^<tool_call>\s*<function=\s*([^>\s]{1,200})\s*>/;
const PARAM = /^\s*<parameter=\s*([^>\n]+?)\s*>(\r?\n)?/;
const DONE = /^\s*<\/function>(\s*<\/tool_call>)?/;
const END = "</parameter>";

/** Whether the text so far ends inside code: a call quoted there is an example, not a call. */
function inCode(text: string): boolean {
  if ((text.match(/^ {0,3}(?:```|~~~)/gm)?.length ?? 0) % 2) return true;
  return ((text.slice(text.lastIndexOf("\n") + 1).match(/`/g)?.length ?? 0) % 2) === 1;
}

/** Whether `s` could still grow into one of these tags. */
const mayBecome = (s: string, ...tags: string[]) => tags.some((t) => (s.length < t.length ? t.startsWith(s) : s.startsWith(t)));
const quoted = (s: string) => JSON.stringify(s).slice(1, -1);

/**
 * Strata returns a call to a tool that the request did not list as ordinary text, word for word. That makes unlisted
 * tools possible: Locus keeps most of its tools out of the prompt, and this turns such text back into calls. Arguments
 * are passed on while they are written, as JSON with every value as text; the tool's schema says later what they are.
 */
export class CallSplitter {
  private held = "";
  private said = "";
  private calls = 0;
  /** text: outside a call. name: after its opening tag. params: between parameters. value: inside one. */
  private at: "text" | "name" | "params" | "value" = "text";
  private params = 0;

  feed(text: string): StreamChunk[] {
    this.held += text;
    const out: StreamChunk[] = [];
    while (this.step(out));
    return out;
  }

  /** What is left when the stream ends. A call that was cut off is closed, so that its tool can say what is missing. */
  end(): StreamChunk[] {
    const out: StreamChunk[] = [];
    if (this.at === "value") out.push(this.args(`${quoted(this.held.replace(/\r?\n?(?:<\/?[a-z]*)?$/, ""))}"}`));
    else if (this.at === "params") out.push(this.args(this.params ? "}" : "{}"));
    else if (this.held) out.push({ kind: "text", text: this.held });
    this.held = "";
    this.at = "text";
    return out;
  }

  private args(text: string): StreamChunk {
    return { kind: "tool_args", index: 999 + this.calls, text };
  }

  private take(n: number): string {
    const t = this.held.slice(0, n);
    this.held = this.held.slice(n);
    return t;
  }

  private say(out: StreamChunk[], n: number) {
    const text = this.take(n);
    this.said = (this.said + text).slice(-20_000);
    if (text) out.push({ kind: "text", text });
  }

  /** Does the next piece of work; false when more text is needed. */
  private step(out: StreamChunk[]): boolean {
    if (this.at === "text") {
      const at = this.held.indexOf(OPEN);
      if (at < 0) {
        // Kept back: a possible beginning of the tag, and line breaks that may belong to it.
        this.say(out, /\s*(?:<(?:t(?:o(?:o(?:l(?:_(?:c(?:a(?:l(?:l)?)?)?)?)?)?)?)?)?)?$/.exec(this.held)!.index);
        return false;
      }
      if (inCode(this.said + this.held.slice(0, at))) {
        this.say(out, at + OPEN.length);
        return true;
      }
      const rest = this.held.slice(at);
      const name = NAME.exec(rest);
      if (!name) {
        // Not a call after all: the tag is text like any other.
        if (!mayBecome(rest.slice(OPEN.length).trimStart().slice(0, 10), "<function=") || rest.length > 400) {
          this.say(out, at + OPEN.length);
          return true;
        }
        return false;
      }
      // The line breaks before a call belong to its format, not to the answer.
      this.say(out, this.held.slice(0, at).trimEnd().length);
      this.held = rest.slice(name[0].length);
      const index = 1000 + this.calls++;
      out.push({ kind: "tool_start", index, id: `call_${index}_${Math.random().toString(36).slice(2, 10)}`, name: name[1] });
      this.at = "params";
      this.params = 0;
      return true;
    }
    if (this.at === "params") {
      const param = PARAM.exec(this.held);
      if (param && (param[2] || /\S/.test(this.held.slice(param[0].length)))) {
        this.take(param[0].length);
        out.push(this.args(`${this.params++ ? "," : "{"}${JSON.stringify(param[1])}:"`));
        this.at = "value";
        return true;
      }
      const done = DONE.exec(this.held);
      if (!done || (!done[1] && mayBecome(this.held.slice(done[0].length).trimStart(), "</tool_call>") )) return false;
      this.take(done[0].length);
      out.push(this.args(this.params ? "}" : "{}"));
      this.held = this.held.replace(/^\s+/, "");
      this.at = "text";
      return true;
    }
    const at = this.held.indexOf(END);
    if (at < 0) {
      const safe = this.held.length - END.length - 2;
      if (safe > 0) out.push(this.args(quoted(this.take(safe))));
      return false;
    }
    // A value may itself contain the closing tag; only one followed by the next parameter or the end closes it.
    const after = this.held.slice(at + END.length).trimStart();
    if (!after || (after.length < 11 && mayBecome(after, "<parameter=", "</function>"))) return false;
    if (!mayBecome(after, "<parameter=", "</function>")) {
      out.push(this.args(quoted(this.take(at + END.length))));
      return true;
    }
    out.push(this.args(`${quoted(this.held.slice(0, at).replace(/\r?\n$/, ""))}"`));
    this.held = after;
    this.at = "params";
    return true;
  }
}
