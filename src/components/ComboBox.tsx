// A text box over a list: typing filters the list (every word must appear, any order), arrow keys
// move through it, Enter or a click picks. Picking calls `onPick` and clears the box, so the next
// one can be typed straight away. Closes on Escape, Tab or a click outside.
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

export type ComboOption = { key: string; text: string; tag?: ReactNode; title?: string };

export function ComboBox({
  options,
  onPick,
  placeholder,
  empty = "Nothing matches",
  className,
  title,
}: {
  options: ComboOption[];
  onPick: (key: string) => void;
  placeholder?: string;
  empty?: string;
  className?: string;
  title?: string;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const shown = useMemo(() => {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? options.filter((o) => words.every((w) => o.text.toLowerCase().includes(w))) : options;
  }, [options, text]);
  useEffect(() => setHi(0), [text]);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
  }, [open]);
  useEffect(() => {
    if (open) list.current?.querySelector<HTMLElement>(`[data-i="${hi}"]`)?.scrollIntoView({ block: "nearest" });
  }, [hi, open]);
  const pick = (o: ComboOption | undefined) => {
    if (!o) return;
    onPick(o.key);
    setText("");
    setOpen(false);
  };
  return (
    <div className={"combo" + (className ? " " + className : "")} ref={box}>
      <input
        role="combobox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && shown[hi] ? `${id}-${hi}` : undefined}
        value={text}
        placeholder={placeholder}
        title={title}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
        }}
        onClick={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!open) return setOpen(true);
            const d = e.key === "ArrowDown" ? 1 : -1;
            setHi((h) => Math.min(Math.max(0, h + d), Math.max(0, shown.length - 1)));
          } else if (e.key === "Enter") {
            if (open) {
              e.preventDefault();
              pick(shown[hi]);
            }
          } else if (e.key === "Escape") {
            if (open) {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
            } else setText("");
          } else if (e.key === "Tab") setOpen(false);
        }}
      />
      <svg className="combo-caret" width="10" height="6" viewBox="0 0 10 6" aria-hidden>
        <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
      </svg>
      {open && (
        <ul className="combo-pop" role="listbox" id={`${id}-list`} ref={list}>
          {shown.length ? (
            shown.map((o, i) => (
              <li
                key={o.key}
                id={`${id}-${i}`}
                data-i={i}
                role="option"
                aria-selected={i === hi}
                className={i === hi ? "on" : undefined}
                title={o.title}
                onMouseMove={() => i !== hi && setHi(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(o)}
              >
                {o.tag != null && <span className="combo-tag">{o.tag}</span>}
                <span>{o.text}</span>
              </li>
            ))
          ) : (
            <li className="combo-empty muted">{empty}</li>
          )}
        </ul>
      )}
    </div>
  );
}
