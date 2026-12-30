# What Locus can do

The details of every feature. For an overview see the [README](../README.md), for the reasons behind the design [ARCHITECTURE.md](ARCHITECTURE.md).

## Code mode

Pick a folder and say what should change. The model searches, reads, edits, runs commands and checks its work.

- **You decide how much it may do.** *Plan first* (explores, then shows a plan to approve), *Ask each time*, *Edit freely*
  (default: edits run, commands that can change things ask) and *Work on its own* (asks only before risky commands).
  "Always allow" saves a rule for the project; you can switch modes while it works.
- **Every reply can be reviewed and undone**, including files changed by commands. Snapshots live in Locus's own data
  folder and never touch the project's git. Files the project ignores, and `.env` files, are not covered.
- **Project check.** Give a command (Project panel, e.g. `npm test`) and Locus runs it whenever the model says it is done
  after an edit, sending failures back up to three times.
- **Preview.** The Preview tab runs the project's dev server and shows the page live, at desktop, tablet or phone size. The
  model looks at the same server in a browser of its own (Edge or Chrome without a window): it sees the page, its console and
  network errors, and can click and type. After changing a page it is reminded once to look before it finishes. Servers are
  described in `.claude/launch.json`, the file Claude Code uses; a new entry asks first in every mode. You and the model do not
  share logins or page state, and the model's browser cannot leave this computer or open Locus.
- **Type errors after each edit** for TypeScript and JavaScript (built in) and Python (if Pyright is installed), including in other files the
  model has read. Only errors the edit caused are reported. Settings can turn it off.
- **Claude Code files work here:** `CLAUDE.md` or `AGENTS.md` (also in subfolders), `.claude/skills/*/SKILL.md`
  (type `/name`), and the same permission-rule and hook format in `.locus/settings.json`:

  ```json
  {
    "permissions": { "allow": ["Bash(npm run test *)"], "ask": [], "deny": ["Bash(git push *)", "Edit(migrations/**)"] },
    "hooks": { "PostToolUse": [{ "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "npx prettier --check ." }] }] }
  }
  ```

  The same file in the data folder (`data/settings.json`) applies to every project. A project's own `allow` rules and
  hooks do nothing until you trust that file in the Project panel, and again after it changes; `deny` and `ask` always
  count. Hook events: `PreToolUse`, `PostToolUse`, `Stop`; exit code 2 sends stderr to the model.
- Type while it works to steer it. `@` finds files, `/compact` summarizes a long task, `/plan` switches to planning.

**There is no operating-system sandbox.** File tools cannot leave the project, but a command you allow runs with your
own rights. Use *Work on its own* only for projects you trust. Needs Git for Windows (bash and git); ripgrep is used
when installed.

- **It goes on by itself** when a background command ends (at most five times in a row without you), and it is told which
  files changed on disk since it read them.

## Plugins

**Plugins** (in the sidebar) holds two things: **skills**, instructions for kinds of tasks, and **connectors**, which give
the model tools.

### Chat, artifacts and permissions

- Answers can be interactive: diagrams, 3D, maps and simulations run inside the answer and can be copied or downloaded as one HTML file.
- When a choice is yours, Locus asks with options. Press a number, pick, type something else, or skip.
- **Any file in the side panel**: PDF, Word, Excel, PowerPoint, pictures, video, audio, tables, code. Click an attachment, a file Python made or a
  project file, or open one from your computer.
- **Search** (Ctrl Shift F) goes through every message, tool call and result word for word, also after they were summarized for the model.
- **Artifacts** collects every document, page, graphic and sheet. Download a document as Word, PowerPoint or PDF, a sheet as Excel.
- **Manual / Bypass permissions** under the message box: bypass lets connected apps act without asking, in that chat only. In code mode it also covers
  edits and commands. There is no sandbox, so use it with care.
- Skills for office work, web pages, SVG, writing and chat itself come with Locus (`skills/`, licences included).

### Skills the model finds and writes

- The model is told about every skill that comes with Locus and loads the fitting one before it starts. Your own are suggested when a message matches.
- After a hard task that went well, it may write down what worked as a skill of its own (*Learn skills from hard tasks* in Settings). It never does so in
  incognito chats or after reading web pages or connected apps, and it cannot replace a skill of yours. Read or remove them under Plugins.

### Projects, styles and research

- **Projects** (in the sidebar, chat mode) keep chats together with their own instructions, files and memory. The model reads the files whole while they
  fit in about 15% of its window; beyond that it searches them. Text, Word, Excel and PowerPoint files are read at once, PDFs a few seconds later
  through Python. Move a chat into a project from its menu. Name and description are for you: the model does not see them.
- A project's chats use its own memory and, unless you turn that off, the general one, never another project's. Deleting a project deletes its chats,
  files and memory; archiving keeps them.
- **Instructions for Locus** (Settings) hold in every conversation. **Styles** (the plus button) set how answers are written: Concise, Formal,
  Explanatory, or your own, which the model can draft from a sample of your writing.
- **Research** (the plus button) makes the model search in several rounds, compare sources and write a report with links.
- **Web search** reads the best pages along with the results and hands the model the passages that fit. It uses DuckDuckGo, which limits frequent searches
  from one computer; Locus then falls back to Mwmbl (an open, non-profit search engine) and Wikipedia, and says so. Your own SearXNG address in the settings avoids that.
- **Pictures:** ask to see something, and pictures from Bing (or Openverse, for free licences) appear in the answer with links to their pages. Small versions
  are stored with the chat, so looking at them again contacts nobody.
- **Export** a chat as Markdown from its menu, or everything as a zip from Settings.

### Python and context

- In chat the model can run **Python** in a sandbox without internet or access to your files. Attach a spreadsheet, PDF, Word file or data; charts and
  files it makes appear in the answer. Libraries download on first use (about 25 MB for numpy, pandas and matplotlib) and are kept.
- The **ring** under the message box shows how full the model's context is. Click it to see what fills it, choose when older messages are summarized,
  or do it now. `/compact keep the API details` does the same. You keep the full conversation, and a summary can be undone.

### Skills

- Paste a link in any chat, "install this https://github.com/…", and the model installs it and uses it. It understands
  repositories, folders, single `SKILL.md` files, `owner/repo`, skills.sh links and `npx skills add …`. Or use
  Plugins, Add, Skill from a link.
- You see the full text, the programs in it and warnings (invisible characters, text in hidden comments, "don't tell the
  user", download-and-run lines) before anything is saved. Installing copies files, pinned to one commit, and runs nothing.
- Your `~/.claude/skills` and Claude plugins are found too (Settings can turn that off), and the project's own
  `.claude/skills`, `.locus/skills` and `.agents/skills`. Type `/name`, or let the model find one.
- Scripts in a skill can only run in code mode, under the usual permissions.

### Setup by the model, and credentials

Ask the model to change Locus's settings, connect a service or set up an MCP server from its GitHub page. Each change shows a
card first. It cannot change what it may do without asking: permission modes, rules, trusted hooks and connector
permissions stay yours.

Keys, tokens and passwords you paste are taken out of the message before it is saved. They go to the encrypted store; the
model, the history and the logs hold only `{{secret:name}}`. Locus puts the value back when an approved command, file or
connector needs it, asks every time, and takes it out of whatever comes back. Recognition is by known formats and by
labels ("password: …"), so an unusual secret without a label can slip through. A credential written into a file is there in plain text, as the
file needs it.

### Connectors

Connectors let the model use your accounts and tools in both modes, over the Model Context Protocol.

- **Browser** comes with Locus: Microsoft's Playwright drives the Edge or Chrome you already have, in a separate profile that
  is thrown away. Pages you or a tool named open without asking; other addresses, clicks and typing ask.
- **Google** (Gmail, Calendar, Drive, Docs, Sheets, Tasks) through Google's own MCP servers. Google requires your own
  free OAuth client, created once: the page links to Google's *personal mode* setup, where you keep **Desktop app** and
  **Use this client for an AI-powered agent** selected and copy the client ID and secret back. One sign-in covers every
  service you tick.
- **One-click sign-in:** Notion, Linear, Todoist, Atlassian, Airtable, Sentry, Stripe, Hugging Face. Context7 needs no
  account. GitHub takes a personal access token.
- **Anything else:** a server address, a program on this computer, or a pasted `mcpServers` configuration from Claude.

Every tool is set to *Allow*, *Ask* or *Block*. Read-only tools of the listed services start as *Allow*, everything else
as *Ask*. If a service changes a tool you had allowed, it asks again. Tokens are encrypted with a key that Windows ties
to your user account.

Mail and documents can contain text written to trick a model. Locus marks app content as data and asks before anything is
sent, but keep *Ask* on for tools that send, share or delete.

## Chat mode

What it does beyond a chat box:

- **Interactive answers.** The model writes compact JSON specs for tables, charts, comparisons, steps and *live
  calculators* (inputs plus formulas, charts plotted from formulas), rendered with the app's own components. Anything
  the catalog can't express becomes a sandboxed HTML app with a validated bridge (`sendPrompt`, `openLink`, persisted
  `state`).
- **Documents** in a side panel, edited by exact-match patches (not rewrites) and versioned.
- **Images.** Attach, paste or drop pictures when the model has vision; code mode can also open image files and see browser
  screenshots.
- **Past conversations, word for word.** Every exchange is kept as it was said, with its date and project, and found again by
  words, or also by meaning if you turn that on under Memory (a one-time download; runs on the CPU). The design follows
  [MemPalace](https://github.com/MemPalace/mempalace).
- **Memory** that learns lasting facts in idle time, recalls them with fused BM25 + entity + recency ranking, keeps
  history when facts change, and is fully editable. Incognito chats neither read nor write it.
- **Built for a slow, single-slot local model.** A scheduler gives your chat priority over background work and pauses
  that work while you type. The prompt layout keeps the model's cache valid between turns. Background jobs run as
  forks of the cached conversation. Thinking effort sticks per chat, because changing it makes the model re-read the
  whole chat. A status line shows what the slot is doing (prefill with cached and new tokens, tok/s) and a ring shows context use.
- **Runs survive the tab.** Replies run on the server; reload or reconnect and the stream resumes where it was.
- Web search and page reading with provenance checks (only URLs you or a tool produced), an SSRF guard, and fetched
  text marked untrusted. Plus a QuickJS sandbox for exact arithmetic, branches on edit and retry, and ask-user
  questions that pause the run.
