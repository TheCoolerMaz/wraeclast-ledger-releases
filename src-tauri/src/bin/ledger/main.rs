//! Headless CLI over the same database as the GUI (handy for testing the pipeline).
//!
//!   ledger sync                          backfill + catch up the last 30 days (all leagues)
//!   ledger backfill FROM_HOUR HOURS      fetch a fixed past window (unix start hour) into $WL_DB
//!                                        (required; never the live DB): no pruning, no item refresh
//!   ledger leagues [--default]           stored leagues and coverage (--default: the busiest seasonal
//!                                        league's name only, what scripts default to)
//!   ledger items-snapshot OUT            download the item data (repoe-fork) and write the copy bundled into the
//!                                        app for networks that can't reach it (src-tauri/data/items-snapshot.json)
//!   ledger league-range [LEAGUE RANGE]  history kept per league (RANGE: auto, 48, 168, 336, 720 hours or
//!                                        start); without arguments, lists them
//!   ledger health [LEAGUE] [--json]      data health: age and completeness of every source (local only;
//!                                        WL_VERBOSE=1 shows detail for ok checks too; exit 1 on an error)
//!   ledger board LEAGUE [UNIT] [N]       top N items by volume, valued in UNIT (default Divine Orb, 25;
//!                                         --json: every row, the Market tab's payload)
//!   ledger series LEAGUE ITEM QUOTE [H]  last H hourly points (default 24; bridged if no direct pair;
//!                                         --json: the Market chart's payload)
//!   ledger spreads LEAGUE [N] [SHARE%] [ORDER_DIV] [DIV_PER_1M_GOLD]
//!                                        top N range flips and loops by net profit/h
//!   ledger liquidity LEAGUE [NAME|--json] last 7 days per item: hours with a sale, units, Divine traded, hourly price quartiles
//!   ledger markets LEAGUE [NAME|--json]   24h per item and currency (Divine / Exalted / Chaos): median, instant buy / sell
//!   ledger gold LEAGUE [N|--json]        exchange items by Divine per 1M gold (vendor pays 11%
//!                                        of Cost, no Omen, net of the exchange fee); --json = the
//!                                        GUI's Gold tab payload
//!   ledger flip LEAGUE ITEM_A ITEM_B     drill-down: ratios, time of day, daily history
//!   ledger spreads-json LEAGUE [AS_OF]     the GUI's Spreads payload as JSON (for testing). AS_OF =
//!                                        unix hour or -N (N hours before the newest): the payload
//!                                        as it was then, from hours <= AS_OF only (backtest).
//!                                        Tuning overrides (env): WL_ANCHOR_HOURS, WL_RECENT_H,
//!                                        WL_MIN_END_SHARE, WL_EARLY_WINDOW=0 (no shorter window in a league's first day),
//!                                        WL_LADDER_A_FLOW=1 (ladder flow on item a's side: the old).
//!
//! Trade site (undocumented API; each command = one explicit action, see trade/mod.rs):
//!   ledger trade-data [items|static|stats|filters|all]   download static data if missing or
//!                                        > 1 week old (default: all four, like the GUI button)
//!   ledger trade-search LEAGUE TEXT [--status available|securable|online|any] [--category ID]
//!                                        [--no-fetch]   search, then (5 s later) fetch the first 10
//!   ledger trade-fetch LEAGUE QUERY_ID ID[,ID...]   fetch up to 10 listings of an earlier search
//!   ledger trade-price [FILE|-] [--json] [--send LEAGUE] [--status S]   price check of copied
//!                                        item text (file or stdin): prints the parsed item, the
//!                                        filled-in filter state (every filter and stat row, on/off)
//!                                        and the query; --json prints the GUI's PriceCheck JSON;
//!                                        --send searches it (and fetches the first 10 after 5 s)
//!   ledger trade-query FILE|- [--send LEAGUE] [--no-fetch]   a filter state as JSON (the GUI's
//!                                        FilterState, e.g. `trade-price --json | jq .state`):
//!                                        prints it and its query; --send searches it
//!   ledger trade-rows LEAGUE FILE        a saved fetch response → the GUI's listing rows as JSON
//!                                        (no request; currency names/values from the local cache)
//!   ledger trade-limits                  limiter state of this process
//!   $WL_TRADE_DUMP=DIR saves every raw response + headers to DIR.
//!
//! Crafting data (Craft of Exile's poec_data.json; one explicit action, at most weekly):
//!   ledger craft-data [--status | --from FILE]   download it if missing or > 1 week old; --status
//!                                        only reports; --from caches a file downloaded earlier
//!   ledger craft-pool BASE_ID|NAME [--json]   one base's pool: tiers, weights, ranges
//!   ledger craft-search-data [--json]        what the in-game search can match: gear lines, waystone / tablet mods
//!   ledger craft-import FILE|- [--json]   a Craft of Exile simulator export read against the
//!                                        data: base, steps, what isn't read (offline)
//!
//! Each command is a function in the module for its area (`main` only dispatches, opening the database
//! for the commands that read it; `help` and unknown commands never touch it):
//! `data` (sync, leagues, health), `market` (board, series, liquidity, markets, gold), `spreads` (flips),
//! `trade_site` (the trade site and Find best), `crafting` (crafting data and the solver), `character`
//! (characters, plans, PoB headless, the passive tree). Each one gets the whole argument list, so `args[0]` is
//! the command's name.

mod character;
mod cli;
mod crafting;
mod data;
mod market;
mod spreads;
mod trade_site;

use anyhow::{Result, bail};
use wraeclast_ledger_lib::{db, db_path};

const USAGE: &str = "usage: ledger sync | leagues | board LEAGUE [UNIT] [N] [--json] | series LEAGUE ITEM QUOTE [HOURS] [--json] | spreads LEAGUE [N] [SHARE%] [ORDER_DIV] [DIV_PER_1M_GOLD] | gold LEAGUE [N|--json] | liquidity LEAGUE [NAME|--json] | markets LEAGUE [NAME|--json] | flip LEAGUE A B | trade-data | trade-search LEAGUE TEXT | trade-fetch LEAGUE QUERY_ID IDS | trade-price [FILE] [--send LEAGUE] | trade-query FILE [--send LEAGUE] | trade-limits | characters [--json] | plan-archetypes [--json] | plan-template ARCHETYPE LEVEL [--mods M] [--out FILE] [--json] | pob-build FILE [--json] | pob-gems BUILD_FILE [--dps-skill L] [--json] | pob-score BUILD_FILE FETCH_JSON [--json] | pob-score BUILD_FILE ITEM_TEXT… --text | trade-find-best BUILD_FILE SLOT [--weights S=W,…] [--json] [--link LEAGUE] | tree-data [BUILD_FILE] [--json] | tree-skills BUILD_FILE | tree-opt BUILD_FILE [REQ_JSON] [--json] | tree-planner BUILD_FILE [--name NAME] [--send DIR|default]";

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let path = db_path();
    let open = || db::open(&path);

    match args.first().map(String::as_str) {
        None | Some("help" | "--help" | "-h") => println!("{USAGE}"),
        // exchange data
        Some("sync") => data::sync(open()?, &path).await?,
        Some("backfill") => data::backfill(open()?, &args).await?,
        Some("items-snapshot") => data::items_snapshot(&args).await?,
        Some("health") => data::health(&open()?, &args)?,
        Some("leagues") => data::leagues(&open()?, &args)?,
        Some("league-range") => data::league_range(&open()?, &args)?,
        // market
        Some("board") => market::board(&open()?, &args)?,
        Some("liquidity") => market::liquidity(&open()?, &args)?,
        Some("markets") => market::markets(&open()?, &args)?,
        Some("gold") => market::gold(&open()?, &args)?,
        Some("series") => market::series(&open()?, &args)?,
        // spreads
        // `flips` / `flips-json`: the names before the tab was renamed, kept for existing scripts
        Some("spreads" | "flips") => spreads::spreads(&open()?, &args)?,
        Some("spreads-json" | "flips-json") => spreads::spreads_json(&open()?, &args)?,
        Some("flip") => spreads::flip(&open()?, &args)?,
        // crafting
        Some("craft-data") => crafting::craft_data(&args).await?,
        Some("craft-pool") => crafting::craft_pool(&args)?,
        Some("craft-search-data") => crafting::craft_search_data(&args)?,
        Some("craft-solve") => crafting::craft_solve(&args)?,
        Some("craft-serve") => crafting::craft_serve()?,
        Some("craft-trade-goal") => crafting::craft_trade_goal(&args)?,
        Some("craft-import") => crafting::craft_import(&args)?,
        // trade site
        Some("trade-data") => trade_site::trade_data(&args).await?,
        Some("trade-search") => trade_site::trade_search(&open()?, &args).await?,
        Some("trade-fetch") => trade_site::trade_fetch(&open()?, &args).await?,
        Some("trade-price") => trade_site::trade_price(&open()?, &args).await?,
        Some("trade-query") => trade_site::trade_query(&open()?, &args).await?,
        Some("trade-rows") => trade_site::trade_rows(&open()?, &args)?,
        Some("trade-limits") => trade_site::print_limits(),
        // characters, plans, PoB headless, the passive tree
        Some("characters") => character::characters(&args)?,
        Some("plan-archetypes") => character::plan_archetypes(&args)?,
        Some("plan-template") => character::plan_template(&args)?,
        Some("pob-build") => character::pob_build(&args)?,
        Some("pob-gems") => character::pob_gems(&args)?,
        Some("tree-data") => character::tree_data(&args)?,
        Some("tree-skills") => character::tree_skills(&args)?,
        Some("tree-opt") => character::tree_opt(&args)?,
        Some("tree-planner") => character::tree_planner(&args)?,
        Some("trade-find-best") => trade_site::trade_find_best(&args)?,
        Some("pob-score") => character::pob_score(&args)?,
        _ => bail!(USAGE),
    }
    Ok(())
}
