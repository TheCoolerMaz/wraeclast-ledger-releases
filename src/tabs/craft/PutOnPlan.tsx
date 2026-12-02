// "Put on a plan": an item (the Craft tab's, a pasted one) into a slot of one of the user's plans
// (characters.rs: only plans take items; a real character's gear comes from PoB). Local only.
import { useEffect, useState } from "react";
import { api } from "../../api";
import type { CharacterView } from "../../api/characters";

/** The plan slots an item of this game item class ("Item Class: Rings") can go in. */
function slotsForClass(itemClass: string | null | undefined): string[] {
  const c = (itemClass ?? "").trim();
  if (c === "Rings") return ["Ring 1", "Ring 2"];
  const one: Record<string, string> = {
    Amulets: "Amulet",
    Belts: "Belt",
    Helmets: "Helmet",
    "Body Armours": "Body Armour",
    Gloves: "Gloves",
    Boots: "Boots",
  };
  if (one[c]) return [one[c]];
  if (["Foci", "Quivers", "Shields", "Bucklers"].includes(c)) return ["Weapon 2"];
  if (
    [
      "Wands",
      "Sceptres",
      "Daggers",
      "Claws",
      "Spears",
      "Flails",
      "One Hand Maces",
      "One Hand Swords",
      "One Hand Axes",
    ].includes(c)
  )
    return ["Weapon 1", "Weapon 2"];
  if (
    [
      "Bows",
      "Crossbows",
      "Staves",
      "Quarterstaves",
      "Two Hand Maces",
      "Two Hand Swords",
      "Two Hand Axes",
      "Talismans",
      "Traps",
    ].includes(c)
  )
    return ["Weapon 1"];
  return [];
}

/** The "Item Class:" line of game item text. */
function itemClassOf(text: string): string | null {
  return /^Item Class: (.+)$/m.exec(text)?.[1]?.trim() ?? null;
}

/** A plan picker + slot picker + "Put on". `onDone` gets the updated plan. */
export function PutOnPlan({ text, onDone }: { text: string; onDone?: (c: CharacterView) => void }) {
  const slots = slotsForClass(itemClassOf(text));
  const [plans, setPlans] = useState<CharacterView[] | null>(null);
  const [plan, setPlan] = useState("");
  const [slot, setSlot] = useState(slots[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    api
      .charactersList()
      .then((l) => {
        const ps = l.characters.filter((c) => c.kind === "plan");
        setPlans(ps);
        setPlan((cur) =>
          ps.some((p) => p.id === cur) ? cur : (ps.find((p) => p.id === l.active)?.id ?? ps[0]?.id ?? ""),
        );
      })
      .catch((e) => setMsg({ ok: false, text: String(e) }));
  }, [open]);
  useEffect(() => setSlot((s) => (slots.includes(s) ? s : (slots[0] ?? ""))), [slots.join("|")]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!slots.length) return null;
  if (!open)
    return (
      <button
        className="linkbtn"
        onClick={() => setOpen(true)}
        title="Try this item on one of your planned characters (Character tab): Path of Building recalculates it with the item"
      >
        Put on a plan…
      </button>
    );
  const put = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const c = await api.characterEquip(plan, slot, { text });
      setMsg({ ok: true, text: `Put on ${c.name} (${slot}).` });
      onDone?.(c);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="put-plan">
      {plans && plans.length === 0 ? (
        <span className="muted small">
          No plans yet: make one on the Character tab (copy a character as a plan, or a plan from a template).
        </span>
      ) : (
        <>
          <select value={plan} onChange={(e) => setPlan(e.target.value)} disabled={busy || !plans} aria-label="Plan">
            {(plans ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {slots.length > 1 && (
            <select value={slot} onChange={(e) => setSlot(e.target.value)} disabled={busy} aria-label="Slot">
              {slots.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          )}
          <button onClick={put} disabled={busy || !plan || !slot}>
            {busy ? "Putting on…" : slots.length > 1 ? "Put on" : `Put in ${slot}`}
          </button>
        </>
      )}
      <button className="linkbtn small" onClick={() => setOpen(false)}>
        close
      </button>
      {msg && <span className={"small " + (msg.ok ? "muted" : "error")}>{msg.text}</span>}
    </span>
  );
}
