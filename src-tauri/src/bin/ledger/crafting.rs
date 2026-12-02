//! Crafting: the poe2db and Craft of Exile data, base pools, search data, the solver, trade goals, imports.

use anyhow::{Context, Result, bail};
use wraeclast_ledger_lib::{craft, trade};

/// `ledger craft-data [--status | --coe [FILE]]`: download the crafting data if missing or old (or Craft of
/// Exile's file with `--coe`), then report what is cached.
pub async fn craft_data(args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let st = match (arg(1), arg(2)) {
        (Some("--status"), _) => craft::status(),
        // Craft of Exile's file (only for reading its exports): download, or a file downloaded earlier.
        (Some("--coe"), Some(f)) => {
            craft::save(&std::fs::read_to_string(f)?, craft::Meta::default())?;
            craft::coe_status()
        }
        (Some("--coe"), None) => craft::coe_refresh().await?,
        _ => craft::refresh(|done, total, name| eprintln!("{done}/{total} {name}")).await?,
    };
    println!("{} ({})", craft::poe2db::dir().display(), st.source);
    match st.age_days {
        Some(d) => println!("oldest file {d:.1} days old; {} of {} due", st.due, st.total),
        None => println!("not all downloaded: {} of {} due", st.due, st.total),
    }
    if let Some(d) = craft::data()? {
        let n: usize = d.groups.iter().map(|g| g.bases.len()).sum();
        println!("{n} bases in {} groups", d.groups.len());
    }
    Ok(())
}

/// `ledger craft-pool BASE_ID|NAME [--json]`: one base's pool: tiers, weights, ranges.
pub fn craft_pool(args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let Some(q) = arg(1) else {
        bail!("usage: ledger craft-pool BASE_ID|NAME [--json]")
    };
    let d = craft::data()?.context("crafting data not downloaded: ledger craft-data")?;
    let pool = d
        .pools
        .get(q)
        .or_else(|| d.pools.values().find(|p| p.base.name.eq_ignore_ascii_case(q)))
        .context("no such base")?;
    if arg(2) == Some("--json") {
        println!("{}", serde_json::to_string(pool)?);
    } else {
        println!(
            "{} ({}, {} affixes) — {} base items",
            pool.base.name,
            pool.base.item_class,
            pool.base.max_affix,
            pool.base.items.len()
        );
        for m in &pool.mods {
            println!(
                "  {:<6} T{:<2} lvl {:>2} w {:>5} {} {:?} [{}]",
                m.affix,
                m.tier,
                m.level,
                m.weight,
                m.text,
                m.ranges,
                m.families.join(",")
            );
        }
        println!(
            "  essences {}, desecrated {}, corruption outcomes {}",
            pool.essences.len(),
            pool.desecrated.len(),
            pool.corrupted.len()
        );
    }
    Ok(())
}

/// `ledger craft-search-data [--json]`: what the in-game search can match: gear lines, waystone / tablet mods.
pub fn craft_search_data(args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let d = craft::search::load()?;
    if arg(1) == Some("--json") {
        println!("{}", serde_json::to_string(&d)?);
    } else {
        println!("gear: {} lines, {} names", d.gear_lines.len(), d.gear_names.len());
        for (label, mods) in [
            ("waystone", &d.waystone),
            ("waystone desecrated", &d.waystone_desecrated),
            ("tablet", &d.tablet),
        ] {
            match mods {
                None => println!("{label}: page not downloaded (ledger craft-data)"),
                Some(m) => {
                    println!("{label}: {} mods", m.len());
                    for x in m {
                        let lines: Vec<&str> = x.lines.iter().map(|l| l.text.as_str()).collect();
                        println!(
                            "  {:<6} lvl {:>2} {}{} {}",
                            x.affix,
                            x.level,
                            x.mechanic.as_deref().map(|m| format!("[{m}] ")).unwrap_or_default(),
                            x.name,
                            lines.join(" / ")
                        );
                    }
                }
            }
        }
    }
    Ok(())
}

/// `ledger craft-solve REQ_JSON|- [--json]`: run the crafting solver on a request; progress on stderr, then the
/// value, the playbook and the route.
pub fn craft_solve(args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let Some(f) = arg(1) else {
        bail!("usage: ledger craft-solve REQ_JSON|- [--json]")
    };
    let text = if f == "-" {
        std::io::read_to_string(std::io::stdin())?
    } else {
        std::fs::read_to_string(f)?
    };
    let req: craft::solver::Request = serde_json::from_str(&text)?;
    // Progress on stderr (the app shows the same as "solve-progress" events).
    let out = craft::solver::run_with(&req, &|| false, &|p| {
        eprintln!(
            "{} · {} states, {} worked out, {} passes, {} sweeps{} · {:.1} s",
            p.phase,
            p.states,
            p.expanded,
            p.passes,
            p.sweeps,
            p.estimate.map(|e| format!(" · ≥ {e:.4} div")).unwrap_or_default(),
            p.ms as f64 / 1000.0
        )
    })?;
    if arg(2) == Some("--json") {
        println!("{}", serde_json::to_string(&out)?);
    } else {
        print_solve(&out)?;
    }
    Ok(())
}

/// A solve's summary, then its playbook and route (one query on the kept solve) and what has no price.
fn print_solve(out: &craft::solver::Solution) -> Result<()> {
    println!(
        "{:.4} div from a new base (base not included) · {} states, {} expanded, {} sweeps + {} policy-only + {} solves, {} ms, converged {} · merged {:?}{}",
        out.start_value.unwrap_or(f64::NAN),
        out.states,
        out.expanded,
        out.sweeps,
        out.evals,
        out.krylovs,
        out.ms,
        out.converged,
        out.merged,
        out.level_edges
            .map(|n| format!(" · simplified Whittling ({n} level edges: the exact solve was too big)"))
            .unwrap_or_default()
            + if out.lazy {
                " · lazy moves (to fit the size limits)"
            } else {
                ""
            }
    );
    let q = craft::solver::query(
        out.id,
        &craft::solver::Query {
            route: Some(Default::default()),
            playbook: Some(Default::default()),
            ..Default::default()
        },
    )?;
    if let Some(pb) = &q.playbook {
        println!(
            "playbook: {:.4} div per finished item, {:.2} bases, {} situations{}",
            pb.spend,
            pb.bases,
            pb.states,
            if pb.partial { " (partial)" } else { "" }
        );
        for r in &pb.rows {
            println!("  {:>9.2}× {:>9.4} div  {} → {}", r.times, r.spend, r.state, r.mv);
        }
    }
    for r in q.route.unwrap_or_default() {
        let next: Vec<String> = r
            .outcomes
            .iter()
            .take(4)
            .map(|n| format!("{} {:.1}% → {}", n.kind, 100.0 * n.p, n.then))
            .collect();
        println!(
            "  {} → {} ({:.4} div) forward {:.1}% | {}",
            r.state,
            r.mv,
            r.cost,
            100.0 * r.forward,
            next.join(" · ")
        );
    }
    if !out.unpriced.is_empty() {
        println!("unpriced: {}", out.unpriced.join(", "));
    }
    Ok(())
}

/// `ledger craft-serve`: one JSON request per stdin line, one JSON line back: `{"cmd":"solve","req":{…}}` →
/// `{"ok": Out}`; `{"cmd":"query","id":N,"q":{…}}` → `{"ok": QueryOut}`; save / list / open / meta / delete
/// (saved solves: `{"cmd":"save","id":N,"name":…,"out":…,"view":…,"check":…}`); errors `{"error": "…"}`.
/// For the UI harness and the node tests (the kept solves live in this process).
pub fn craft_serve() -> Result<()> {
    use std::io::{BufRead, Write};
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let reply = (|| -> anyhow::Result<serde_json::Value> {
            let v: serde_json::Value = serde_json::from_str(&line)?;
            match v["cmd"].as_str() {
                Some("solve") => Ok(serde_json::to_value(craft::solver::run(
                    &serde_json::from_value(v["req"].clone())?,
                    &|| false,
                )?)?),
                Some("query") => Ok(serde_json::to_value(craft::solver::query(
                    v["id"].as_u64().context("id")?,
                    &serde_json::from_value(v["q"].clone())?,
                )?)?),
                // Saved solves (craft::saved, under $WL_DB's folder: the harness points it elsewhere).
                Some("save") => Ok(serde_json::to_value(craft::saved::save(
                    v["id"].as_u64().context("id")?,
                    v["name"].as_str().context("name")?,
                    serde_json::from_value(v["out"].clone())?,
                    v["view"].clone(),
                    v["check"].clone(),
                )?)?),
                Some("list") => Ok(serde_json::to_value(craft::saved::list()?)?),
                Some("open") => Ok(serde_json::to_value(craft::saved::open(
                    v["name"].as_str().context("name")?,
                )?)?),
                Some("goal") => {
                    let d = craft::data()?.context("crafting data not downloaded: ledger craft-data")?;
                    let st = trade::stat_index().context("trade stat data not downloaded: ledger trade-data stats")?;
                    Ok(serde_json::to_value(craft::trade_goal::read(
                        v["text"].as_str().context("text")?,
                        &d,
                        &st,
                        trade::filter_defs().as_deref(),
                        v["pool"].as_str(),
                    )?)?)
                }
                Some("meta") => Ok(serde_json::to_value(craft::saved::meta(
                    v["name"].as_str().context("name")?,
                )?)?),
                Some("rename") => Ok(serde_json::to_value(craft::saved::rename(
                    v["from"].as_str().context("from")?,
                    v["to"].as_str().context("to")?,
                )?)?),
                Some("delete") => Ok(serde_json::to_value(craft::saved::delete(
                    v["name"].as_str().context("name")?,
                )?)?),
                _ => anyhow::bail!("unknown cmd"),
            }
        })();
        let r = match reply {
            Ok(v) => serde_json::json!({ "ok": v }),
            Err(e) => serde_json::json!({ "error": e.to_string() }),
        };
        writeln!(out, "{r}")?;
        out.flush()?;
    }
    Ok(())
}

/// `ledger craft-trade-goal LINK|FILE|- [--pool ID] [--json]`: a trade search read as a crafting goal.
pub fn craft_trade_goal(args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let Some(f) = arg(1) else {
        bail!("usage: ledger craft-trade-goal LINK|FILE|- [--pool ID] [--json]")
    };
    let text = if f == "-" {
        std::io::read_to_string(std::io::stdin())?
    } else if f.starts_with("http") || f.starts_with('{') {
        f.to_string()
    } else {
        std::fs::read_to_string(f)?
    };
    let pool = args
        .iter()
        .position(|a| a == "--pool")
        .and_then(|i| args.get(i + 1))
        .cloned();
    let d = craft::data()?.context("crafting data not downloaded: ledger craft-data")?;
    let st = trade::stat_index().context("trade stat data not downloaded: ledger trade-data stats")?;
    let g = craft::trade_goal::read(&text, &d, &st, trade::filter_defs().as_deref(), pool.as_deref())?;
    if args.iter().any(|a| a == "--json") {
        println!("{}", serde_json::to_string(&g)?);
    } else {
        println!(
            "{} · base {} · item level {}",
            g.pool_id,
            g.base.as_deref().unwrap_or("(none named)"),
            g.ilvl.map_or("(not set)".into(), |l| l.to_string())
        );
        for t in &g.targets {
            let grp = t.group.map_or(String::new(), |gr| {
                format!("  [any {} of group {gr}]", t.need.unwrap_or(1))
            });
            println!("  target {} {} T{} or better{grp}", t.affix, t.text, t.max_tier);
        }
        for r in &g.read {
            println!("  {} {} → {}", if r.used { "+" } else { "-" }, r.filter, r.became);
        }
        for l in &g.left_out {
            println!("  left out: {l}");
        }
        for n in &g.notes {
            println!("  note: {n}");
        }
    }
    Ok(())
}

/// `ledger craft-import FILE|- [--json]`: a Craft of Exile simulator export read against the data (offline).
pub fn craft_import(args: &[String]) -> Result<()> {
    let arg = |i: usize| args.get(i).map(String::as_str);
    let Some(f) = arg(1) else {
        bail!("usage: ledger craft-import FILE|- [--json]")
    };
    let text = if f == "-" {
        std::io::read_to_string(std::io::stdin())?
    } else {
        std::fs::read_to_string(f)?
    };
    let d = craft::data()?.context("crafting data not downloaded: ledger craft-data")?;
    let dict = craft::coe_data()?.context("Craft of Exile's file not downloaded: ledger craft-data --coe")?;
    let imp = craft::coe::read(&text, &dict, &d)?;
    if arg(2) == Some("--json") {
        println!("{}", serde_json::to_string(&imp)?);
    } else {
        println!(
            "{} ({}, base {}), item level {}, {}",
            imp.base_item, imp.pool, imp.base_id, imp.ilvl, imp.rarity
        );
        for s in &imp.steps {
            let f: Vec<String> = s
                .filters
                .iter()
                .flat_map(|f| {
                    f.conds
                        .iter()
                        .map(move |c| format!("{} {} ≤{:?}", f.kind, c.text.as_deref().unwrap_or(&c.id), c.threshold))
                })
                .collect();
            println!(
                "  {:>2}. {:?} auto {} [{}] win {} fail {} coe {:?}",
                s.n,
                s.does,
                s.autopass,
                f.join("; "),
                s.win,
                s.fail,
                s.coe
            );
        }
        for p in &imp.problems {
            println!("  not read: {p}");
        }
    }
    Ok(())
}
