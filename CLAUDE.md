# Locus

A local AI workspace (TypeScript kernel, React UI) for the user's own Qwen. `README.md` says what it does, `docs/ARCHITECTURE.md` why.

## When the user asks to set it up

Requirements and server flags are in `SETUP.md`. Do this:

1. `node -v` must say 22.13 or newer. If not, tell the user and offer the installer from nodejs.org.
2. Find out which server runs their Qwen (llama.cpp, LM Studio, Ollama, vLLM, SGLang, Strata) and that it is running. Ask if you cannot
   tell. Do not start, stop or reconfigure it without asking: it may be loaded for something else, and a reload takes minutes.
3. Run `node scripts/setup.mjs`. It installs, finds the server on the usual ports, makes the model call a test tool, and saves the
   address in Locus. Other port: `--url http://127.0.0.1:PORT/v1`. Several models: `--model NAME`. A server that does not report its
   window, such as Ollama: `--context N`, with the number it was really started with. `--check` only tests the server.
4. Every line marked `FIX` says what is wrong and how to solve it. Solve it and run the script again until it ends with "Ready".
   The most common one is tool calls arriving as text: llama.cpp was started without `--jinja`.
5. Start `start-locus.bat` (Windows) or `./start-locus.sh` in a window of its own, check that
   `http://127.0.0.1:7420/api/status` shows `"online":true`, and give the user the address http://127.0.0.1:7420.

If port 7420 is taken, set `LOCUS_PORT` before starting. Never put a real key into a file here: `LOCUS_LLM_KEY` belongs in the environment.

Updating: unpack the new version over this folder. `data/` holds the user's chats and is not part of the package. Then run the setup again.

## When working on the code

- `.claude/skills/verify/SKILL.md` has the checks, the mock model for working without a GPU, and the traps found so far.
- `npm run typecheck`, `npm test`, `npm run build`. `start-locus.bat` rebuilds when the source is newer than the build.
- The mock model always makes the right call. After changing a prompt, a tool description or the tool list, run `npm run bench` on the
  real model, before and after.
- `data/` is private: do not read or delete it unless the user asks.
