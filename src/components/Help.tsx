import { useState, type ReactNode } from "react";
import { prefs } from "../lib/prefs";

/** A tab's explanation, folded behind one line ("How this works") so the numbers come first. Open or
 * closed is remembered per `id` (pref `help.<id>`), closed by default. */
export function Help({
  id,
  summary = "How this works",
  className,
  children,
}: {
  id: string;
  summary?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() => prefs.get(`help.${id}`, 0) === 1);
  return (
    <details
      className={"help" + (className ? " " + className : "")}
      open={open}
      onToggle={(e) => {
        const o = (e.currentTarget as HTMLDetailsElement).open;
        setOpen(o);
        prefs.set(`help.${id}`, o ? 1 : 0);
      }}
    >
      <summary>{summary}</summary>
      <div className="help-body">{children}</div>
    </details>
  );
}
