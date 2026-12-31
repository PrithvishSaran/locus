<a href="https://prithvishsaran.github.io/locus/">
<picture>
<source media="(prefers-color-scheme: dark)" srcset="docs/site/img/banner-dark.png">
<img src="docs/site/img/banner-light.png" alt="Locus: a Claude-style app for the one model on your computer. Designed for a single local agent. No account and no API key.">
</picture>
</a>

<br>

<p align="center">
<a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-257ee2?style=flat-square" alt="License: Apache 2.0"></a>
<img src="https://img.shields.io/badge/Node.js-22.13+-444444?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22.13 or newer">
<img src="https://img.shields.io/badge/TypeScript-strict-444444?style=flat-square&logo=typescript&logoColor=white" alt="Written in TypeScript">
<img src="https://img.shields.io/badge/runs-on_your_computer-444444?style=flat-square" alt="Runs on your computer">
</p>

<p align="center">
<a href="#quick-start"><b>Quick start</b></a> &nbsp;&nbsp; <a href="https://prithvishsaran.github.io/locus/"><b>Website</b></a> &nbsp;&nbsp; <a href="docs/FEATURES.md"><b>All features</b></a> &nbsp;&nbsp; <a href="SETUP.md"><b>Setup guide</b></a> &nbsp;&nbsp; <a href="docs/ARCHITECTURE.md"><b>Architecture</b></a>
</p>

<br>

<p align="center">
<a href="https://youtu.be/6OYCDMB3IHM"><img src="docs/site/img/video-play.jpg" width="820" alt="Watch the video: a Claude Code clone for the local model on your laptop, 1 minute 48 seconds"></a>
</p>

<br>

The big AI apps assume a data centre behind them. A model on your own hardware can usually do **one thing at a time**, has a small context window and takes a
while to read. Locus is built around that:

- **You always go first.** Background work waits until the model is free and steps aside as soon as you type.
- **Little is read twice.** Prompts are laid out so that the model's cache stays valid from turn to turn.
- **You see what fills the window**, and older messages are summarized before it overflows.

## A look around

<table>
<tr>
<td width="42%" valign="middle">

### Answers you can use

Calculators with live formulas, charts, diagrams, simulations and 3D run inside the answer. Python works on the files you attach and hands finished ones back.

</td>
<td width="58%"><img src="docs/site/img/chat-app.png" alt="An answer with a moving model of two moons"></td>
</tr>
</table>

<table>
<tr>
<td width="58%"><img src="docs/site/img/code.png" alt="Code mode: a bug explained, the change, a passing test run, and buttons to review or undo"></td>
<td width="42%" valign="middle">

### An agent for your code

It searches, edits, runs commands and checks itself with your tests. You decide how much it may do. Every reply can be reviewed and undone.<br><br>Reads <code>CLAUDE.md</code>, <code>AGENTS.md</code>, skills, hooks and permission rules.

</td>
</tr>
</table>

<table>
<tr>
<td width="42%" valign="middle">

### Projects with a memory

Chats that share instructions, files and a memory of their own. Large sets of files are searched instead of read whole.

</td>
<td width="58%"><img src="docs/site/img/project.png" alt="A project with chats, instructions, memory and files"></td>
</tr>
</table>

<table>
<tr>
<td width="58%"><img src="docs/site/img/document.png" alt="A document open beside the chat"></td>
<td width="42%" valign="middle">

### Documents to keep

Every version, beside the chat. Download as Word, PowerPoint, Excel or PDF.

</td>
</tr>
</table>

<sub>The chats in the pictures are examples.</sub>

### And also

| | |
|:--|:--|
| 🔎 **Research** | Rounds of searching and reading, then a report with its sources |
| 🖼️ **Web and picture search** | Without a key, or through your own SearXNG server |
| 🧠 **Memory** | Lasting facts and every past exchange, yours to read, change and delete |
| 🧩 **Skills** | Twelve included, more from any GitHub link, and the model can write its own after a hard task |
| 🔌 **Connectors** | MCP servers with sign-in, and *allow*, *ask* or *block* for each tool |
| ✍️ **Styles and instructions** | Concise, formal, explanatory, or your own way of writing |
| 👻 **Incognito chats** | Neither use nor add to what Locus remembers |
| 📦 **Export** | One chat as Markdown, or everything as a zip |

## Quick start

You need **Node.js 22.13 or newer** and a model behind an OpenAI-compatible server. On Windows, code mode also needs Git for Windows.

```sh
git clone https://github.com/PrithvishSaran/locus
cd locus
node scripts/setup.mjs
```

The setup finds your server, asks the model to call a test tool, and tells you what to change if it cannot. Then run `start-locus.bat` on Windows or
`./start-locus.sh` on macOS and Linux, and open **http://127.0.0.1:7420**.

| Your server | What it needs |
|:--|:--|
| **llama.cpp** | `--jinja` and a window of 32k or more |
| **LM Studio** | Server started, with 32k context or more |
| **Ollama** | `OLLAMA_CONTEXT_LENGTH=32768` |
| **vLLM** | Automatic tool choice and a tool call parser |
| **SGLang** | A tool call parser |
| **Strata** | Nothing special |

[SETUP.md](SETUP.md) has the full commands.

## Know before you rely on it

> [!IMPORTANT]
> **Code mode has no operating-system sandbox.** File tools stay inside the project, but a command you allow runs with your own rights.

- **It depends on your model.** Locus was built and tuned on Qwen4-35B-A3B on a laptop with 8 GB of video memory. In the last full run of its own benchmark
  (2026-12-30) 19 of 20 tasks passed, one try each. Smaller models work, but choose the wrong tool more often.
- **One agent, on purpose.** There are no parallel subagents: on a single slot they would only wait for each other.
- **What leaves your computer:** web searches, pages it reads, apps you connect, library downloads. Everything else stays in the `data` folder, and the app
  listens on 127.0.0.1 only.
- **Developed on Windows.** macOS and Linux have start scripts but have been tested less.

## Reference

<details>
<summary><b>Configuration</b></summary>

<br>

Most settings are under Settings in the app. An environment variable wins over them.

| Variable | Default | Meaning |
|---|---|---|
| `LOCUS_LLM_URL` | `http://127.0.0.1:8080/v1` | OpenAI-compatible endpoint |
| `LOCUS_LLM_DIALECT` | `auto` | Told from the server: `qwen4-strata`, `qwen-template` (llama.cpp, vLLM, SGLang: thinking is set through the chat template) or `openai` (LM Studio, Ollama, others) |
| `LOCUS_LLM_MODEL` | first listed | model id to request |
| `LOCUS_LLM_KEY` | none | bearer token, if the server wants one |
| `LOCUS_CONTEXT` | as reported | context window; set it for Ollama, which does not report one (32768 is assumed) |
| `LOCUS_LAUNCHER` | none | path shown when the model is offline |
| `LOCUS_SEARXNG_URL` | none | SearXNG instance for search (JSON format enabled) |
| `LOCUS_PORT` | `7420` | API and UI port (bound to 127.0.0.1 only) |
| `LOCUS_DATA` | `./data` | SQLite database location |

</details>

<details>
<summary><b>Development</b></summary>

<br>

```sh
npm run dev         # server and UI with hot reload, http://127.0.0.1:5173
npm run dev:mock    # a scripted model on port 8095, for working without a GPU
npm test
npm run typecheck
```

To use the mock model, set `LOCUS_LLM_URL=http://127.0.0.1:8095/v1` before `npm run dev`. After changing a prompt or a tool, run `npm run bench` against a real
model: the mock always makes the right call. Issues and pull requests are welcome.

</details>

<details>
<summary><b>Where things are in the code</b></summary>

<br>

```
src/shared   wire protocol (AG-UI event names), event reducer, UI catalog + validator, formula language, partial JSON
src/server/connectors   MCP client: service list, sign-in, encrypted secrets, connections, ToolSearch and UseTool
src/server/skills   skills from GitHub, the project and Claude: finding, checking, installing
src/server/setup    settings, credential vault, the locus.* controls the model can use
src/server/memory   facts, past conversations word for word, the optional text model
src/server/code   code mode: tools, permissions, bash analysis, checkpoints, shell and jobs, projects, hooks, prompt
src/server   kernel, HTTP + SSE, scheduler, model client, agent loop, reflection/compaction, tools, memory, stores, mock model
src/web      React UI: sidebar, header, thread, composer, Environment pane, side panel, plugins, settings, generative UI
test         unit and end-to-end tests against the mock model
```

</details>

## Contributors

- [PrithvishSaran](https://github.com/PrithvishSaran): idea, direction and testing
- [Claude](https://claude.com/claude-code), Anthropic's AI model, in Claude Code: code, tests and documentation

## License

[Apache License 2.0](LICENSE). Bundled skills, the font of the website and code taken from other projects keep their own licenses, which are next to them and
in [`licenses/`](licenses).

Locus is an independent project. It is not made by, connected with or endorsed by Anthropic. Claude is a trademark of Anthropic.
