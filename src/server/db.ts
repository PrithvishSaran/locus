import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

export type DB = DatabaseSync;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  title TEXT,
  -- auto: from the first message; model: from reflection; user: renamed (never overwritten)
  title_source TEXT NOT NULL DEFAULT 'auto',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  effort TEXT NOT NULL DEFAULT 'low',
  effort_mode TEXT NOT NULL DEFAULT 'auto',
  incognito INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  -- kernel prompt + profile, frozen at the first turn so later memory changes never rewrite this prefix
  system_snapshot TEXT,
  leaf_id TEXT,
  last_prompt_tokens INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  parent_id TEXT,
  role TEXT NOT NULL,
  parts TEXT NOT NULL,
  -- the exact OpenAI-format messages this node contributes to the prompt
  llm TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  -- compaction checkpoint: a summary of the path up to and including this message
  summary TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_conv ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS messages_parent ON messages(parent_id);

-- Everything said and done, word for word (memory/transcript.ts). Only added to: compaction changes messages.llm, never this.
CREATE TABLE IF NOT EXISTS transcript (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  -- user, assistant, call (a tool call's arguments), result (all of its output), event (what Locus itself reported)
  role TEXT NOT NULL,
  tool TEXT,
  call_id TEXT,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS transcript_conv ON transcript(conversation_id);
CREATE INDEX IF NOT EXISTS transcript_message ON transcript(message_id);
CREATE VIRTUAL TABLE IF NOT EXISTS transcript_fts USING fts5(text, content = 'transcript', content_rowid = 'id', tokenize = "porter unicode61");
CREATE TRIGGER IF NOT EXISTS transcript_new AFTER INSERT ON transcript BEGIN
  INSERT INTO transcript_fts (rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS transcript_gone AFTER DELETE ON transcript BEGIN
  INSERT INTO transcript_fts (transcript_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  language TEXT,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS artifact_versions (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  note TEXT,
  message_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, version)
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  kind TEXT NOT NULL,
  entities TEXT NOT NULL DEFAULT '[]',
  importance INTEGER NOT NULL DEFAULT 2,
  created_at INTEGER NOT NULL,
  valid_from INTEGER NOT NULL,
  invalid_at INTEGER,
  superseded_by TEXT,
  source_conversation TEXT,
  source_message TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed INTEGER,
  pinned INTEGER NOT NULL DEFAULT 0
);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  content, entities, memory_id UNINDEXED, tokenize = "porter unicode61"
);

CREATE TABLE IF NOT EXISTS blobs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT,
  label TEXT,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS images (
  id TEXT PRIMARY KEY,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS files_conv ON files(conversation_id, name);

-- Past conversations word for word: one row per question and answer, cut into overlapping windows for search.
CREATE TABLE IF NOT EXISTS exchanges (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  workspace_id TEXT,
  asked TEXT NOT NULL,
  answered TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS exchanges_conv ON exchanges(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS exchange_chunks (
  id INTEGER PRIMARY KEY,
  exchange_id TEXT NOT NULL REFERENCES exchanges(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  -- which embedder made the vector; NULL until the meaning search has read this window
  embedder TEXT,
  vector BLOB
);
CREATE INDEX IF NOT EXISTS exchange_chunks_ex ON exchange_chunks(exchange_id);
CREATE VIRTUAL TABLE IF NOT EXISTS exchange_fts USING fts5(text, content = '', contentless_delete = 1, tokenize = "porter unicode61");
CREATE TRIGGER IF NOT EXISTS exchange_chunks_gone AFTER DELETE ON exchange_chunks BEGIN
  DELETE FROM exchange_fts WHERE rowid = old.id;
END;

CREATE TABLE IF NOT EXISTS ui_state (
  surface_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  check_command TEXT,
  check_enabled INTEGER NOT NULL DEFAULT 0,
  -- "Always allow" rules the user granted (JSON array); kept here, where the agent's file tools cannot write
  allow TEXT NOT NULL DEFAULT '[]',
  -- hash of the project's .locus/settings.json the user agreed to; another hash means hooks stay off
  trusted_hash TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
-- git tree ids (in data/checkpoints/<workspace>) around each turn that changed files
CREATE TABLE IF NOT EXISTS checkpoints (
  message_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  before_tree TEXT NOT NULL,
  after_tree TEXT,
  undone_at INTEGER,
  created_at INTEGER NOT NULL
);

-- Projects of chat mode: instructions, files, memory and chats that belong together (store/projects.ts)
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  -- whether its chats also use what is remembered outside of projects
  account_memory INTEGER NOT NULL DEFAULT 1,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_files (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  data BLOB NOT NULL,
  -- null: no text could be taken out of it
  text TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS project_files_project ON project_files(project_id);
CREATE TABLE IF NOT EXISTS project_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id TEXT NOT NULL REFERENCES project_files(id) ON DELETE CASCADE,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_chunks_file ON project_chunks(file_id);
CREATE VIRTUAL TABLE IF NOT EXISTS project_fts USING fts5(text, content = '', contentless_delete = 1, tokenize = "porter unicode61");
CREATE TRIGGER IF NOT EXISTS project_chunks_gone AFTER DELETE ON project_chunks BEGIN
  DELETE FROM project_fts WHERE rowid = old.id;
END;

-- Ways of writing the user made
CREATE TABLE IF NOT EXISTS styles (id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT NOT NULL, created_at INTEGER NOT NULL);

-- MCP servers the user connected
CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  catalog_id TEXT,
  kind TEXT NOT NULL,
  url TEXT,
  command TEXT,
  args TEXT NOT NULL DEFAULT '[]',
  auth TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  -- last tool list seen, so tools can be searched without connecting
  tools TEXT NOT NULL DEFAULT '[]',
  -- per tool: the user's choice and the hash of the definition it was made for
  policies TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS secrets (id TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function openDb(dataDir: string): DB {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, "locus.db"));
  db.exec(SCHEMA);
  // Columns added after the first release.
  const have = new Set((db.prepare("PRAGMA table_info(conversations)").all() as { name: string }[]).map((c) => c.name));
  if (!have.has("mode")) db.exec("ALTER TABLE conversations ADD COLUMN mode TEXT NOT NULL DEFAULT 'chat'");
  if (!have.has("workspace_id")) db.exec("ALTER TABLE conversations ADD COLUMN workspace_id TEXT");
  if (!have.has("permission")) db.exec("ALTER TABLE conversations ADD COLUMN permission TEXT NOT NULL DEFAULT 'acceptEdits'");
  if (!have.has("project_id")) db.exec("ALTER TABLE conversations ADD COLUMN project_id TEXT");
  if (!have.has("style")) db.exec("ALTER TABLE conversations ADD COLUMN style TEXT");
  if (!(db.prepare("PRAGMA table_info(memories)").all() as { name: string }[]).some((c) => c.name === "project_id")) db.exec("ALTER TABLE memories ADD COLUMN project_id TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS conversations_project ON conversations(project_id)");
  // The first version's index of visible text only; the transcript holds that and more.
  db.exec("DROP TABLE IF EXISTS messages_fts");
  return db;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function json<T>(s: unknown, fallback: T): T {
  if (typeof s !== "string") return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
