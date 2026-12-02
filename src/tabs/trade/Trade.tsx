// Trade tab, laid out like the in-game Market panel: a left panel with the search box, the
// listing status and the filter groups (rendered from the trade site's own data/filters), and
// a right panel with the results as item cards. One FilterState (trade/filters.rs) is edited by
// the left panel, started from by a name search, and filled in by a pasted item; the query is
// built from it in Rust. Requests go out only on Search / Enter / paste / "Load 10 more".
import { BuildLine } from "./TradeBuild";
import { FindBestPanel } from "./TradeFindBest";
import { tradeBlock, useTradeLimits } from "../../lib/tradeLimits";
import { FilterGroups, PasteNotes, PastedItem, SearchActions, SearchForm } from "./TradeSearchPanel";
import { TradeResults } from "./TradeResults";
import { useBuildScores, usePutOnPlan, useTradeData, useTradeQuery, useTradeSearch, type Incoming } from "./useTrade";

export function Trade({
  league,
  onCharacter,
  incoming,
}: {
  league: string;
  onCharacter: () => void;
  /** Item text from the Craft tab: price-checked like a paste (fills the filters, no search). */
  incoming?: Incoming;
}) {
  const [limits, refreshLimits] = useTradeLimits();
  const scoring = useBuildScores();
  const { pob, setPob, build, refreshPob } = scoring;
  const putting = usePutOnPlan(pob, setPob);
  const { data, defs, items, dataDl, dataErr, downloadData } = useTradeData(refreshLimits);
  // The limiter line ticks while something waits / is blocked (useTradeLimits, local state only).
  const searchBlock = tradeBlock(limits, ["search", "fetch"]);
  const fetchBlock = tradeBlock(limits, ["fetch"]);
  const dataBlock = tradeBlock(limits, ["data"]);
  const search = useTradeSearch({
    league,
    refreshLimits,
    scoreIds: scoring.scoreIds,
    rowsRef: scoring.rowsRef,
    setScores: scoring.setScores,
  });
  const { busy, setErr, runSearch, openOnSite } = search;
  const query = useTradeQuery(league, incoming, search);
  const { state, setState, pc, clearAll } = query;

  // The trade site refuses weighted sums without a login: such a search only opens
  // on the site, it's never sent from here (it would spend a request on a refusal).
  const weighted = state.stats.some(
    (g) => g.enabled && g.type === "weight" && g.rows.some((r) => r.enabled && r.ids.length > 0),
  );
  const canSearch = busy === "" && !!league && !weighted && !searchBlock;

  return (
    <main className="trade">
      <aside className="tp-left">
        <div className="tp-top fields">
          <BuildLine status={pob} onCharacter={onCharacter} onPicked={refreshPob} />
          {build && (
            <FindBestPanel
              build={build}
              character={pob?.character ?? null}
              onFound={query.onFound}
              onError={setErr}
              onDpsSkill={refreshPob}
            />
          )}
          {pc && pc.item && (
            <PastedItem pc={pc} onReset={() => setState({ ...pc.state, status: state.status })} onClear={clearAll} />
          )}
          <SearchForm
            state={state}
            onState={setState}
            items={items}
            defs={defs}
            onSubmit={() => {
              if (canSearch) runSearch(state);
            }}
          />
          {pc && (pc.notes.length > 0 || pc.exchange_div != null) && <PasteNotes pc={pc} />}
        </div>

        <FilterGroups defs={defs} state={state} onState={setState} />

        <SearchActions
          busy={busy}
          canSearch={canSearch}
          weighted={weighted}
          searchBlock={searchBlock}
          league={league}
          limits={limits}
          onSearch={() => runSearch(state)}
          onOpenOnSite={() => openOnSite(state)}
          onClear={clearAll}
          data={data}
          downloading={dataDl.running}
          dataBlock={dataBlock}
          onDownload={downloadData}
          dataErr={dataErr}
        />
      </aside>

      <TradeResults
        league={league}
        search={search}
        query={query}
        scoring={scoring}
        putting={putting}
        fetchBlock={fetchBlock}
      />
    </main>
  );
}
