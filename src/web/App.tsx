import { useEffect } from "react";
import { isHome, store, useStore } from "./store";
import { EnvPane } from "./components/EnvPane";
import { Header } from "./components/Header";
import { newChat, openConversation, openProject, refreshList, refreshProjects, refreshSkills, refreshStyles, refreshWorkspaces, startStatusLoop } from "./actions";
import { Sidebar } from "./components/Sidebar";
import { Thread } from "./components/Thread";
import { ArtifactsPage } from "./components/Artifacts";
import { Plugins } from "./components/Plugins";
import { SettingsPage } from "./components/Settings";
import { SidePanel } from "./components/SidePanel";
import { openSearch } from "./components/Search";
import { Dialogs } from "./components/Dialogs";
import { ProjectsPage } from "./components/Projects";

/** What the address names: a chat, the projects, or one of them. */
function fromAddress() {
  const [, kind, id] = /^#\/(c|p|projects)(?:\/([\w-]+))?$/.exec(location.hash) ?? [];
  return { chat: kind === "c" ? (id ?? null) : null, project: kind === "p" ? (id ?? null) : null, projects: kind === "p" || kind === "projects" };
}

export function App() {
  const currentId = useStore((s) => s.currentId);
  const panel = useStore((s) => s.panel);
  const page = useStore((s) => s.page);
  const toast = useStore((s) => s.toast);
  const railHidden = useStore((s) => s.railHidden);
  const overlay = useStore((s) => s.railOverlay);
  const envOpen = useStore((s) => s.envOpen);
  const home = useStore(isHome);
  const projectId = useStore((s) => s.projectId);
  const dialog = useStore((s) => s.dialog);

  useEffect(() => {
    void refreshList();
    void refreshWorkspaces();
    void refreshSkills();
    void refreshProjects();
    void refreshStyles();
    startStatusLoop();
    const at = fromAddress();
    if (at.chat) void openConversation(at.chat);
    else if (at.projects) openProject(at.project);
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        window.dispatchEvent(new Event("locus:focus-search"));
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        openSearch();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        newChat();
        window.dispatchEvent(new Event("locus:focus-composer"));
      }
    };
    const onBack = () => {
      const { chat: id, project, projects } = fromAddress();
      if (projects) return openProject(project);
      if (id === store.get().currentId && store.get().page !== "projects") return;
      if (id) void openConversation(id);
      else newChat();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("popstate", onBack);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("popstate", onBack);
    };
  }, []);

  useEffect(() => {
    const want = currentId ? `#/c/${currentId}` : page === "projects" ? (projectId ? `#/p/${projectId}` : "#/projects") : "";
    if (location.hash !== want) history.pushState(null, "", want || location.pathname);
  }, [currentId, page === "projects", projectId]);

  return (
    <div className={`shell${railHidden ? " no-rail" : ""}`}>
      <div className="contents" inert={!!dialog}>
      <Sidebar />
      {overlay && <div className="scrim" onClick={() => store.set({ railOverlay: false })} />}
      <main className="main">
        <Header />
        <div className="main__body">
          {page === "plugins" ? <Plugins /> : page === "settings" ? <SettingsPage /> : page === "artifacts" ? <ArtifactsPage /> : page === "projects" ? <ProjectsPage /> : <Thread />}
          {!page && (panel ? <SidePanel /> : envOpen && !home && <EnvPane />)}
        </div>
      </main>
      </div>
      {dialog && <Dialogs dialog={dialog} />}
      {toast && (
        <div className="toast" role="alert">
          {toast}
        </div>
      )}
    </div>
  );
}
