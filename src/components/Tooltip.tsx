import { useEffect, useRef, useState } from "react";

/** The app's tooltips: every element's `title` is drawn as a styled
 *  popover instead of the browser's box. Nothing at the call sites changes: while an element is hovered or
 *  focused its `title` moves to `data-tip` (so the browser's own tooltip doesn't show as well) and is put back
 *  when the pointer or focus leaves, so the DOM is as React wrote it the rest of the time.
 *
 *  Text format: lines are rows; a blank line starts the muted detail under a faint rule ("lead\n\ndetail").
 *  Disabled controls get no pointer events in some engines: their native tooltip still shows there. */

const SHOW_MS = 350; // first tooltip
const WARM_MS = 600; // moving to another tipped element within this shows at once
const GAP = 8;

type Shown = { text: string; x: number; y: number; below: boolean; anchorW: number };

function tipped(t: EventTarget | null): HTMLElement | null {
  if (!(t instanceof Element)) return null;
  const el = t.closest("[title], [data-tip]");
  if (!(el instanceof HTMLElement) && !(el instanceof SVGElement)) return null;
  // <option> tooltips are drawn by the select's own popup
  if (el.tagName === "OPTION") return null;
  return el as HTMLElement;
}

/** Take the element's title (a fresh one wins over a stashed one) into data-tip. */
function take(el: HTMLElement): string {
  const t = el.getAttribute("title");
  if (t !== null) {
    el.setAttribute("data-tip", t);
    el.removeAttribute("title");
    return t;
  }
  return el.getAttribute("data-tip") ?? "";
}

function giveBack(el: HTMLElement) {
  const t = el.getAttribute("data-tip");
  if (t !== null && el.getAttribute("title") === null) el.setAttribute("title", t);
  el.removeAttribute("data-tip");
}

export function TooltipLayer() {
  const [shown, setShown] = useState<Shown | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    let cur: HTMLElement | null = null;
    let timer: number | undefined;
    let lastHide = 0;
    let pointer = { x: 0, y: 0 };
    let watch: MutationObserver | null = null;
    let alive: number | undefined;

    const place = (el: HTMLElement, text: string, byPointer: boolean) => {
      const r = el.getBoundingClientRect();
      // a large element (a card, a row) anchors at the pointer, a control at itself
      const big = r.width > 320 || r.height > 64;
      const ax = byPointer && big ? pointer.x : r.left + r.width / 2;
      const top = byPointer && big ? pointer.y - 10 : r.top;
      const bottom = byPointer && big ? pointer.y + 18 : r.bottom;
      const below = bottom + 160 < innerHeight || top < innerHeight / 2;
      setShown({ text, x: ax, y: below ? bottom + GAP : top - GAP, below, anchorW: r.width });
    };
    const hide = () => {
      window.clearTimeout(timer);
      window.clearInterval(alive);
      watch?.disconnect();
      watch = null;
      if (cur) giveBack(cur);
      if (cur) lastHide = performance.now();
      cur = null;
      setShown(null);
      setPos(null);
    };
    const show = (el: HTMLElement, byPointer: boolean) => {
      if (cur === el) return;
      hide();
      const text = take(el);
      if (!text.trim()) {
        giveBack(el);
        return;
      }
      cur = el;
      // React may set a new title while it's hovered: take that one and redraw
      watch = new MutationObserver(() => {
        if (cur === el && el.getAttribute("title") !== null) place(el, take(el), byPointer);
      });
      watch.observe(el, { attributes: true, attributeFilter: ["title"] });
      const go = () => {
        if (cur !== el) return;
        place(el, el.getAttribute("data-tip") ?? text, byPointer);
        // the element can be removed under the pointer (a re-render): no pointerout then
        alive = window.setInterval(() => {
          if (!el.isConnected) hide();
        }, 400);
      };
      if (performance.now() - lastHide < WARM_MS) go();
      else timer = window.setTimeout(go, SHOW_MS);
    };

    const over = (e: PointerEvent) => {
      pointer = { x: e.clientX, y: e.clientY };
      const el = tipped(e.target);
      if (el && el !== cur) show(el, true);
      else if (!el && cur) hide();
    };
    const move = (e: PointerEvent) => {
      pointer = { x: e.clientX, y: e.clientY };
    };
    const out = (e: PointerEvent) => {
      if (!cur) return;
      const to = e.relatedTarget instanceof Node ? e.relatedTarget : null;
      if (to && cur.contains(to)) return;
      hide();
    };
    const focusIn = (e: FocusEvent) => {
      const el = tipped(e.target);
      // only keyboard focus: a click's focus would show it a second time
      if (el && (e.target as HTMLElement).matches?.(":focus-visible")) show(el, false);
    };
    const focusOut = () => {
      if (cur) hide();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && cur) hide();
    };
    document.addEventListener("pointerover", over, true);
    document.addEventListener("pointermove", move, { capture: true, passive: true });
    document.addEventListener("pointerout", out, true);
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener("focusin", focusIn, true);
    document.addEventListener("focusout", focusOut, true);
    document.addEventListener("keydown", key, true);
    document.addEventListener("scroll", hide, { capture: true, passive: true });
    window.addEventListener("blur", hide);
    return () => {
      hide();
      document.removeEventListener("pointerover", over, true);
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerout", out, true);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("focusin", focusIn, true);
      document.removeEventListener("focusout", focusOut, true);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, []);

  // clamp into the viewport once its size is known
  useEffect(() => {
    if (!shown || !box.current) return;
    const b = box.current.getBoundingClientRect();
    const left = Math.max(GAP, Math.min(innerWidth - b.width - GAP, shown.x - b.width / 2));
    const top = shown.below ? Math.min(shown.y, innerHeight - b.height - GAP) : Math.max(GAP, shown.y - b.height);
    setPos({ left, top });
  }, [shown]);

  if (!shown) return null;
  const [lead, ...rest] = shown.text.split(/\n\s*\n/);
  return (
    <div
      ref={box}
      className="tip"
      role="tooltip"
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" }}
    >
      <TipText text={lead} />
      {rest.length > 0 && (
        <div className="tip-detail">
          {rest.map((p, i) => (
            <TipText key={i} text={p} />
          ))}
        </div>
      )}
    </div>
  );
}

function TipText({ text }: { text: string }) {
  const lines = text.split("\n");
  if (lines.length === 1) return <p>{text}</p>;
  return (
    <div className="tip-rows">
      {lines.map((l, i) => (
        <div key={i}>{l}</div>
      ))}
    </div>
  );
}
