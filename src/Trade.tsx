// Trade tab, laid out like the in-game Market panel: a left panel with the search box, the
// listing status and the filter groups (rendered from the trade site's own data/filters), and
// a right panel with the results as item cards. One FilterState (trade/filters.rs) is edited by
// the left panel, started from by a name search, and filled in by a pasted item; the query is
// built from it in Rust. Requests go out only on Search / Enter / paste / "Load 10 more".
import { ItemCard, CardSection, CardLine, type ItemRarity, type LineKind } from "./ItemCard";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  fmtPrice,
  looksLikeItem,
  prefs,
  type FilterDefs,
  type FilterState,
  type ListingRow,
  type ParsedItem,
  type PolicyView,
  type PriceCheck,
  type SearchStatus,
  type TradeDataStatus,
  type TradeItemEntry,
  type TradeSearchOut,
} from "./api";
import { openUrl } from "@tauri-apps/plugin-opener";
import { defaultState, FilterGroupView, StatFiltersView } from "./TradeFilters";
import { BuildLine, PRICE_SORT, ScoreLine, SortPicker, sortRows, type PutOn, type SortMode } from "./TradeBuild";
import type { FindBestOut, PobBuild, PobScore, PobStatus } from "./api";
import { downloadTradeData, onDownloadEnd, useDownloads } from "./dataDownload";
import { FindBestPanel, FindBestTable } from "./TradeFindBest";
import type { PriceFocus } from "./craftRecipes";
import { applyFocus, compsSummary, fmtAge as fmtHours, tierMismatches } from "./priceFocus";
import { tradeBlock, useTradeLimits } from "./tradeLimits";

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

/** Status options the app sends (labels from data/filters when cached). */
const STATUSES: [SearchStatus, string][] = [
  ["securable", "Instant Buyout"],
  ["available", "Instant Buyout and In Person"],
  ["online", "In Person (Online)"],
  ["any", "Any"],
];
const GROUP_ORDER = ["type_filters", "equipment_filters", "req_filters", "map_filters", "misc_filters", "trade_filters"];
const MAX_SUGGEST = 40;
const PAGE = 10;

function fmtAge(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "?";
  const s = Math.max(0, (Date.now() - t) / 1000);
  const n = (v: number, u: string) => `${v} ${u}${v === 1 ? "" : "s"} ago`;
  if (s < 3600) return n(Math.max(1, Math.round(s / 60)), "minute");
  if (s < 86400) return n(Math.round(s / 3600), "hour");
  if (s < 86400 * 60) return n(Math.round(s / 86400), "day");
  return n(Math.round(s / (86400 * 30)), "month");
}

/** "ready" / "wait Ns" / "blocked until HH:MM" over the given policies. */
function limiterLine(limits: PolicyView[], policies: PolicyView["policy"][]): { text: string; bad: boolean; title: string } {
  const ps = limits.filter((l) => policies.includes(l.policy));
  const title = ps.map((p) => `${p.policy}: ${p.limits.map((l) => `${l.used}/${l.max} per ${l.server_window_s} s`).join(", ")}`).join("\n");
  const blocked = ps.filter((p) => p.state === "blocked" && p.blocked_until != null);
  if (blocked.length) {
    const until = Math.max(...blocked.map((p) => p.blocked_until!));
    const hm = new Date(until * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return { text: `blocked until ${hm} (${blocked[0].reason ?? "rate limit"})`, bad: true, title };
  }
  const wait = Math.max(0, ...ps.map((p) => p.wait_s));
  return wait > 0 ? { text: `wait ${Math.ceil(wait)}s`, bad: false, title } : { text: "ready", bad: false, title };
}

/** Missing or a week old: the only case the item-data line is shown. */
function dataProblem(d: TradeDataStatus | null): "missing" | "stale" | null {
  if (!d) return null;
  const ages = [d.items_age_s, d.static_age_s, d.stats_age_s, d.filters_age_s];
  if (ages.some((a) => a == null)) return "missing";
  return ages.some((a) => a! >= d.refresh_after_s) ? "stale" : null;
}

function rarityClass(r: ListingRow): string {
  const rar = (r.rarity ?? "").toLowerCase();
  if (["normal", "magic", "rare", "unique"].includes(rar)) return rar;
  if (r.frame_type === 4) return "gem";
  if (r.frame_type === 5) return "currency";
  return "normal";
}

const COLOR_CLASS: Record<number, string> = { 1: "aug", 2: "unmet", 3: "phys", 4: "fire", 5: "cold", 6: "light", 7: "chaos" };

const fmt1 = (v: number) => (Math.round(v * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 });

function ResultCard({ r, build, score, sortStat, put }: { r: ListingRow; build: PobBuild | null; score: PobScore | undefined; sortStat: string; put?: PutOn }) {
  const c = r.card;
  // Mod blocks as the game separates them: enchant | rune | implicit | the rest.
  const blocks: ListingRow["card"]["mods"][] = [];
  for (const kinds of [["enchant"], ["rune"], ["implicit"], ["fractured", "explicit", "crafted", "desecrated", "mutated"]]) {
    const b = c.mods.filter((m) => kinds.includes(m.kind));
    if (b.length) blocks.push(b);
  }
  const anyTier = c.mods.some((m) => m.tier);
  const defences = [
    c.ar != null ? `Armour ${fmt1(c.ar)}` : null,
    c.ev != null ? `Evasion ${fmt1(c.ev)}` : null,
    c.es != null ? `Energy Shield ${fmt1(c.es)}` : null,
    c.ward != null ? `Runic Ward ${fmt1(c.ward)}` : null,
  ].filter(Boolean);
  return (
    <article className={"tr-card" + (r.gone ? " gone" : "")}>
      <div className="tr-icon">{c.icon ? <img src={c.icon} alt="" loading="lazy" referrerPolicy="no-referrer" /> : null}</div>
      <ItemCard
        className="tr-item"
        copy={r.text}
        rarity={rarityClass(r) as ItemRarity}
        name={r.name ? r.name : undefined}
        base={r.type_line}
        footer={
          c.note || c.dps != null || defences.length > 0 ? (
            <>
              {c.note && <div className="tr-note">{c.note}</div>}
              {(c.dps != null || defences.length > 0) && (
                <div className="tr-dps" title="The trade site's own totals (defences at maximum quality: what the equipment filters compare)">
                  {c.dps != null && (
                    <span>
                      DPS: <b>{fmt1(c.dps)}</b>
                    </span>
                  )}
                  {c.pdps != null && (
                    <span>
                      Physical DPS: <b>{fmt1(c.pdps)}</b>
                    </span>
                  )}
                  {c.edps != null && (
                    <span>
                      Elemental DPS: <b>{fmt1(c.edps)}</b>
                    </span>
                  )}
                  {defences.length > 0 && <span>{defences.join(", ")} at max quality</span>}
                </div>
              )}
            </>
          ) : undefined
        }
      >
        {(c.properties.length > 0 || r.stack_size != null) && (
          <CardSection kind="property">
            {r.stack_size != null && !c.properties.some((p) => p.label.startsWith("Stack Size")) && (
              <CardLine>
                Stack Size: <span className="v">{r.stack_size}</span>
              </CardLine>
            )}
            {c.properties.map((p, i) => (
              <CardLine key={i}>
                {p.value == null ? (
                  <span className={COLOR_CLASS[p.color] ?? ""}>{p.label}</span>
                ) : (
                  <>
                    {p.label}: <span className={"v " + (COLOR_CLASS[p.color] ?? "")}>{p.value}</span>
                  </>
                )}
              </CardLine>
            ))}
          </CardSection>
        )}
        {(!!r.ilvl || c.requirements || c.sockets > 0) && (
          <CardSection kind="property">
            {!!r.ilvl && (
              <CardLine>
                Item Level: <span className="v">{r.ilvl}</span>
              </CardLine>
            )}
            {c.requirements && (
              <CardLine>
                Requires: <span className="v">{c.requirements}</span>
              </CardLine>
            )}
            {c.sockets > 0 && (
              <CardLine>
                Augment Sockets: <span className="v">{c.sockets}</span>
              </CardLine>
            )}
          </CardSection>
        )}
        {c.granted_skills.length > 0 && (
          <CardSection kind="skill">
            {c.granted_skills.map((sk) => (
              <CardLine key={sk}>{sk}</CardLine>
            ))}
          </CardSection>
        )}
        {blocks.map((b, i) => (
          <CardSection key={i} tags={anyTier}>
            {b.map((m, j) => (
              <CardLine key={j} kind={m.kind as LineKind} tag={anyTier ? (m.tier?.replace(/ \+ /g, "+") ?? "") : undefined} extra={m.kind === "fractured" || m.kind === "desecrated" || m.kind === "crafted" || m.kind === "mutated" ? <span className="badge">{m.kind}</span> : undefined}>
                <span className="tr-modtext">{m.text}</span>
              </CardLine>
            ))}
          </CardSection>
        ))}
        {c.tags.length > 0 && (
          <CardSection>
            {c.tags.map((t) => (
              <CardLine key={t} kind={t.includes("Corrupted") || t.startsWith("Unidentified") ? "corrupted" : "property"}>
                {t}
              </CardLine>
            ))}
          </CardSection>
        )}
      </ItemCard>
      <aside className="tr-price">
        <div className="muted small-label">{r.instant_buyout ? "Instant buyout" : "Negotiable price"}</div>
        <div className="tr-amount">
          {r.price_amount != null ? (
            <>
              <b>{fmtPrice(r.price_amount)}</b> × {r.price_currency_name ?? r.price_currency}
            </>
          ) : (
            "no price"
          )}
        </div>
        {r.price_div != null && <div className="muted" title="The asking price in Divine, at today's exchange rates">≈ {fmtPrice(r.price_div)} div</div>}
        {r.fee != null && <div className="muted">Fee: {Math.round(r.fee).toLocaleString()} gold</div>}
        <div className="tr-seller">
          {r.account} <span className={r.seller === "online" ? "up" : "muted"}>({r.seller})</span>
        </div>
        <div className="muted">listed {fmtAge(r.indexed)}</div>
      </aside>
      {build && <ScoreLine score={score} build={build} stat={sortStat} put={put} />}
    </article>
  );
}

/** What the fetched listings say about price (asks, re-sorted by Divine value) and, for items from the Craft tab, tier ranges that differ from the game's. */
function Comps({ rows, item }: { rows: ListingRow[]; item: ParsedItem | null }) {
  const s = compsSummary(rows);
  const bad = item ? tierMismatches(item, rows) : [];
  if (!s && !bad.length) return null;
  return (
    <div className="tr-comps">
      {s && (
        <div title="Asking prices, not sales. Old cheap listings are often ones nobody bought.">
          <b>Comps:</b> cheapest {s.cheapest3.map((d) => fmtPrice(d)).join(" · ")} div (floor {fmtPrice(s.floor)}) · median of {s.n} {fmtPrice(s.median)} div
          {s.newestH != null && s.oldestH != null && <span className="muted"> · listed {fmtHours(s.newestH)} to {fmtHours(s.oldestH)} ago</span>}
          {s.unpriced > 0 && <span className="muted"> · {s.unpriced} without a Divine value</span>}
        </div>
      )}
      {bad.length > 0 && (
        <div className="tr-tier-warn" title="The crafted item's tier ranges differ from the game's here; the search used the crafted ones as minimums.">
          Tier ranges differ from the game's (poe2db data vs these listings):{" "}
          {bad.map((b) => `${b.line} T${b.tier}: ours ${b.ours}, game ${b.game}`).join("; ")}
        </div>
      )}
    </div>
  );
}

/** The last handed-over item already price-checked (the Trade tab remounts on every visit). */
let lastIncoming = 0;

export function Trade({
  league,
  onCharacter,
  incoming,
}: {
  league: string;
  onCharacter: () => void;
  /** Item text from the Craft tab: price-checked like a paste (fills the filters, no search). */
  incoming?: { text: string; n: number; focus?: PriceFocus | null } | null;
}) {
  const [data, setData] = useState<TradeDataStatus | null>(null);
  const [defs, setDefs] = useState<FilterDefs | null>(null);
  const [items, setItems] = useState<TradeItemEntry[] | null>(null);
  const [limits, refreshLimits] = useTradeLimits();
  const [busy, setBusy] = useState<"" | "search" | "fetch" | "paste">("");

  // The one filter state, and the pasted item it was filled from (memory only).
  const [state, setState] = useState<FilterState>(() => defaultState());
  const [pc, setPc] = useState<PriceCheck | null>(null);
  // The checked item came from the Craft tab (its tier ranges are poe2db's, checked against listings).
  const [fromCraft, setFromCraft] = useState(false);

  const [result, setResult] = useState<TradeSearchOut | null>(null);
  const [rows, setRows] = useState<ListingRow[]>([]);
  // Ids of the current search already fetched: a fetch drops sold / removed listings, so the next
  // page starts here, not at rows.length (which would overlap pages and never run out).
  const [asked, setAsked] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [dataErr, setDataErr] = useState<string | null>(null);

  // Build-aware results (local Path of Building process). The build is set on the Character tab
  // (the one thing kept on disk); scores live with the loaded rows only.
  const [pob, setPob] = useState<PobStatus | null>(null);
  const [scores, setScores] = useState<Record<string, PobScore>>({});
  const [sortStat, setSortStat] = useState<string>(() => prefs.getStr("trade.pob.sort") ?? "");
  const [sortMode, setSortMode] = useState<SortMode>(() => (prefs.getStr("trade.pob.mode") === "perdiv" ? "perdiv" : "gain"));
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
  const rowsRef = useRef<ListingRow[]>([]);
  // The saved build, once PoB has started, scores what's loaded.
  useEffect(() => {
    setScores({});
    if (build) scoreIds(rowsRef.current.map((r) => r.id), true);
  }, [build, scoreIds]);
  const effSort = build ? (sortStat && (sortStat === PRICE_SORT || build.stats.some((s) => s.stat === sortStat)) ? sortStat : build.dps_stat) : PRICE_SORT;
  // a listing put on the active plan: its build changes, so every listing is scored again
  const [putting, setPutting] = useState(false);
  const [putMsg, setPutMsg] = useState<string | null>(null);
  // "Find best": the last weights (memory only); its weighted search is in `state`.
  const [find, setFind] = useState<FindBestOut | null>(null);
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

  const refreshLocal = useCallback(() => {
    // All local: disk cache and limiter state, no network.
    api.tradeDataStatus().then(setData, () => {});
    api.tradeFilterDefs().then(setDefs, () => {});
    api.tradeItems().then(setItems, () => {});
  }, []);
  useEffect(refreshLocal, [refreshLocal]);
  // The limiter line ticks while something waits / is blocked (useTradeLimits, local state only).
  const searchBlock = tradeBlock(limits, ["search", "fetch"]);
  const fetchBlock = tradeBlock(limits, ["fetch"]);
  const dataBlock = tradeBlock(limits, ["data"]);

  const suggestions = useMemo(() => {
    const q = state.term.trim().toLowerCase();
    if (!items || q.length < 2) return [];
    const out: string[] = [];
    for (const e of items) {
      if (e.text.toLowerCase().includes(q)) out.push(e.name ? e.name : e.text);
      if (out.length >= MAX_SUGGEST) break;
    }
    return [...new Set(out)];
  }, [items, state.term]);

  const statusOptions = STATUSES.map(([id, label]) => [id, defs?.statuses.find((o) => o.id === id)?.text ?? label] as const);

  // the trade data download, shared with the first-run dialog (dataDownload.ts)
  const dataDl = useDownloads().trade;
  useEffect(() => onDownloadEnd("trade", () => (refreshLocal(), refreshLimits())), [refreshLocal, refreshLimits]);
  const downloadData = () => {
    setDataErr(null);
    downloadTradeData().catch((e) => setDataErr(String(e)));
  };

  /** One fetch request: the next 10 listings of the current search. */
  const fetchMore = async (r: TradeSearchOut, have: ListingRow[], from: number) => {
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
      const got = (await withTimeout(api.tradeFetch(league, r.query_id, ids))).filter((g) => !seen.has(g.id) && (seen.add(g.id), true));
      setAsked(from + ids.length);
      const all = [...have, ...got];
      rowsRef.current = all;
      setRows(all);
      scoreIds(got.map((g) => g.id));
    } catch (e) {
      setErr(String(e));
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
    let r: TradeSearchOut;
    try {
      r = await withTimeout(api.tradeSearch(league, st));
      setResult(r);
    } catch (e) {
      // Limiter refusals and site errors land here; the filters stay so Search can be pressed again.
      setErr(String(e));
      setBusy("");
      refreshLimits();
      return;
    }
    await fetchMore(r, [], 0);
  };

  // Paste only fills the filters: no request goes out until Search is
  // pressed, so an over-complex item can go straight to the trade site instead.
  // The clipboard is only read through this event (one Ctrl+V), never on a timer.
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const statusRef = useRef(state.status);
  statusRef.current = state.status;
  const priceCheckText = useCallback(
    async (t: string, focus?: PriceFocus | null, craft = false) => {
      if (busyRef.current !== "") {
        setErr(craft ? "Still busy with the last request: the item from the Craft tab is checked when it's done." : "Still busy with the last request: paste again when it's done.");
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
      if (!el || !(el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) e.preventDefault();
    };
    document.addEventListener("paste", onPaste);
    document.addEventListener("beforepaste", onBeforePaste);
    return () => {
      document.removeEventListener("paste", onPaste);
      document.removeEventListener("beforepaste", onBeforePaste);
    };
  }, [priceCheckText]);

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

  const searchLine = limiterLine(limits, ["search", "fetch"]);
  const problem = dataProblem(data);
  const it = pc?.item;
  const groupIds = [...GROUP_ORDER, ...Object.keys(state.groups).filter((g) => !GROUP_ORDER.includes(g))];
  // The trade site refuses weighted sums without a login: such a search only opens
  // on the site, it's never sent from here (it would spend a request on a refusal).
  const weighted = state.stats.some((g) => g.enabled && g.type === "weight" && g.rows.some((r) => r.enabled && r.ids.length > 0));
  const canSearch = busy === "" && !!league && !weighted && !searchBlock;
  const totalText = result ? (result.total >= 10000 ? "10,000+" : result.total.toLocaleString()) : "";

  return (
    <main className="trade">
      <aside className="tp-left">
        <div className="tp-top fields">
          <BuildLine status={pob} onCharacter={onCharacter} onPicked={() => api.pobStatus().then(setPob, (e) => setPob({ problem: null, build: null, error: String(e) }))} />
          {build && (
            <FindBestPanel
              build={build}
              character={pob?.character ?? null}
              onFound={onFound}
              onError={setErr}
              onDpsSkill={() => api.pobStatus().then(setPob, (e) => setPob({ problem: null, build: null, error: String(e) }))}
            />
          )}
          {pc && it && (
            <div className="tp-pasted" title={pc.notes.join("\n")}>
              <span className={"tp-pasted-name r-" + it.rarity.toLowerCase()}>{it.type_line ? `${it.name}, ${it.type_line}` : it.name}</span>
              <span className="muted">
                {[it.rarity, it.item_level != null ? `ilvl ${it.item_level}` : null, pc.lines > 0 ? `${pc.matched}/${pc.lines} mods read` : null]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              <span className="spacer" />
              <button className="linkbtn" onClick={() => setState({ ...pc.state, status: state.status })} title="Back to the filters the paste filled in">
                reset
              </button>
              <button className="linkbtn" onClick={clearAll} title="Forget the pasted item and reset all filters">
                clear
              </button>
            </div>
          )}
          <form
            className="tp-search"
            onSubmit={(e) => {
              e.preventDefault();
              if (canSearch) runSearch(state);
            }}
          >
            <input
              list="trade-items"
              placeholder="Search Items… (or Ctrl+V an item copied in game)"
              value={state.term}
              onChange={(e) => setState({ ...state, term: e.target.value })}
            />
            <datalist id="trade-items">
              {suggestions.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
            <select value={state.status} onChange={(e) => setState({ ...state, status: e.target.value as SearchStatus })} title="Listing type">
              {statusOptions.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </form>
          {pc && (pc.notes.length > 0 || pc.exchange_div != null) && (
            <div className="tp-notes">
              {pc.exchange_div != null && it && (
                <div className="tp-exchange">
                  On the Currency Exchange: 1 {it.base_type} ≈ <b>{fmtPrice(pc.exchange_div)} div</b>
                  {it.stack_size && it.stack_size[0] > 1 ? ` (stack of ${it.stack_size[0]} ≈ ${fmtPrice(pc.exchange_div * it.stack_size[0])} div)` : ""}
                  <span className="muted"> · 24h valuation, Market tab</span>
                </div>
              )}
              {pc.notes.map((n) => (
                <div key={n} className="muted">
                  {n}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="tp-groups">
          {!defs && (
            <div className="muted small-label tp-nodefs">
              Filter definitions aren't downloaded yet: only the filters a paste fills in are shown.
            </div>
          )}
          {groupIds
            .filter((g) => defs?.groups.some((d) => d.id === g) || state.groups[g])
            .map((g) => (
              <FilterGroupView key={g} gid={g} def={defs?.groups.find((d) => d.id === g) ?? null} state={state} onState={setState} />
            ))}
          <StatFiltersView state={state} onState={setState} />
        </div>

        <div className="tp-bottom">
          <div className="tp-actions">
            <button
              className="tp-searchbtn primary"
              onClick={() => runSearch(state)}
              disabled={!canSearch}
              title={weighted ? "Weighted searches only work on the trade site itself: use Trade site ↗, or untick the weighted group" : (searchBlock ?? undefined)}
            >
              {busy === "search" ? "Searching…" : busy === "fetch" ? "Fetching…" : "Search"}
            </button>
            <button
              onClick={() => openOnSite(state)}
              disabled={!league}
              title="Open this search on the trade site in your browser (complex searches work there when you're signed in)"
            >
              Trade site ↗
            </button>
            <button onClick={clearAll} disabled={busy !== ""} title="Reset all filters (and forget the pasted item)">
              Clear
            </button>
            <span className="spacer" />
            <span className={"limiter " + (searchLine.bad ? "down" : "muted")} title={searchLine.title}>
              {searchLine.text}
            </span>
          </div>
          {problem && (
            <div className="tp-data">
              <span className="muted">
                {problem === "missing" ? "Trade item data missing (names, stats, filters)." : "Trade item data is over a week old."}
              </span>
              <button onClick={downloadData} disabled={busy !== "" || dataDl.running || !!dataBlock} title={dataBlock ?? "Download the trade site's item names, stats and filters (only what's missing or a week old)"}>
                {dataDl.running ? "Downloading…" : problem === "missing" ? "Download" : "Refresh"}
              </button>
            </div>
          )}
          {dataErr && <div className="error inline">{dataErr}</div>}
        </div>
      </aside>

      <section className="tp-right">
        <div className="tr-head">
          {result ? (
            <>
              <b>
                Showing {rows.length} result{rows.length === 1 ? "" : "s"} ({totalText} matched)
              </b>
              <span className="muted small-label" title={result.summary}>
                {result.summary}
                {result.inexact ? " · inexact" : ""}
                {result.cached ? " · cached (5 min)" : ""}
                {result.complexity != null ? ` · complexity ${result.complexity}` : ""}
              </span>
            </>
          ) : (
            <b>Search results</b>
          )}
          {build && rows.length > 0 && (
            <SortPicker
              build={build}
              stat={effSort}
              mode={sortMode}
              onStat={(v) => {
                setSortStat(v);
                prefs.setStr("trade.pob.sort", v);
              }}
              onMode={(m) => {
                setSortMode(m);
                prefs.setStr("trade.pob.mode", m);
              }}
            />
          )}
        </div>
        {rows.length > 0 && <Comps rows={rows} item={fromCraft ? pc?.item ?? null : null} />}
        {putMsg && (
          <div className="note small" onClick={() => setPutMsg(null)}>
            {putMsg}
          </div>
        )}
        {err && (
          <div className="error inline" onClick={() => setErr(null)}>
            {err}
            {/too complex/i.test(err) ? " Anonymous searches have a lower limit: untick some rows, or open it on the trade site." : ""}
            {/too complex|timed out/i.test(err) && " "}
            {/too complex|timed out/i.test(err) && (
              <button
                className="linkbtn"
                onClick={(e) => {
                  e.stopPropagation();
                  openOnSite(state);
                }}
              >
                Open on trade site ↗
              </button>
            )}
          </div>
        )}
        <div className="tr-list">
          {!result && find && <FindBestTable out={find} league={league} onOpen={() => openOnSite(state)} onClose={() => setFind(null)} />}
          {!result && !find && !err && busy === "" && pc && (
            <div className="tr-empty muted">
              <p>
                Filters filled in from the pasted item. Adjust them, then press <b>Search</b> to search here, or <b>Trade site ↗</b> to open the
                same search in your browser (signed in there, so it also takes searches too complex for an anonymous one).
              </p>
            </div>
          )}
          {!result && !find && !err && busy === "" && !pc && (
            <div className="tr-empty muted">
              <p>Paste an item copied in game (Ctrl+V) and the filters on the left fill in from it, or type an item name. Then press Search.</p>
              <p>These are asking prices, not sales. Searches go out only when you press Search.</p>
            </div>
          )}
          {result && result.total === 0 && <div className="tr-empty muted">No listings match.</div>}
          {sortRows(rows, scores, build, effSort, sortMode).map((r) => (
            <ResultCard key={r.id} r={r} build={build} score={scores[r.id]} sortStat={effSort} put={putOn(r.id)} />
          ))}
          {result && asked < result.ids.length && (
            <div className="tr-more">
              <button onClick={() => fetchMore(result, rows, asked)} disabled={busy !== "" || !!fetchBlock} title={fetchBlock ?? "Load the next 10 listings"}>
                {busy === "fetch" ? "Loading…" : rows.length === 0 ? `Load ${PAGE}` : `Load ${PAGE} more`}
              </button>
              <span className="muted small-label">
                {rows.length} of {result.ids.length} loaded{asked > rows.length ? ` (${asked - rows.length} sold or gone)` : ""} (the site returns at most 100 per search)
              </span>
            </div>
          )}
        </div>
      </section>
    </main>
  );
}
