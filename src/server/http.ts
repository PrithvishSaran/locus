import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "@hono/node-server/serve-static";
import { z } from "zod";
import { config } from "./config";
import { findFiles } from "./code/search";
import { HttpError, type Kernel } from "./kernel";
import { exportAll, markdownOf } from "./export";
import { MAX_PROJECT_FILE } from "./store/projects";
import { safeName } from "./python/sandbox";
import { attachment, diskFile, serveFile } from "./serve";
import { DOWNLOAD_NOTE } from "./memory/embedder";
import { EFFORTS, MEMORY_KINDS, PERMISSION_MODES, type PermissionMode, type ChatRequest, type EffortChoice, type MemoryKind, type ProjectView, type TranscriptRole, type SettingsView, type SkillView, type WireEvent } from "../shared/protocol";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"]);
const bareHost = (h: string) => h.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();

const chatSchema = z.object({
  projectId: z.string().optional(),
  style: z.string().max(60).optional(),
  research: z.boolean().optional(),
  conversationId: z.string().optional(),
  parentId: z.string().nullable().optional(),
  text: z.string().max(200_000).optional(),
  attachments: z.array(z.object({ name: z.string().min(1).max(200), text: z.string().max(500_000).optional(), data: z.base64().max(16_000_000).optional() })).max(10).optional(),
  images: z.array(z.string().max(12_000_000)).max(8).optional(),
  effort: z.enum(["auto", ...EFFORTS] as [string, ...string[]]).optional(),
  incognito: z.boolean().optional(),
  regenerate: z.boolean().optional(),
  workspaceId: z.string().optional(),
  permission: z.enum(PERMISSION_MODES as [string, ...string[]]).optional(),
});

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "the request body must be JSON");
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
}

/** Actions that talk to other servers: what goes wrong there is told to the user, not logged as a crash. */
const connecting = async <T>(fn: () => Promise<T> | T): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
};

export function createApp(k: Kernel) {
  const app = new Hono();

  // The API has no accounts, so only this machine's own pages may call it: a foreign Host header means DNS
  // rebinding, a foreign Origin means another website's script.
  app.use("/api/*", async (c, next) => {
    if (!LOOPBACK.has(bareHost(c.req.header("host") ?? ""))) return c.json({ error: "forbidden host" }, 403);
    const origin = c.req.header("origin");
    if (origin) {
      let ok = false;
      try {
        // Exactly this app's own address: any other local page (a dev server the agent started, say) is foreign too,
        // because this API can run commands.
        ok = new URL(origin).host === c.req.header("host");
      } catch {
        ok = false;
      }
      if (!ok) return c.json({ error: "forbidden origin" }, 403);
    }
    const site = c.req.header("sec-fetch-site");
    // The one page other sites send the browser to is the end of a sign-in; its one-time state token protects it.
    const signInReturn = c.req.method === "GET" && c.req.path === "/api/connectors/callback";
    if (!signInReturn && site && site !== "same-origin" && site !== "none") return c.json({ error: "forbidden origin" }, 403);
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status as 400);
    k.log(`HTTP ${c.req.method} ${c.req.path} failed: ${err.stack ?? err.message}`);
    return c.json({ error: "internal error" }, 500);
  });

  app.get("/api/status", (c) => c.json(k.status()));

  app.get("/api/conversations", (c) => c.json(k.conversations.list(c.req.query("q"))));

  app.get("/api/conversations/:id", (c) => {
    const id = c.req.param("id");
    const v = k.conversations.view(id, k.runs.activeFor(id)?.id ?? null);
    if (!v) throw new HttpError(404, "conversation not found");
    return c.json(v);
  });

  app.patch("/api/conversations/:id", async (c) => {
    const id = c.req.param("id");
    const conv = k.conversations.get(id);
    if (!conv) throw new HttpError(404, "conversation not found");
    const p = await body(c, z.object({ title: z.string().min(1).max(120).optional(), pinned: z.boolean().optional(), permission: z.enum(PERMISSION_MODES as [string, ...string[]]).optional(), effort: z.enum(["auto", ...EFFORTS] as [string, ...string[]]).optional(), projectId: z.string().nullable().optional(), style: z.string().max(60).optional() }));
    if (p.projectId !== undefined) k.moveToProject(id, p.projectId);
    if (p.style) k.conversations.update(id, { style: k.styles.get(p.style).id });
    if (p.permission) k.setPermission(id, p.permission as PermissionMode);
    const effort = p.effort as EffortChoice | undefined;
    k.conversations.update(id, {
      ...(p.title ? { title: p.title, title_source: "user" as const } : {}),
      ...(p.pinned !== undefined ? { pinned: p.pinned ? 1 : 0 } : {}),
      ...(effort ? (effort === "auto" ? { effort_mode: "auto" as const } : { effort, effort_mode: "fixed" as const }) : {}),
    });
    return c.json(k.conversations.view(id, k.runs.activeFor(id)?.id ?? null));
  });

  app.delete("/api/conversations/:id", (c) => {
    const id = c.req.param("id");
    k.runs.activeFor(id)?.cancel();
    k.conversations.delete(id);
    k.code.forget(id);
    return c.json({ ok: true });
  });

  app.post("/api/conversations/:id/branch", async (c) => {
    const id = c.req.param("id");
    const { messageId } = await body(c, z.object({ messageId: z.string() }));
    if (k.runs.activeFor(id)) throw new HttpError(409, "wait for the current reply to finish");
    k.conversations.selectBranch(id, messageId);
    return c.json(k.conversations.view(id, null));
  });

  app.post("/api/chat", async (c) => {
    const req = (await body(c, chatSchema)) as ChatRequest;
    return c.json(k.startChat(req, req.text && !req.regenerate && !req.incognito && k.memory.enabled() ? await k.history.queryVector(req.text) : null));
  });

  app.get("/api/images/:id", (c) => {
    const i = k.images.get(c.req.param("id"));
    if (!i) throw new HttpError(404, "image not found");
    c.header("content-type", i.mime);
    c.header("content-disposition", `inline; filename="picture.${i.mime.split("/")[1].replace("jpeg", "jpg")}"`);
    c.header("x-content-type-options", "nosniff");
    c.header("content-security-policy", "default-src 'none'; sandbox");
    c.header("cache-control", "private, max-age=31536000, immutable");
    return c.body(new Uint8Array(i.data));
  });

  app.get("/api/files/:id", (c) => {
    const f = k.files.get(c.req.param("id"));
    if (!f) throw new HttpError(404, "file not found");
    // Always saved, never opened as a page of this origin.
    c.header("content-type", "application/octet-stream");
    c.header("content-disposition", attachment(f.name));
    c.header("x-content-type-options", "nosniff");
    c.header("content-security-policy", "default-src 'none'; sandbox");
    return c.body(new Uint8Array(f.data));
  });

  /** The same files for the side panel's viewers. */
  app.get("/api/files/:id/raw", (c) => {
    const f = k.files.served(c.req.param("id"));
    if (!f) throw new HttpError(404, "file not found");
    return serveFile(c, f, c.req.query("download") === "1");
  });

  app.get("/api/conversations/:id/files", (c) => c.json(k.files.list(c.req.param("id")).reverse()));

  /* ---- projects of chat mode ---- */

  const project = (id: string) => {
    const p = k.projects.get(id);
    if (!p) throw new HttpError(404, "project not found");
    return p;
  };
  const projectView = (id: string): ProjectView => ({ project: project(id), files: k.projects.files(id), chats: k.conversations.ofProject(id), capacity: k.projects.capacity(id, k.provider.status.contextLength), memories: k.memory.list().filter((m) => m.projectId === id).length });

  app.get("/api/projects", (c) => c.json(k.projects.list()));

  app.post("/api/projects", async (c) => {
    const p = await body(c, z.object({ name: z.string().trim().min(1).max(80), description: z.string().trim().max(500).optional() }));
    return c.json(projectView(k.projects.create(p.name, p.description).id));
  });

  app.get("/api/projects/:id", (c) => c.json(projectView(c.req.param("id"))));

  app.patch("/api/projects/:id", async (c) => {
    const { id } = project(c.req.param("id"));
    const p = await body(c, z.object({ name: z.string().trim().min(1).max(80).optional(), description: z.string().trim().max(500).optional(), instructions: z.string().max(20_000).optional(), accountMemory: z.boolean().optional(), pinned: z.boolean().optional(), archived: z.boolean().optional() }));
    k.projects.update(id, { ...p, ...(p.instructions !== undefined ? { instructions: k.vault.protect(p.instructions).text } : {}) });
    return c.json(projectView(id));
  });

  app.delete("/api/projects/:id", (c) => {
    k.deleteProject(project(c.req.param("id")).id);
    return c.json({ ok: true });
  });

  app.post("/api/projects/:id/files", async (c) => {
    const { id } = project(c.req.param("id"));
    const p = await body(c, z.object({ name: z.string().min(1).max(200), text: z.string().max(5_000_000).optional(), data: z.base64().max(Math.ceil(MAX_PROJECT_FILE * 1.4)).optional() }));
    if (!p.text && !p.data) throw new HttpError(400, "the file is empty");
    // As with attachments: credentials in a text go to the vault, not to the model.
    const data = p.data ? Buffer.from(p.data, "base64") : Buffer.from(k.vault.protect(p.text!).text);
    const f = await connecting(() => k.projects.addFile(id, safeName(p.name).split("/").pop()!, data));
    if (!f.readable) void k.readPdf(f.id);
    return c.json(projectView(id));
  });

  app.delete("/api/projects/:id/files/:file", (c) => {
    k.projects.removeFile(project(c.req.param("id")).id, c.req.param("file"));
    return c.json(projectView(c.req.param("id")));
  });

  app.get("/api/project-files/:id/raw", (c) => {
    const f = k.projects.file(c.req.param("id"));
    if (!f) throw new HttpError(404, "file not found");
    return serveFile(c, { name: f.name, size: f.data.length, version: c.req.param("id"), read: (from, to) => new Uint8Array(f.data.slice(from, to + 1)) }, c.req.query("download") === "1");
  });

  /* ---- how Locus answers: styles, and instructions for every conversation ---- */

  app.get("/api/styles", (c) => c.json(k.styles.list()));

  const styleSchema = z.object({ name: z.string().trim().min(1).max(40), instructions: z.string().trim().min(3).max(4000) });
  app.post("/api/styles", async (c) => c.json(k.styles.save(await body(c, styleSchema))));

  app.put("/api/styles/:id", async (c) => {
    const s = k.styles.list().find((x) => x.id === c.req.param("id"));
    if (!s || s.preset) throw new HttpError(404, "style not found");
    return c.json(k.styles.save({ id: s.id, ...(await body(c, styleSchema)) }));
  });

  app.delete("/api/styles/:id", (c) => {
    k.styles.delete(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/styles/draft", async (c) => {
    const p = await body(c, z.object({ sample: z.string().trim().min(80).max(20_000).optional(), describe: z.string().trim().min(3).max(1000).optional() }));
    if (!p.sample && !p.describe) throw new HttpError(400, "give a sample of at least 80 characters, or a description");
    return c.json({ instructions: await k.draftStyle(p, c.req.raw.signal) });
  });

  app.get("/api/instructions", (c) => c.json({ text: k.instructions() }));

  app.put("/api/instructions", async (c) => {
    const { text } = await body(c, z.object({ text: z.string().max(8000) }));
    k.setInstructions(k.vault.protect(text).text);
    return c.json({ text: k.instructions() });
  });

  /* ---- taking the data out ---- */

  app.get("/api/conversations/:id/export", (c) => {
    const v = k.conversations.view(c.req.param("id"), null);
    if (!v) throw new HttpError(404, "conversation not found");
    c.header("content-type", "text/markdown; charset=utf-8");
    c.header("content-disposition", attachment(`${(v.conversation.title ?? "Chat").replace(/[\\/:*?"<>|]+/g, " ").trim() || "Chat"}.md`));
    return c.body(markdownOf(v));
  });

  app.get("/api/export", (c) => {
    c.header("content-type", "application/zip");
    c.header("content-disposition", attachment(`locus-export-${new Date().toLocaleDateString("sv-SE")}.zip`));
    return c.body(new Uint8Array(exportAll(k)));
  });

  /* ---- the word-for-word record of all chats ---- */

  const ROLES: Record<string, TranscriptRole[]> = { user: ["user"], assistant: ["assistant"], tools: ["call", "result", "event"] };
  app.get("/api/search", (c) => c.json(k.conversations.transcript.search((c.req.query("q") ?? "").slice(0, 300), { conversationId: c.req.query("conversation") || undefined, roles: ROLES[c.req.query("from") ?? ""] })));

  app.get("/api/transcript/:id", (c) => {
    const r = k.conversations.transcript.get(Number(c.req.param("id")));
    if (!r) throw new HttpError(404, "message not found");
    const data = new TextEncoder().encode(r.text);
    return serveFile(c, { name: `${r.tool ?? r.role}.txt`, size: data.length, version: `r${r.id}`, read: (from, to) => data.slice(from, to + 1) });
  });

  /* ---- skills, settings, credentials ---- */

  app.get("/api/skills", (c) => {
    const ws = c.req.query("workspace");
    return c.json(k.skills.list(ws ? k.code.workspaces.get(ws)?.skills() : []).map(({ name, description, origin, from }): SkillView => ({ name, description, origin, from })));
  });

  app.get("/api/skills/:name", (c) => {
    const ws = c.req.query("workspace");
    const s = k.skills.find(c.req.param("name"), ws ? k.code.workspaces.get(ws)?.skills() : []);
    if (!s) throw new HttpError(404, "skill not found");
    return c.json({ text: k.skills.read(s).slice(0, 60_000), dir: s.dir, files: k.skills.files(s) });
  });

  app.post("/api/skills/preview", async (c) => {
    const p = await body(c, z.object({ source: z.string().trim().min(3).max(1000), skills: z.array(z.string().max(100)).max(60).optional() }));
    return c.json(await connecting(() => k.skills.preview(p.source, p.skills)));
  });

  app.post("/api/skills/install", async (c) => {
    const p = await body(c, z.object({ id: z.string(), names: z.array(z.string()).min(1).max(60), replace: z.boolean().optional() }));
    return c.json({ installed: await connecting(() => k.skills.install(p.id, p.names, p.replace)) });
  });

  app.post("/api/skills/create", async (c) => {
    const p = await body(c, z.object({ name: z.string().trim().max(64), description: z.string().trim().min(10).max(1024), instructions: z.string().min(20).max(60_000) }));
    return c.json({ installed: [await connecting(() => k.skills.create(p.name, p.description, p.instructions))] });
  });

  app.delete("/api/skills/:name", async (c) => {
    await connecting(() => k.skills.remove(c.req.param("name")));
    return c.json({ ok: true });
  });

  const settingsView = (workspace?: string): SettingsView => ({ settings: k.settings.view(workspace), secrets: k.vault.names() });

  app.get("/api/settings", (c) => c.json(settingsView(c.req.query("workspace"))));

  app.patch("/api/settings", async (c) => {
    const p = await body(c, z.object({ changes: z.record(z.string(), z.union([z.string().max(2000), z.number(), z.boolean(), z.null()])), workspace: z.string().optional() }));
    await connecting(() => k.settings.change(p.changes, p.workspace));
    return c.json(settingsView(p.workspace));
  });

  app.delete("/api/secrets/:name", (c) => {
    k.vault.delete(c.req.param("name"));
    return c.json({ ok: true });
  });

  app.get("/api/runs/:id/events", (c) => {
    const run = k.runs.get(c.req.param("id"));
    if (!run) throw new HttpError(404, "run not found (finished runs are kept for five minutes)");
    const after = Number(c.req.header("last-event-id") ?? c.req.query("after") ?? 0) || 0;
    return streamSSE(c, async (stream) => {
      let finish!: () => void;
      const done = new Promise<void>((r) => (finish = r));
      if (run.done && run.lastSeq <= after) finish();
      const queue: WireEvent[] = [];
      let writing = false;
      const flush = async () => {
        if (writing) return;
        writing = true;
        while (queue.length) {
          const e = queue.shift()!;
          await stream.writeSSE({ id: String(e.seq), data: JSON.stringify(e) });
          if (e.type === "RUN_FINISHED" || e.type === "RUN_ERROR") finish();
        }
        writing = false;
      };
      const unsubscribe = run.subscribe(after, (e) => {
        queue.push(e);
        void flush();
      });
      const ping = setInterval(() => void stream.write(": ping\n\n"), 15_000);
      stream.onAbort(() => finish());
      await done;
      clearInterval(ping);
      unsubscribe();
    });
  });

  app.post("/api/runs/:id/cancel", (c) => {
    k.runs.get(c.req.param("id"))?.cancel();
    return c.json({ ok: true });
  });

  app.post("/api/runs/:id/respond", async (c) => {
    const run = k.runs.get(c.req.param("id"));
    if (!run || run.done) throw new HttpError(404, "no running reply is waiting for an answer");
    const { toolCallId, answer } = await body(c, z.object({ toolCallId: z.string(), answer: z.string().min(1).max(20_000) }));
    if (!run.respond(toolCallId, answer)) throw new HttpError(409, "that question was already answered");
    return c.json({ ok: true });
  });

  /** A message for a run that is still working: the model gets it after its current step. */
  app.post("/api/runs/:id/steer", async (c) => {
    const run = k.runs.get(c.req.param("id"));
    if (!run || run.done) throw new HttpError(409, "the reply already finished");
    const { text } = await body(c, z.object({ text: z.string().trim().min(1).max(50_000) }));
    run.steering.push(text);
    return c.json({ ok: true });
  });

  app.post("/api/conversations/:id/compact", async (c) => {
    const { focus } = await body(c, z.object({ focus: z.string().trim().max(1000).optional() }));
    k.compact(c.req.param("id"), focus || undefined);
    return c.json({ ok: true });
  });

  app.delete("/api/conversations/:id/compact", (c) => {
    k.undoCompact(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.get("/api/conversations/:id/context", (c) => c.json(k.context(c.req.param("id"))));

  /* ---- connectors ---- */

  const clientSchema = z.object({ id: z.string().trim().min(3).max(500), secret: z.string().trim().max(1000).optional() });
  const pairs = z.record(z.string().max(200), z.string().max(10_000));

  app.get("/api/connectors", (c) => c.json(k.connectors.view()));

  app.post("/api/connectors/catalog", async (c) => {
    const p = await body(c, z.object({ id: z.string(), token: z.string().max(5000).optional() }));
    return c.json(await connecting(() => k.connectors.add(p.id, p.token)));
  });

  app.post("/api/connectors/google", async (c) => {
    const p = await body(c, z.object({ services: z.array(z.string()).max(20), client: z.object({ id: z.string().trim().min(3).max(500), secret: z.string().trim().min(3).max(500) }).optional() }));
    return c.json(await connecting(() => k.connectors.google(p.services, p.client)));
  });

  app.post("/api/connectors/google/signout", async (c) => {
    await k.connectors.googleSignOut();
    return c.json({ ok: true });
  });

  app.post("/api/connectors/custom", async (c) => {
    const p = await body(c, z.object({ name: z.string().trim().min(1).max(60), url: z.string().max(2000).optional(), command: z.string().max(1000).optional(), args: z.array(z.string().max(4000)).max(50).optional(), env: pairs.optional(), headers: pairs.optional(), client: clientSchema.optional() }));
    return c.json(await connecting(() => k.connectors.addCustom(p)));
  });

  app.post("/api/connectors/import", async (c) => {
    const { text } = await body(c, z.object({ text: z.string().min(2).max(100_000) }));
    return c.json(await connecting(() => k.connectors.importJson(text)));
  });

  app.get("/api/connectors/callback", async (c) => {
    let title = "Connected";
    let text: string;
    try {
      text = `${await k.connectors.finishSignIn(new URL(c.req.url).searchParams)} can be used in Locus now. You can close this tab.`;
    } catch (e) {
      title = "Not connected";
      text = e instanceof Error ? e.message : "The sign-in did not finish.";
      k.log(`sign-in failed: ${text}`);
    }
    const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
    c.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'");
    c.header("referrer-policy", "no-referrer");
    return c.html(`<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{background:#141920;color:#e7e2d8;font:16px/1.5 system-ui;display:grid;place-content:center;min-height:90vh;padding:24px}h1{font-size:24px;margin:0 0 6px}p{margin:0;max-width:52ch;color:#97a0ab}</style><h1>${title}</h1><p>${esc(text)}</p>`);
  });

  app.post("/api/connectors/:id/connect", async (c) => {
    const p = await body(c, z.object({ client: clientSchema.optional() }));
    return c.json(await connecting(() => k.connectors.connect(c.req.param("id"), p.client)));
  });

  app.patch("/api/connectors/:id", async (c) => {
    const id = c.req.param("id");
    const p = await body(c, z.object({ enabled: z.boolean().optional(), policy: z.object({ tool: z.string().nullable(), policy: z.enum(["allow", "ask", "block"]) }).optional() }));
    await connecting(() => {
      if (p.enabled !== undefined) k.connectors.setEnabled(id, p.enabled);
      if (p.policy) k.connectors.setPolicy(id, p.policy.tool, p.policy.policy);
    });
    return c.json({ ok: true });
  });

  app.delete("/api/connectors/:id", (c) => {
    k.connectors.remove(c.req.param("id"));
    return c.json({ ok: true });
  });

  /* ---- code mode ---- */

  const workspace = (id: string) => {
    const w = k.code.workspaces.get(id);
    if (!w) throw new HttpError(404, "project not found");
    return w;
  };
  const conversationWorkspace = (id: string) => {
    const conv = k.conversations.get(id);
    if (!conv?.workspace_id) throw new HttpError(404, "this conversation has no project");
    return workspace(conv.workspace_id);
  };
  const orBadRequest = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  };

  app.get("/api/workspaces", (c) => c.json(k.code.workspaces.list().map((w) => w.view())));

  app.post("/api/workspaces", async (c) => {
    const { path: p } = await body(c, z.object({ path: z.string().min(1).max(1000) }));
    return c.json(orBadRequest(() => k.code.workspaces.open(p.trim().replace(/^"|"$/g, ""))).view());
  });

  app.patch("/api/workspaces/:id", async (c) => {
    const w = workspace(c.req.param("id"));
    const p = await body(
      c,
      z.object({ name: z.string().min(1).max(80).optional(), checkCommand: z.string().max(500).nullable().optional(), checkEnabled: z.boolean().optional(), allow: z.array(z.string().max(2000)).max(200).optional(), trust: z.boolean().optional() }),
    );
    k.code.workspaces.update(w.id, p);
    return c.json(workspace(w.id).view());
  });

  app.delete("/api/workspaces/:id", (c) => {
    k.code.workspaces.remove(workspace(c.req.param("id")).id);
    return c.json({ ok: true });
  });

  /** Folders on this computer, for the project picker. */
  app.get("/api/folders", (c) => {
    const at = path.resolve(c.req.query("path") || os.homedir());
    return c.json(
      orBadRequest(() => {
        const folders = fs
          .readdirSync(at, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("$"))
          .map((e) => ({ name: e.name, path: path.join(at, e.name), project: [".git", "package.json", "pyproject.toml", "Cargo.toml", "go.mod"].some((f) => fs.existsSync(path.join(at, e.name, f))) }))
          .sort((a, b) => a.name.localeCompare(b.name));
        const parent = path.dirname(at);
        const drives = process.platform === "win32" ? [..."CDEFGHIJKLMNOPQRSTUVWXYZ"].map((d) => `${d}:\\`).filter((d) => fs.existsSync(d)) : ["/"];
        return { path: at, parent: parent === at ? null : parent, folders, drives };
      }),
    );
  });

  app.get("/api/workspaces/:id/files", async (c) => {
    const w = workspace(c.req.param("id"));
    const q = c.req.query("q");
    if (q === undefined) {
      const { abs, rel } = orBadRequest(() => w.resolve(c.req.query("path") ?? "."));
      const entries = orBadRequest(() => fs.readdirSync(abs, { withFileTypes: true }))
        .filter((e) => e.name !== ".git")
        .map((e) => ({ name: e.name, path: rel === "." ? e.name : `${rel}/${e.name}`, dir: e.isDirectory() }))
        .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
      return c.json(entries);
    }
    // Fuzzy match for @-mentions: every character in order, best when the file name itself matches.
    const files = await findFiles(w.root, ".", null, c.req.raw.signal);
    const want = q.toLowerCase();
    const scored = files.flatMap((f) => {
      const low = f.toLowerCase();
      const name = low.slice(low.lastIndexOf("/") + 1);
      let i = 0;
      for (const ch of low) if (ch === want[i]) i++;
      if (i < want.length) return [];
      return [{ f, s: (name.startsWith(want) ? 0 : name.includes(want) ? 1 : low.includes(want) ? 2 : 3) * 1000 + f.length }];
    });
    return c.json(scored.sort((a, b) => a.s - b.s).slice(0, 12).map(({ f }) => ({ name: f.slice(f.lastIndexOf("/") + 1), path: f, dir: false })));
  });

  /** Any file of the project as it is, for the side panel's viewers. Large ones are streamed from disk. */
  app.get("/api/workspaces/:id/raw", (c) => {
    const w = workspace(c.req.param("id"));
    const f = orBadRequest(() => {
      const { abs, rel } = w.resolve(c.req.query("path") ?? "");
      return diskFile(abs, rel);
    });
    return serveFile(c, f, c.req.query("download") === "1");
  });

  app.get("/api/conversations/:id/changes", async (c) => {
    const id = c.req.param("id");
    const w = conversationWorkspace(id);
    const messageId = c.req.query("message");
    if (messageId && k.conversations.getMessage(messageId)?.conversationId !== id) throw new HttpError(404, "message not found");
    return c.json(await k.code.checkpoints.changes(w, messageId ? { messageId } : { conversationId: id }));
  });

  app.post("/api/messages/:id/undo", async (c) => c.json(await k.undoTurn(c.req.param("id"))));

  app.get("/api/workspaces/:id/preview", (c) => c.json(k.code.preview.view(workspace(c.req.param("id")))));

  /** The user's own click: a new entry is saved, and the server starts in the background. */
  app.post("/api/workspaces/:id/preview", async (c) => {
    const w = workspace(c.req.param("id"));
    const p = await body(c, z.object({ name: z.string().trim().min(1).max(60).optional(), command: z.string().trim().max(500).optional(), port: z.number().int().min(1).max(65535).optional(), conversationId: z.string().optional() }));
    const config = await connecting(() => {
      if (!p.command) return k.code.preview.pick(w, p.name);
      const made = k.code.preview.parse(p.name ?? "web", p.command, p.port ?? 3000);
      k.code.preview.save(w, made);
      return made;
    });
    await connecting(() => k.code.preview.start(w, config, p.conversationId ?? `preview:${w.id}`));
    return c.json(k.code.preview.view(w));
  });

  app.delete("/api/workspaces/:id/preview", (c) => {
    const w = workspace(c.req.param("id"));
    k.code.preview.stop(w);
    return c.json(k.code.preview.view(w));
  });

  app.get("/api/conversations/:id/jobs", (c) => c.json(k.code.jobs.list(c.req.param("id"))));

  app.post("/api/jobs/:id/stop", (c) => c.json({ ok: k.code.jobs.stop(c.req.param("id")) }));

  app.get("/api/conversations/:id/artifacts", (c) => c.json(k.artifacts.list(c.req.param("id"))));

  app.get("/api/artifacts", (c) => c.json(k.artifacts.all(Math.min(200, Number(c.req.query("limit")) || 200))));

  app.get("/api/artifacts/:id", (c) => {
    const a = k.artifacts.get(c.req.param("id"));
    if (!a) throw new HttpError(404, "artifact not found");
    return c.json({ artifact: a, versions: k.artifacts.versions(a.id) });
  });

  app.get("/api/memory", (c) => c.json({ items: k.memory.list(c.req.query("history") === "1"), profile: k.memory.profile().text, enabled: k.memory.enabled(), history: k.history.status(), download: DOWNLOAD_NOTE }));

  app.put("/api/memory/semantic", async (c) => {
    const { on } = await body(c, z.object({ on: z.boolean() }));
    if (on) void k.startSemantic();
    else k.stopSemantic();
    return c.json(k.history.status());
  });

  app.post("/api/memory", async (c) => {
    const p = await body(c, z.object({ content: z.string().min(4).max(600), kind: z.enum(MEMORY_KINDS as [string, ...string[]]).optional(), projectId: z.string().nullable().optional() }));
    if (p.projectId) project(p.projectId);
    const m = k.memory.add({ projectId: p.projectId, content: p.content, kind: (p.kind ?? "fact") as MemoryKind, importance: 3, pinned: false });
    return c.json({ item: m });
  });

  app.patch("/api/memory/:id", async (c) => {
    const p = await body(c, z.object({ content: z.string().min(4).max(600).optional(), kind: z.enum(MEMORY_KINDS as [string, ...string[]]).optional(), importance: z.number().int().min(1).max(3).optional(), pinned: z.boolean().optional() }));
    k.memory.update(c.req.param("id"), { ...p, kind: p.kind as MemoryKind | undefined });
    return c.json({ item: k.memory.get(c.req.param("id")) });
  });

  app.delete("/api/memory/:id", (c) => {
    k.memory.delete(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.put("/api/memory-settings", async (c) => {
    const { enabled } = await body(c, z.object({ enabled: z.boolean() }));
    k.memory.setEnabled(enabled);
    return c.json({ enabled });
  });

  app.get("/api/ui-state/:id", (c) => c.json(k.uiState.get(c.req.param("id"))));

  app.put("/api/ui-state/:id", async (c) => {
    const state = await body(c, z.record(z.string(), z.unknown()));
    k.uiState.set(c.req.param("id"), state);
    return c.json({ ok: true });
  });

  app.post("/api/activity", (c) => {
    k.scheduler.noteTyping();
    return c.json({ ok: true });
  });

  // The built web app, when present (npm run build). In development Vite serves it and proxies /api here.
  if (fs.existsSync(config.webDist)) {
    const root = config.webDist.replace(/\\/g, "/");
    app.use("/*", serveStatic({ root }));
    app.get("*", serveStatic({ root, path: "index.html" }));
  }
  return app;
}
