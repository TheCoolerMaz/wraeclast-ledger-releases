// Character tab, Skills view: the build's enabled skill groups as Path of Building has them (the
// skill gem, its level and quality, its supports, what grants it when it isn't a gem) and the DPS
// each gives as the main skill (the tree sidecar's `skills`: a recalculation per group, run when the
// view opens, not during a tree run, which holds that process). The DPS skill (the one whose DPS
// counts everywhere) is picked here: the select above the table (incl. auto) or a row's "use for DPS". Under it, gem advice for the DPS skill
// (pob/gems.lua, in the Trade sidecar: ~1 s, run when the view opens): what its supports are worth,
// support gems that would add DPS, its next level and quality.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../api";
import type { CharacterView } from "../../api/characters";
import type { GemAdvice, PobBuild, SkillGem } from "../../api/pob";
import type { TreeSkills } from "../../api/tree";
import { unusableSkillsText } from "./characterShared";
import { DpsSkillSelect } from "./DpsSkill";

function fmtDps(v: number): string {
  return v >= 100 ? Math.round(v).toLocaleString() : v.toFixed(1).replace(/\.0$/, "");
}

function Gem({ g }: { g: SkillGem }) {
  const title = [
    g.disabled ? "switched off in Path of Building" : null,
    g.unknown ? "not in Path of Building's gem data" : null,
  ]
    .filter(Boolean)
    .join("; ");
  return (
    <span className={"ch-gem" + (g.disabled ? " off" : "")} title={title || undefined}>
      {g.name}
    </span>
  );
}

/** `host`: the right panel, where the gem advice goes (else under the table). */
export function Skills({
  b,
  c,
  treeRunning,
  onChanged,
  host,
}: {
  b: PobBuild;
  c: CharacterView;
  treeRunning: boolean;
  onChanged: () => void;
  host?: HTMLElement | null;
}) {
  const [dps, setDps] = useState<{ key: string; skills: TreeSkills } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = `${c.id}|${c.active}|${c.key}|${c.dps_skill ?? ""}`;
  useEffect(() => {
    if (treeRunning || dps?.key === key) return;
    let live = true;
    setErr(null);
    api.treeSkills().then(
      (s) => live && setDps({ key, skills: s }),
      (e) => live && setErr(String(e)),
    );
    return () => {
      live = false;
    };
  }, [key, treeRunning]); // eslint-disable-line react-hooks/exhaustive-deps
  const groups = b.skill_groups ?? [];
  const fullDps = b.dps_stat === "FullDPS";
  const dpsOf = new Map((dps?.key === key ? dps.skills.list : []).map((g) => [g.index, g]));
  const pick = async (label: string) => {
    setBusy(true);
    setErr(null);
    try {
      await api.characterSetDpsSkill(c.id, label);
      onChanged();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };
  const warn = unusableSkillsText(b.unusable_skills ?? [], b.level);
  if (groups.length === 0)
    return (
      <div className="muted">
        The build has no skills in Path of Building: in its Import/Export Build, import "Items and Skills" too, then
        update the character.
      </div>
    );
  return (
    <div className="ch-skills">
      {warn && <div className="note warn small">{warn}</div>}
      <div className="row ch-skill-head">
        <DpsSkillSelect build={b} character={c} onChanged={onChanged} disabled={treeRunning} />
      </div>
      <table className="ch-skill-table">
        <thead>
          <tr>
            <th>Skill</th>
            <th className="num">Level</th>
            <th>Supports</th>
            <th
              className="num"
              title={
                fullDps
                  ? 'Each skill\'s own DPS as the main skill; the build counts the ones ticked "Include in Full DPS" together'
                  : "The DPS Path of Building gives each skill as the main skill"
              }
            >
              DPS
            </th>
            <th />
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => {
            const gems = g.gems ?? [];
            const active = gems.filter((x) => !x.support);
            const supports = gems.filter((x) => x.support);
            const lead = active[0];
            const d = dpsOf.get(g.index);
            const counts = !fullDps && !!g.main;
            return (
              <tr key={g.index} className={(counts ? "on" : "") + (g.needs_level != null ? " dim" : "")}>
                <td>
                  <div className="ch-skill-name">{g.label}</div>
                  {active.length > 1 && (
                    <div className="ch-skill-sub">
                      {active.slice(1).map((x) => (
                        <Gem key={x.name} g={x} />
                      ))}
                    </div>
                  )}
                  {g.from && <div className="ch-skill-sub">from {g.from}</div>}
                </td>
                <td className="num">
                  {lead?.level ?? ""}
                  {lead?.quality ? <span className="muted"> · {lead.quality}%</span> : null}
                </td>
                <td className="ch-supports">
                  {supports.length ? (
                    supports.map((x, i) => (
                      <span key={x.name + i}>
                        {i > 0 && ", "}
                        <Gem g={x} />
                      </span>
                    ))
                  ) : (
                    <span className="muted">none</span>
                  )}
                </td>
                <td className="num">
                  {d ? (
                    d.dps > 0 ? (
                      fmtDps(d.dps)
                    ) : (
                      <span className="muted">0</span>
                    )
                  ) : treeRunning ? (
                    <span className="muted" title="The tree run uses the process that works these out">
                      after the run
                    </span>
                  ) : err ? (
                    ""
                  ) : (
                    <span className="muted">…</span>
                  )}
                  {fullDps && d?.full_dps && (
                    <span className="badge good" title='Ticked "Include in Full DPS" in Path of Building'>
                      in Full DPS
                    </span>
                  )}
                </td>
                <td>
                  {g.needs_level != null ? (
                    <span className="warn-text">needs level {g.needs_level}</span>
                  ) : fullDps ? null : counts ? (
                    <span className="accent" title="The skill whose damage counts everywhere in the app">
                      DPS skill
                    </span>
                  ) : (
                    <button
                      className="linkbtn"
                      disabled={busy || treeRunning}
                      onClick={() => pick(g.label)}
                      title="Count this skill's DPS for the character instead"
                    >
                      use for DPS
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {err && <div className="error inline">{err}</div>}
      {!fullDps && (host ? createPortal(<GemAdvicePanel k={key} />, host) : <GemAdvicePanel k={key} />)}
    </div>
  );
}

const pct = (v: number | null | undefined) =>
  v == null ? "" : `${v >= 0 ? "+" : "−"}${Math.abs(v) < 10 ? Math.abs(v).toFixed(1) : Math.round(Math.abs(v))}%`;
/** Gains under this (in %) are shown as nothing. */
const SMALL = 0.05;
const SHOWN = 10;

/** Gem advice for the DPS skill, read from PoB for the character / tree / DPS skill in `k`. */
function GemAdvicePanel({ k }: { k: string }) {
  const [res, setRes] = useState<{ key: string; gems: GemAdvice | null; err: string | null } | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    if (res?.key === k) return;
    let live = true;
    api.pobGems().then(
      (g) => live && setRes({ key: k, gems: g, err: null }),
      (e) => live && setRes({ key: k, gems: null, err: String(e) }),
    );
    return () => {
      live = false;
    };
  }, [k]); // eslint-disable-line react-hooks/exhaustive-deps
  if (res?.key !== k) return <div className="muted small">Ranking support gems for the DPS skill…</div>;
  if (res.err || !res.gems) return <div className="muted small">Gem advice: {res.err}</div>;
  const g = res.gems;
  const a = g.active;
  const levelUp = a?.level_to != null && (a.level_pct ?? 0) > SMALL;
  const qualityUp = (a?.quality_pct ?? 0) > SMALL;
  const rows = all ? g.candidates : g.candidates.slice(0, SHOWN);
  // "In place of" only when some support has a place to take (a weakest support, or one of its family)
  const inPlaceCol = g.candidates.some((c) => (c.replaces ? c.replace_pct : c.swap_pct) != null);
  return (
    <section className="ch-gem-advice">
      <h3>Gems for {g.skill}</h3>
      {(levelUp || qualityUp) && (
        <div className="row">
          {levelUp && (
            <span>
              Level {a!.level} → {a!.level_to}: <b className="up">{pct(a!.level_pct)}</b> DPS
            </span>
          )}
          {qualityUp && (
            <span>
              Quality {a!.quality}% → 20%: <b className="up">{pct(a!.quality_pct)}</b> DPS
            </span>
          )}
        </div>
      )}
      {g.supports.length > 0 && (
        <div
          className="row ch-gem-worth"
          title="The DPS the skill loses without each support (Path of Building's calculation)"
        >
          <span className="muted">Its supports are worth</span>
          {g.supports.map((x) => (
            <span key={x.name} className={x.disabled ? "muted" : ""}>
              {x.name}{" "}
              <b className={(x.pct ?? 0) > SMALL ? "" : "muted"}>
                {x.disabled ? "off" : (x.pct ?? 0) > SMALL ? pct(x.pct) : "no DPS"}
              </b>
            </span>
          ))}
        </div>
      )}
      {g.candidates.length === 0 ? (
        <div className="muted">None of the {g.tried} support gems the character can use adds DPS to it.</div>
      ) : (
        <table className="ch-skill-table">
          <thead>
            <tr>
              <th>Support</th>
              <th className="num" title="Added as if the gem had a free socket">
                Added
              </th>
              {inPlaceCol && (
                <th
                  className="num"
                  title={
                    g.weakest
                      ? `Swapped in for ${g.weakest}, the support worth least now`
                      : "Swapped in for the lower tier it has"
                  }
                >
                  In place of
                </th>
              )}
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => {
              const inPlace = c.replaces ? c.replace_pct : c.swap_pct;
              return (
                <tr key={c.name}>
                  <td>{c.name}</td>
                  <td className="num">
                    {c.add_pct != null ? (
                      <b className="up">{pct(c.add_pct)}</b>
                    ) : (
                      <span
                        className="muted"
                        title={`One support of a kind per skill: it would take ${c.replaces}'s place`}
                      >
                        —
                      </span>
                    )}
                  </td>
                  {inPlaceCol && (
                    <td className="num">
                      {inPlace != null && (
                        <>
                          <span className={inPlace > SMALL ? "up" : "muted"}>{pct(inPlace)}</span>{" "}
                          <span className="muted">{c.replaces ?? g.weakest}</span>
                        </>
                      )}
                    </td>
                  )}
                  <td className="small">
                    {c.lineage && (
                      <span className="badge" title="A lineage support gem: a unique drop, usually traded">
                        lineage
                      </span>
                    )}
                    {c.used_by && (
                      <span className="muted" title="Another skill uses this support">
                        also on {c.used_by}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className="muted small">
        {g.candidates.length > SHOWN && (
          <>
            <button className="linkbtn" onClick={() => setAll(!all)}>
              {all ? "show fewer" : `show all ${g.candidates.length}`}
            </button>{" "}
          </>
        )}
        DPS by Path of Building, each support at the highest level your character allows; {g.tried} support gems tried.
        Mana and Spirit costs count only as far as PoB's DPS does.
      </div>
    </section>
  );
}
