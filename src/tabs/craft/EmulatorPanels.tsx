// The Craft tab's smaller parts: the crafting data's status line, and the emulator's Base block, settings,
// desecrated reveal, item actions with the paste box, and what the item has used.
import { copyText } from "../../lib/clipboard";
import { fmtPrice } from "../../lib/format";
import { prefs } from "../../lib/prefs";
import { looksLikeItem } from "../../api/trade";
import type { CraftStatus } from "../../api/craft";
import type { Download } from "../../lib/dataDownload";
import { CurIcon } from "../../components/icons";
import { NotablePicks } from "./AnointPicker";
import { BaseSelect, TypeSelect } from "./BaseTypeSelect";
import { PutOnPlan } from "./PutOnPlan";
import {
  ASSUMPTIONS,
  grantedName,
  grantedSkills,
  itemGranted,
  itemText,
  LORD_OMEN,
  lordOf,
  WEIGHT_FLAG_TEXT,
  withGranted,
  withNotables,
  type BaseGroup,
  type Item,
  type Lord,
  type RevealOption,
  type Settings,
} from "./craftSim";
import type { EmulatorItem, HistoryEntry, PoolPick, Spent } from "./useEmulatorItem";

/** The crafting data's age (or how much is missing) and its Download / Update button. */
export function CraftDataStatus({
  status,
  dl,
  busy,
  onDownload,
}: {
  status: CraftStatus;
  dl: Download;
  busy: boolean;
  onDownload: () => void;
}) {
  return (
    <>
      {status.present ? (
        <>
          poe2db data, oldest page{" "}
          {status.age_days != null
            ? `${status.age_days < 1 ? "from today" : `${Math.floor(status.age_days)} d old`}`
            : "?"}
          .
        </>
      ) : (
        <>
          Crafting data isn't downloaded yet ({status.total - status.due} of {status.total} files).
        </>
      )}
      {status.can_refresh && (
        <button
          onClick={onDownload}
          disabled={busy}
          title={`Download the crafting data (about ${Math.ceil((status.due * 5) / 60)} min)`}
        >
          {busy
            ? dl.total
              ? `Downloading ${dl.done} of ${dl.total}…`
              : "Downloading…"
            : status.present
              ? `Update (${status.due})`
              : "Download crafting data"}
        </button>
      )}
    </>
  );
}

/** The Base block: base type, base, the skill it grants or the notables it allocates (they move the price),
 * item level. */
export function BasePanel({
  groups,
  pick,
  item,
  setItem,
}: {
  groups: BaseGroup[];
  pick: PoolPick;
  item: Item | null;
  setItem: (it: Item) => void;
}) {
  const { poolId, setPoolId, pool, baseItem, setBaseName, ilvl, setIlvl } = pick;
  return (
    <div className="cr-block">
      <div className="cr-label">Base</div>
      <TypeSelect groups={groups} poolId={poolId} onPick={setPoolId} />
      <BaseSelect
        groups={groups}
        poolId={poolId}
        items={pool?.base.items ?? []}
        value={baseItem?.name ?? ""}
        order="asc"
        onPick={(id, name) => (setPoolId(id), setBaseName(name))}
      />
      {baseItem && item && grantedSkills(baseItem).length > 0 && (
        <label
          className="row"
          title="Which skill this base grants. It can't be changed, but it moves the price: pick yours."
        >
          <span className="field-label">Grants</span>
          <select
            value={itemGranted(item) ?? ""}
            onChange={(e) => {
              prefs.setStr(`craft.granted.${baseItem.name}`, e.target.value);
              setItem(withGranted(item, e.target.value));
            }}
          >
            {grantedSkills(baseItem).map((g) => (
              <option key={g} value={g}>
                {grantedName(g)}
              </option>
            ))}
          </select>
        </label>
      )}
      {baseItem && item?.notables?.length && pool?.anoints?.length ? (
        <div
          className="row"
          title="This base comes with two random notables. They can't be changed, but they move the price: type yours."
        >
          <span className="field-label">Allocates</span>
          <NotablePicks
            anoints={pool.anoints}
            values={item.notables}
            onPick={(i, n) => {
              const next = item.notables!.map((x, j) => (j === i ? n : x));
              prefs.setJson(`craft.notables.${baseItem.name}`, next);
              setItem(withNotables(pool, item, next));
            }}
          />
        </div>
      ) : null}
      <label className="row">
        <span className="field-label">Item level</span>
        <input
          type="number"
          min={1}
          max={100}
          value={ilvl}
          onChange={(e) => setIlvl(Math.max(1, Math.min(100, Number(e.target.value) || 1)))}
          style={{ width: 72 }}
        />
      </label>
    </div>
  );
}

/** Settings and assumptions: the unknown weights and the Vaal odds the emulator uses. */
export function EmulatorSettings({ cfg, setCfg }: { cfg: Settings; setCfg: (cfg: Settings) => void }) {
  return (
    <details className="cr-block">
      <summary>Settings and assumptions</summary>
      <label
        className="numin"
        title="poe2db lists desecrated-only mods at weight 1; this is the weight each gets in reveal options"
      >
        Desecrated mod weight
        <input
          type="number"
          min={0}
          value={cfg.desecratedWeight}
          onChange={(e) => setCfg({ ...cfg, desecratedWeight: Math.max(0, Number(e.target.value) || 0) })}
          style={{ width: 80 }}
        />
      </label>
      <label className="numin" title="The weight each otherworldly mod gets (unknown in the data)">
        Otherworldly mod weight
        <input
          type="number"
          min={0}
          value={cfg.otherworldlyWeight ?? 1000}
          onChange={(e) => setCfg({ ...cfg, otherworldlyWeight: Math.max(0, Number(e.target.value) || 0) })}
          style={{ width: 80 }}
        />
      </label>
      <div className="numin">Vaal odds (none / reroll / enchant / socket)</div>
      <div className="cr-vaal">
        {cfg.vaalOdds.map((v, i) => (
          <input
            key={i}
            type="number"
            min={0}
            value={v}
            onChange={(e) => {
              const o = [...cfg.vaalOdds] as Settings["vaalOdds"];
              o[i] = Math.max(0, Number(e.target.value) || 0);
              setCfg({ ...cfg, vaalOdds: o });
            }}
          />
        ))}
      </div>
      <ul className="cr-assume muted">
        {ASSUMPTIONS.map((a) => (
          <li key={a}>{a}</li>
        ))}
      </ul>
    </details>
  );
}

/** Mod text with each `#` shown as its range: "+(100–119) to maximum Life". */
const rangeText = (m: { text: string; ranges: [number, number][] }) => {
  let i = 0;
  return m.text.replace(/#/g, () => {
    const r = m.ranges[i++];
    return r ? (r[0] === r[1] ? String(r[0]) : `(${r[0]}–${r[1]})`) : "#";
  });
};

/** Revealing the desecrated mod: a lord omen, Omen of Abyssal Echoes (one reroll of the three), the options. */
export function RevealPanel({ emu }: { emu: EmulatorItem }) {
  const { lord, setLord, echoOmen, setEchoOmen, revealOpts, echoes, drawReveal, choose } = emu;
  return (
    <div className="cr-reveal">
      <div className="cr-label">Reveal the desecrated mod</div>
      <div className="cr-row">
        <select value={lord} onChange={(e) => setLord(e.target.value as Lord | "")}>
          <option value="">No lord omen</option>
          {(Object.keys(LORD_OMEN) as Lord[]).map((l) => (
            <option key={l} value={l}>
              {LORD_OMEN[l]} ({l})
            </option>
          ))}
        </select>
        <label className="check small-label" title="Must be active before the reveal; it's used up either way">
          <input
            type="checkbox"
            checked={echoOmen}
            disabled={!!revealOpts}
            onChange={(e) => setEchoOmen(e.target.checked)}
          />{" "}
          Omen of Abyssal Echoes
        </label>
        <button onClick={() => drawReveal(false)} disabled={!!revealOpts}>
          Reveal
        </button>
        {revealOpts && echoOmen && !echoes && (
          <button
            onClick={() => drawReveal(true)}
            title="Draw three new options once (the Omen of Abyssal Echoes is already active)"
          >
            Reroll (Abyssal Echoes)
          </button>
        )}
      </div>
      {revealOpts && (
        <div className="cr-opts">
          {revealOpts.length === 0 && <div className="muted">No mod fits this slot.</div>}
          {revealOpts.map((o: RevealOption, i) => (
            <button key={i} className="cr-opt" onClick={() => choose(o)}>
              <span className="muted">T{o.m.tier}</span> {rangeText(o.m)}
              {lordOf(o.m) && <span className="badge">{lordOf(o.m)}</span>}
              {o.otherworldly ? (
                <span className="badge cr-wflag" title={WEIGHT_FLAG_TEXT.otherworldly}>
                  otherworldly ?
                </span>
              ) : (
                o.desecratedOnly && (
                  <span className="badge cr-wflag" title={WEIGHT_FLAG_TEXT.desecrated}>
                    desecrated ?
                  </span>
                )
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The item's actions (price check, copy, undo, start over, put on a plan) and the paste box. */
export function ItemActions({
  emu,
  unrevealed,
  onPriceCheck,
  pasteText,
  setPasteText,
  pasteItem,
}: {
  emu: EmulatorItem;
  unrevealed: boolean;
  onPriceCheck: (text: string) => void;
  pasteText: string;
  setPasteText: (t: string) => void;
  pasteItem: (text: string) => void;
}) {
  const { item, history, undo, startOver, pasteNote } = emu;
  return (
    <>
      <div className="cr-row cr-main-actions">
        <button
          className="primary"
          disabled={!item || unrevealed}
          onClick={() => item && onPriceCheck(itemText(item))}
          title="Fill the Trade tab's filters from this item (nothing is searched yet)"
        >
          Price check on Trade tab
        </button>
        <button
          disabled={!item}
          onClick={() => item && copyText(itemText(item))}
          title="Copy the item as advanced item text"
        >
          Copy item text
        </button>
        <button disabled={!history.length} onClick={undo}>
          Undo
        </button>
        <button onClick={startOver}>Start over</button>
        {item && !unrevealed && <PutOnPlan text={itemText(item)} />}
      </div>
      <div className="cr-paste">
        <textarea
          className="rc-paste"
          rows={1}
          value={pasteText}
          spellCheck={false}
          placeholder="Paste an item from the game to craft on it (Ctrl+V)"
          title="Paste an item copied in game (Ctrl+Alt+C) to craft on it"
          onChange={(e) => {
            const t = e.target.value;
            setPasteText(t);
            if (looksLikeItem(t)) pasteItem(t);
          }}
        />
        {pasteNote && <div className="muted small-label">{pasteNote}</div>}
      </div>
    </>
  );
}

/** What the item has used, priced, and its last 40 steps (a guided "Play on" can take thousands; the rest
 * folded). */
export function SpentPanel({
  history,
  spent,
  icons,
}: {
  history: HistoryEntry[];
  spent: Spent;
  icons: Record<string, string>;
}) {
  return (
    <div className="cr-spent">
      <div className="cr-label">
        Used{history.length ? ` · ${history.length} step${history.length === 1 ? "" : "s"}` : ""}
        {spent.counts.length > 0 && (
          <span className="cr-total">
            {" "}
            · {fmtPrice(spent.div)} div{spent.missing.length ? " + unpriced" : ""}
          </span>
        )}
      </div>
      {spent.counts.length === 0 && (
        <div className="muted small-label">Nothing yet. Prices come from the Currency Exchange valuation (24 h).</div>
      )}
      {spent.counts.map(([n, c]) => (
        <div key={n} className="cr-used">
          <span>
            <CurIcon name={n} icons={icons} size={18} /> {c} × {n}
          </span>
          <span className="muted">
            {spent.priceOf(n) != null ? `${fmtPrice(spent.priceOf(n)! * c)} div` : "no exchange price"}
          </span>
        </div>
      ))}
      {history.length > 0 && (
        // The last 40 steps (a guided "Play on" can take thousands); the rest folded.
        <ol className="cr-history muted" start={Math.max(1, history.length - 39)}>
          {history.length > 40 && <li className="cr-history-more">… {history.length - 40} earlier steps</li>}
          {history.slice(-40).map((h, i) => (
            <li key={i}>{h.label}</li>
          ))}
        </ol>
      )}
    </div>
  );
}
