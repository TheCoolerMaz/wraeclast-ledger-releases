//! Craft of Exile simulator exports (its "export" JSON: `settings`, `data`, `config`, `results`)
//! read into a step list the Craft tab can run on the emulator (`src/tabs/craft/recipes/craftImport.ts`).
//!
//! The format isn't documented. What's read was worked out from a sample export
//! (`testdata/coe_amulet.json`) against Craft of Exile's data file:
//! - `settings.bitem` / `settings.base` = `bitems.id_bitem` / `bases.id_base`, `ilvl`, `rarity`,
//!   `quality`.
//! - `config[]` = one step each: `method` = ["currency", name, name_tier] (tier suffix `_normal` /
//!   `_greater` / `_perfect`; absent = plain), ["poe2_omens_toggle", omen_name],
//!   ["poe2_desecration", bone_name], ["poe2_perfect_essence", id_essence] (any `…essence…`
//!   method is read this way), ["catalyst", id_catalyst], [null] = the end.
//!   `autopass` = the step passes whatever the item; else `filters` = groups {type, treshold,
//!   conds: [{id, treshold, max, base}]}, a cond id being a `modifiers.id_modifier` or "quality".
//!   `actions.win` / `fail` = "next" | "loop" (repeat the step) | "restart" (a new base).
//! - `results[i]` = {cnt, pass}: how often Craft of Exile's own run used step i and how often it
//!   passed.
//! Anything else (routes, value filters, method options, starting mods, influences) is listed in
//! `problems` rather than guessed: the caller doesn't simulate an import with problems.
use super::Parsed;
use anyhow::{Context, Result};
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Serialize)]
pub struct Import {
    /// Pool id (`bases.id_base`) and its name ("Amulet").
    pub base_id: String,
    pub pool: String,
    pub base_item: String,
    pub ilvl: u32,
    pub rarity: String,
    pub quality: f64,
    pub steps: Vec<Step>,
    /// What couldn't be read; the import isn't run while there are any.
    pub problems: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct Step {
    /// 1-based, as Craft of Exile numbers them.
    pub n: usize,
    pub method: Vec<String>,
    pub does: Does,
    pub autopass: bool,
    pub filters: Vec<Filter>,
    pub win: String,
    pub fail: String,
    /// Craft of Exile's own run of the export: [uses, passes].
    pub coe: Option<[u64; 2]>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Does {
    /// `currency` as Craft of Exile names it ("transmute", "exalted", "fracturing"), tier 0 / 1 / 2.
    Currency {
        currency: String,
        tier: u8,
    },
    /// "Omen of Sinistral Exaltation".
    Omen {
        name: String,
    },
    Essence {
        name: String,
    },
    Bone {
        name: String,
    },
    Catalyst {
        name: String,
    },
    End,
    Unknown,
}

#[derive(Debug, Serialize)]
pub struct Filter {
    /// "and" | "or" | "not" | "count" (Craft of Exile's group types; only "and" seen so far).
    pub kind: String,
    pub threshold: Option<f64>,
    pub conds: Vec<Cond>,
}

#[derive(Debug, Serialize)]
pub struct Cond {
    /// A modifier id, or "quality".
    pub id: String,
    pub text: Option<String>,
    pub affix: Option<String>,
    pub threshold: Option<f64>,
}

fn s(v: &Value) -> String {
    match v {
        Value::String(x) => x.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}
fn opt_num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(x) => x.parse().ok(),
        _ => None,
    }
}
/// "sinistral_exaltation" → "Sinistral Exaltation", "the_liege" → "the Liege".
fn title(snake: &str) -> String {
    snake
        .split('_')
        .filter(|w| !w.is_empty())
        .map(|w| {
            if w == "the" || w == "of" {
                return w.to_string();
            }
            // by char, not byte: a pasted export's name can start with a multi-byte letter
            let mut c = w.chars();
            c.next()
                .map(|f| f.to_uppercase().collect::<String>() + c.as_str())
                .unwrap_or_default()
        })
        .collect::<Vec<_>>()
        .join(" ")
}
/// Present and not null / empty.
fn set(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::String(x) => !x.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
        _ => true,
    }
}

/// Text compared across sources: case, `+`, spacing and hybrid separators ignored.
pub fn same_text(a: &str, b: &str) -> bool {
    let n = |t: &str| {
        t.to_lowercase()
            .replace('+', "")
            .replace(", ", " ")
            .replace('\n', " ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    n(a) == n(b)
}

/// Craft of Exile's pool names that differ from ours.
fn our_pool_name(coe: &str) -> &str {
    match coe {
        "Shield (DEX)" => "Buckler",
        n => n,
    }
}

/// `dict` = Craft of Exile's data (its ids → names), `d` = the pools the import runs on (poe2db):
/// the base is found by name, each condition's mod by side and text.
pub fn read(text: &str, dict: &Parsed, d: &Parsed) -> Result<Import> {
    let j: Value = serde_json::from_str(text.trim()).context("not JSON: paste Craft of Exile's simulator export")?;
    let st = &j["settings"];
    let config = j["config"]
        .as_array()
        .context("no `config` steps: is this Craft of Exile's simulator export?")?;
    let mut problems = vec![];

    let bitem = s(&st["bitem"]);
    let (coe_base, base_item) = dict
        .ids
        .bitems
        .get(&bitem)
        .cloned()
        .with_context(|| format!("base item {bitem} isn't in Craft of Exile's data (refresh it?)"))?;
    let coe_name = dict
        .pools
        .get(&coe_base)
        .map(|p| p.base.name.clone())
        .with_context(|| format!("Craft of Exile base {coe_base} has no pool"))?;
    let pool = d
        .pools
        .values()
        .find(|p| p.base.name == our_pool_name(&coe_name) && p.base.items.iter().any(|i| i.name == base_item))
        .or_else(|| {
            d.pools
                .values()
                .find(|p| p.base.items.iter().any(|i| i.name == base_item))
        })
        .with_context(|| format!("{base_item} ({coe_name}) isn't a craftable base in the poe2db data"))?;
    let base_id = pool.base.id.clone();
    if !s(&st["base"]).is_empty() && s(&st["base"]) != coe_base {
        problems.push(format!(
            "settings.base {} doesn't match base item {base_item} (base {coe_base})",
            s(&st["base"])
        ));
    }
    let rarity = s(&st["rarity"]);
    if rarity != "normal" {
        problems.push(format!("starts {rarity}: only normal starting items are read so far"));
    }
    if set(&st["influences"]) {
        problems.push("influences aren't read".into());
    }
    let data = &j["data"];
    if set(&data["iaffixes"]) {
        problems.push("starting mods (data.iaffixes) aren't read yet".into());
    }
    for k in ["imprint", "enchant", "implicits", "veiledmods"] {
        if set(&data[k]) {
            problems.push(format!("data.{k} isn't read"));
        }
    }

    let results = j["results"].as_array();
    let mut steps = vec![];
    for (i, c) in config.iter().enumerate() {
        let n = i + 1;
        let method: Vec<String> = c["method"]
            .as_array()
            .map(|a| a.iter().map(s).collect())
            .unwrap_or_default();
        let m0 = method.first().map(String::as_str).unwrap_or("");
        let m1 = method.get(1).cloned().unwrap_or_default();
        let does = match m0 {
            "" => Does::End,
            "currency" => {
                let variant = method.get(2).map(String::as_str).unwrap_or("");
                let tier = if variant.ends_with("_perfect") {
                    2
                } else if variant.ends_with("_greater") {
                    1
                } else {
                    0
                };
                Does::Currency { currency: m1, tier }
            }
            "poe2_omens_toggle" => Does::Omen {
                name: format!("Omen of {}", title(&m1)),
            },
            "poe2_desecration" => Does::Bone { name: title(&m1) },
            "catalyst" => match dict.ids.catalysts.get(&m1) {
                Some(name) => Does::Catalyst { name: name.clone() },
                None => {
                    problems.push(format!("step {n}: catalyst {m1} isn't in the crafting data"));
                    Does::Unknown
                }
            },
            m if m.contains("essence") => match dict.ids.essences.get(&m1) {
                Some(name) => Does::Essence { name: name.clone() },
                None => {
                    problems.push(format!("step {n}: essence {m1} isn't in the crafting data"));
                    Does::Unknown
                }
            },
            _ => {
                problems.push(format!("step {n}: method {method:?} isn't read yet"));
                Does::Unknown
            }
        };
        if set(&c["mopts"]) {
            problems.push(format!("step {n}: method options (mopts) aren't read: {}", c["mopts"]));
        }
        if set(&c["vfilter"]) {
            problems.push(format!("step {n}: value filters (vfilter) aren't read"));
        }
        let mut filters = vec![];
        for f in c["filters"].as_array().into_iter().flatten() {
            let kind = s(&f["type"]);
            if !["and", "or", "not", "count"].contains(&kind.as_str()) {
                problems.push(format!("step {n}: filter type {kind:?} isn't read"));
            }
            let mut conds = vec![];
            for k in f["conds"].as_array().into_iter().flatten() {
                let id = s(&k["id"]);
                if set(&k["max"]) || set(&k["base"]) {
                    problems.push(format!(
                        "step {n}: a condition's max / base ({}, {}) isn't read",
                        k["max"], k["base"]
                    ));
                }
                let (id, text, affix) = match dict.ids.mods.get(&id) {
                    Some((t, a)) => {
                        // The same mod in our pool: side + text.
                        let ours = pool
                            .mods
                            .iter()
                            .chain(&pool.desecrated)
                            .chain(pool.essences.iter().map(|e| &e.m))
                            .find(|m| m.affix == *a && same_text(&m.text, t));
                        match ours {
                            Some(m) => (m.id.clone(), Some(m.text.clone()), Some(a.clone())),
                            None => {
                                problems.push(format!(
                                    "step {n}: \"{t}\" ({id}) doesn't roll on {} in the poe2db data",
                                    pool.base.name
                                ));
                                (id, Some(t.clone()), Some(a.clone()))
                            }
                        }
                    }
                    None if id == "quality" => (id, None, None),
                    None => {
                        problems.push(format!("step {n}: condition {id:?} isn't read"));
                        (id, None, None)
                    }
                };
                conds.push(Cond {
                    id,
                    text,
                    affix,
                    threshold: opt_num(&k["treshold"]),
                });
            }
            filters.push(Filter {
                kind,
                threshold: opt_num(&f["treshold"]),
                conds,
            });
        }
        let act = |k: &str| s(&c["actions"][k]);
        let (win, fail) = (act("win"), act("fail"));
        for (k, a) in [("win", &win), ("fail", &fail)] {
            if !["next", "loop", "restart"].contains(&a.as_str()) {
                problems.push(format!("step {n}: {k} action {a:?} isn't read yet"));
            }
        }
        let coe = results
            .and_then(|r| r.get(i))
            .and_then(|r| Some([r["cnt"].as_u64()?, r["pass"].as_u64()?]));
        steps.push(Step {
            n,
            method,
            does,
            autopass: c["autopass"].as_bool().unwrap_or(false),
            filters,
            win,
            fail,
            coe,
        });
    }
    Ok(Import {
        base_id,
        pool: pool.base.name.clone(),
        base_item,
        ilvl: opt_num(&st["ilvl"]).unwrap_or(1.0) as u32,
        rarity,
        quality: opt_num(&st["quality"]).unwrap_or(0.0),
        steps,
        problems,
    })
}
