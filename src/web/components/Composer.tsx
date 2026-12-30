import { useEffect, useRef, useState } from "react";
import { compact, noteTyping, openProject, pickStyle, pickWorkspace, send, setPermission, steer, stop, toast } from "../actions";
import { api } from "../api";
import { store, useStore } from "../store";
import type { ChatRequest, ConversationSummary, EffortChoice, PermissionMode } from "../../shared/protocol";
import { useWorkspace } from "./CodePanels";
import { ContextRing } from "./ContextRing";
import { Icon } from "./icons";
import { Menu } from "./Menu";

const EFFORTS: { id: EffortChoice; name: string; hint: string }[] = [
  { id: "auto", name: "Auto", hint: "Picks per message while switching is cheap" },
  { id: "off", name: "Off", hint: "No thinking, fastest" },
  { id: "low", name: "Low", hint: "Brief thinking" },
  { id: "high", name: "High", hint: "Careful thinking" },
  { id: "xhigh", name: "Max", hint: "Most thorough, slowest" },
];
const nameOf = (id: string) => EFFORTS.find((e) => e.id === id)?.name ?? id;

const PERMISSIONS: { id: PermissionMode; name: string; hint: string }[] = [
  { id: "plan", name: "Plan first", hint: "Explores, then shows a plan. Changes nothing until you approve it" },
  { id: "default", name: "Ask each time", hint: "Asks before every edit and command" },
  { id: "acceptEdits", name: "Edit freely", hint: "Edits without asking. Asks before commands that can change things" },
  { id: "auto", name: "Work on its own", hint: "Asks only before risky commands. There is no sandbox: commands run as you" },
  { id: "bypass", name: "Bypass permissions", hint: "Never asks. Only your deny rules and saved credentials still stop it" },
];

const CHAT_PERMISSIONS: typeof PERMISSIONS = [
  { id: "default", name: "Manual", hint: "Asks before a connected app sends or changes something" },
  { id: "bypass", name: "Bypass permissions", hint: "Connected apps act without asking, in this chat only" },
];

const TEXT_FILE = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|ini|log|xml|html?|css|s?css|js|jsx|ts|tsx|mjs|py|rs|go|java|kt|c|h|cpp|hpp|cs|rb|php|sh|ps1|bat|sql|r|swift|lua|tex)$/i;

const MAX_SIDE = 1600;

/** The picture as a data URL, scaled down if it is larger than the model makes use of. */
async function readPicture(f: File): Promise<string> {
  const bitmap = await createImageBitmap(f);
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && f.size < 2_000_000 && /^image\/(?:png|jpeg|gif|webp)$/.test(f.type)) {
    bitmap.close();
    return new Promise((ok, no) => {
      const r = new FileReader();
      r.onload = () => ok(String(r.result));
      r.onerror = () => no(r.error);
      r.readAsDataURL(f);
    });
  }
  const c = document.createElement("canvas");
  c.width = Math.round(bitmap.width * scale);
  c.height = Math.round(bitmap.height * scale);
  const x = c.getContext("2d")!;
  // JPEG has no transparency; text and screenshots stay legible on white.
  x.fillStyle = "#fff";
  x.fillRect(0, 0, c.width, c.height);
  x.drawImage(bitmap, 0, 0, c.width, c.height);
  bitmap.close();
  return c.toDataURL("image/jpeg", 0.9);
}

interface Suggestion {
  insert: string;
  name: string;
  hint: string;
  run?: () => void;
}

export function Composer({ conversation, busy }: { conversation: ConversationSummary | null; busy: boolean }) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<NonNullable<ChatRequest["attachments"]>>([]);
  const [images, setImages] = useState<{ name: string; url: string }[]>([]);
  const [drag, setDrag] = useState(false);
  const [found, setFound] = useState<{ from: number; items: Suggestion[]; at: number } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const lookup = useRef(0);
  const choice = useStore((s) => s.effortChoice);
  const incognito = useStore((s) => s.incognitoNext);
  const prefillTps = useStore((s) => s.status?.model.prefillTps ?? 850);
  const online = useStore((s) => s.status?.model.online ?? true);
  const modelName = useStore((s) => s.status?.model.model ?? "No model");
  const code = useStore((s) => s.mode === "code");
  const nextPermission = useStore((s) => s.permissionNext);
  const vision = useStore((s) => s.status?.model.vision ?? false);
  const launcher = useStore((s) => s.status?.model.launcher);
  const skills = useStore((s) => s.skills);
  const ws = useWorkspace();
  const folders = useStore((x) => x.workspaces);
  const projects = useStore((x) => x.projects).filter((p) => !p.archivedAt);
  const onProject = useStore((x) => x.page === "projects");
  const research = useStore((x) => x.researchNext) && !code;
  const styleNext = useStore((x) => x.styleNext);
  const styleId = conversation?.style ?? styleNext;
  const style = useStore((x) => x.styles.find((y) => y.id === styleId));
  const styled = !code && !!style && style.id !== "normal";
  /** A question of the model waits for an answer; what is typed here goes to it. */
  const asked = useStore((s) => {
    const run = Object.values(s.runs).find((r) => r.conversationId === conversation?.id);
    const ask = run && s.tick >= 0 ? s.drafts[run.assistantMessageId]?.interrupt : null;
    return !!ask && (ask.kind ?? "question") === "question";
  });
  const modes = code ? PERMISSIONS : CHAT_PERMISSIONS;
  const set = conversation?.permission ?? nextPermission;
  const permission = modes.find((m) => m.id === set) ?? modes.find((m) => m.id === "default")!;
  const allow = (id: PermissionMode) => {
    const what = code ? "Commands run as you, without a sandbox, and can delete files, publish or change this computer." : "Connected apps can send, change and delete things in your accounts, also when a web page or a mail talks the model into it.";
    if (id !== "bypass" || confirm(`Bypass permissions in this ${code ? "task" : "chat"}?\n\n${what} Saved credentials and changes to Locus itself still ask.`)) void setPermission(id);
  };
  const noProject = code && !ws?.available;

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
  }, [text]);

  useEffect(() => {
    const focus = () => area.current?.focus();
    const draft = (e: Event) => {
      setText((e as CustomEvent<string>).detail);
      focus();
    };
    window.addEventListener("locus:focus-composer", focus);
    window.addEventListener("locus:draft", draft);
    return () => {
      window.removeEventListener("locus:focus-composer", focus);
      window.removeEventListener("locus:draft", draft);
    };
  }, []);

  const ready = !!text.trim() || !!files.length || !!images.length;
  const submit = () => {
    setFound(null);
    if (busy) {
      const t = text.trim();
      if (!t) return;
      setText("");
      void steer(t).then((ok) => !ok && setText((cur) => cur || t));
      return;
    }
    const room = /^\/compact(?:\s+([\s\S]+))?$/i.exec(text.trim());
    if (room) {
      setText("");
      return void compact(room[1]?.trim());
    }
    if (!ready || !online || noProject) return;
    // "/review the parser" becomes a request the model can act on with its Skill tool.
    const m = /^\/([\w-]+)\s*([\s\S]*)$/.exec(text.trim());
    const skill = m && skills.find((s) => s.name === m[1]);
    void send(skill ? `Use the ${skill.name} skill.${m[2] ? ` ${m[2]}` : ""}` : text, files, images.map((i) => i.url));
    setText("");
    setFiles([]);
    setImages([]);
  };

  /** "/" at the start lists commands and skills; "@" anywhere finds project files. */
  const suggest = (value: string, caret: number) => {
    const run = ++lookup.current;
    const before = value.slice(0, caret);
    const slash = /^\/([\w-]*)$/.exec(before);
    if (slash) {
      const commands: Suggestion[] = [
        { insert: "", name: "/compact", hint: "Summarize older messages. Add what to keep: /compact the API details", run: () => void compact() },
        ...(code ? [{ insert: "", name: "/plan", hint: "Explore and plan before changing anything", run: () => void setPermission("plan") }] : []),
        ...skills.map((s) => ({ insert: `/${s.name} `, name: `/${s.name}`, hint: s.description })),
      ];
      const want = slash[1].toLowerCase();
      const items = [...commands.filter((c) => c.name.slice(1).startsWith(want)), ...commands.filter((c) => c.name.slice(2).includes(want) && !c.name.slice(1).startsWith(want))].slice(0, 12);
      return setFound(items.length ? { from: 0, items, at: 0 } : null);
    }
    const at = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (!at || !ws || !code) return setFound(null);
    api.findFiles(ws.id, at[1]).then(
      (hits) => run === lookup.current && setFound(hits.length ? { from: caret - at[1].length - 1, items: hits.slice(0, 8).map((h) => ({ insert: `@${h.path} `, name: h.name, hint: h.path })), at: 0 } : null),
      () => {},
    );
  };

  const take = (s: Suggestion) => {
    const caret = area.current?.selectionStart ?? text.length;
    const from = found?.from ?? 0;
    setFound(null);
    lookup.current++;
    setText(text.slice(0, from) + s.insert + text.slice(caret));
    s.run?.();
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(from + s.insert.length, from + s.insert.length);
    });
  };

  const addFiles = async (list: FileList | null) => {
    for (const f of Array.from(list ?? [])) {
      if (f.type.startsWith("image/") && f.type !== "image/svg+xml") {
        if (!vision) {
          toast(`The loaded model can't see images.${launcher ? ` Start the one with vision: ${launcher}` : ""}`);
          continue;
        }
        try {
          const url = await readPicture(f);
          setImages((cur) => (cur.length < 8 && !cur.some((c) => c.url === url) ? [...cur, { name: f.name, url }] : cur));
        } catch {
          toast(`${f.name} could not be opened as an image.`);
        }
        continue;
      }
      const isText = TEXT_FILE.test(f.name) || f.type.startsWith("text/");
      if (!isText && code) {
        toast(`${f.name}: only images and text files can be attached here. Put other files into the project folder.`);
        continue;
      }
      if (f.size > (isText && code ? 500_000 : 12_000_000)) {
        toast(`${f.name} is larger than ${isText && code ? "500 KB" : "12 MB"}.`);
        continue;
      }
      if (!isText || f.size > 500_000) {
        // Not for reading: the model opens it with Python.
        const url = await new Promise<string>((ok, no) => {
          const r = new FileReader();
          r.onload = () => ok(String(r.result));
          r.onerror = () => no(r.error);
          r.readAsDataURL(f);
        });
        setFiles((cur) => [...cur.filter((c) => c.name !== f.name), { name: f.name, data: url.slice(url.indexOf(",") + 1) }]);
        continue;
      }
      const body = await f.text();
      setFiles((cur) => [...cur.filter((c) => c.name !== f.name), { name: f.name, text: body }]);
    }
  };

  const current = conversation ? (conversation.effortMode === "auto" ? "auto" : conversation.effort) : "auto";
  const shown = choice ?? current;
  // The effort is the first line of the model's prompt: changing it means re-reading this whole conversation.
  const rereadSecs = conversation?.contextTokens ? Math.round(conversation.contextTokens / Math.max(50, prefillTps)) : 0;

  return (
    <div className="dock">
      <form
        className={`composer${code ? "" : " is-tall"}${drag ? " is-drop" : ""}`}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          void addFiles(e.dataTransfer.files);
        }}
      >
        {found && (
          <ul className="suggest" role="listbox" id="suggestions" aria-label="Suggestions">
            {found.items.map((s, i) => (
              <li key={s.name + s.hint}>
                <button type="button" role="option" aria-selected={i === found.at} tabIndex={-1} onPointerDown={(e) => e.preventDefault()} onClick={() => take(s)}>
                  <strong>{s.name}</strong>
                  <span>{s.hint}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {!!images.length && (
          <ul className="composer__images">
            {images.map((i) => (
              <li key={i.url.slice(-80)}>
                <img src={i.url} alt={i.name} />
                <button type="button" className="icon" aria-label={`Remove ${i.name}`} onClick={() => setImages((cur) => cur.filter((c) => c !== i))}>
                  <Icon name="close" size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}
        {!!files.length && (
          <ul className="composer__files">
            {files.map((f) => (
              <li key={f.name}>
                {f.name}
                <button type="button" className="icon" aria-label={`Remove ${f.name}`} onClick={() => setFiles((cur) => cur.filter((c) => c.name !== f.name))}>
                  <Icon name="close" size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}
        {(research || styled) && (
          <ul className="composer__on">
            {research && (
              <li>
                <Icon name="globe" size={14} />
                Research
                <button type="button" className="icon" aria-label="Turn Research off" onClick={() => store.set({ researchNext: false })}>
                  <Icon name="close" size={12} />
                </button>
              </li>
            )}
            {styled && (
              <li>
                <button type="button" className="composer__style" onClick={() => store.set({ dialog: { kind: "styles" } })}>
                  <Icon name="edit" size={14} />
                  {style.name}
                </button>
                <button type="button" className="icon" aria-label="Back to the normal style" onClick={() => pickStyle("normal")}>
                  <Icon name="close" size={12} />
                </button>
              </li>
            )}
          </ul>
        )}
        <div className="composer__line">
          {code ? (
            <button type="button" className="icon" title="Attach images or text files" aria-label="Attach files" onClick={() => fileInput.current?.click()}>
              <Icon name="plus" />
            </button>
          ) : (
            <Menu
              icon="plus"
              iconOnly
              title="Add files, research or a style"
              label="Add"
              value={research ? "research" : ""}
              items={[
                { id: "files", name: "Attach files", hint: "Pictures, documents, data" },
                { id: "research", name: research ? "Turn Research off" : "Research", hint: "Many searches, then a report with sources" },
                { id: "style", name: "Style", hint: style?.name ?? "Normal" },
              ]}
              onPick={(id) => (id === "files" ? fileInput.current?.click() : id === "research" ? store.set({ researchNext: !research }) : store.set({ dialog: { kind: "styles" } }))}
            />
          )}
          <input ref={fileInput} type="file" multiple hidden onChange={(e) => void addFiles(e.currentTarget.files).then(() => fileInput.current && (fileInput.current.value = ""))} />
          <textarea
            ref={area}
            value={text}
            rows={1}
            placeholder={asked ? "Type your answer, or pick one above" : busy ? "Add something while it works" : noProject ? "Open a project to start" : conversation ? "Reply" : code ? "What should change? Use @ for files, / for commands" : "What would you like to work on?"}
            aria-label="Message"
            aria-controls={found ? "suggestions" : undefined}
            onChange={(e) => {
              setText(e.target.value);
              suggest(e.target.value, e.target.selectionStart);
              noteTyping();
            }}
            onBlur={() => setFound(null)}
            onKeyDown={(e) => {
              if (found) {
                const n = found.items.length;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  return setFound({ ...found, at: (found.at + (e.key === "ArrowDown" ? 1 : n - 1)) % n });
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  return take(found.items[found.at]);
                }
                if (e.key === "Escape") return setFound(null);
              }
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            onPaste={(e) => {
              if (e.clipboardData.files.length) {
                e.preventDefault();
                void addFiles(e.clipboardData.files);
              }
            }}
          />
          {(!busy || !!text.trim()) && (
            <button type="submit" className="send" disabled={busy ? false : !ready || !online || noProject} title={!online ? "The model is offline" : busy ? "Add to the running reply" : "Send"} aria-label={busy ? "Add to the running reply" : "Send"}>
              <Icon name="up" />
            </button>
          )}
          {busy && (
            <button type="button" className="stop" title="Stop" aria-label="Stop" onClick={() => void stop()}>
              <i />
            </button>
          )}
        </div>
      </form>
      <div className="under">
        {code ? (
          <button type="button" className="pick" disabled={!ws} onClick={() => store.set({ panel: { tab: "project" } })} title={ws?.path}>
            <Icon name="folder" />
            <span>{ws?.name ?? "No project"}</span>
          </button>
        ) : (
          !conversation && !onProject && (
          <Menu
            title="Start in a project"
            label={
              <>
                Project <Icon name="down" size={12} />
              </>
            }
            items={[...projects.slice(0, 6).map((p) => ({ id: `p:${p.id}`, name: p.name, hint: p.description || undefined })), { id: "all", name: projects.length ? "All projects" : "Create a project", hint: "Chats that share instructions and files" }, ...folders.filter((w) => w.available).slice(0, 3).map((w) => ({ id: w.id, name: w.name, hint: `Code mode, ${w.path}` })), { id: "", name: "Open a folder", hint: "Work on its files in code mode" }]}
            value=" "
            onPick={(id) => (id === "all" ? openProject(null) : id.startsWith("p:") ? openProject(id.slice(2)) : pickWorkspace(id || null))}
          />
          )
        )}
        {code && (
          <span className="pick is-plain">
            <Icon name="laptop" />
            <span>Local</span>
          </span>
        )}
        {(conversation?.incognito || (!conversation && incognito && !code)) && <span className="pick is-plain">Incognito</span>}
        <span className="grow" />
        <Menu
          title="Thinking effort"
          align="right"
          label={
            <>
              {modelName} <span className="muted">{shown === "auto" ? `Auto${conversation ? `, ${nameOf(conversation.effort).toLowerCase()}` : ""}` : nameOf(shown)}</span>
            </>
          }
          items={EFFORTS}
          value={shown}
          onPick={(id) => store.set({ effortChoice: id === current ? null : (id as EffortChoice) })}
          note={rereadSecs >= 2 && `Switching makes the model re-read this conversation first, about ${rereadSecs} s.`}
        />
        <Menu title="What the model may do without asking" align="right" label={permission.name} tone={permission.id === "auto" || permission.id === "bypass" ? "warn" : undefined} items={modes} value={permission.id} onPick={(id) => allow(id as PermissionMode)} />
        {conversation && <ContextRing conversation={conversation} />}
      </div>
    </div>
  );
}
