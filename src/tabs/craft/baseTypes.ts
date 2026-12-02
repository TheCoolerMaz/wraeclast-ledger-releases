// Item types for the Type pickers (BaseTypeSelect.tsx): the Solver, the Craft emulator, Search strings.
//
// The crafting data splits a class into several pools where its bases roll different mods: wands and
// staves by the one spell element a base allows ("Fire Staff", "Ice Wand"; the rest roll every
// element). Those pools are one item type here: the Type list has one "Staff", and the Base list
// groups its bases by element. poe2db's class "Warstaff" is shown by the game's name, Quarterstaff
// (a martial weapon, unrelated to the spellcaster staves). Each pool keeps its own id and name
// (presets and imports key on them).
import type { Base, BaseGroup } from "./craftSim";

const ELEMENTS = ["Fire", "Ice", "Lightning", "Chaos", "Physical"];
const SHOWN: Record<string, string> = { Warstaff: "Quarterstaff" };

/** A pool's name as the UI shows it. */
export const typeLabel = (name: string) => SHOWN[name] ?? name;

export interface TypeMember {
  base: Base;
  /** What sets this pool apart within its type ("Fire spells only"); null if the type has one pool. */
  label: string | null;
}
export interface ItemType {
  /** The type's first pool (the unrestricted one where there is one): what picking the type selects. */
  id: string;
  label: string;
  members: TypeMember[];
}

/** The pools of one group, merged into item types. */
function groupTypes(bases: Base[]): ItemType[] {
  const names = new Set(bases.map((b) => b.name));
  const familyOf = (b: Base): { family: string; label: string } | null => {
    const el = b.name.match(/^(\w+) (.+)$/);
    if (
      el &&
      ELEMENTS.includes(el[1]) &&
      (names.has(el[2]) || bases.some((o) => o !== b && o.name.endsWith(` ${el[2]}`)))
    ) {
      return { family: el[2], label: `${el[1] === "Ice" ? "Cold" : el[1]} spells only` };
    }
    // A base whose tags set it apart gets "Pool (Base name)".
    const own = b.name.match(/^(.+) \((.+)\)$/);
    if (own && names.has(own[1]) && b.items.some((i) => i.name === own[2])) return { family: own[1], label: own[2] };
    return null;
  };
  const by = new Map<string, { main: Base | null; rest: TypeMember[] }>();
  for (const b of bases) {
    const f = familyOf(b);
    const key = f?.family ?? b.name;
    const e = by.get(key) ?? { main: null, rest: [] };
    if (f) e.rest.push({ base: b, label: f.label });
    else e.main = b;
    by.set(key, e);
  }
  const out: ItemType[] = [];
  for (const [name, { main, rest }] of by) {
    rest.sort((a, b) => a.label!.localeCompare(b.label!));
    const members: TypeMember[] = main
      ? [
          {
            base: main,
            label: rest.length
              ? rest.some((r) => r.label!.endsWith("spells only"))
                ? "Any element"
                : "Other bases"
              : null,
          },
          ...rest,
        ]
      : rest;
    out.push({ id: members[0].base.id, label: typeLabel(name), members });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

export function itemTypes(groups: BaseGroup[]): { group: string; types: ItemType[] }[] {
  return groups.map((g) => ({ group: g.name, types: groupTypes(g.bases) }));
}
export function typeOf(groups: BaseGroup[], poolId: string): ItemType | null {
  for (const g of itemTypes(groups)) for (const t of g.types) if (t.members.some((m) => m.base.id === poolId)) return t;
  return null;
}
