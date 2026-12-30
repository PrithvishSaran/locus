import { useEffect, useState } from "react";
import type { SettingsView, SettingValue, SettingView } from "../../shared/protocol";
import { notificationsOn, refreshStatus, refreshWorkspaces, toast } from "../actions";
import { api } from "../api";
import { useStore } from "../store";
import { Icon } from "./icons";

export function SettingsPage() {
  const ws = useStore((s) => (s.mode === "code" ? s.workspaceId : null));
  const [view, setView] = useState<SettingsView | null>(null);
  const [notify, setNotify] = useState(notificationsOn());
  const fail = (e: unknown) => toast((e as Error).message);
  useEffect(() => void api.settings(ws).then(setView, fail), [ws]);
  const change = (key: string, value: SettingValue) =>
    api.changeSettings({ [key]: value }, ws).then((v) => {
      setView(v);
      void refreshStatus();
      if (key.startsWith("project.")) void refreshWorkspaces();
    }, fail);
  const setNotifications = async (on: boolean) => {
    if (on && (!("Notification" in window) || (await Notification.requestPermission()) !== "granted")) return toast("The browser does not allow notifications for Locus. Allow them in its site settings first.");
    localStorage.setItem("locus.notify", on ? "1" : "0");
    setNotify(on);
  };
  const groups: [string, string][] = [
    ["model.", "Model"],
    ["project.", "This project"],
    ["", "Behaviour"],
  ];
  const groupOf = (k: string) => groups.find(([p]) => k.startsWith(p))![1];
  return (
    <div className="page">
      <div className="page__scroll">
        <div className="page__col plugins">
          <div className="plugins__title">
            <h1>Settings</h1>
          </div>
          <Instructions />
          <p className="muted page__lead is-next">You can also ask the model to change the settings below. It shows you the change first.</p>
          {groups.map(([, name]) => {
            const list = view?.settings.filter((s) => groupOf(s.key) === name) ?? [];
            return (
              !!list.length && (
                <section key={name}>
                  <h2>{name}</h2>
                  <ul className="conns">
                    {list.map((s) => (
                      <Setting key={s.key + String(s.value)} s={s} onChange={(v) => void change(s.key, v)} />
                    ))}
                    {name === "Behaviour" && (
                      <li className="conns__row">
                        <div>
                          <strong>Desktop notifications</strong>
                          <p className="muted">When the model needs you or has finished, while you look at something else</p>
                        </div>
                        <button type="button" className="toggle" role="switch" aria-checked={notify} aria-label="Desktop notifications" onClick={() => void setNotifications(!notify)}>
                          <i />
                        </button>
                      </li>
                    )}
                  </ul>
                </section>
              )
            );
          })}
          <section>
            <h2>Saved credentials</h2>
            <p className="muted">Keys, tokens and passwords you paste into a message are taken out of it and kept here, encrypted for your Windows account. The model works with their names and has to ask you each time it uses one.</p>
            <ul className="conns">
              {view?.secrets.map((n) => (
                <li key={n} className="conns__row">
                  <span className="secret">
                    <Icon name="lock" size={12} />
                    {n}
                  </span>
                  <button type="button" className="ghost" onClick={() => confirm(`Delete ${n}? Connectors that already use it keep working.`) && void api.removeSecret(n).then(() => api.settings(ws).then(setView), fail)}>
                    Delete
                  </button>
                </li>
              ))}
            </ul>
            {view && !view.secrets.length && <p className="muted">None saved.</p>}
          </section>
          <section>
            <h2>Your data</h2>
            <ul className="conns">
              <li className="conns__row">
                <div>
                  <strong>Export everything</strong>
                  <p className="muted">Chats, artifacts, projects, memory and styles as a zip. Without saved credentials and incognito chats</p>
                </div>
                <a className="ghost" href="/api/export" download>
                  Export
                </a>
              </li>
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}

/** What the user wants observed in every conversation. */
function Instructions() {
  const [saved, setSaved] = useState<string | null>(null);
  const [text, setText] = useState("");
  useEffect(() => void api.instructions().then((r) => (setSaved(r.text), setText(r.text)), (e) => toast((e as Error).message)), []);
  return (
    <section>
      <h2>Instructions for Locus</h2>
      <p className="muted">Followed in every conversation, also in open ones from the next message on. Projects can add their own.</p>
      <textarea className="field-box" rows={5} maxLength={8000} value={text} disabled={saved === null} onChange={(e) => setText(e.target.value)} aria-label="Instructions for Locus" placeholder="For example: I am an engineer, skip the basics. Use metric units. Answer in British English." />
      {saved !== null && text.trim() !== saved && (
        <div className="row">
          <button type="button" className="ghost" onClick={() => setText(saved)}>
            Discard
          </button>
          <button type="button" className="primary" onClick={() => void api.setInstructions(text).then((r) => (setSaved(r.text), setText(r.text), toast("Saved")), (e) => toast((e as Error).message))}>
            Save
          </button>
        </div>
      )}
    </section>
  );
}

function Setting({ s, onChange }: { s: SettingView; onChange: (v: SettingValue) => void }) {
  const [text, setText] = useState(s.value === null ? "" : String(s.value));
  const save = () => {
    const v = s.type === "number" ? Number(text) : text.trim();
    if (String(v) !== String(s.value ?? "")) onChange(v);
  };
  return (
    <li className="conns__row setting">
      <div>
        <strong>{s.label}</strong>
        <p className="muted">{s.fixedBy ? `Set by the environment variable ${s.fixedBy}` : s.hint}</p>
      </div>
      {s.type === "boolean" ? (
        <button type="button" className="toggle" role="switch" aria-checked={!!s.value} aria-label={s.label} disabled={!!s.fixedBy} onClick={() => onChange(!s.value)}>
          <i />
        </button>
      ) : (
        <input value={text} type={s.type === "number" ? "number" : "text"} disabled={!!s.fixedBy} aria-label={s.label} spellCheck={false} onChange={(e) => setText(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
      )}
    </li>
  );
}
