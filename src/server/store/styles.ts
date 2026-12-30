import { newId, type DB } from "../db";
import type { StyleView } from "../../shared/protocol";

/** The presets of Claude's apps; "normal" is no style at all. */
const PRESETS: StyleView[] = [
  { id: "normal", name: "Normal", hint: "Locus's own way", instructions: "", preset: true },
  { id: "concise", name: "Concise", hint: "Shorter and more direct", instructions: "Be brief. Give the answer first and only what is needed to use it. Leave out introductions, summaries, repetition and side remarks. Keep code, facts and warnings complete.", preset: true },
  { id: "formal", name: "Formal", hint: "Clear and polished", instructions: "Write in a formal, polished register, as for a professional reader. Use complete, well-built sentences and precise terms. No slang, jokes, contractions or emoji.", preset: true },
  { id: "explanatory", name: "Explanatory", hint: "Teaches as it answers", instructions: "Teach. Build the explanation step by step from what a newcomer knows, define each term when it first appears, say why and not only how, and use a small example or an analogy where it helps.", preset: true },
];

export class Styles {
  constructor(private db: DB) {}

  list(): StyleView[] {
    const own = this.db.prepare("SELECT id, name, instructions FROM styles ORDER BY created_at").all() as { id: string; name: string; instructions: string }[];
    return [...PRESETS, ...own.map((s) => ({ ...s, hint: s.instructions.replace(/\s+/g, " ").slice(0, 70), preset: false }))];
  }

  get(id: string | null | undefined): StyleView {
    return this.list().find((s) => s.id === id) ?? PRESETS[0];
  }

  save(s: { id?: string; name: string; instructions: string }): StyleView {
    const id = s.id ?? newId("st");
    this.db.prepare("INSERT INTO styles (id, name, instructions, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, instructions = excluded.instructions").run(id, s.name, s.instructions, Date.now());
    return this.get(id);
  }

  delete(id: string) {
    this.db.prepare("DELETE FROM styles WHERE id = ?").run(id);
    this.db.prepare("UPDATE conversations SET style = NULL WHERE style = ?").run(id);
  }
}

export const stylePrompt = (from: { sample?: string; describe?: string }) =>
  `${from.sample ? `Here is a sample of the user's own writing:\n<sample>\n${from.sample}\n</sample>\nDescribe how it is written, as instructions to a writer who has to sound the same: tone, sentence length, vocabulary, structure, formatting, habits. Do not mention what the sample is about.` : `The user wants answers written like this:\n<wish>\n${from.describe}\n</wish>\nTurn it into clear instructions to a writer.`}\nReply with only the instructions: 3 to 8 short sentences in the imperative, no heading.`;
