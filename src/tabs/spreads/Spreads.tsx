import { useCallback, useEffect, useState } from "react";
import { fmtHourUtc } from "../../lib/format";
import type { Spreads as SpreadsData } from "../../api/spreads";
import { LoopDetail, RangeDetail } from "./FlipDetail";
import { SimpleSpreads } from "./SimpleSpreads";
import { SubNav } from "../../components/SubNav";
import type { LoopStrategy, RangeStrategy, Settings } from "./strategy";
import { dataAgeMin, loopKey, rangeKey } from "./spreadsShared";
import { setLeagueAge } from "./calibration";
import { ScreenerControls, ScreenerTables } from "./Screener";
import {
  useSpreadsSettings,
  useSpreadsData,
  usePref,
  useScreenerFilters,
  useScreenerRows,
  useStrategyChoices,
  type Sel,
  type StrategyChoices,
} from "./useSpreads";

export function Spreads({ league, refreshKey }: { league: string; refreshKey: number }) {
  const { data, error, loading } = useSpreadsData(league, refreshKey);
  // Which backtest table scales the displayed numbers: the launch one in a league's first days.
  setLeagueAge(data?.league_age_h);
  const fs = useSpreadsSettings(data);
  const { settings, checkMin } = fs;
  const filters = useScreenerFilters();
  const [advanced, setAdvanced] = usePref("flips.advanced", 0);
  // 0 flips, 1 loops (any other stored value shows flips).
  const [rawSimpleView, setSimpleView] = usePref("flips.simple.view", 0);
  const simpleView = rawSimpleView === 1 ? 1 : 0;
  const [category, setCategory] = useState("");
  const [sel, setSel] = useState<Sel>(null);
  // What the selected Simple card shows (its orders may be a filtered/sorted or faster/wider
  // pick rather than the best by div/h); the panel describes that, the Advanced view the best.
  const [shown, setShown] = useState<{ key: string | null; s: RangeStrategy | LoopStrategy | null }>({
    key: null,
    s: null,
  });
  // A selection from another league's data would point at the wrong markets.
  useEffect(() => setSel(null), [league]);
  const onShown = useCallback((key: string | null, s: RangeStrategy | LoopStrategy | null) => setShown({ key, s }), []);
  const name = (id: number) => data?.names[id] ?? `#${id}`;

  const choices = useStrategyChoices(data, fs);
  const rows = useScreenerRows(data, category, filters, choices, name);

  const nav = (
    <SpreadsNav
      advanced={!!advanced}
      simpleView={simpleView}
      onView={(v) => {
        setAdvanced(v === "advanced" ? 1 : 0);
        if (v !== "advanced") setSimpleView(v === "loops" ? 1 : 0);
      }}
      data={data}
      loading={loading}
    />
  );
  if (error)
    return (
      <>
        {nav}
        <div className="error">{error}</div>
      </>
    );
  if (!data)
    return (
      <>
        {nav}
        <div className="empty">{loading ? "Computing spreads…" : "No data yet. Press Sync."}</div>
      </>
    );

  const selKey = sel ? (sel.kind === "range" ? rangeKey(sel.row) : loopKey(sel.row)) : null;
  const aside = sel && (
    <DetailAside
      sel={sel}
      onClose={() => setSel(null)}
      league={league}
      data={data}
      name={name}
      choices={choices}
      shown={!advanced && shown.key === selKey ? shown.s : null}
      settings={settings}
      refreshKey={refreshKey}
    />
  );

  if (!advanced) {
    return (
      <>
        {nav}
        <main className={"spreads spreads-simple" + (sel ? " with-detail" : "")}>
          <div className="simple-wrap">
            <SimpleSpreads
              view={simpleView}
              onShown={onShown}
              data={data}
              name={name}
              settings={settings}
              rangeChoices={choices.rangeChoices}
              loopChoices={choices.loopChoices}
              order={fs.order}
              checkMin={checkMin}
              setCheckMin={fs.setCheckMin}
              minDivPerMGold={fs.minDivPerMGold}
              setMinDivPerMGold={fs.setMinDivPerMGold}
              selected={selKey}
              onSelect={(r) => setSel({ kind: "range", row: r })}
              onSelectLoop={(l) => setSel({ kind: "loop", row: l })}
            />
          </div>
          {aside}
        </main>
      </>
    );
  }

  return (
    <>
      {nav}
      <main className={"spreads" + (sel ? " with-detail" : "")}>
        <ScreenerControls
          f={filters}
          rows={rows}
          categories={data.categories}
          category={category}
          onCategory={setCategory}
          fs={fs}
        />
        <ScreenerTables
          advTable={filters.advTable}
          data={data}
          rows={rows}
          choices={choices}
          name={name}
          settings={settings}
          sel={sel}
          onSelect={setSel}
        />
        {aside}
      </main>
    </>
  );
}

type View = "spreads" | "loops" | "advanced";

/** The view switch (Spreads / Arbitrage / Screener) and the hour the data runs to. */
function SpreadsNav({
  advanced,
  simpleView,
  onView,
  data,
  loading,
}: {
  advanced: boolean;
  simpleView: 0 | 1;
  onView: (v: View) => void;
  data: SpreadsData | null;
  loading: boolean;
}) {
  return (
    <SubNav
      items={[
        ["spreads", "Spreads", "Two orders in one market: buy low, sell high, with the orders to place"],
        ["loops", "Arbitrage", "Three markets in a row that end with more than they started with"],
        ["advanced", "Screener", "Every spread and arbitrage route with all the numbers, in sortable tables"],
      ]}
      value={advanced ? "advanced" : simpleView === 1 ? "loops" : "spreads"}
      onChange={(v) => onView(v as View)}
    >
      {data ? (
        <span title="The newest hour of exchange data these numbers are built from">
          Market data to {fmtHourUtc(data.latest)}
          {loading ? " · refreshing…" : ""}
        </span>
      ) : loading ? (
        "refreshing…"
      ) : null}
    </SubNav>
  );
}

/** The detail panel of the market or arbitrage route picked. `shown`: what its Simple card shows, when that
 *  isn't the best by div/h. */
function DetailAside({
  sel,
  onClose,
  league,
  data,
  name,
  choices: { rangeChoices, loopChoices },
  shown,
  settings,
  refreshKey,
}: {
  sel: NonNullable<Sel>;
  onClose: () => void;
  league: string;
  data: SpreadsData;
  name: (id: number) => string;
  choices: StrategyChoices;
  shown: RangeStrategy | LoopStrategy | null;
  settings: Settings;
  refreshKey: number;
}) {
  return (
    <aside className="flip-detail">
      <button className="close" onClick={onClose} title="Close">
        ×
      </button>
      {sel.kind === "range" ? (
        <RangeDetail
          row={sel.row}
          league={league}
          name={name}
          choices={rangeChoices.get(rangeKey(sel.row)) ?? null}
          shown={shown && "bid" in shown ? shown : null}
          ladder={data.ladders[rangeKey(sel.row)] ?? null}
          ageMin={dataAgeMin(data.latest)}
          settings={settings}
          priceyDiv={data.value_div[data.ladders[rangeKey(sel.row)]?.pricey ?? sel.row.tod_item] ?? 0}
          cheapDiv={data.value_div[data.ladders[rangeKey(sel.row)]?.cheap ?? -1] ?? 0}
          refreshKey={refreshKey}
        />
      ) : (
        <LoopDetail
          row={sel.row}
          name={name}
          choices={loopChoices.get(loopKey(sel.row)) ?? null}
          shown={shown && "legs" in shown ? shown : null}
          settings={settings}
          valueDiv={data.value_div}
        />
      )}
    </aside>
  );
}
