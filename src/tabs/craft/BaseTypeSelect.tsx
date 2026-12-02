// The item type and base pickers shared by the Solver, the Craft emulator and Search strings (types: baseTypes.ts).
import type { Base, BaseGroup, BaseItem } from "./craftSim";
import { itemTypes, typeOf, type TypeMember } from "./baseTypes";

/** The Type list: one entry per item type; picking one selects its first pool. */
export function TypeSelect({
  groups,
  poolId,
  onPick,
}: {
  groups: BaseGroup[];
  poolId: string;
  onPick: (poolId: string) => void;
}) {
  const all = itemTypes(groups);
  const cur = typeOf(groups, poolId);
  return (
    <select value={cur?.id ?? poolId} onChange={(e) => onPick(e.target.value)}>
      {all.map((g) => (
        <optgroup key={g.group} label={g.group}>
          {g.types.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** The Base list for the picked type, across its pools (grouped by what sets each apart). */
export function BaseSelect({
  groups,
  poolId,
  items,
  value,
  order,
  onPick,
}: {
  groups: BaseGroup[];
  poolId: string;
  /** The loaded pool's bases (used if `groups` lacks them). */
  items: BaseItem[];
  value: string;
  order: "asc" | "desc";
  onPick: (poolId: string, baseName: string) => void;
}) {
  const t = typeOf(groups, poolId);
  const members = t?.members ?? [{ base: { id: poolId, items } as Base, label: null }];
  const sorted = (xs: BaseItem[]) => (order === "desc" ? [...xs].sort((a, b) => b.drop_level - a.drop_level) : xs);
  const opts = (m: TypeMember) =>
    sorted(m.base.items.length ? m.base.items : items).map((i) => (
      <option key={i.name} value={i.name}>
        {i.name} (level {i.drop_level}){i.legacy ? " · legacy" : ""}
      </option>
    ));
  return (
    <select
      value={value}
      onChange={(e) => {
        const name = e.target.value;
        const m = members.find((x) => x.base.items.some((i) => i.name === name));
        onPick(m?.base.id ?? poolId, name);
      }}
    >
      {members.length === 1
        ? opts(members[0])
        : members.map((m) => (
            <optgroup key={m.base.id} label={m.label ?? ""}>
              {opts(m)}
            </optgroup>
          ))}
    </select>
  );
}

/** One list of every pool (Search strings: lines differ per pool), named by type and what sets it apart. */
export function PoolSelect({
  groups,
  poolId,
  onPick,
}: {
  groups: BaseGroup[];
  poolId: string;
  onPick: (poolId: string) => void;
}) {
  return (
    <select value={poolId} onChange={(e) => onPick(e.target.value)}>
      {itemTypes(groups).map((g) => (
        <optgroup key={g.group} label={g.group}>
          {g.types.flatMap((t) =>
            t.members.map((m) => (
              <option key={m.base.id} value={m.base.id}>
                {t.label}
                {m.label
                  ? ` (${m.label === "Any element" || m.label === "Other bases" || m.label.endsWith(" only") ? m.label.toLowerCase() : m.label})`
                  : ""}
              </option>
            )),
          )}
        </optgroup>
      ))}
    </select>
  );
}
