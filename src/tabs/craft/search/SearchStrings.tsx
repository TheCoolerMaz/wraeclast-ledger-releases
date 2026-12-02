import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { api } from "../../../api";
import { prefs } from "../../../lib/prefs";
import { copyText } from "../../../lib/clipboard";
import type { BaseGroup, Pool } from "../craftSim";
import { Help } from "../../../components/Help";
import {
  anyGearPickables,
  familyOf,
  familyWants,
  gearPickables,
  itemPickables,
  tabletPickables,
  universeLines,
  waystonePickables,
  wantOf,
  type Kind,
  type Pickable,
  type SearchData,
  type SearchLine,
} from "./searchKinds";
import { build, matched, universe, verify, type Spec, type Want } from "./searchRegex";
import { PoolSelect } from "../BaseTypeSelect";

/**
 * Craft tab "Search strings" view: a regex for the game's search box (stash, vendor, inventory, map
 * device) from the gear / waystone / tablet lines picked here. Nothing is sent
 * anywhere and nothing is read from the game: the string is copied on a click and pasted by the user.
 * Picks are view preferences (localStorage `search.<kind>.*`), like the planner's targets.
 */

type Mode = "want" | "avoid";
interface Pick {
  mode: Mode;
  min: number | null;
  /** A family made from the filter ("want any of these N"): its lines and name. */
  members?: string[];
  label?: string;
}
type Picks = Record<string, Pick>;

const LIMIT = 250;
const KINDS: [Kind, string][] = [
  ["gear", "Gear"],
  ["waystone", "Waystones"],
  ["tablet", "Tablets"],
];

/** Labels of the Item families, read as one condition ("has 2+ sockets"), not "one of". */
const ITEM_FAMILIES = new Set(itemPickables().flatMap((p) => (p.members && p.label ? [p.label] : [])));

/** "#% to Fire Resistance" with the line's range in place of `#` for display. */
const shown = (p: Pickable) => {
  const t = p.label ?? p.text;
  // Item families ("2+ sockets") say what they find; the others count their lines.
  const fam = p.members && p.group !== "Item" ? ` (${p.members.length} lines)` : "";
  if (!p.range || p.group === "Totals" || p.group === "Item") return t + fam;
  return t.replace("#", p.range[0] === p.range[1] ? String(p.range[0]) : `(${p.range[0]}–${p.range[1]})`) + fam;
};
/** Most lines a filter can turn into one family. */
const FAMILY_MAX = 80;

export function SearchStrings() {
  const [data, setData] = useState<SearchData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api.craftSearchData().then(setData, (e) => setErr(String(e)));
  }, []);
  // "One base": the base types and the picked one's pool, read here (not the Craft emulator's
  // base). Pref `search.pool`, defaulting to the emulator's `craft.pool`.
  const [groups, setGroups] = useState<BaseGroup[]>([]);
  useEffect(() => {
    let live = true;
    api.craftBases().then(
      (g) => live && setGroups(g ?? []),
      (e) => live && setErr(String(e)),
    );
    return () => {
      live = false;
    };
  }, []);
  const [poolId, setPoolId] = useState(() => prefs.getStr("search.pool") ?? prefs.getStr("craft.pool") ?? "1");
  useEffect(() => prefs.setStr("search.pool", poolId), [poolId]);
  const [pool, setPool] = useState<Pool | null>(null);
  useEffect(() => {
    if (!groups.length) return;
    const id = groups.some((g) => g.bases.some((b) => b.id === poolId)) ? poolId : groups[0]?.bases[0]?.id;
    if (!id) return;
    if (id !== poolId) return setPoolId(id);
    let live = true;
    api.craftPool(id).then(
      (p) => live && setPool(p),
      (e) => live && setErr(String(e)),
    );
    return () => {
      live = false;
    };
  }, [groups, poolId]);

  const [kind, setKind] = useState<Kind>(() => prefs.getJson<Kind>("search.kind", "gear"));
  useEffect(() => prefs.setJson("search.kind", kind), [kind]);
  const [scope, setScope] = useState<"any" | "base">(() => prefs.getJson("search.gear.scope", "any"));
  useEffect(() => prefs.setJson("search.gear.scope", scope), [scope]);
  // Gear picks per scope: an "Any item" family read in "One base" would become a literal line. "One
  // base" uses the plain `search.gear.picks` key.
  const picksKey = kind === "gear" && scope === "any" ? "search.gear.any.picks" : `search.${kind}.picks`;
  const [picks, setPicks] = useState<Picks>(() => prefs.getJson<Picks>(picksKey, {}));
  const [match, setMatch] = useState<"all" | "any">(() => prefs.getJson(`search.${kind}.match`, "all"));
  const [everything, setEverything] = useState<boolean>(() => prefs.getJson("search.everything", true));
  useEffect(() => {
    setMatch(prefs.getJson(`search.${kind}.match`, kind === "tablet" ? "any" : "all"));
  }, [kind]);
  useEffect(() => setPicks(prefs.getJson<Picks>(picksKey, {})), [picksKey]);
  const updatePicks = (f: (p: Picks) => Picks) =>
    setPicks((prev) => {
      const next = f(prev);
      prefs.setJson(picksKey, next);
      return next;
    });
  const setMatchSaved = (m: "all" | "any") => (setMatch(m), prefs.setJson(`search.${kind}.match`, m));
  useEffect(() => prefs.setJson("search.everything", everything), [everything]);
  // "Every mod at tier ≤ N" (gear): null = off.
  const [maxTier, setMaxTier] = useState<number | null>(() =>
    prefs.getJson<number | null>("search.gear.maxTier", null),
  );
  const setMaxTierSaved = (t: number | null) => (setMaxTier(t), prefs.setJson("search.gear.maxTier", t));
  const [filter, setFilter] = useState("");
  const [copied, setCopied] = useState(false);

  const pickables = useMemo<Pickable[]>(() => {
    if (!data) return [];
    if (kind === "gear")
      return scope === "any" ? anyGearPickables(data) : pool ? [...itemPickables(), ...gearPickables(pool)] : [];
    if (kind === "waystone") return waystonePickables(data);
    return tabletPickables(data);
  }, [data, kind, pool, scope]);
  const lines = useMemo(() => new Map<string, SearchLine>((data?.gear_lines ?? []).map((l) => [l.text, l])), [data]);
  // Families made from the filter are picks only: rebuilt from the lines they hold.
  const custom = useMemo<Pickable[]>(
    () =>
      Object.entries(picks)
        .filter(([t, p]) => p.members && !pickables.some((x) => x.text === t))
        .map(([t, p]) => ({
          ...familyOf(
            p.label ?? t,
            p.members!.map((m) => lines.get(m) ?? { text: m, ranges: [] }),
            "Your families",
          ),
          text: t,
        })),
    [picks, pickables, lines],
  );
  const all = useMemo(() => [...custom, ...pickables], [custom, pickables]);
  const byText = useMemo(() => new Map(all.map((p) => [p.text, p])), [all]);
  const missingPage = data && ((kind === "waystone" && !data.waystone) || (kind === "tablet" && !data.tablet));

  const u = useMemo(() => (data ? universe(universeLines(kind, data, everything)) : null), [data, kind, everything]);
  const spec = useMemo<Spec>(() => {
    const all: Want[] = [];
    const any: Want[] = [];
    const groups: Spec["groups"] = [];
    const none: string[] = [];
    for (const [t, p] of Object.entries(picks)) {
      // A pick this list can't resolve (a built-in family of another scope) is left out, not read as text.
      if (!byText.has(t) && !p.members) continue;
      const pk = byText.get(t) ?? { text: t, group: "", range: null, steps: [], members: p.members, label: p.label };
      if (p.mode === "avoid") {
        none.push(...(pk.members ?? [t]));
        continue;
      }
      if (pk.members) {
        const ws = familyWants(pk, p.min, lines);
        if (match === "all") groups.push({ label: pk.label ?? t, wants: ws });
        else any.push(...ws);
      } else (match === "all" ? all : any).push(wantOf(pk, p.min));
    }
    return { all, any, groups, none, maxTier: kind === "gear" ? maxTier : null };
  }, [picks, match, byText, lines, kind, maxTier]);
  // The string and its checks follow a pick in a deferred render (up to ~50 ms a toggle would hold up the
  // click's own redraw), dimmed while they catch up, as the emulator's odds.
  const dSpec = useDeferredValue(spec);
  const dU = useDeferredValue(u);
  const outStale = dSpec !== spec || dU !== u;
  const dim = outStale ? { opacity: 0.5 } : undefined;
  const built = useMemo(
    () =>
      dU && (dSpec.all.length || dSpec.any.length || dSpec.groups?.length || dSpec.none.length || dSpec.maxTier != null)
        ? build(dSpec, dU)
        : null,
    [dU, dSpec],
  );
  const reach = useMemo(() => (built && dU ? built.blocks.map((b) => matched(b.text, dU)) : []), [built, dU]);
  const wrong = useMemo(() => (built && dU ? verify(dSpec, built, dU) : []), [built, dU, dSpec]);

  const toggle = (text: string, mode: Mode) =>
    updatePicks((picks) => {
      const cur = picks[text];
      const next = { ...picks };
      if (cur?.mode === mode) delete next[text];
      else next[text] = { ...cur, mode, min: mode === "want" ? (cur?.min ?? null) : null };
      return next;
    });
  const setMin = (text: string, min: number | null) =>
    updatePicks((picks) => ({ ...picks, [text]: { ...picks[text], mode: "want", min } }));

  const q = filter.trim().toLowerCase();
  const shownList = all.filter(
    (p) =>
      !q ||
      (p.label ?? p.text).toLowerCase().includes(q) ||
      p.text.toLowerCase().includes(q) ||
      p.group.toLowerCase().includes(q),
  );
  const groupsOf = [...new Set(shownList.map((p) => p.group))];
  const picked = Object.entries(picks);
  // Plain gear lines the filter shows (a family to make of them).
  const familyLines =
    kind === "gear" && q ? shownList.filter((p) => !p.members && p.group !== "Item" && lines.has(p.text)) : [];
  const familyKey = `family:${filter.trim()}`;
  const wantFamily = () =>
    updatePicks((picks) => ({
      ...picks,
      [familyKey]: {
        mode: "want",
        min: null,
        members: [...new Set(familyLines.map((p) => p.text))],
        label: `lines with "${filter.trim()}"`,
      },
    }));
  const len = built?.string.length ?? 0;

  const copy = async () => {
    if (!built) return;
    await copyText(built.string);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <main className="craft-search">
      <section className="cs-left">
        <div className="seg">
          {KINDS.map(([k, label]) => (
            <button key={k} className={k === kind ? "on" : ""} onClick={() => setKind(k)}>
              {label}
            </button>
          ))}
        </div>
        {kind === "gear" && (
          <div
            className="seg small"
            title="Any item: every base's lines, for browsing a vendor or a mixed tab. One base: its mods with their tiers."
          >
            <button className={scope === "any" ? "on" : ""} onClick={() => setScope("any")}>
              Any item
            </button>
            <button className={scope === "base" ? "on" : ""} onClick={() => setScope("base")}>
              One base
            </button>
          </div>
        )}
        {kind === "gear" && scope === "base" && (
          <label className="numin">
            Base
            <PoolSelect groups={groups} poolId={poolId} onPick={setPoolId} />
          </label>
        )}
        <input type="search" placeholder="Filter lines…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        {familyLines.length > 1 && (
          <div className="cs-family">
            <button
              className="small"
              disabled={familyLines.length > FAMILY_MAX || !!picks[familyKey]}
              title={
                familyLines.length > FAMILY_MAX
                  ? `More than ${FAMILY_MAX} lines: narrow the filter`
                  : "One part that finds any of these lines"
              }
              onClick={wantFamily}
            >
              want any of these {familyLines.length} lines
            </button>
          </div>
        )}
        {err && <div className="error">{err}</div>}
        {missingPage && (
          <div className="cr-msg">
            poe2db's {kind === "waystone" ? "Waystones" : "Tablet"} page isn't downloaded yet: update the crafting data
            in the Craft tab.
          </div>
        )}
        <div className="cs-list">
          {kind === "gear" && data && (
            <div className="cs-group">
              <div className="cr-label">Tiers</div>
              <div className={"cs-line" + (maxTier != null ? " want" : "")}>
                <span
                  className="cs-text"
                  title='Hides items with any prefix or suffix (fractured and desecrated ones too) below this tier, read from the advanced (Ctrl+Alt) header "(Tier: N)"; 1 is the best tier'
                >
                  Every mod at tier
                  {maxTier != null && maxTier > 1 ? ` ${maxTier} or better` : maxTier === 1 ? " 1" : " … or better"}
                </span>
                {[1, 2, 3].map((t) => (
                  <button
                    key={t}
                    className={maxTier === t ? "on" : ""}
                    title={t === 1 ? "Only T1 mods" : `No mod worse than T${t}`}
                    onClick={() => setMaxTierSaved(maxTier === t ? null : t)}
                  >
                    T{t}
                  </button>
                ))}
                {maxTier != null && (
                  <span className="cs-min">
                    ≤ T
                    <input
                      type="number"
                      min={1}
                      max={20}
                      value={maxTier}
                      onChange={(e) =>
                        e.target.value !== "" &&
                        setMaxTierSaved(Math.min(20, Math.max(1, Math.round(Number(e.target.value)))))
                      }
                    />
                  </span>
                )}
              </div>
            </div>
          )}
          {groupsOf.map((g) => (
            <div key={g} className="cs-group">
              <div className="cr-label">{g}</div>
              {shownList
                .filter((p) => p.group === g)
                .map((p) => {
                  const pk = picks[p.text];
                  return (
                    <div key={p.text} className={"cs-line" + (pk ? " " + pk.mode : "")}>
                      <span className="cs-text" title={p.members ? p.members.join("\n") : p.text}>
                        {shown(p)}
                      </span>
                      <button
                        className={pk?.mode === "want" ? "on" : ""}
                        title="Items must have this line"
                        onClick={() => toggle(p.text, "want")}
                      >
                        want
                      </button>
                      <button
                        className={pk?.mode === "avoid" ? "on avoid" : ""}
                        title="Items with this line are left out"
                        onClick={() => toggle(p.text, "avoid")}
                      >
                        avoid
                      </button>
                      {pk?.mode === "want" && p.range && (
                        <span className="cs-min">
                          ≥{" "}
                          <input
                            type="number"
                            min={0}
                            value={pk.min ?? ""}
                            placeholder="any"
                            onChange={(e) =>
                              setMin(
                                p.text,
                                e.target.value === "" ? null : Math.max(0, Math.round(Number(e.target.value))),
                              )
                            }
                          />
                          {p.steps.slice(0, 4).map((s) => (
                            <button
                              key={s.label}
                              className={"small" + (pk.min === s.min ? " on" : "")}
                              title={`${s.label} or better: at least ${s.min}`}
                              onClick={() => setMin(p.text, s.min)}
                            >
                              {s.label}
                            </button>
                          ))}
                        </span>
                      )}
                    </div>
                  );
                })}
            </div>
          ))}
          {data && !shownList.length && (
            <div className="muted">
              {kind === "gear" && scope === "base" && !pool
                ? groups.length
                  ? "Pick a base."
                  : "The crafting data isn't downloaded yet: download it in the Craft tab."
                : "No line matches the filter."}
            </div>
          )}
        </div>
      </section>

      <section className="cs-right">
        <h2>Search string</h2>
        <Help id="search">
          <p>
            Pick the lines you want (and, where a line has a number, at least how much) and the lines to avoid; paste
            the string into the search box of your stash, a vendor or the map device. Gear on "Any item" needs no base:
            quality, socket count, rarity, the quick picks and families ("any skill level") and every gear line; type a
            filter and "want any of these N lines" makes one part that finds them all. "Every mod at tier" (gear) hides
            items with any prefix or suffix below that tier, from the advanced header's "(Tier: N)" (1 is the best);
            with nothing else wanted it also needs a tiered mod, so currency and normal items stay dark. Each part's
            "finds N lines" lists what it lights up. Every part of it is checked against every line poe2db lists for
            these items (and, ticked below, the other two kinds: a mixed stash tab), so nothing else lights up.
          </p>
          <p>
            GGG doesn't document the box's rules: quoted parts must all match, <code>|</code> is "or", a part starting
            with <code>!</code> must not match, case is ignored. 0.5.0 raised the limit to 250 characters and made the
            search read the advanced (Ctrl+Alt) text, per a summary of its patch notes: the advanced headers and mod
            names are counted. Not checked in game yet: <code>\d</code> for a digit, and <code>!</code> in front of
            several alternatives meaning "none of them".
          </p>
        </Help>
        <div className="cs-opts">
          <div className="seg small" title="With several wanted lines: items with all of them, or with any one">
            <button className={match === "all" ? "on" : ""} onClick={() => setMatchSaved("all")}>
              all wanted
            </button>
            <button className={match === "any" ? "on" : ""} onClick={() => setMatchSaved("any")}>
              any wanted
            </button>
          </div>
          <label
            className="cr-check"
            title="Also keep clear of gear / waystone / tablet lines of the other kinds (longer, but safe in a mixed tab)"
          >
            <input type="checkbox" checked={everything} onChange={(e) => setEverything(e.target.checked)} />
            Mixed tab: count the other kinds' lines too
          </label>
        </div>

        {built ? (
          <>
            <div className="cs-out" style={dim}>
              <code className="cs-string">{built.string}</code>
              <button className="primary" onClick={copy}>
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <div className={"cs-len" + (len > LIMIT ? " over" : "")} style={dim}>
              {len} / {LIMIT} characters{len > LIMIT ? ": too long for the box; split the picks into two searches" : ""}
            </div>
            <table className="cs-blocks" style={dim}>
              <tbody>
                {built.blocks.map((b, i) => (
                  <tr key={i}>
                    <td>
                      <code>{b.text}</code>
                    </td>
                    <td>
                      {b.tierMax != null
                        ? b.kind === "none"
                          ? "has no "
                          : "has "
                        : b.kind === "none"
                          ? "has none of "
                          : b.kind === "any" || (b.label && !ITEM_FAMILIES.has(b.label))
                            ? "has one of "
                            : "has "}
                      {b.label ? (
                        <span className="cs-blockline">
                          {b.label}
                          {picksMin(picks, b.label) != null ? ` (≥ ${picksMin(picks, b.label)})` : ""}
                        </span>
                      ) : (
                        b.lines.map((l, j) => {
                          const p = picks[l];
                          return (
                            <span key={j} className="cs-blockline">
                              {j > 0 ? ", " : ""}
                              {byText.get(l)?.label ?? l}
                              {p?.min != null ? ` (≥ ${p.min})` : ""}
                            </span>
                          );
                        })
                      )}
                      <details className="cs-reach">
                        <summary>
                          {b.kind === "none" ? "hides" : "finds"} {reach[i]?.length ?? 0} line
                          {reach[i]?.length === 1 ? "" : "s"}
                        </summary>
                        <ul>
                          {(reach[i] ?? []).map((l) => (
                            <li key={l}>{l}</li>
                          ))}
                        </ul>
                      </details>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {built.problems.map((p, i) => (
              <div key={i} className="cr-msg" style={dim}>
                {p}
              </div>
            ))}
            <div className={"cs-check" + (wrong.length ? " bad" : "")} style={dim}>
              {wrong.length
                ? `Checked against ${dU!.lines.length} lines: ${wrong.length} wrong (${wrong.slice(0, 2).join("; ")})`
                : `Checked against all ${dU!.lines.length} lines, filled with numbers: each part finds only what it says.`}
            </div>
            <div className="cs-picked">
              <span className="muted">{picked.length + (kind === "gear" && maxTier != null ? 1 : 0)} picked</span>
              <button className="small" onClick={() => (updatePicks(() => ({})), setMaxTierSaved(null))}>
                clear
              </button>
            </div>
          </>
        ) : (
          <div className="muted">
            {data
              ? "Pick a line on the left: want or avoid (or, for gear, a tier every mod must reach)."
              : "Reading the crafting data…"}
          </div>
        )}
      </section>
    </main>
  );
}

/** The minimum on the family pick shown as `label`. */
function picksMin(picks: Picks, label: string): number | null {
  for (const [t, p] of Object.entries(picks))
    if (p.mode === "want" && (p.label === label || t === `family:${label}`)) return p.min;
  return null;
}
