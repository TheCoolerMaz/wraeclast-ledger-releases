//! Characters, plans and gear templates, PoB headless (builds, gems, scoring) and the passive tree.

use crate::cli::{read_input, split_flags};
use anyhow::{Context, Result, bail};

/// `ledger characters [--json]`: the saved characters (Character tab) and their tree variants; reads only (the
/// first use imports the old single build, as the app does).
pub fn characters(args: &[String]) -> Result<()> {
    use wraeclast_ledger_lib::characters::{Sidecar, Store};
    let (_, flags) = split_flags(&args[1..]);
    let l = Store::default_store().list(&Sidecar)?;
    if flags.contains_key("json") {
        println!("{}", serde_json::to_string_pretty(&l)?);
    } else {
        for c in &l.characters {
            let s = c.summary.clone().unwrap_or_default();
            println!(
                "{} {} [{}] {} level {}, {} passives{}",
                if l.active.as_deref() == Some(c.id.as_str()) {
                    "*"
                } else {
                    " "
                },
                c.name,
                c.id,
                s.ascendancy.or(s.class).unwrap_or_else(|| "?".into()),
                s.level.unwrap_or(0),
                s.nodes,
                if c.legacy { " (imported)" } else { "" }
            );
            if c.kind == "plan" {
                let t = c
                    .template
                    .as_ref()
                    .map(|t| format!(", template {} ({})", t.archetype, t.mods.as_deref().unwrap_or("rare-2")))
                    .unwrap_or_default();
                let own = if c.own_slots.is_empty() {
                    String::new()
                } else {
                    format!(", your items: {}", c.own_slots.join(", "))
                };
                println!("    plan{t}{own}");
            }
            let mark = |id: &str| if c.active == id { "*" } else { " " };
            println!("    {} Current", mark("current"));
            for v in &c.variants {
                let d = if v.dropped.is_empty() {
                    String::new()
                } else {
                    format!(", {} don't connect", v.dropped.len())
                };
                let l = v.level.map(|l| format!(", level {l}")).unwrap_or_default();
                println!("    {} {} ({} points{l}{d})", mark(&v.id), v.name, v.nodes);
            }
        }
        if l.characters.is_empty() {
            println!("no characters");
        }
    }
    Ok(())
}

/// `ledger plan-archetypes [--json]`: the gear templates (PoB headless, offline); nothing is saved.
pub fn plan_archetypes(args: &[String]) -> Result<()> {
    let (_, flags) = split_flags(&args[1..]);
    let a = wraeclast_ledger_lib::pob::archetypes()?;
    if flags.contains_key("json") {
        println!("{}", serde_json::to_string_pretty(&a)?);
        return Ok(());
    }
    for t in a["archetypes"].as_array().into_iter().flatten() {
        println!(
            "{:<26} {} ({} / {}; {})",
            t["id"].as_str().unwrap_or("?"),
            t["name"].as_str().unwrap_or("?"),
            t["class"].as_str().unwrap_or("?"),
            t["ascendancy"].as_str().unwrap_or("-"),
            t["skills"][0].as_str().unwrap_or("")
        );
    }
    Ok(())
}

/// `ledger plan-template ARCHETYPE LEVEL [--mods M] [--class C] [--ascendancy A] [--out FILE] [--json]`: a template
/// build at a level, printed (and written as a code with `--out`); nothing is saved.
pub fn plan_template(args: &[String]) -> Result<()> {
    let (pos, flags) = split_flags(&args[1..]);
    let (Some(arch), Some(level)) = (pos.first(), pos.get(1).and_then(|l| l.parse::<u32>().ok())) else {
        bail!(
            "usage: ledger plan-template ARCHETYPE LEVEL [--mods rare-2|rare|bare] [--class C] [--ascendancy A] [--out FILE] [--json]"
        )
    };
    let spec = serde_json::json!({ "archetype": arch, "mods": flags.get("mods"), "class": flags.get("class"), "ascendancy": flags.get("ascendancy") });
    let b = wraeclast_ledger_lib::pob::template(&spec, level)?;
    if let Some(out) = flags.get("out") {
        std::fs::write(out, &b.code)?;
    }
    if flags.contains_key("json") {
        println!("{}", serde_json::to_string_pretty(&b)?);
    } else {
        let s = &b.build;
        println!(
            "{} / {} level {}: {} {:.0}, TotalEHP {:.0}, Life {:.0}, ES {:.0}",
            s.class.as_deref().unwrap_or("?"),
            s.ascendancy.as_deref().unwrap_or("-"),
            s.level.unwrap_or(0),
            s.dps_stat,
            s.base.get(&s.dps_stat).copied().unwrap_or(0.0),
            s.base.get("TotalEHP").copied().unwrap_or(0.0),
            s.base.get("Life").copied().unwrap_or(0.0),
            s.base.get("EnergyShield").copied().unwrap_or(0.0)
        );
        for i in &s.items {
            println!("  {:<12} {}", i.slot, i.name);
        }
        for n in &b.notes {
            println!("  note: {n}");
        }
    }
    Ok(())
}

/// `ledger pob-build FILE|- [--dps-skill LABEL] [--json]`: a build code loaded in PoB headless (offline); nothing
/// is saved.
pub fn pob_build(args: &[String]) -> Result<()> {
    let (pos, flags) = split_flags(&args[1..]);
    let Some(file) = pos.first().map(String::as_str) else {
        bail!("usage: ledger pob-build FILE|- [--dps-skill LABEL] [--json]")
    };
    let b =
        wraeclast_ledger_lib::pob::load_code_as(&read_input(Some(file))?, flags.get("dps-skill").map(String::as_str))?;
    if flags.contains_key("json") {
        println!("{}", serde_json::to_string_pretty(&b)?);
    } else {
        println!(
            "{} / {} level {}, {} nodes, main skill {}, DPS stat {} = {:.1}",
            b.class.as_deref().unwrap_or("?"),
            b.ascendancy.as_deref().unwrap_or("-"),
            b.level.unwrap_or(0),
            b.nodes,
            b.main_skill.as_deref().unwrap_or("?"),
            b.dps_stat,
            b.base.get(&b.dps_stat).copied().unwrap_or(0.0)
        );
        for i in &b.items {
            println!("  {:<12} {}", i.slot, i.name);
        }
        println!("{} sortable stats", b.stats.len());
    }
    Ok(())
}

/// `ledger pob-gems BUILD_FILE|- [--dps-skill LABEL] [--json]`: gem advice for a build's DPS skill (PoB headless,
/// offline); nothing is saved.
pub fn pob_gems(args: &[String]) -> Result<()> {
    let (pos, flags) = split_flags(&args[1..]);
    let Some(file) = pos.first().map(String::as_str) else {
        bail!("usage: ledger pob-gems BUILD_FILE|- [--dps-skill LABEL] [--json]")
    };
    let g = wraeclast_ledger_lib::pob::gems(
        Some(&read_input(Some(file))?),
        flags.get("dps-skill").map(String::as_str),
    )?;
    if flags.contains_key("json") {
        println!("{}", serde_json::to_string_pretty(&g)?);
    } else {
        let p = |v: &serde_json::Value| v.as_f64().map(|x| format!("{x:+.1}%")).unwrap_or_else(|| "?".into());
        println!(
            "{} {} {:.0} ({} supports tried in {:.2} s)",
            g["skill"].as_str().unwrap_or("?"),
            g["dps_stat"].as_str().unwrap_or(""),
            g["dps"].as_f64().unwrap_or(0.0),
            g["tried"],
            g["seconds"].as_f64().unwrap_or(0.0)
        );
        let a = &g["active"];
        if !a.is_null() {
            if !a["level_to"].is_null() {
                println!(
                    "  {} level {} → {}: {}",
                    a["name"].as_str().unwrap_or("?"),
                    a["level"],
                    a["level_to"],
                    p(&a["level_pct"])
                );
            }
            if !a["quality_pct"].is_null() {
                println!(
                    "  {} quality {}% → 20%: {}",
                    a["name"].as_str().unwrap_or("?"),
                    a["quality"],
                    p(&a["quality_pct"])
                );
            }
        }
        for s in g["supports"].as_array().into_iter().flatten() {
            println!("  has {}: worth {}", s["name"].as_str().unwrap_or("?"), p(&s["pct"]));
        }
        for c in g["candidates"].as_array().into_iter().flatten() {
            let what = match c["replaces"].as_str() {
                Some(r) => format!("for {r}: {}", p(&c["replace_pct"])),
                None => format!("add: {}", p(&c["add_pct"])),
            };
            let swap = if c["swap_pct"].is_null() {
                String::new()
            } else {
                format!(", for {}: {}", g["weakest"].as_str().unwrap_or("?"), p(&c["swap_pct"]))
            };
            let tags = [
                c["lineage"].as_bool().filter(|b| *b).map(|_| " lineage".to_string()),
                c["used_by"].as_str().map(|u| format!(" · in {u}")),
            ]
            .into_iter()
            .flatten()
            .collect::<String>();
            println!("  {:<28} {what}{swap}{tags}", c["name"].as_str().unwrap_or("?"));
        }
    }
    Ok(())
}

/// `ledger tree-data [BUILD_FILE] [--json]`: the passive tree (PoB headless, offline); nothing is saved.
pub fn tree_data(args: &[String]) -> Result<()> {
    let (pos, flags) = split_flags(&args[1..]);
    let code = pos.first().map(|f| read_input(Some(f))).transpose()?;
    let t = wraeclast_ledger_lib::pob::tree(code.as_deref())?;
    if flags.contains_key("json") {
        println!("{}", serde_json::to_string(&t)?);
    } else {
        let n = |k: &str| t[k].as_array().map_or(0, Vec::len);
        println!(
            "tree {} {} / {}: {} nodes, {} edges, {} classes, start {}, {} points allocated",
            t["version"].as_str().unwrap_or("?"),
            t["class"].as_str().unwrap_or("?"),
            t["ascendancy"].as_str().unwrap_or("-"),
            n("nodes"),
            n("edges"),
            n("classes"),
            t["start"],
            t["points"]
        );
    }
    Ok(())
}

/// `ledger tree-skills BUILD_FILE`: a build's skill groups and their DPS.
pub fn tree_skills(args: &[String]) -> Result<()> {
    let (pos, _) = split_flags(&args[1..]);
    let Some(build) = pos.first().map(String::as_str) else {
        bail!("usage: ledger tree-skills BUILD_FILE")
    };
    let sk = wraeclast_ledger_lib::pob::tree_skills(Some(&read_input(Some(build))?))?;
    println!(
        "DPS stat {}, main skill = group {}",
        sk["dps_stat"].as_str().unwrap_or("?"),
        sk["main"]
    );
    for g in sk["list"].as_array().into_iter().flatten() {
        println!(
            "  {:>2} {:<28} {:>10.1} DPS{}",
            g["index"],
            g["label"].as_str().unwrap_or("?"),
            g["dps"].as_f64().unwrap_or(0.0),
            if g["full_dps"] == true { " (in Full DPS)" } else { "" }
        );
    }
    Ok(())
}

/// `ledger tree-opt BUILD_FILE [REQ_JSON|-] [--json]`: run the passive tree optimiser; progress on stderr.
pub fn tree_opt(args: &[String]) -> Result<()> {
    let (pos, flags) = split_flags(&args[1..]);
    let Some(build) = pos.first().map(String::as_str) else {
        bail!("usage: ledger tree-opt BUILD_FILE [REQ_JSON|-] [--json]")
    };
    let code = read_input(Some(build))?;
    let req: serde_json::Value = match pos.get(1) {
        Some(f) => serde_json::from_str(&read_input(Some(f))?).context("request JSON")?,
        None => serde_json::json!({ "mode": "improve", "attributes": true,
            "weights": [{"stat": "dps", "weight": 1}, {"stat": "TotalEHP", "weight": 1}] }),
    };
    let r = wraeclast_ledger_lib::pob::optimise(&req, Some(&code), &mut |p| {
        eprintln!(
            "{} {}/{} points, score {:.4}, {} evals, {:.1} s",
            p["phase"].as_str().unwrap_or(""),
            p["points"],
            p["budget"],
            p["score"].as_f64().unwrap_or(0.0),
            p["evals"],
            p["seconds"].as_f64().unwrap_or(0.0)
        );
    })?;
    if flags.contains_key("json") {
        println!("{}", serde_json::to_string_pretty(&r)?);
    } else {
        print_tree_opt(&r);
    }
    Ok(())
}

/// The optimiser's result: points and objective, the main stats before → after, refunds, the steps, the code.
fn print_tree_opt(r: &serde_json::Value) {
    let f = |v: &serde_json::Value| v.as_f64().unwrap_or(0.0);
    let len = |k: &str| r[k].as_array().map_or(0, Vec::len);
    println!(
        "{}: {}/{} points (+{} −{}), objective {:.3} → {:.3}, {} evals ({:.1} ms each), {:.1} s{}",
        r["mode"].as_str().unwrap_or(""),
        r["points"],
        r["budget"],
        len("added"),
        len("removed"),
        f(&r["objective_before"]),
        f(&r["objective"]),
        r["evals"],
        f(&r["eval_ms"]),
        f(&r["seconds"]),
        if r["stopped"] == true {
            " (stopped)"
        } else if r["timed_out"] == true {
            " (time limit)"
        } else {
            ""
        }
    );
    let dps = r["dps_stat"].as_str().unwrap_or("CombinedDPS");
    for s in [
        dps,
        "TotalEHP",
        "Life",
        "EnergyShield",
        "Str",
        "Dex",
        "Int",
        "FireResist",
        "ColdResist",
        "LightningResist",
        "ChaosResist",
    ] {
        println!("  {:<16} {:>12.1} → {:>12.1}", s, f(&r["before"][s]), f(&r["after"][s]));
    }
    if let Some(n) = r["refunds"].as_u64().filter(|&n| n > 0) {
        println!(
            "refunds: {n}{}",
            r["refund_gold"]
                .as_f64()
                .map_or(String::new(), |g| format!(", {g:.0} gold at level {}", r["level"]))
        );
    }
    if let Some(steps) = r["steps"].as_array() {
        print_tree_opt_steps(r, steps, dps);
    }
    if let Some(e) = r["steps_error"].as_str() {
        println!("steps: {e}");
    }
    println!("code: {}", r["code"].as_str().unwrap_or(""));
}

/// The optimiser's steps in order: when each is affordable (the points the character has now, then a level
/// each, as the Tree tab shows it) and its DPS / EHP change over the step before.
fn print_tree_opt_steps(r: &serde_json::Value, steps: &[serde_json::Value], dps: &str) {
    let f = |v: &serde_json::Value| v.as_f64().unwrap_or(0.0);
    let (avail, level) = (r["available"].as_i64().unwrap_or(0), r["level"].as_i64().unwrap_or(100));
    let when = |p: i64| {
        if p <= avail {
            "now".to_string()
        } else {
            format!("level {}", level + p - avail)
        }
    };
    let (mut pd, mut pe) = (f(&r["before"][dps]), f(&r["before"]["TotalEHP"]));
    let pct = |a: f64, b: f64| if b > 0.0 { (a / b - 1.0) * 100.0 } else { 0.0 };
    println!("steps:");
    for (i, st) in steps.iter().enumerate() {
        let names: Vec<&str> = st["names"]
            .as_array()
            .map(|v| v.iter().filter_map(|x| x.as_str()).collect())
            .unwrap_or_default();
        let p = st["points"].as_i64().unwrap_or(0);
        let (d, e) = (f(&st["dps"]), f(&st["ehp"]));
        println!(
            "  {:>2}. {:<9} {} ({} pt{})  DPS {:+.1}%  EHP {:+.1}%",
            i + 1,
            when(p),
            names.last().unwrap_or(&"?"),
            names.len(),
            if names.len() == 1 { "" } else { "s" },
            pct(d, pd),
            pct(e, pe)
        );
        (pd, pe) = (d, e);
    }
}

/// `ledger tree-planner BUILD_FILE [--name NAME] [--send DIR|default]`: the game's Build Planner JSON for a build;
/// `--send` writes it into a BuildPlanner folder (`default`: the detected one).
pub fn tree_planner(args: &[String]) -> Result<()> {
    let (pos, flags) = split_flags(&args[1..]);
    let Some(build) = pos.first().map(String::as_str) else {
        bail!("usage: ledger tree-planner BUILD_FILE [--name NAME] [--send DIR|default]")
    };
    let code = read_input(Some(build))?;
    let mut req = serde_json::json!({});
    if let Some(n) = flags.get("name") {
        req["name"] = serde_json::json!(n);
    }
    let b = wraeclast_ledger_lib::pob::planner(Some(&code), &req)?;
    match flags.get("send").map(String::as_str) {
        None => println!("{}", serde_json::to_string_pretty(&b)?),
        Some(d) => {
            let dir = if d == "default" {
                wraeclast_ledger_lib::planner::default_dir()
                    .ok_or_else(|| anyhow::anyhow!("no BuildPlanner folder found; pass it"))?
            } else {
                std::path::PathBuf::from(d)
            };
            println!(
                "wrote {}",
                wraeclast_ledger_lib::planner::write(&dir, &b, None)?.display()
            );
        }
    }
    Ok(())
}

/// `ledger pob-score BUILD_FILE FETCH_JSON [--json]` or `BUILD_FILE ITEM_TEXT… --text`: score items against a
/// build (PoB headless).
pub fn pob_score(args: &[String]) -> Result<()> {
    let (pos, flags) = split_flags(&args[1..]);
    let (Some(build), Some(file)) = (pos.first().map(String::as_str), pos.get(1).map(String::as_str)) else {
        bail!("usage: ledger pob-score BUILD_FILE FETCH_JSON [--json] | BUILD_FILE ITEM_TEXT… --text")
    };
    let code = read_input(Some(build))?;
    // --text: item text files (the game's Ctrl+C / Ctrl+Alt+C, as copied items are scored), JSON out.
    if flags.contains_key("text") {
        let items: Vec<(String, String)> = pos[1..]
            .iter()
            .map(|f| Ok((f.clone(), read_input(Some(f))?)))
            .collect::<Result<_>>()?;
        let b = wraeclast_ledger_lib::pob::load_code(&code)?;
        let res = wraeclast_ledger_lib::pob::score_texts(&items, Some(&code))?;
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({ "build": b, "scores": res }))?
        );
        return Ok(());
    }
    let body: serde_json::Value = serde_json::from_str(&read_input(Some(file))?).context("fetch response JSON")?;
    let items: Vec<(String, serde_json::Value)> = body["result"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| Some((r.get("id")?.as_str()?.to_string(), r.get("item")?.clone())))
        .collect();
    let b = wraeclast_ledger_lib::pob::load_code(&code)?;
    let res = wraeclast_ledger_lib::pob::score(&items, Some(&code))?;
    if flags.contains_key("json") {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({ "build": b, "scores": res }))?
        );
    } else {
        let pct = |stat: &str, v: Option<&f64>| match (v, b.base.get(stat)) {
            (Some(n), Some(o)) if *o != 0.0 => format!("{:+.1}%", (n / o - 1.0) * 100.0),
            (Some(n), Some(o)) => format!("{:+.0}", n - o),
            _ => "-".into(),
        };
        for (r, (_, item)) in res.iter().zip(&items) {
            let name = format!(
                "{} {}",
                item["name"].as_str().unwrap_or(""),
                item["typeLine"].as_str().unwrap_or("")
            )
            .trim()
            .to_string();
            println!("{name}");
            if let Some(e) = &r.error {
                println!("  {e}");
            }
            for sl in &r.slots {
                println!(
                    "  {:<12} (replaces {}): {} {}, EHP {}, Life {}, ES {}",
                    sl.slot,
                    sl.replaces.as_deref().unwrap_or("nothing"),
                    b.dps_stat,
                    pct(&b.dps_stat, sl.stats.get(&b.dps_stat)),
                    pct("TotalEHP", sl.stats.get("TotalEHP")),
                    pct("Life", sl.stats.get("Life")),
                    pct("EnergyShield", sl.stats.get("EnergyShield")),
                );
            }
        }
    }
    Ok(())
}
