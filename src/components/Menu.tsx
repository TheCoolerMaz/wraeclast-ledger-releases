// A "⋯" button opening a short list of actions (secondary actions that would otherwise sit as a
// row of text links). Closes on a pick, a click outside or Escape.
import { useEffect, useRef, useState, type ReactNode } from "react";

type MenuItem = { label: ReactNode; onClick: () => void; disabled?: boolean; title?: string; danger?: boolean };

export function Menu({
  items,
  label = "More actions",
  disabled,
}: {
  items: MenuItem[];
  label?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  return (
    <span className="menu" ref={ref}>
      <button
        className="menu-btn"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <svg width="14" height="4" viewBox="0 0 14 4" aria-hidden>
          <circle cx="2" cy="2" r="1.5" />
          <circle cx="7" cy="2" r="1.5" />
          <circle cx="12" cy="2" r="1.5" />
        </svg>
      </button>
      {open && (
        <span className="menu-pop" role="menu">
          {items.map((it, i) => (
            <button
              key={i}
              role="menuitem"
              className={"menu-item" + (it.danger ? " danger" : "")}
              disabled={it.disabled}
              title={it.title}
              onClick={() => {
                setOpen(false);
                it.onClick();
              }}
            >
              {it.label}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}
