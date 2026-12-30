import { useEffect, useState, type ReactNode } from "react";
import type { ArtifactCard } from "../../shared/protocol";
import { send } from "../actions";
import { api } from "../api";
import { store } from "../store";
import { Cards } from "./Artifacts";

/** The first three come from OpenIntelligentUI's examples. */
const STARTERS = [
  {
    text: "Explain pitch, roll and yaw in 3D",
    note: "A model you can turn",
    prompt:
      "Create an interactive 3D airplane that explains pitch, roll and yaw. Make it recognizable, with fuselage, wings, tail and cockpit, seen from a three-quarter view. Give each axis a labelled slider with its angle and a button that demonstrates the motion, and add a Reset button. Show the three axes through the plane in different colours, let me drag to orbit, and explain each axis in one sentence.",
  },
  {
    text: "Find my kind of weekend",
    note: "Options you can weigh",
    prompt: "Help me compare a coastal, a city and a mountain weekend for two. Build an interactive comparison with adjustable budget and travel time. Use clearly labelled illustrative estimates, and show how the recommendation changes.",
  },
  {
    text: "Split a bill fairly",
    note: "A tool with live numbers",
    prompt: "Build a bill splitter with an editable subtotal, tip percentage and number of people. Show the total and each person's share.",
  },
  { text: "Search for this week's news about Qwen and summarize it", note: "Web search with sources" },
];

/** A point on its orbit: Locus's own mark. */
export function Mark({ size = 30 }: { size?: number }) {
  return (
    <svg className="orbit" width={size} height={size} viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
      <ellipse cx="16" cy="16" rx="13" ry="6" transform="rotate(-35 16 16)" strokeDasharray="48 14" />
      <circle cx="16" cy="16" r="3" fill="currentColor" stroke="none" />
      <circle cx="26.6" cy="8.600" r="2.600" fill="currentColor" stroke="none" />
    </svg>
  );
}

function hello(hour = new Date().getHours()) {
  return hour < 5 ? "Still up?" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
}

/** Chat mode before the first message: the message box in the middle, and what was made last below it. */
export function Home({ children }: { children: ReactNode }) {
  const [recent, setRecent] = useState<ArtifactCard[] | null>(null);
  useEffect(() => {
    api.allArtifacts(3).then(setRecent, () => setRecent([]));
  }, []);
  return (
    <div className="home">
      <div className="home__col">
        <h1 className="home__hello">
          <Mark />
          {hello()}
        </h1>
        {children}
        {recent && !recent.length && (
          <ul className="starters">
            {STARTERS.map((s) => (
              <li key={s.text}>
                <button type="button" onClick={() => void send(s.prompt ?? s.text)}>
                  <span>{s.text}</span>
                  <span className="muted">{s.note}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {!!recent?.length && (
          <section className="home__recent">
            <header>
              <h2>Recent artifacts</h2>
              <button type="button" onClick={() => store.set({ page: "artifacts" })}>
                View all
              </button>
            </header>
            <Cards list={recent} />
          </section>
        )}
      </div>
    </div>
  );
}
