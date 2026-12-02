// One way to draw an item everywhere: the game's tooltip shape (rarity-tinted header with name / base,
// sections split by faint rules, mod lines centred in the mod colours), with what the app adds
// beside a line: a tier tag on the left, badges or controls on the right. Used by the Craft emulator,
// Crafts (example item, starting item, what a solve makes), the Solver (starting item, its builder),
// Trade listings and the Character tab. Styles: src/styles/item.css.
//
// Copying: a card given `copy` lights up under the mouse (or keyboard focus) and Ctrl+C there puts
// its item text on the clipboard, as in game. One capture listener for every card; text selected or
// a field focused keeps Ctrl+C for the page.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { copyText, isCopyKey, ownCtrlC } from "../lib/clipboard";

/** The item text Ctrl+C copies: the text, or a function building it on the keypress (null = none). */
type CopySource = string | null | undefined | (() => string | null | undefined);

interface Copyable {
  text: () => string | null | undefined;
  flash: (ok: boolean) => void;
}
let hovered: Copyable | null = null;
const byEl = new WeakMap<Element, Copyable>();
let installed = false;
function install() {
  if (installed) return;
  installed = true;
  document.addEventListener(
    "keydown",
    (e) => {
      if (!isCopyKey(e) || e.defaultPrevented || ownCtrlC()) return;
      let c = hovered;
      const a = document.activeElement;
      if (!c && a?.matches(":focus-visible")) {
        const el = a.closest(".ic-copy");
        c = el ? (byEl.get(el) ?? null) : null;
      }
      const text = c?.text();
      if (!c || !text) return;
      e.preventDefault();
      const target = c;
      copyText(text).then(target.flash, () => target.flash(false));
    },
    true,
  );
}

export type ItemRarity = "normal" | "magic" | "rare" | "unique" | "gem" | "currency";

/** What a line is, for its colour: the game's mod colours, plus `property` (grey, values white),
 *  `placeholder` (what isn't known or isn't there: "any third suffix", "no mods"), `note`. */
export type LineKind =
  | "property"
  | "enchant"
  | "rune"
  | "implicit"
  | "explicit"
  | "fractured"
  | "desecrated"
  | "crafted"
  | "mutated"
  | "skill"
  | "unrevealed"
  | "corrupted"
  | "placeholder"
  | "note";

export function ItemCard({
  rarity,
  name,
  base,
  meta,
  size = "full",
  className,
  footer,
  copy,
  children,
}: {
  rarity: ItemRarity;
  /** The first header line: a unique's or rare's name ("Crafted Item" on the emulator). Without it
   *  the base type is the only header line. */
  name?: ReactNode;
  base: ReactNode;
  /** A small line under the name: item class, item level, quality. */
  meta?: ReactNode;
  /** `compact`: smaller header and padding, for starting items and lists beside other content. */
  size?: "full" | "compact";
  className?: string;
  /** Below the card's last section, outside the item: actions such as "Copy item text". */
  footer?: ReactNode;
  /** The item's text (the game's Ctrl+C form): with it the card highlights on hover and Ctrl+C copies it. */
  copy?: CopySource;
  children?: ReactNode;
}) {
  const el = useRef<HTMLDivElement>(null);
  const src = useRef(copy);
  src.current = copy;
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  const canCopy = copy != null && copy !== "";
  useEffect(() => {
    if (!canCopy || !el.current) return;
    install();
    const me: Copyable = {
      text: () => {
        const c = src.current;
        return typeof c === "function" ? c() : c;
      },
      flash: (ok) => setCopied(ok ? "ok" : "failed"),
    };
    const node = el.current;
    byEl.set(node, me);
    const enter = () => (hovered = me);
    const leave = () => hovered === me && (hovered = null);
    node.addEventListener("mouseenter", enter);
    node.addEventListener("mouseleave", leave);
    if (node.matches(":hover")) hovered = me;
    return () => {
      node.removeEventListener("mouseenter", enter);
      node.removeEventListener("mouseleave", leave);
      byEl.delete(node);
      leave();
    };
  }, [canCopy]);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1400);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div
      ref={el}
      className={
        `ic ic-${size} r-${rarity}` +
        (canCopy ? " ic-copy" : "") +
        (copied === "ok" ? " ic-copied" : "") +
        (className ? " " + className : "")
      }
      tabIndex={canCopy ? 0 : undefined}
    >
      {canCopy && (
        <span className="ic-copyhint" aria-live="polite">
          {copied === "ok" ? "Copied" : copied === "failed" ? "Couldn't copy" : "Ctrl+C"}
        </span>
      )}
      <div className="ic-head">
        {name != null && <div className="ic-name">{name}</div>}
        <div className={name != null ? "ic-base" : "ic-name"}>{base}</div>
        {meta != null && <div className="ic-meta">{meta}</div>}
      </div>
      {children}
      {footer != null && <div className="ic-foot">{footer}</div>}
    </div>
  );
}

/** A block of lines, separated from the one before by the game's faint rule. `tags`: leave a column
 *  for tier tags on the left (when any line in the block has one, so the text stays centred). */
export function CardSection({
  kind,
  tags = false,
  children,
}: {
  kind?: LineKind;
  tags?: boolean;
  children: ReactNode;
}) {
  return <div className={"ic-sec" + (kind ? " k-" + kind : "") + (tags ? " ic-tags" : "")}>{children}</div>;
}

/** One line: `tag` on the left (P1 / S3 / T1+), the text centred, `extra` on the right (badges,
 *  roll odds, a checkbox or a remove button). */
export function CardLine({
  kind,
  tag,
  extra,
  title,
  children,
}: {
  kind?: LineKind;
  tag?: ReactNode;
  extra?: ReactNode;
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className={"ic-line" + (kind ? " k-" + kind : "")} title={title}>
      <span className="ic-tag">{tag}</span>
      <span className="ic-text">{children}</span>
      <span className="ic-extra">{extra}</span>
    </div>
  );
}

/** "Rare" for a rarity name the app keeps as 0 / 1 / 2 (the emulator's). */
export const RARITY_BY_INDEX: ItemRarity[] = ["normal", "magic", "rare"];
