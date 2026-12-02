// Trade tab, right panel: the search's listings as item cards (each scored against the build when one is
// set), with what their asking prices say, and Find best's table before a search.
import { ItemCard, CardSection, CardLine, type ItemRarity, type LineKind } from "../../components/ItemCard";
import { fmtPrice } from "../../lib/format";
import type { ListingRow, ParsedItem } from "../../api/trade";
import type { PobBuild, PobScore } from "../../api/pob";
import { ScoreLine, SortPicker, sortRows, type PutOn } from "./TradeBuild";
import { FindBestTable } from "./TradeFindBest";
import { compsSummary, fmtAge as fmtHours, tierMismatches } from "./priceFocus";
import { PAGE, type TradeSearch, type useBuildScores, type usePutOnPlan, type useTradeQuery } from "./useTrade";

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

function rarityClass(r: ListingRow): string {
  const rar = (r.rarity ?? "").toLowerCase();
  if (["normal", "magic", "rare", "unique"].includes(rar)) return rar;
  if (r.frame_type === 4) return "gem";
  if (r.frame_type === 5) return "currency";
  return "normal";
}

const COLOR_CLASS: Record<number, string> = {
  1: "aug",
  2: "unmet",
  3: "phys",
  4: "fire",
  5: "cold",
  6: "light",
  7: "chaos",
};

const fmt1 = (v: number) => (Math.round(v * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 });

function ResultCard({
  r,
  build,
  score,
  sortStat,
  put,
}: {
  r: ListingRow;
  build: PobBuild | null;
  score: PobScore | undefined;
  sortStat: string;
  put?: PutOn;
}) {
  const c = r.card;
  // Mod blocks as the game separates them: enchant | rune | implicit | the rest.
  const blocks: ListingRow["card"]["mods"][] = [];
  for (const kinds of [
    ["enchant"],
    ["rune"],
    ["implicit"],
    ["fractured", "explicit", "crafted", "desecrated", "mutated"],
  ]) {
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
      <div className="tr-icon">
        {c.icon ? <img src={c.icon} alt="" loading="lazy" referrerPolicy="no-referrer" /> : null}
      </div>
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
                <div
                  className="tr-dps"
                  title="The trade site's own totals (defences at maximum quality: what the equipment filters compare)"
                >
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
              <CardLine
                key={j}
                kind={m.kind as LineKind}
                tag={anyTier ? (m.tier?.replace(/ \+ /g, "+") ?? "") : undefined}
                extra={
                  m.kind === "fractured" || m.kind === "desecrated" || m.kind === "crafted" || m.kind === "mutated" ? (
                    <span className="badge">{m.kind}</span>
                  ) : undefined
                }
              >
                <span className="tr-modtext">{m.text}</span>
              </CardLine>
            ))}
          </CardSection>
        ))}
        {c.tags.length > 0 && (
          <CardSection>
            {c.tags.map((t) => (
              <CardLine
                key={t}
                kind={t.includes("Corrupted") || t.startsWith("Unidentified") ? "corrupted" : "property"}
              >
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
        {r.price_div != null && (
          <div className="muted" title="The asking price in Divine, at today's exchange rates">
            ≈ {fmtPrice(r.price_div)} div
          </div>
        )}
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
          <b>Comps:</b> cheapest {s.cheapest3.map((d) => fmtPrice(d)).join(" · ")} div (floor {fmtPrice(s.floor)}) ·
          median of {s.n} {fmtPrice(s.median)} div
          {s.newestH != null && s.oldestH != null && (
            <span className="muted">
              {" "}
              · listed {fmtHours(s.newestH)} to {fmtHours(s.oldestH)} ago
            </span>
          )}
          {s.unpriced > 0 && <span className="muted"> · {s.unpriced} without a Divine value</span>}
        </div>
      )}
      {bad.length > 0 && (
        <div
          className="tr-tier-warn"
          title="The crafted item's tier ranges differ from the game's here; the search used the crafted ones as minimums."
        >
          Tier ranges differ from the game's (poe2db data vs these listings):{" "}
          {bad.map((b) => `${b.line} T${b.tier}: ours ${b.ours}, game ${b.game}`).join("; ")}
        </div>
      )}
    </div>
  );
}

/** The results: their head (counts, sort), what the prices say, messages, and the cards with "Load 10 more". */
export function TradeResults({
  league,
  search,
  query,
  scoring,
  putting,
  fetchBlock,
}: {
  league: string;
  search: TradeSearch;
  query: ReturnType<typeof useTradeQuery>;
  scoring: ReturnType<typeof useBuildScores>;
  putting: ReturnType<typeof usePutOnPlan>;
  fetchBlock: string | null;
}) {
  const { result, rows, asked, busy, err, setErr, fetchMore, openOnSite } = search;
  const { state, pc, fromCraft, find, setFind } = query;
  const { build, scores, effSort, sortMode } = scoring;
  const { putMsg, setPutMsg, putOn } = putting;
  const totalText = result ? (result.total >= 10000 ? "10,000+" : result.total.toLocaleString()) : "";
  return (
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
            onStat={scoring.onSortStat}
            onMode={scoring.onSortMode}
          />
        )}
      </div>
      {rows.length > 0 && <Comps rows={rows} item={fromCraft ? (pc?.item ?? null) : null} />}
      {putMsg && (
        <div className="note small" onClick={() => setPutMsg(null)}>
          {putMsg}
        </div>
      )}
      {err && (
        <div className="error inline" onClick={() => setErr(null)}>
          {err}
          {/too complex/i.test(err)
            ? " Anonymous searches have a lower limit: untick some rows, or open it on the trade site."
            : ""}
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
        {!result && find && (
          <FindBestTable out={find} league={league} onOpen={() => openOnSite(state)} onClose={() => setFind(null)} />
        )}
        {!result && !find && !err && busy === "" && pc && (
          <div className="tr-empty muted">
            <p>
              Filters filled in from the pasted item. Adjust them, then press <b>Search</b> to search here, or{" "}
              <b>Trade site ↗</b> to open the same search in your browser (signed in there, so it also takes searches
              too complex for an anonymous one).
            </p>
          </div>
        )}
        {!result && !find && !err && busy === "" && !pc && (
          <div className="tr-empty muted">
            <p>
              Paste an item copied in game (Ctrl+V) and the filters on the left fill in from it, or type an item name.
              Then press Search.
            </p>
            <p>These are asking prices, not sales. Searches go out only when you press Search.</p>
          </div>
        )}
        {result && result.total === 0 && <div className="tr-empty muted">No listings match.</div>}
        {sortRows(rows, scores, build, effSort, sortMode).map((r) => (
          <ResultCard key={r.id} r={r} build={build} score={scores[r.id]} sortStat={effSort} put={putOn(r.id)} />
        ))}
        {result && asked < result.ids.length && (
          <div className="tr-more">
            <button
              onClick={() => fetchMore(result, rows, asked)}
              disabled={busy !== "" || !!fetchBlock}
              title={fetchBlock ?? "Load the next 10 listings"}
            >
              {busy === "fetch" ? "Loading…" : rows.length === 0 ? `Load ${PAGE}` : `Load ${PAGE} more`}
            </button>
            <span className="muted small-label">
              {rows.length} of {result.ids.length} loaded
              {asked > rows.length ? ` (${asked - rows.length} sold or gone)` : ""} (the site returns at most 100 per
              search)
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
