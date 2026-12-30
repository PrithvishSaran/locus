import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Icon, type IconName } from "./icons";

export interface MenuItem {
  id: string;
  name: string;
  hint?: string;
}

/** A button that opens a list to pick one value from. Arrow keys move, Enter picks, Escape closes. */
export function Menu({ label, icon, items, value, onPick, title, note, tone, align = "left", iconOnly, below }: { label: ReactNode; icon?: IconName; items: MenuItem[]; value: string; onPick: (id: string) => void; title: string; note?: ReactNode; tone?: "warn"; align?: "left" | "right"; iconOnly?: boolean; below?: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    (root.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? root.current?.querySelector<HTMLElement>('[role="option"]'))?.focus();
    const away = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, [open]);

  const close = () => {
    setOpen(false);
    root.current?.querySelector<HTMLElement>(".pick")?.focus();
  };
  return (
    <div
      className="menu"
      ref={root}
      onKeyDown={(e) => {
        if (!open) return;
        if (e.key === "Escape") {
          e.stopPropagation();
          close();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const all = [...root.current!.querySelectorAll<HTMLElement>('[role="option"]')];
          const i = all.indexOf(document.activeElement as HTMLElement);
          all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
        } else if (e.key === "Tab") setOpen(false);
      }}
    >
      <button type="button" aria-label={iconOnly ? title : undefined} className={`pick${iconOnly ? " icon" : ""}${tone ? ` tone-${tone}` : ""}`} aria-haspopup="listbox" aria-expanded={open} aria-controls={id} title={title} onClick={() => setOpen((o) => !o)}>
        {icon && <Icon name={icon} />}
        {!iconOnly && <span>{label}</span>}
      </button>
      {open && (
        <div className={`menu__list align-${align}${below ? " is-below" : ""}`} id={id} role="listbox" aria-label={title}>
          {items.map((i) => (
            <button
              key={i.id}
              type="button"
              role="option"
              aria-selected={i.id === value}
              onClick={() => {
                close();
                onPick(i.id);
              }}
            >
              <strong>{i.name}</strong>
              {i.hint && <span>{i.hint}</span>}
            </button>
          ))}
          {note && <p className="menu__note">{note}</p>}
        </div>
      )}
    </div>
  );
}
