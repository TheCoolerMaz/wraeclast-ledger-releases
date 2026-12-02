// Character tab: the plan slots and PlanGear, shared by the tab and its paper doll; the unusable-skills
// text; what a newer build of a character changes (buildChanges).
import type { PobBuild, PobItem, SkillGroup } from "../../api/pob";
import { fmt as fmtStat } from "./tree/treeShared";

/** The slots a plan takes items in (plans.lua SLOTS). */
export const PLAN_SLOTS = new Set([
  "Weapon 1",
  "Weapon 2",
  "Helmet",
  "Body Armour",
  "Gloves",
  "Boots",
  "Amulet",
  "Ring 1",
  "Ring 2",
  "Belt",
  "Weapon 1 Swap",
  "Weapon 2 Swap",
]);

/** What a plan can do to its gear (Character tab paper doll). */
export interface PlanGear {
  /** Slots of a template plan holding the user's own item (or emptied). */
  own: Set<string>;
  template: boolean;
  busy: boolean;
  onEquip: (slot: string, text: string) => Promise<boolean>;
  onEmpty: (slot: string) => void;
  onReset: (slot: string) => void;
}

/** Skill groups the character is too low a level for: almost always another character's, kept by
 *  PoB's character import with "Delete skills" unticked. They still count in PoB's numbers. */
export function unusableSkillsText(
  list: { label: string; needs_level: number }[],
  level: number | null,
): string | null {
  if (list.length === 0) return null;
  const counts = new Map<string, number>();
  for (const g of list)
    counts.set(`${g.label} (level ${g.needs_level})`, (counts.get(`${g.label} (level ${g.needs_level})`) ?? 0) + 1);
  const names = [...counts].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(", ");
  return (
    `${list.length} skill group${list.length === 1 ? "" : "s"} need${list.length === 1 ? "s" : ""} a higher level than ${level ?? "the character's"}: ${names}. ` +
    "Probably another character's skills, kept by Path of Building's import when \"Delete skills\" is unticked; they still count in its numbers (buffs, DPS). " +
    'Re-import in PoB with "Delete skills" ticked (or remove them on its Skills tab) and paste the build again.'
  );
}

/** "A, , C and 2 more". */
function names(list: string[], max = 6): string {
  return list.length <= max ? list.join(", ") : `${list.slice(0, max).join(", ")} and ${list.length - max} more`;
}

/** Skill groups keyed by label (a second group of the same label gets "#2"). */
function groupsByLabel(groups: SkillGroup[]): Map<string, SkillGroup> {
  const out = new Map<string, SkillGroup>();
  for (const g of groups) {
    let k = g.label;
    for (let n = 2; out.has(k); n++) k = `${g.label} #${n}`;
    out.set(k, g);
  }
  return out;
}

/** What a newer build of a character changes: class, level, passives (notables and keystones by
 *  name, the rest counted), items by slot (a re-rolled or re-crafted item by its changed lines), skill
 *  gems (skills added / removed, supports, the skill gem's level and quality), the main skill, DPS / EHP. */
export function buildChanges(now: PobBuild, next: PobBuild): string[] {
  const out: string[] = [];
  if (now.class !== next.class || now.ascendancy !== next.ascendancy)
    out.push(`class ${now.ascendancy ?? now.class ?? "?"} → ${next.ascendancy ?? next.class ?? "?"}`);
  if (now.level !== next.level) out.push(`level ${now.level ?? "?"} → ${next.level ?? "?"}`);

  // passives
  if (now.passives && next.passives) {
    const a = new Set(now.passives.map((p) => p.id));
    const b = new Set(next.passives.map((p) => p.id));
    const added = next.passives.filter((p) => !a.has(p.id));
    const removed = now.passives.filter((p) => !b.has(p.id));
    const named = (l: typeof added) => l.filter((p) => p.kind !== "small" || p.asc).map((p) => p.name);
    const small = (l: typeof added) => l.filter((p) => p.kind === "small" && !p.asc).length;
    if (added.length || removed.length) {
      const parts = [`passives ${now.nodes} → ${next.nodes}`];
      if (named(added).length) parts.push(`took ${names(named(added))}`);
      if (named(removed).length) parts.push(`refunded ${names(named(removed))}`);
      const [sa, sr] = [small(added), small(removed)];
      if (sa || sr) parts.push([sa ? `+${sa}` : null, sr ? `−${sr}` : null].filter(Boolean).join(" / ") + " small");
      out.push(parts.join("; "));
    }
  } else if (now.nodes !== next.nodes) out.push(`passives ${now.nodes} → ${next.nodes}`);

  // items by slot
  const key = (i: PobItem) => `${i.slot}${i.set ? `#${i.set}` : ""}`;
  const a = new Map(now.items.map((i) => [key(i), i]));
  const b = new Map(next.items.map((i) => [key(i), i]));
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const [x, y] = [a.get(k), b.get(k)];
    const slot = k.replace(/#\d$/, "");
    if (x && y && x.name === y.name) {
      if ((x.text ?? "") === (y.text ?? "")) continue;
      const lx = (x.lines ?? []).map((l) => l.t);
      const ly = (y.lines ?? []).map((l) => l.t);
      const plus = ly.filter((t) => !lx.includes(t));
      const minus = lx.filter((t) => !ly.includes(t));
      const what = [plus.length ? `now ${names(plus, 3)}` : null, minus.length ? `was ${names(minus, 3)}` : null]
        .filter(Boolean)
        .join("; ");
      out.push(
        `${slot}: ${y.name} changed${what ? ` (${what})` : y.quality !== x.quality ? ` (quality ${x.quality ?? 0}% → ${y.quality ?? 0}%)` : ""}`,
      );
      continue;
    }
    out.push(
      x && y ? `${slot}: ${x.name} → ${y.name}` : x ? `${slot}: ${x.name} removed` : `${slot}: ${y!.name} added`,
    );
  }

  // skill gems
  const ga = groupsByLabel(now.skill_groups ?? []);
  const gb = groupsByLabel(next.skill_groups ?? []);
  const sup = (g: SkillGroup) => (g.gems ?? []).filter((x) => x.support && !x.disabled).map((x) => x.name);
  const lead = (g: SkillGroup) => (g.gems ?? []).find((x) => !x.support);
  const addedSkills = [...gb.keys()].filter((k) => !ga.has(k));
  const removedSkills = [...ga.keys()].filter((k) => !gb.has(k));
  if (addedSkills.length) out.push(`skills added: ${names(addedSkills)}`);
  if (removedSkills.length) out.push(`skills removed: ${names(removedSkills)}`);
  for (const [k, x] of ga) {
    const y = gb.get(k);
    if (!y) continue;
    const parts: string[] = [];
    const [sx, sy] = [sup(x), sup(y)];
    const plus = sy.filter((n) => !sx.includes(n));
    const minus = sx.filter((n) => !sy.includes(n));
    if (plus.length) parts.push(`+ ${names(plus, 4)}`);
    if (minus.length) parts.push(`− ${names(minus, 4)}`);
    const [lx, ly] = [lead(x), lead(y)];
    if (lx && ly && lx.name === ly.name) {
      if ((lx.level ?? 0) !== (ly.level ?? 0)) parts.push(`level ${lx.level ?? "?"} → ${ly.level ?? "?"}`);
      if ((lx.quality ?? 0) !== (ly.quality ?? 0)) parts.push(`quality ${lx.quality ?? 0}% → ${ly.quality ?? 0}%`);
    }
    if (parts.length) out.push(`${k}: ${parts.join(", ")}`);
  }

  if (now.main_skill !== next.main_skill)
    out.push(`main skill ${now.main_skill ?? "none"} → ${next.main_skill ?? "none"}`);
  const pct = (s: string) => {
    const [p, q] = [now.base[s], next.base[s]];
    if (!(p > 0) || q == null || Math.abs(q / p - 1) < 0.005) return null;
    return `${s === "TotalEHP" ? "EHP" : "DPS"} ${fmtStat(s, p)} → ${fmtStat(s, q)} (${q >= p ? "+" : ""}${((q / p - 1) * 100).toFixed(0)}%)`;
  };
  for (const s of [next.dps_stat, "TotalEHP"]) {
    const d = pct(s);
    if (d) out.push(d);
  }
  return out;
}

/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export function ageOf(unix: number): string {
  const s = Date.now() / 1000 - unix;
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}
