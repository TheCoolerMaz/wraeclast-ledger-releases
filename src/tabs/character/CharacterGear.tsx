// Character tab: the paper doll (equipped items by slot), a plan's slot editing and the item detail with Ctrl+C.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PobBuild, PobItem } from "../../api/pob";
import { ItemCard, CardSection, CardLine, type LineKind } from "../../components/ItemCard";
import { PLAN_SLOTS, type PlanGear } from "./characterShared";
import { copyText, isCopyKey, ownCtrlC } from "../../lib/clipboard";

/** The paper doll's cells: slot → grid area (as the in-game inventory places them). */
const DOLL: [string, string][] = [
  ["Weapon 1", "w1"],
  ["Helmet", "helm"],
  ["Amulet", "amu"],
  ["Weapon 2", "w2"],
  ["Ring 3", "r3"],
  ["Ring 1", "r1"],
  ["Body Armour", "body"],
  ["Ring 2", "r2"],
  ["Gloves", "glo"],
  ["Belt", "belt"],
  ["Boots", "boo"],
];
const BELT_ROW = ["Flask 1", "Charm 1", "Charm 2", "Charm 3", "Flask 2"];

/** Slot name without the weapon set ("Weapon 1 Swap" → "Weapon 1"). */
const baseSlot = (slot: string) => slot.replace(/ Swap(?= |$)/, "");

export { copyText };

/** `host`: the right panel, where the picked item's detail goes (else beside the doll). */
export function Gear({ b, plan, host }: { b: PobBuild; plan?: PlanGear; host?: HTMLElement | null }) {
  const hasSet2 = b.items.some((i) => i.set === 2);
  const [set, setSet] = useState(b.weapon_set ?? 1);
  const [sel, setSel] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  // Items in the shown weapon set (weapons and their sockets carry a set; the rest show in both).
  const shownItems = useMemo(() => b.items.filter((i) => i.set == null || i.set === set), [b.items, set]);
  const bySlot = useMemo(() => new Map(shownItems.map((i) => [baseSlot(i.slot), i])), [shownItems]);
  const placed = new Set([...DOLL.map(([s]) => s), ...BELT_ROW]);
  const others = shownItems.filter((i) => !placed.has(baseSlot(i.slot)));
  const picked = (sel && bySlot.get(sel)) || null;

  // Ctrl+C copies the hovered item (else the clicked one) as the game's item text, as in game.
  const target = useRef<PobItem | null>(null);
  target.current = (hover && bySlot.get(hover)) || picked;
  const copy = async (it: PobItem) => {
    if (!it.text) return;
    const ok = await copyText(it.text);
    setCopied(ok ? baseSlot(it.slot) : null);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // An item card under the mouse (ItemCard's own listener, which runs first) has taken it.
      if (!isCopyKey(e) || e.defaultPrevented) return;
      const it = target.current;
      if (!it?.text || ownCtrlC()) return;
      e.preventDefault();
      copy(it);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const hoverProps = (slot: string) => ({
    onMouseEnter: () => setHover(slot),
    onMouseLeave: () => setHover((h) => (h === slot ? null : h)),
  });

  const cell = (slot: string, area?: string) => {
    const it = bySlot.get(slot);
    if (!it && slot === "Ring 3") return null;
    const fillable = !!plan && PLAN_SLOTS.has(slot);
    return (
      <button
        key={slot}
        type="button"
        className={
          "ch-slot" +
          (it ? ` r-${it.rarity ?? "normal"}` : " empty") +
          (sel === slot ? " on" : "") +
          (copied === slot ? " copied" : "")
        }
        style={area ? { gridArea: area } : undefined}
        data-area={area}
        {...hoverProps(slot)}
        onClick={() => setSel(sel === slot ? null : slot)}
        disabled={!it && !fillable}
        title={
          it
            ? `${it.name}\nCtrl+C copies it as item text`
            : fillable
              ? `${slot}: empty, click to put an item in`
              : `${slot}: empty`
        }
      >
        <span className="ch-slot-label">{slot}</span>
        {it ? (
          <>
            <span className="ch-slot-name">{it.title ?? it.base ?? it.name}</span>
            {it.title && it.base && <span className="ch-slot-base">{it.base}</span>}
          </>
        ) : (
          <span className="ch-slot-base">empty</span>
        )}
      </button>
    );
  };

  const detailNode: ReactNode = picked ? (
    <div className="ch-item-col">
      <ItemDetail it={picked} copied={copied === baseSlot(picked.slot)} onCopy={() => copy(picked)} />
      {plan && PLAN_SLOTS.has(picked.slot) && <SlotEdit slot={picked.slot} plan={plan} filled />}
    </div>
  ) : plan && sel && PLAN_SLOTS.has(sel) ? (
    <div className="ch-item">
      <div className="ch-item-name">{sel}: empty</div>
      <SlotEdit slot={set === 2 && /^Weapon/.test(sel) ? `${sel} Swap` : sel} plan={plan} filled={false} />
    </div>
  ) : (
    <div className="ch-side-empty muted small">
      Click a slot to see its item here. Ctrl+C over an item copies it as item text, as in game.
    </div>
  );
  return (
    <div className="ch-gear">
      {host && createPortal(detailNode, host)}
      <div className="ch-gear-head">
        <h4>Equipped</h4>
        {hasSet2 && (
          <div className="seg small" title="Weapon sets; Path of Building calculates with the one it has selected">
            {[1, 2].map((n) => (
              <button key={n} className={set === n ? "on" : ""} onClick={() => setSet(n)}>
                Set {n}
                {n === (b.weapon_set ?? 1) ? " (used)" : ""}
              </button>
            ))}
          </div>
        )}
      </div>
      {b.items.length === 0 && (
        <div className="muted small">No items in the build (imported with the passive tree only?).</div>
      )}
      <div className="ch-gear-cols">
        <div>
          <div className="ch-doll">{DOLL.map(([s, a]) => cell(s, a))}</div>
          <div className="ch-belt-row">{BELT_ROW.map((s) => cell(s))}</div>
          {others.length > 0 && (
            <div className="ch-jewels">
              {others.map((j) => (
                <button
                  key={j.slot}
                  type="button"
                  className={
                    `ch-slot r-${j.rarity ?? "normal"}` +
                    (sel === baseSlot(j.slot) ? " on" : "") +
                    (j.inactive ? " inactive" : "") +
                    (copied === baseSlot(j.slot) ? " copied" : "")
                  }
                  {...hoverProps(baseSlot(j.slot))}
                  onClick={() => setSel(sel === baseSlot(j.slot) ? null : baseSlot(j.slot))}
                  title={j.inactive ? `${j.name}: its passive socket isn't allocated, so it does nothing` : j.name}
                >
                  <span className="ch-slot-label">{otherLabel(j.slot)}</span>
                  <span className="ch-slot-name">{j.title ?? j.base ?? j.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        {!host && detailNode}
      </div>
    </div>
  );
}

/** A plan's slot: an item pasted in, emptied, or back to the template's. */
function SlotEdit({ slot, plan, filled }: { slot: string; plan: PlanGear; filled: boolean }) {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(!filled);
  useEffect(() => {
    setText("");
    setOpen(!filled);
  }, [slot, filled]);
  const own = plan.own.has(slot);
  return (
    <div className="ch-slot-edit">
      {open ? (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (await plan.onEquip(slot, text)) setText("");
          }}
        >
          <textarea
            rows={4}
            placeholder={`Paste item text for ${slot} (the game's Ctrl+C, the Craft tab's, or Path of Building's)`}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="ch-actions">
            <button type="submit" disabled={plan.busy || !text.trim()}>
              {plan.busy ? "Loading in PoB…" : `Put in ${slot}`}
            </button>
            {filled && (
              <button type="button" onClick={() => setOpen(false)}>
                Cancel
              </button>
            )}
          </div>
        </form>
      ) : (
        <div className="ch-actions">
          <button className="linkbtn" disabled={plan.busy} onClick={() => setOpen(true)}>
            replace…
          </button>
          <button className="linkbtn" disabled={plan.busy} onClick={() => plan.onEmpty(slot)}>
            empty the slot
          </button>
        </div>
      )}
      {plan.template && own && (
        <button
          className="linkbtn small"
          disabled={plan.busy}
          onClick={() => plan.onReset(slot)}
          title="Put the template's item for this level back"
        >
          back to the template's item
        </button>
      )}
    </div>
  );
}

function otherLabel(slot: string): string {
  const s = baseSlot(slot);
  if (/^Jewel \d+$/.test(s)) return "Passive socket";
  return s.replace(" Jewel Socket ", " socket ");
}

/** Mod-line groups as PoB's item tooltip separates them. */
const GROUPS: string[][] = [
  ["enchant", "rune"],
  ["implicit"],
  ["fractured", "explicit", "desecrated", "crafted", "mutated"],
];

function ItemDetail({ it, copied, onCopy }: { it: PobItem; copied: boolean; onCopy: () => void }) {
  const lines = it.lines ?? [];
  const facts = [
    baseSlot(it.slot),
    it.quality ? `Quality +${it.quality}%` : null,
    it.ilvl ? `Item level ${it.ilvl}` : null,
  ].filter(Boolean);
  const kindOf = (k: string): LineKind =>
    ["enchant", "rune", "implicit", "explicit", "fractured", "desecrated", "crafted", "mutated"].includes(k)
      ? (k as LineKind)
      : "explicit";
  return (
    <ItemCard
      className="ch-item-card"
      copy={it.text}
      rarity={it.rarity ?? "normal"}
      name={it.title && it.base ? it.title : undefined}
      base={it.title && it.base ? it.base : (it.title ?? it.base ?? it.name)}
      meta={facts.join(" · ")}
      footer={
        <>
          {lines.some((l) => l.unsupported) && (
            <div>Greyed lines aren't supported by Path of Building, so they aren't in the stats.</div>
          )}
          {it.text && (
            <button
              className="linkbtn"
              onClick={onCopy}
              title="The game's Ctrl+C item text: paste it on the Trade tab or anywhere item text is read"
            >
              {copied ? "Copied" : "Copy item text (Ctrl+C)"}
            </button>
          )}
        </>
      }
    >
      {GROUPS.map((kinds, gi) => {
        const ls = lines.filter((l) => kinds.includes(l.k));
        if (!ls.length) return null;
        return (
          <CardSection key={gi}>
            {ls.map((l, i) => (
              <CardLine
                key={i}
                kind={kindOf(l.k)}
                title={l.unsupported ? "Path of Building doesn't support this line yet: it isn't in the stats" : l.k}
              >
                <span className={l.unsupported ? "unsupported" : undefined}>{l.t}</span>
              </CardLine>
            ))}
          </CardSection>
        );
      })}
      {it.corrupted && (
        <CardSection>
          <CardLine kind="corrupted">Corrupted</CardLine>
        </CardSection>
      )}
    </ItemCard>
  );
}
