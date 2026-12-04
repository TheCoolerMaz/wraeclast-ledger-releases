// Character tab, left rail: the character's trees (its own and the saved ones, each with PoB's DPS / EHP;
// a tree saved for a later level at that level), Send to game for the tree in use, and the stats of the
// tree in use. Picking a tree makes it the active one, so the Items, Tree and Skills views (and Trade)
// show the character with it.
import { useEffect, useState } from "react";
import { api } from "../../api";
import { CURRENT_VARIANT, type CharacterStop, type CharacterView } from "../../api/characters";
import type { PobBuild } from "../../api/pob";
import { PlannerSend } from "./tree/TreePanel";
import { fmt as fmtStat } from "./tree/treeShared";

/** Stats shown in the rail, in order; missing or zero ones are left out (resistances always shown). */
export function shownStats(b: PobBuild): string[] {
  return [
    b.dps_stat,
    "TotalEHP",
    "Life",
    "EnergyShield",
    "Mana",
    "Spirit",
    "Armour",
    "Evasion",
    "BlockChance",
    "FireResist",
    "ColdResist",
    "LightningResist",
    "ChaosResist",
    "Str",
    "Dex",
    "Int",
    "EffectiveMovementSpeedMod",
  ];
}
const ALWAYS = new Set(["FireResist", "ColdResist", "LightningResist", "ChaosResist"]);

/** Compact: 1,234 / 12.3k / 1.23M. */
function short(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
  if (a >= 1e4) return `${(v / 1e3).toFixed(a >= 1e5 ? 0 : 1)}k`;
  return v >= 100 ? Math.round(v).toLocaleString() : v.toFixed(1).replace(/\.0$/, "");
}

/** The stats of the build in use (the active stop). */
export function RailStats({ b, title }: { b: PobBuild; title: string }) {
  const label = (s: string) =>
    s === b.dps_stat ? "DPS" : s === "TotalEHP" ? "EHP" : (b.stats.find((d) => d.stat === s)?.label ?? s);
  const stats = shownStats(b).filter((s) => {
    const v = b.base[s];
    return v != null && Number.isFinite(v) && (v !== 0 || ALWAYS.has(s));
  });
  return (
    <section className="rail-sec">
      <h4>{title}</h4>
      <div className="rail-stats">
        {stats.map((s) => (
          <div key={s} className={"stat" + (s === b.dps_stat || s === "TotalEHP" ? " key" : "")}>
            <span
              title={
                s === b.dps_stat && b.main_skill
                  ? `${b.dps_stat === "FullDPS" ? "Full DPS" : "Combined DPS"} of ${b.main_skill}, the DPS skill (pick another on the Skills view)`
                  : undefined
              }
            >
              {label(s)}
              {s === b.dps_stat && b.main_skill && <span className="muted"> {b.main_skill}</span>}
            </span>
            <span className={"v" + (/Resist$/.test(s) && b.base[s] < 0 ? " down" : "")}>{fmtStat(s, b.base[s])}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function CharacterTrees({
  c,
  disabled,
  onPick,
}: {
  c: CharacterView;
  disabled: boolean;
  onPick: (variant: string) => void;
}) {
  const key = `${c.id}|${c.updated}|${c.base_updated ?? ""}|${c.dps_skill ?? ""}|${c.variants.map((v) => v.id).join(",")}`;
  const [stats, setStats] = useState<{ key: string; list: CharacterStop[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (stats?.key === key) return;
    let live = true;
    setErr(null);
    api.characterStops(c.id).then(
      (list) => live && setStats({ key, list }),
      (e) => live && setErr(String(e)),
    );
    return () => {
      live = false;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const byId = new Map((stats?.key === key ? stats.list : []).map((s) => [s.id, s]));
  const own = c.summary?.level ?? null;
  const rows = [
    {
      id: CURRENT_VARIANT,
      name: c.kind === "plan" ? "The plan's tree" : "Own tree",
      level: own,
      nodes: c.summary?.nodes ?? 0,
      dropped: 0,
    },
    ...c.variants.map((v) => ({
      id: v.id,
      name: v.name,
      level: v.level ?? own,
      nodes: v.nodes,
      dropped: v.dropped.length,
    })),
  ];
  return (
    <>
      <section className="rail-sec">
        <h4 title="The character's own tree and the trees saved from the Tree view. Pick one to see the character with it everywhere (a tree for a later level shows the character at that level).">
          Trees
        </h4>
        <div className="rail-others">
          {rows.map((r) => {
            const st = byId.get(r.id);
            const d = st?.dps_stat ?? "CombinedDPS";
            const other = r.level != null && own != null && r.level !== own;
            return (
              <button
                key={r.id}
                className={"rail-other" + (c.active === r.id ? " on" : "")}
                disabled={disabled}
                onClick={() => c.active !== r.id && onPick(r.id)}
                title={r.dropped ? `${r.dropped} of its passives don't connect on the current build` : undefined}
              >
                <span className="rail-stop-head">
                  <span className="rail-stop-name">{r.name}</span>
                  <span className="rail-stop-pts">
                    {other ? `level ${r.level} · ` : ""}
                    {st?.nodes ?? r.nodes} pts{r.dropped ? <span className="warn-text"> ⚠</span> : null}
                  </span>
                </span>
                <span className="rail-stop-stats">
                  {st ? (
                    <>
                      <span>DPS {short(st.base[d] ?? 0)}</span>
                      <span>EHP {short(st.base.TotalEHP ?? 0)}</span>
                    </>
                  ) : (
                    <span className="muted">{err ? "" : "…"}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
        {err && <div className="error inline small">{err}</div>}
      </section>
      <section className="rail-sec">
        <h4
          title={
            "The game's Build Planner: it marks these passives on your tree in game.\n\nOne file per character, replaced by each send."
          }
        >
          In game
        </h4>
        <PlannerSend
          make={() => api.characterSend(c.id)}
          owner={c.id}
          name={c.name}
          what={`Write ${c.name}'s Build Planner file into the game's BuildPlanner folder: ${sendWhat(c).toLowerCase()}`}
          note={sendWhat(c)}
        />
      </section>
    </>
  );
}

/** What Send to game writes (characters.rs `Store::send`): the tree in use. */
export function sendWhat(c: CharacterView): string {
  const active = c.variants.find((v) => v.id === c.active);
  return active
    ? `Sends the "${active.name}" tree.`
    : `Sends ${c.kind !== "plan" ? `${c.name}'s tree now` : "the plan's tree"}.`;
}
