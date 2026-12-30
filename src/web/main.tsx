import { createRoot } from "react-dom/client";
import "katex/dist/katex.min.css";
import "./styles/app.css";
import "./styles/code.css";
import { App } from "./App";
import { store } from "./store";

document.documentElement.dataset.theme = store.get().theme;
createRoot(document.getElementById("root")!).render(<App />);
