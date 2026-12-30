import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { config } from "../config";
import type { CatalogEntry } from "../../shared/protocol";

const g = (path: string) => `https://www.googleapis.com/auth/${path}`;

export interface CatalogItem extends CatalogEntry {
  /** Empty for programs that come with Locus. */
  url: string;
  /** The program and its arguments, for a server that comes with Locus. */
  program?: (dataDir: string) => { command: string; args: string[] };
  /**
   * Google: exactly what each service needs. Never left to discovery: Gmail's metadata also lists full mailbox access.
   */
  scopes?: string[];
}

/** Playwright's own MCP server, driving the Edge or Chrome that is already installed, in a profile of its own that is thrown away. */
function browser(dataDir: string) {
  const cli = path.join(path.dirname(createRequire(import.meta.url).resolve("@playwright/mcp/package.json")), "cli.js");
  const edge = ["ProgramFiles(x86)", "ProgramFiles"].some((v) => fs.existsSync(path.join(process.env[v] ?? "", "Microsoft", "Edge", "Application", "msedge.exe")));
  return { command: process.execPath, args: [cli, "--browser", edge ? "msedge" : "chrome", "--isolated", "--codegen", "none", "--blocked-origins", ["127.0.0.1", "localhost"].map((h) => `http://${h}:${config.port}`).join(";"), "--output-dir", path.join(dataDir, "browser")] };
}

/**
 * Services with an official remote MCP server. Each address and its sign-in method was checked against the live server
 * on 2026-12-26. "oauth" services register Locus by themselves; "token" ones need a token from the user.
 */
export const CATALOG: CatalogItem[] = [
  { id: "browser", name: "Browser", by: "Microsoft Playwright", included: true, description: "Open web pages, click, fill in forms and take screenshots", auth: "none", url: "", program: browser },
  { id: "gmail", name: "Gmail", by: "Google", description: "Search and read mail, write drafts, organize", auth: "google", url: "https://gmailmcp.googleapis.com/mcp/v1", scopes: [g("gmail.readonly"), g("gmail.compose"), g("gmail.modify")] },
  { id: "google-calendar", name: "Google Calendar", by: "Google", description: "See and manage events, find free time", auth: "google", url: "https://calendarmcp.googleapis.com/mcp/v1", scopes: [g("calendar.calendarlist.readonly"), g("calendar.events.freebusy"), g("calendar.events.readonly"), g("calendar.events")] },
  { id: "google-drive", name: "Google Drive", by: "Google", description: "Find and read files, create new ones", auth: "google", url: "https://drivemcp.googleapis.com/mcp/v1", scopes: [g("drive.readonly"), g("drive.file")] },
  { id: "google-docs", name: "Google Docs", by: "Google", description: "Read and edit documents", auth: "google", url: "https://docsmcp.googleapis.com/mcp/v1", scopes: [g("drive.readonly"), g("drive.file"), g("documents.readonly"), g("documents")] },
  { id: "google-sheets", name: "Google Sheets", by: "Google", description: "Read and edit spreadsheets", auth: "google", url: "https://sheetsmcp.googleapis.com/mcp/v1", scopes: [g("drive.readonly"), g("drive.file"), g("spreadsheets.readonly"), g("spreadsheets")] },
  { id: "google-tasks", name: "Google Tasks", by: "Google", description: "See and manage to-dos", auth: "google", url: "https://tasksmcp.googleapis.com/mcp/v1", scopes: [g("tasks.readonly"), g("tasks")] },
  { id: "github", name: "GitHub", by: "GitHub", description: "Repositories, issues, pull requests", auth: "token", url: "https://api.githubcopilot.com/mcp/", tokenHelp: "Create a fine-grained token with only the repositories and rights you want to share.", tokenUrl: "https://github.com/settings/personal-access-tokens/new" },
  { id: "notion", name: "Notion", by: "Notion", description: "Search, read and write pages", auth: "oauth", url: "https://mcp.notion.com/mcp" },
  { id: "linear", name: "Linear", by: "Linear", description: "Issues, projects and cycles", auth: "oauth", url: "https://mcp.linear.app/mcp" },
  { id: "todoist", name: "Todoist", by: "Doist", description: "Tasks and projects", auth: "oauth", url: "https://ai.todoist.net/mcp" },
  { id: "atlassian", name: "Atlassian", by: "Atlassian", description: "Jira and Confluence", auth: "oauth", url: "https://mcp.atlassian.com/v2/mcp" },
  { id: "airtable", name: "Airtable", by: "Airtable", description: "Bases and records", auth: "oauth", url: "https://mcp.airtable.com/mcp" },
  { id: "sentry", name: "Sentry", by: "Sentry", description: "Errors and performance issues", auth: "oauth", url: "https://mcp.sentry.dev/mcp" },
  { id: "stripe", name: "Stripe", by: "Stripe", description: "Payments, customers, invoices", auth: "oauth", url: "https://mcp.stripe.com" },
  { id: "hugging-face", name: "Hugging Face", by: "Hugging Face", description: "Models, datasets, papers, Spaces", auth: "oauth", url: "https://huggingface.co/mcp?login" },
  { id: "context7", name: "Context7", by: "Upstash", description: "Current documentation for code libraries", auth: "none", url: "https://mcp.context7.com/mcp" },
];

