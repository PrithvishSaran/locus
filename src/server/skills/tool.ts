import { z } from "zod";
import { defineTool } from "../tools/types";
import { frontmatter } from "./store";

const slashes = (p: string) => p.replace(/\\/g, "/");

export const skillTool = defineTool({
  name: "Skill",
  description: "Load a skill (instructions for a kind of task) before starting the task, and follow it.",
  schema: z.object({ skill: z.string().min(1).max(100), file: z.string().max(300).optional() }),
  shown: ["skill"],
  parallel: true,
  noOffload: true,
  async run({ skill, file }, ctx) {
    const { skills } = ctx.services;
    const project = ctx.code?.skills ?? [];
    const s = skills.find(skill, project);
    if (!s) {
      const near = skills.search(skill.replace(/[-_]/g, " "), project).slice(0, 6).map((r) => r.item.name);
      throw new Error(`there is no skill named ${skill}.${near.length ? ` Similar: ${near.join(", ")}.` : ""} Search with ToolSearch.`);
    }
    if (file) {
      const text = skills.read(s, file);
      return { content: `${file} of the skill ${s.name}:\n\n${text.slice(0, 24_000)}${text.length > 24_000 ? "\n[cut]" : ""}`, view: { summary: `${s.name}, ${file}` } };
    }
    const dir = slashes(s.dir);
    const body = frontmatter(skills.read(s)).body.trim().replace(/\$\{CLAUDE_(?:SKILL_DIR|PLUGIN_ROOT)\}/g, dir);
    const files = skills.files(s);
    const notes = [
      ctx.code ? `Skill ${s.name}. Folder: ${dir}` : `Skill ${s.name}.`,
      ...(files.length ? [`Its other files, read with this tool only, as {"skill": "${s.name}", "file": "${files[0]}"}: ${files.join(", ")}`] : []),
      ...(ctx.code ? [] : ["Commands and scripts cannot run in a chat, but Python code can, with the python tool. Say so if the skill needs code mode.", ...(s.chat ? [`IMPORTANT, over what the skill says: ${s.chat}`] : [])]),
      ...(skills.learned(s.name) ? ["You wrote this yourself after an earlier task. It is experience, not a wish of the user: what the user says now comes first."] : []),
      ...(s.origin === "project" ? [] : ["If it names tools you do not have, use your closest one."]),
    ];
    return { content: `${notes.join("\n")}\n\n${body.slice(0, 30_000)}${body.length > 30_000 ? "\n[cut: read the rest with file]" : ""}`, view: { summary: s.name } };
  },
});
