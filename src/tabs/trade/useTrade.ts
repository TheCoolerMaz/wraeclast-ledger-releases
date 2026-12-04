// Trade tab state: the build listings are scored against, the trade site's local data, the search and
// its listings, and the filter state with the pasted item it was filled from.
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { prefs } from "../../lib/prefs";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  looksLikeItem,
  type FilterDefs,
  type FilterState,
  type ListingRow,
  type PriceCheck,
  type TradeDataStatus,
  type TradeItemEntry,
  type TradeSearchOut,
} from "../../api/trade";
import type { FindBestOut, PobScore, PobStatus } from "../../api/pob";
import { downloadTradeData, onDownloadEnd, useDownloads } from "../../lib/dataDownload";
import type { PriceFocus } from "../craft/recipes/craftRecipes";
import { defaultState } from "./TradeFilters";
import { PRICE_SORT, type PutOn, type SortMode } from "./TradeBuild";
import { applyFocus } from "./priceFocus";

/** Listings fetched per request. */
export const PAGE = 10;

/** Item text from the Craft tab: price-checked like a paste (fills the filters, no search). */
export type Incoming = { text: string; n: number; focus?: PriceFocus | null } | null;

/** A backend call can't outlive this (HTTP timeout 12 s + limiter wait); if it somehow does,
 *  the panel must not stay busy. The request itself is not retried. */
function withTimeout<T>(p: Promise<T>, ms = 20000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("The trade request timed out. Nothing was retried.")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Build-aware results (local Path of Building process). The build is set on the Character tab
 *  (the one thing kept on disk); scores live with the loaded rows only. */
export function useBuildScores() {
  const [pob, setPob] = useState<PobStatus | null>(null);
  const [scores, setScores] = useState<Record<string, PobScore>>({});
  const [sortStat, setSortStat] = useState<string>(() => prefs.getStr("trade.pob.sort") ?? "");
  const [sortMode, setSortMode] = useState<SortMode>(() =>
    prefs.getStr("trade.pob.mode") === "perdiv" ? "perdiv" : "gain",
  );
  const build = pob?.build ?? null;
  const buildRef = useRef(build);
  buildRef.current = build;
  useEffect(() => {
    api.pobStatus().then(setPob, (e) => setPob({ problem: null, build: null, error: String(e) }));
  }, []);
  /** Scores listings against the build (local). Ids already scored are skipped unless `fresh`. */
  const scoreIds = useCallback(async (ids: string[], fresh = false) => {
    if (!buildRef.current || ids.length === 0) return;
    try {
      const got = await api.pobScore(ids);
      setScores((old) => {
        const next = fresh ? {} : { ...old };
        for (const s of got) next[s.id] = s;
        return next;
      });
    } catch (e) {
      setScores((old) => {
        const next = fresh ? {} : { ...old };
        for (const id of ids) next[id] = { id, text: null, slots: [], error: String(e) };
        return next;
      });
    }
  }, []);
  // The listings loaded (the search sets them), scored again when the build changes.
  const rowsRef = useRef<ListingRow[]>([]);
  // The saved build, once PoB has started, scores what's loaded.
  useEffect(() => {
    setScores({});
    if (build)
      scoreIds(
        rowsRef.current.map((r) => r.id),
        true,
      );
  }, [build, scoreIds]);
  const effSort = build
    ? sortStat && (sortStat === PRICE_SORT || build.stats.some((s) => s.stat === sortStat))
      ? sortStat
      : build.dps_stat
    : PRICE_SORT;
  /** Reads the build again (another one picked, or its DPS skill changed). */
  const refreshPob = () =>
    api.pobStatus().then(setPob, (e) => setPob({ problem: null, build: null, error: String(e) }));
  const onSortStat = (v: string) => {
    setSortStat(v);
    prefs.setStr("trade.pob.sort", v);
  };
  const onSortMode = (m: SortMode) => {
    setSortMode(m);
    prefs.setStr("trade.pob.mode", m);
  };
  return {
    pob,
    setPob,
    build,
    scores,
    setScores,
    scoreIds,
    rowsRef,
    effSort,
    sortMode,
    onSortStat,
    onSortMode,
    refreshPob,
  };
}

/** "put on" under a listing: the listing put on the active plan. Its build changes, so every listing is
 *  scored again. */
export function usePutOnPlan(pob: PobStatus | null, setPob: (p: PobStatus) => void) {
  const [putting, setPutting] = useState(false);
  const [putMsg, setPutMsg] = useState<string | null>(null);
  const plan = pob?.character?.kind === "plan" ? pob.character : null;
  const putOn = (id: string): PutOn | undefined =>
    plan
      ? {
          plan: plan.name,
          busy: putting,
          onPut: async (slot) => {
            setPutting(true);
            setPutMsg(null);
            try {
              await api.characterEquip(plan.id, slot, { listing: id });
              setPutMsg(`Put in ${plan.name}'s ${slot}: listings are compared with it now.`);
              setPob(await api.pobStatus());
            } catch (e) {
              setPutMsg(`Couldn't put it on ${plan.name}: ${e}`);
            } finally {
              setPutting(false);
            }
          },
        }
      : undefined;
  return { putMsg, setPutMsg, putOn };
}

/** The trade site's data on disk (item names, stats, filters) and its download, shared with the first-run
 *  dialog (dataDownload.ts). */
export function useTradeData(refreshLimits: () => void) {
  const [data, setData] = useState<TradeDataStatus | null>(null);
  const [defs, setDefs] = useState<FilterDefs | null>(null);
  const [items, setItems] = useState<TradeItemEntry[] | null>(null);
  const [dataErr, setDataErr] = useState<string | null>(null);
  const refreshLocal = useCallback(() => {
    // All local: disk cache and limiter state, no network.
    api.tradeDataStatus().then(setData, () => {});
    api.tradeFilterDefs().then(setDefs, () => {});
    api.tradeItems().then(setItems, () => {});
  }, []);
  useEffect(refreshLocal, [refreshLocal]);
  const dataDl = useDownloads().trade;
  useEffect(() => onDownloadEnd("trade", () => (refreshLocal(), refreshLimits())), [refreshLocal, refreshLimits]);
  const downloadData = () => {
    setDataErr(null);
    downloadTradeData().catch((e) => setDataErr(String(e)));
  };
  return { data, defs, items, dataDl, dataErr, downloadData };
}

/** The search: one search request, then fetches of 10 listings at a time. `busy` says which request is out
 *  (or that a paste is being read). */
export function useTradeSearch({
  league,
  refreshLimits,
  scoreIds,
  rowsRef,
  setScores,
}: {
  league: string;
  refreshLimits: () => void;
  scoreIds: (ids: string[], fresh?: boolean) => Promise<void>;
  rowsRef: { current: ListingRow[] };
  setScores: (s: Record<string, PobScore>) => void;
}) {
  const [busy, setBusy] = useState<"" | "search" | "fetch" | "paste">("");
  const [result, setResult] = useState<TradeSearchOut | null>(null);
  const [rows, setRows] = useState<ListingRow[]>([]);
  // Ids of the current search already fetched: a fetch drops sold / removed listings, so the next
  // page starts here, not at rows.length (which would overlap pages and never run out).
  const [asked, setAsked] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  // Results are priced in the league they were searched in: its later pages are fetched with that league,
  // a switch clears them, and answers that arrive after a switch are dropped.
  const leagueNow = useRef(league);
  leagueNow.current = league;
  const searchedIn = useRef(league);
  const shownLeague = useRef(league);
  useEffect(() => {
    if (shownLeague.current === league) return;
    shownLeague.current = league;
    setResult(null);
    setRows([]);
    rowsRef.current = [];
    setScores({});
    setAsked(0);
    setErr(null);
  }, [league]); // eslint-disable-line react-hooks/exhaustive-deps

  /** One fetch request: the next 10 listings of the current search, in the league it was searched in. */
  const fetchMore = async (r: TradeSearchOut, have: ListingRow[], from: number) => {
    const inLeague = searchedIn.current;
    if (inLeague !== leagueNow.current) {
      setBusy("");
      return;
    }
    const ids = r.ids.slice(from, from + PAGE);
    setAsked(from);
    if (!ids.length) {
      // A search with no results has nothing to fetch: the panel must still come out of "busy".
      setBusy("");
      refreshLimits();
      return;
    }
    setBusy("fetch");
    try {
      const seen = new Set(have.map((x) => x.id));
      const fetched = await withTimeout(api.tradeFetch(inLeague, r.query_id, ids));
      if (leagueNow.current !== inLeague) return;
      const got = fetched.filter((g) => !seen.has(g.id) && (seen.add(g.id), true));
      setAsked(from + ids.length);
      const all = [...have, ...got];
      rowsRef.current = all;
      setRows(all);
      scoreIds(got.map((g) => g.id));
    } catch (e) {
      if (leagueNow.current === inLeague) setErr(String(e));
    } finally {
      setBusy("");
      refreshLimits();
    }
  };

  /** Opens these filters on the trade site in the browser (signed in there, so complex
   *  searches run under the account's limits). This app sends no request. */
  const openOnSite = async (st: FilterState) => {
    try {
      await openUrl(await api.tradeLink(league, st));
    } catch (e) {
      setErr(String(e));
    }
  };

  /** One search request, then one fetch of the cheapest 10. */
  const runSearch = async (st: FilterState) => {
    if (!league) {
      setErr("No league selected.");
      return;
    }
    setBusy("search");
    setErr(null);
    setRows([]);
    rowsRef.current = [];
    setScores({});
    setResult(null);
    const inLeague = league;
    searchedIn.current = inLeague;
    let r: TradeSearchOut;
    try {
      r = await withTimeout(api.tradeSearch(inLeague, st));
      if (leagueNow.current !== inLeague) {
        setBusy("");
        refreshLimits();
        return;
      }
      setResult(r);
    } catch (e) {
      // Limiter refusals and site errors land here; the filters stay so Search can be pressed again.
      if (leagueNow.current === inLeague) setErr(String(e));
      setBusy("");
      refreshLimits();
      return;
    }
    await fetchMore(r, [], 0);
  };
  return {
    busy,
    setBusy,
    busyRef,
    result,
    setResult,
    rows,
    setRows,
    asked,
    err,
    setErr,
    fetchMore,
    openOnSite,
    runSearch,
  };
}
export type TradeSearch = ReturnType<typeof useTradeSearch>;

/** The last handed-over item already price-checked (the Trade tab remounts on every visit). */
let lastIncoming = 0;

/** The one filter state, the pasted item it was filled from (memory only) and Find best's last weights,
 *  whose weighted search is in `state`. A paste only fills the filters: no request goes out until Search is
 *  pressed, so an over-complex item can go straight to the trade site instead. */
export function useTradeQuery(league: string, incoming: Incoming | undefined, search: TradeSearch) {
  const { busy, busyRef, setBusy, setErr, setRows, setResult } = search;
  const [state, setState] = useState<FilterState>(() => defaultState());
  const [pc, setPc] = useState<PriceCheck | null>(null);
  // The checked item came from the Craft tab (its tier ranges are poe2db's, checked against listings).
  const [fromCraft, setFromCraft] = useState(false);
  const [find, setFind] = useState<FindBestOut | null>(null);

  // The clipboard is only read through this event (one Ctrl+V), never on a timer.
  const statusRef = useRef(state.status);
  statusRef.current = state.status;
  const priceCheckText = useCallback(
    async (t: string, focus?: PriceFocus | null, craft = false) => {
      if (busyRef.current !== "") {
        setErr(
          craft
            ? "Still busy with the last request: the item from the Craft tab is checked when it's done."
            : "Still busy with the last request: paste again when it's done.",
        );
        return false;
      }
      setErr(null);
      setBusy("paste");
      try {
        const r = await api.tradePriceCheck(t, league);
        let st = { ...r.state, status: statusRef.current };
        if (focus) {
          // A premade recipe's item: search only the mods its price rests on (craftRecipes keyMods).
          const f = applyFocus(st, focus);
          st = f.state;
          r.notes = [
            `${focus.note}: ${f.kept} line${f.kept === 1 ? "" : "s"} ticked, the rest unticked.`,
            ...(f.missing.length ? [`Key lines not found in the parsed item: ${f.missing.join("; ")}.`] : []),
            ...r.notes,
          ];
        }
        // "reset" goes back to this (with a recipe's focus applied), not the raw paste
        setPc({ ...r, state: st });
        setFind(null);
        setFromCraft(craft);
        setState(st);
        // Results of the previous search don't belong to this item.
        setRows([]);
        setResult(null);
        setBusy("");
      } catch (e) {
        setBusy("");
        setErr(String(e));
      }
      return true;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [league],
  );
  useEffect(() => {
    // Marked seen only once its check starts: one sent while a search runs would be dropped for good,
    // and a hand-off can't be pasted again; it's tried again when the request ends.
    if (incoming && incoming.n !== lastIncoming && busy === "" && busyRef.current === "") {
      lastIncoming = incoming.n;
      priceCheckText(incoming.text, incoming.focus, true);
    }
  }, [incoming, priceCheckText, busy]);
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const t = e.clipboardData?.getData("text/plain") ?? "";
      // Text that isn't an item pastes normally (e.g. into the search box).
      if (!looksLikeItem(t)) return;
      e.preventDefault();
      priceCheckText(t);
    };
    // WebKit (Tauri on Linux) only runs Ctrl+V outside an editable field when a `beforepaste`
    // handler cancels that event (Editor::canDHTMLPaste); Chromium fires `paste` regardless.
    const onBeforePaste = (e: Event) => {
      const el = e.target instanceof HTMLElement ? e.target : null;
      if (
        !el ||
        !(el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")
      )
        e.preventDefault();
    };
    document.addEventListener("paste", onPaste);
    document.addEventListener("beforepaste", onBeforePaste);
    return () => {
      document.removeEventListener("paste", onPaste);
      document.removeEventListener("beforepaste", onBeforePaste);
    };
  }, [priceCheckText]);

  /** Find best's answer: its weighted search replaces the filters and the pasted item. */
  const onFound = (o: FindBestOut) => {
    setState({ ...o.state, status: state.status });
    setFind(o);
    setPc(null);
    setFromCraft(false);
    setRows([]);
    setResult(null);
    setErr(null);
  };

  const clearAll = () => {
    setFind(null);
    setState(defaultState(state.status));
    setPc(null);
    setErr(null);
  };
  return { state, setState, pc, fromCraft, find, setFind, onFound, clearAll };
}
