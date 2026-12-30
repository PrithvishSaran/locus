import { useEffect, useState } from "react";
import type { WebPicture } from "../../shared/protocol";
import { store } from "../store";
import { Dialog } from "./Dialogs";
import { Icon } from "./icons";

const site = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};
const src = (p: WebPicture) => `/api/images/${p.id}`;
const shape = (p: WebPicture) => Math.min(2.2, Math.max(0.6, p.width && p.height ? p.width / p.height : 1.4));

/** Pictures from the web, in rows of equal height. They were stored with the chat: looking at them asks no other site. */
export function Gallery({ list, title }: { list: WebPicture[]; title?: string }) {
  return (
    <figure className="gallery">
      <div className="gallery__rows">
        {list.map((p, i) => (
          <button key={p.id} type="button" style={{ flexGrow: shape(p), flexBasis: `${shape(p) * 136}px`, aspectRatio: String(shape(p)) }} title={`${p.title}, ${site(p.page)}`} onClick={() => store.set({ dialog: { kind: "pictures", list, at: i } })}>
            <img src={src(p)} alt={p.title} loading="lazy" />
            <span>{site(p.page)}</span>
          </button>
        ))}
      </div>
      {title && <figcaption className="muted">Pictures from the web for “{title}”</figcaption>}
    </figure>
  );
}

/** One picture, larger, with where it is from. */
export function Lightbox({ list, at }: { list: WebPicture[]; at: number }) {
  const [i, setI] = useState(at);
  const p = list[i];
  const go = (by: number) => setI((n) => (n + by + list.length) % list.length);
  useEffect(() => {
    const key = (e: KeyboardEvent) => (e.key === "ArrowRight" ? go(1) : e.key === "ArrowLeft" ? go(-1) : undefined);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [list.length]);
  return (
    <Dialog title={p.title} note={`${site(p.page)}${p.width ? `, ${p.width} × ${p.height}` : ""}${p.credit ? `, ${p.credit}` : ""}`} size="is-wide">
      <div className="lightbox">
        <img src={src(p)} alt={p.title} />
        {list.length > 1 && (
          <>
            <button type="button" className="lightbox__go is-back" aria-label="Previous picture" onClick={() => go(-1)}>
              <Icon name="left" />
            </button>
            <button type="button" className="lightbox__go" aria-label="Next picture" onClick={() => go(1)}>
              <Icon name="chevron" />
            </button>
          </>
        )}
      </div>
      <footer className="lightbox__foot">
        <span className="muted num">
          {i + 1} of {list.length}
        </span>
        <span className="grow" />
        <a className="ghost" href={p.url} target="_blank" rel="noopener noreferrer">
          Full size
        </a>
        <a className="primary" href={p.page} target="_blank" rel="noopener noreferrer">
          Visit the page
        </a>
      </footer>
    </Dialog>
  );
}
