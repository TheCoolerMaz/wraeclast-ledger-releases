import type { ReactNode } from "react";

/** A tab's views (Spreads, Craft) or its objects (Character's characters): one bar under the header, the same place and look on every
 * tab, so a view switch never reads as a setting. `children` go at its right end (status, a note). */
export function SubNav<T extends string>({
  items,
  value,
  onChange,
  disabled,
  className,
  children,
}: {
  items: [T, ReactNode, string?][];
  value: T;
  onChange: (v: T) => void;
  disabled?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <nav className={"subnav" + (className ? " " + className : "")}>
      {items.map(([v, label, title]) => (
        <button
          key={v}
          type="button"
          className={"subnav-item" + (v === value ? " on" : "")}
          aria-current={v === value ? "page" : undefined}
          title={title}
          disabled={disabled}
          onClick={() => onChange(v)}
        >
          {label}
        </button>
      ))}
      {children != null && children !== false && <div className="subnav-extra">{children}</div>}
    </nav>
  );
}
