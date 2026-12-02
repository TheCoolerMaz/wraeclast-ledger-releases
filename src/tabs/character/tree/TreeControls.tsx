// Tree view: the optimiser's controls: one card for the tree in use (the best tree at one level, from your
// tree or from scratch, what to aim for, the button), the run's status, and, folded, the advanced settings.
import { type ReactNode } from "react";
import type { PobBuild } from "../../../api/pob";
import type { TreeData, TreeProgress, TreeSkills } from "../../../api/tree";
import { dpsAliases } from "./treeView";
import { unusableSkillsText } from "../characterShared";
import { type Settings, GOALS, QUICK_SECONDS, fmt, quickLimit } from "./treeShared";

/** How the points a character has at its level are counted (PoB's formula). */
function availableTitle(d: TreeData): string {
  return (
    `${d.available} points at level ${d.level}, quest points included.\n\n` +
    `${d.level - 1} from levels + ${d.quest_points} from quests` +
    (d.extra_points ? ` + ${d.extra_points} granted` : "") +
    (d.weapon_points ? ` − ${d.weapon_points} for weapon-set points` : "")
  );
}

export function GoalPicker({
  settings,
  setSettings,
  disabled,
  limit = QUICK_SECONDS,
}: {
  settings: Settings;
  setSettings: (s: Settings) => void;
  disabled?: boolean;
  limit?: number;
}) {
  const goal = GOALS.find((g) => g.id === settings.goal) ?? GOALS[0];
  return (
    <div className="tree-goal">
      <span className="field-label">Aim for</span>
      <div className="tree-row">
        <div className="seg seg-fill">
          {GOALS.map((g) => (
            <button
              key={g.id}
              className={settings.goal === g.id ? "on" : ""}
              disabled={disabled}
              onClick={() => setSettings({ ...settings, goal: g.id })}
              title={g.text}
            >
              {g.label}
            </button>
          ))}
        </div>
      </div>
      <div className="muted small">{goal.text}</div>
      <div className="tree-row">
        <span className="field-label">Search</span>
        <div className="seg">
          <button
            className={settings.search === "quick" ? "on" : ""}
            disabled={disabled}
            onClick={() => setSettings({ ...settings, search: "quick" })}
            title={`Stops after about ${limit} s with the best tree so far. Good enough for most trees.`}
          >
            Quick
          </button>
          <button
            className={settings.search === "thorough" ? "on" : ""}
            disabled={disabled}
            onClick={() => setSettings({ ...settings, search: "thorough" })}
            title="Keeps going until nothing improves, using more of your CPU. Stop keeps the best so far."
          >
            Thorough
          </button>
        </div>
        <span className="muted small">{settings.search === "quick" ? `up to ${limit} s` : "until nothing helps"}</span>
      </div>
    </div>
  );
}

/** The optimiser for the tree in use (`from` names it): the best tree at one level, from your tree (every
 * node kept, the points you have at that level spent) or from scratch (the best whole tree there from the
 * class start), the aim, and the button, or the run's status while it runs. */
export function OptimiseCard({
  from,
  data,
  settings,
  setSettings,
  running,
  status,
  level,
  points,
  onRun,
  canRun,
}: {
  from: string;
  data: TreeData;
  settings: Settings;
  setSettings: (s: Settings) => void;
  running: boolean;
  /** The run's status, shown in place of the level and button while this card's run goes. */
  status: ReactNode | null;
  /** The level the tree is planned for, and the points the run places (from scratch: the whole tree's). */
  level: number;
  points: number;
  onRun: () => void;
  canRun: boolean;
}) {
  const scratch = settings.mode === "scratch";
  const set = (p: Partial<Settings>) => setSettings({ ...settings, ...p });
  return (
    <section className="tree-plan tree-opt">
      <div className="tree-opt-head">
        <h4>Optimise</h4>
        <div className="muted small">From {from}</div>
      </div>
      <div className="seg seg-fill" role="tablist">
        <button
          role="tab"
          aria-selected={!scratch}
          className={!scratch ? "on" : ""}
          disabled={running}
          onClick={() => set({ mode: "improve" })}
          title="Keep every node and spend the points you have at the level"
        >
          From your tree
        </button>
        <button
          role="tab"
          aria-selected={scratch}
          className={scratch ? "on" : ""}
          disabled={running}
          onClick={() => set({ mode: "scratch" })}
          title="The best whole tree for the level from your class start"
        >
          From scratch
        </button>
      </div>
      <div className="muted small">
        {scratch
          ? `The best ${points}-point tree for level ${level} from your class start: every point placed again.`
          : points > 0
            ? `Keeps every node and spends ${points} point${points === 1 ? "" : "s"}: what you have at level ${level} that the tree doesn't use yet.`
            : `Every point you have at level ${level} is on the tree: set a higher level to plan the next points.`}
      </div>
      <GoalPicker
        settings={settings}
        setSettings={setSettings}
        disabled={running}
        limit={quickLimit(scratch, data.level, level)}
      />
      {status ?? (
        <div className="tree-row">
          <label className="field-label" htmlFor="tree-level">
            Level
          </label>
          <input
            id="tree-level"
            className="num"
            value={settings.level != null && settings.level >= data.level ? settings.level : ""}
            placeholder={String(data.level)}
            title={
              `The character level to plan the tree for: ${data.level} (the tree's own) or higher.\n\n` +
              availableTitle(data)
            }
            onChange={(e) => {
              const v = e.target.value.replace(/[^0-9]/g, "");
              set({ level: v === "" ? null : Math.min(parseInt(v, 10), 100) });
            }}
          />
          <button
            className="primary"
            disabled={!canRun || points <= 0}
            onClick={onRun}
            title={
              scratch
                ? "A whole tree is searched: up to a minute on Quick"
                : "Only the new points are searched: seconds to a minute"
            }
          >
            Optimise
          </button>
        </div>
      )}
    </section>
  );
}

export function AdvancedSettings({
  settings,
  setSettings,
  build,
  data,
  skills,
  dpsSkill,
  setDpsSkill,
  dpsNow,
}: {
  settings: Settings;
  setSettings: (s: Settings) => void;
  build: PobBuild | null;
  data: TreeData | null;
  skills: TreeSkills | null;
  dpsSkill: number | null;
  setDpsSkill: (i: number) => void;
  dpsNow: number;
}) {
  const usesFull = (skills?.dps_stat ?? build?.dps_stat) === "FullDPS";
  // the PoB stats "DPS" already covers aren't offered again (Full DPS is 0 unless skills are ticked for it)
  const alias = dpsAliases(usesFull);
  const stats = (build?.stats ?? []).filter((d) => !alias.includes(d.stat));
  const unusable = (skills?.list ?? []).flatMap((g) =>
    g.needs_level != null ? [{ label: g.label, needs_level: g.needs_level }] : [],
  );
  const dpsName = usesFull
    ? "Full DPS"
    : (skills?.list.find((g) => g.index === dpsSkill)?.label ?? build?.main_skill ?? "main skill");
  const label = (s: string) =>
    s === "dps" ? `DPS (${dpsName})` : ((build?.stats ?? []).find((d) => d.stat === s)?.label ?? s);
  const options = (cur: string) => (
    <>
      <option value="dps">{label("dps")}</option>
      {!stats.some((d) => d.stat === cur) && cur !== "dps" && <option value={cur}>{label(cur)}</option>}
      {stats.map((d) => (
        <option key={d.stat} value={d.stat}>
          {d.label}
        </option>
      ))}
    </>
  );
  const set = (p: Partial<Settings>) => setSettings({ ...settings, ...p });
  const base = (s: string) => (s === "dps" ? dpsNow : build?.base[s]);
  return (
    <div className="tree-settings">
      {skills && (
        <div className="tree-row">
          <span className="field-label">DPS from</span>
          {skills.dps_stat === "FullDPS" ? (
            <span title='Skills ticked "Include in Full DPS" in Path of Building count together; the main skill doesn&apos;t matter'>
              Full DPS (
              {skills.list
                .filter((g) => g.full_dps)
                .map((g) => g.label)
                .join(", ")}
              )
            </span>
          ) : (
            <select
              value={dpsSkill ?? skills.main}
              onChange={(e) => setDpsSkill(Number(e.target.value))}
              title="The skill whose damage is optimised"
            >
              {skills.list.map((g) => (
                <option key={g.index} value={g.index}>
                  {g.label} · {fmt("dps", g.dps)} DPS{g.index === skills.main ? " (PoB main skill)" : ""}
                  {g.needs_level != null ? ` · needs level ${g.needs_level}` : ""}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      {skills && unusable.length > 0 && (
        <div className="note warn small">{unusableSkillsText(unusable, build?.level ?? null)}</div>
      )}
      {data && build && data.weapon_allowed != null && data.weapon_points > data.weapon_allowed && (
        <div className="note warn small">
          The build has {data.weapon_points} weapon-set points; at level {data.level} the quests have given{" "}
          {data.weapon_allowed} (weapon-set points come with the quest points). They're kept as in the build.
        </div>
      )}
      {settings.goal === "custom" ? (
        <>
          <h4 title="Equal weights make +10% of one stat worth the same as +10% of another">
            Maximise (weight × ratio to your build)
          </h4>
          {settings.weights.map((w, i) => (
            <div key={i} className="tree-row">
              <select
                value={w.stat}
                onChange={(e) =>
                  set({ weights: settings.weights.map((x, j) => (j === i ? { ...x, stat: e.target.value } : x)) })
                }
              >
                {options(w.stat)}
              </select>
              <input
                className="num"
                type="number"
                step="0.5"
                value={w.weight}
                onChange={(e) =>
                  set({
                    weights: settings.weights.map((x, j) =>
                      j === i ? { ...x, weight: Number(e.target.value) || 0 } : x,
                    ),
                  })
                }
              />
              {build && (base(w.stat) ?? 0) <= 0 && (
                <span
                  className="small tree-zero"
                  title="Your build has none of this now; if nothing on the tree raises it, this weight does nothing"
                >
                  0 now
                </span>
              )}
              <button
                className="linkbtn muted"
                onClick={() => set({ weights: settings.weights.filter((_, j) => j !== i) })}
              >
                ×
              </button>
            </div>
          ))}
          <button
            className="linkbtn small"
            onClick={() => set({ weights: [...settings.weights, { stat: "Life", weight: 1 }] })}
          >
            + stat
          </button>
        </>
      ) : (
        <div className="muted small">Weights come from the goal above; pick Custom to set your own.</div>
      )}
      <h4>Floors (at least)</h4>
      {settings.floors.map((f, i) => (
        <div key={i} className="tree-row">
          <select
            value={f.stat}
            onChange={(e) =>
              set({ floors: settings.floors.map((x, j) => (j === i ? { ...x, stat: e.target.value } : x)) })
            }
          >
            {options(f.stat)}
          </select>
          <input
            className="num"
            type="number"
            value={f.min}
            onChange={(e) =>
              set({ floors: settings.floors.map((x, j) => (j === i ? { ...x, min: Number(e.target.value) || 0 } : x)) })
            }
          />
          {build && <span className="muted small">now {fmt(f.stat, base(f.stat))}</span>}
          <button className="linkbtn muted" onClick={() => set({ floors: settings.floors.filter((_, j) => j !== i) })}>
            ×
          </button>
        </div>
      ))}
      <div className="tree-row">
        <button
          className="linkbtn small"
          onClick={() =>
            set({ floors: [...settings.floors, { stat: "Life", min: Math.round(build?.base.Life ?? 0) }] })
          }
        >
          + floor
        </button>
        {build && (
          <button
            className="linkbtn small"
            title="Fire, cold and lightning resistance at least what your build has now"
            onClick={() =>
              set({
                floors: [
                  ...settings.floors.filter((f) => !["FireResist", "ColdResist", "LightningResist"].includes(f.stat)),
                  ...["FireResist", "ColdResist", "LightningResist"].map((s) => ({
                    stat: s,
                    min: Math.round(build.base[s] ?? 0),
                  })),
                ],
              })
            }
          >
            keep resistances
          </button>
        )}
      </div>
      <label className="tree-row">
        <input type="checkbox" checked={settings.attributes} onChange={(e) => set({ attributes: e.target.checked })} />
        <span>Meet attribute requirements (gear and gems, from PoB)</span>
      </label>
    </div>
  );
}

const PHASES: Record<string, string> = {
  connect: "connecting required nodes",
  gains: "scoring single nodes",
  grow: "adding the best paths",
  improve: "trying swaps",
  rework: "reworking branches",
  done: "finishing",
};

/** While a run goes: what it's doing in words, the best score so far and when it last improved, Stop. */
export function RunStatus({
  progress,
  bp,
  best,
  limit,
  onStop,
}: {
  progress: TreeProgress | null;
  /** The level the run plans for, when it isn't the tree's own. */
  bp: { level: number } | null;
  best: { score: number; at: number; first: number } | null;
  limit?: number;
  onStop: () => void;
}) {
  const since = progress && best ? Math.max(progress.seconds - best.at, 0) : 0;
  return (
    <section className="tree-plan tree-running">
      <div className="tree-row">
        <button onClick={onStop} title="Stop and keep the best tree found so far">
          Stop
        </button>
        <span className="small">
          {bp ? `Planning for level ${bp.level}` : "Searching"}
          {progress ? `: ${PHASES[progress.phase] ?? progress.phase}` : "…"}
        </span>
      </div>
      {progress && (
        <div className="muted small">
          {progress.seconds.toFixed(0)} s{limit ? ` of ~${limit}` : ""} · {progress.evals.toLocaleString()} PoB calcs
          {best
            ? ` · best score ${best.score.toFixed(3)} (from ${best.first.toFixed(3)}), last improved ${since < 1 ? "just now" : `${since.toFixed(0)} s ago`}`
            : ""}
        </div>
      )}
      <div className="muted small">Stop keeps the best tree found so far.</div>
    </section>
  );
}
