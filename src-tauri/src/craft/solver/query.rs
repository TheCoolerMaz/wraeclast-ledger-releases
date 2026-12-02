//! Answers about a kept solve: an item's state, value and best move, the route, the choices from an item.

use super::*;

/// An item as the emulator holds it (src/tabs/craft/craftSim.ts `Item`; other fields are ignored).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PlanMod {
    pub text: String,
    pub affix: String,
    pub tier: u32,
    pub level: i32,
    #[serde(default)]
    pub families: Vec<String>,
    #[serde(default)]
    pub fractured: bool,
    #[serde(default)]
    pub desecrated: bool,
    #[serde(default)]
    pub crafted: bool,
    #[serde(default)]
    pub unrevealed: bool,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PlanItem {
    pub rarity: u8,
    pub ilvl: u32,
    #[serde(default)]
    pub corrupted: bool,
    #[serde(default)]
    pub sanctified: bool,
    #[serde(default, rename = "craftedLimit")]
    pub crafted_limit: Option<u32>,
    pub mods: Vec<PlanMod>,
    /// For a pending reveal: the lord omen the bone carried.
    #[serde(default)]
    pub lord: Option<String>,
    /// Catalyst quality (rings / amulets).
    #[serde(default)]
    pub catalyst: Option<PlanCatalyst>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PlanCatalyst {
    pub name: String,
    pub quality: u32,
}
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Query {
    /// Items to answer about (the emulator check's batches, reveal options as revealed items).
    #[serde(default)]
    pub items: Vec<PlanItem>,
    /// The route from an item (or a new base).
    #[serde(default)]
    pub route: Option<RouteQ>,
    /// Every move from this item with its expected cost.
    #[serde(default)]
    pub choices: Option<PlanItem>,
    /// The playbook from an item (or a new base): every situation, its move and how often.
    #[serde(default)]
    pub playbook: Option<RouteQ>,
}
#[derive(Clone, Debug, Default, Deserialize)]
pub struct RouteQ {
    #[serde(default)]
    pub from: Option<PlanItem>,
    #[serde(default)]
    pub max: Option<usize>,
}
#[derive(Clone, Debug, Serialize)]
pub struct Pending {
    pub side: &'static str,
    pub floor: i32,
}
#[derive(Clone, Debug, Default, Serialize)]
pub struct Answer {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Expected divine to finish (None: off what the solve worked out).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub v: Option<f64>,
    /// The best move's index; -1 = start over; -3 = not worked out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best: Option<i16>,
    pub goal: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// The item as the milestones' decision tables name it, and its milestone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    /// The targets on the item at a wanted tier (fractured or not), by short name, sorted: what the
    /// guided emulator's "play on" watches for a target landing (crafts that never fracture are one stage).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub held: Vec<String>,
    /// A bone's mod waiting to be revealed: its side and floor, and `e0` = the expected value of a
    /// fresh three (what Omen of Abyssal Echoes compares with).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending: Option<Pending>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub e0: Option<f64>,
    /// Divine starting over from this item gets back by selling it (`Request::salvage`), or by taking
    /// Astrid's Creativity out with an Orb of Extraction (`extract`; net of the Orb).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub salvage: Option<f64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub extract: bool,
}
/// Another move from the same item and its expected cost to finish (why the chosen one won).
#[derive(Clone, Debug, Serialize)]
pub struct Alt {
    pub label: String,
    pub q: f64,
    pub bound: bool,
}
/// Where the move can land, grouped by what to do next.
#[derive(Clone, Debug, Serialize)]
pub struct Outcome {
    /// "forward" (less left to pay), "done", "same" (nothing changed: the move again), "no closer"
    /// (as much or more left to pay: carry on), "bricked" (recovering beats rolling on: annul back
    /// down or start over).
    pub kind: &'static str,
    /// The best move from there ("Done", "Start over on a new base").
    pub then: String,
    pub p: f64,
    /// Expected divine to finish from there (the range over the states in the group).
    pub lo: f64,
    pub hi: f64,
    /// The likeliest states in the group, and how many others.
    pub states: Vec<String>,
    pub more: usize,
}
#[derive(Clone, Debug, Serialize)]
pub struct RouteRow {
    pub state: String,
    /// Expected divine to finish from this item, playing the best move after every roll.
    pub value: f64,
    #[serde(rename = "move")]
    pub mv: String,
    pub cost: f64,
    /// The chosen move's expected cost to finish (its own cost included; = `value`).
    pub q: f64,
    pub alts: Vec<Alt>,
    /// A new base and everything after it (its price included).
    pub fresh: Option<f64>,
    /// The chance the move leaves the item with a lower expected cost to finish.
    pub forward: f64,
    pub outcomes: Vec<Outcome>,
    /// The item's step in the plan in steps (`PlanStep::label`): the Steps view shows the row under it.
    pub step: String,
}
#[derive(Clone, Debug, Serialize)]
pub struct Choice {
    pub label: String,
    /// The move's index; -1 = start over (on a new base, or another starting item: `restartPrice`).
    #[serde(rename = "move")]
    pub mv: i16,
    /// Expected divine to finish after taking it (its own cost included).
    pub q: f64,
    pub cost: f64,
    /// Some outcome wasn't worked out: `q` is a lower bound.
    pub bound: bool,
}
#[derive(Clone, Debug, Default, Serialize)]
pub struct QueryOut {
    pub answers: Vec<Answer>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<Vec<RouteRow>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<Choice>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playbook: Option<Playbook>,
}

/// A state from its numeric key (`key_num`: rarity, count, `stride`-bit codes, quality bits).
pub(super) fn unkey(model: &Model, k: u128) -> ItemState {
    let r = (k & 3) as u8;
    let n = ((k >> 2) & 7) as usize;
    let (w, q) = (model.stride as usize, model.qsh);
    ItemState {
        r,
        mods: (0..n)
            .map(|j| unpack(model, ((k >> (5 + w * j)) & ((1u128 << w) - 1)) as u32))
            .collect(),
        q: ((k >> q) & 3) as u8,
        mq: (k >> (q + 2)) & 1 == 1,
        ast: (k >> (q + 3)) & 1 == 1,
    }
}

/// The emulator's item as a state (and its pending reveal: side, floor), or why it can't be.
pub(super) fn classify(
    model: &Model,
    req: &Request,
    it: &PlanItem,
) -> std::result::Result<(ItemState, Option<(u8, i32)>), String> {
    if it.corrupted || it.sanctified {
        return Err("The item is corrupted or sanctified.".into());
    }
    if it.ilvl != model.ilvl {
        return Err(format!(
            "The solve is for item level {}; this item is {}.",
            model.ilvl, it.ilvl
        ));
    }
    if it.crafted_limit.unwrap_or(1) > 2 {
        return Err("More than two crafted mods (one Astrid's Creativity) isn't modelled.".into());
    }
    if it.mods.iter().any(|m| m.families.iter().any(|f| f == "EssenceAbyss")) {
        return Err("The Abyss mark isn't modelled.".into());
    }
    let tix = |m: &PlanMod| req.targets.iter().position(|x| x.text == m.text && x.affix == m.affix);
    let mut mods = vec![];
    let mut pending = None;
    for m in &it.mods {
        let side = if m.affix == "prefix" { 0 } else { 1 };
        if m.unrevealed {
            if pending.is_some() {
                return Err("More than one unrevealed mod isn't modelled.".into());
            }
            pending = Some((side, m.level));
            continue;
        }
        let band = if m.fractured { 0 } else { band_of(model, m.level) };
        let flags =
            if m.fractured { FR } else { 0 } | if m.desecrated { DES } else { 0 } | if m.crafted { CR } else { 0 };
        if let Some(ti) = tix(m) {
            let ok = m.tier <= req.targets[ti].max_tier;
            mods.push(Mod {
                k: if ok { K_OK } else { K_BLK },
                i: ti as i8,
                side,
                band: if ok { 0 } else { band },
                flags,
            });
            continue;
        }
        if let Some(bi) = model
            .t
            .iter()
            .position(|t| m.families.iter().any(|f| t.families.contains(f)))
        {
            mods.push(Mod {
                k: K_BLK,
                i: bi as i8,
                side,
                band,
                flags,
            });
            continue;
        }
        // A fractured filler: the filler essence group it's in (that essence can't apply again).
        let g = if m.fractured && !m.crafted {
            model
                .egroups
                .iter()
                .position(|fs| m.families.iter().any(|f| fs.contains(f)))
                .map(|g| g as i8)
                .unwrap_or(-1)
        } else {
            -1
        };
        mods.push(Mod {
            k: K_F,
            i: g,
            side,
            band,
            flags,
        });
    }
    for i in 0..model.k {
        if mods.iter().filter(|m| m.k != K_F && m.i as usize == i).count() > 1 {
            return Err("Two mods in one target's group isn't modelled.".into());
        }
    }
    // Quality toward the goal: reached, at the default cap (20%), else none; partial quality rounds down.
    let q = match (&model.qgoal, &it.catalyst) {
        (Some((name, min)), Some(c)) if &c.name == name => {
            if c.quality >= *min {
                2
            } else if c.quality >= 20 {
                1
            } else {
                0
            }
        }
        _ => 0,
    };
    let mq = it.mods.iter().any(|m| m.text == MAX_QUALITY);
    let s = ItemState {
        r: it.rarity,
        mods,
        q,
        mq,
        ast: it.crafted_limit.unwrap_or(1) >= 2,
    };
    if count(&s, 0) > limit_of(model, s.r, 0) || count(&s, 1) > limit_of(model, s.r, 1) {
        return Err("The item has more mods than the solver's model allows.".into());
    }
    Ok((s, pending))
}

/// `keep` with Omen of Abyssal Echoes: thrown back once when the best is worse than `echo` (a click) plus
/// a fresh three. Returns the expected value, the weight of each outcome and the chance it's thrown back.
pub(super) fn keep_echo(vals: &[f64], q: &[f64], lq: Option<&[f64]>, echo: Option<f64>) -> (f64, Vec<f64>, f64) {
    let (mut order, mut w) = (vec![], vec![]);
    let e0 = keep(vals, q, lq, &mut order, &mut w);
    let Some(echo) = echo else { return (e0, w, 0.0) };
    let thr = echo + e0;
    let (mut e, mut pr) = (0.0, 0.0);
    let mut out = vec![0.0; vals.len()];
    for j in 0..vals.len() {
        if vals[j] <= thr {
            e += vals[j] * w[j];
            out[j] += w[j];
        } else {
            pr += w[j];
        }
    }
    e += pr * thr;
    for j in 0..vals.len() {
        out[j] += pr * w[j];
    }
    (e, out, pr)
}

/// A reveal's outcomes merged by key: (key, chance, chance as the lord omen's option).
pub(super) fn reveal_keys(model: &Model, r: &Reveal) -> Vec<(u128, f64, f64)> {
    let mut ent: Vec<(u128, f64, f64)> = vec![];
    let mut at: HashMap<u128, usize> = HashMap::new();
    let mut put = |k: u128, a: f64, b: f64| {
        let j = *at.entry(k).or_insert_with(|| {
            ent.push((k, 0.0, 0.0));
            ent.len() - 1
        });
        ent[j].1 += a;
        ent[j].2 += b;
    };
    for (y, p) in &r.out {
        put(key_num(model, y), *p, 0.0);
    }
    if let Some(l) = &r.lord {
        for (y, p) in l {
            put(key_num(model, y), 0.0, *p);
        }
    }
    ent
}

/// Where a move takes a state (a bone's reveal: what the best pick keeps), its expected cost to
/// finish, whether an outcome wasn't worked out (valued at 0, so a lower bound) and Abyssal Echoes'
/// throw-backs per use.
pub(super) fn move_dist(
    model: &mut Model,
    solved: &Solved,
    s: &ItemState,
    mv: &Move,
) -> Option<(Vec<(u128, f64)>, f64, bool, f64)> {
    let key = key_num(model, s);
    let mut bound = false;
    let mut val = |k: u128| match solved.val(k) {
        Some(v) => v,
        None => {
            bound = true;
            0.0
        }
    };
    if mv.kind == Kind::Desecrate {
        let st = bone_groups(model, s, mv)?;
        let mut dist: Vec<(u128, f64)> = vec![];
        let (mut q, mut tot, mut thrown) = (mv.cost, 0.0, 0.0);
        for (xp, xbase, xside) in st {
            let Some(r) = reveal_dist(model, &xbase, xside, bone_floor(mv), mv.lord.as_deref()) else {
                continue;
            };
            tot += xp;
            let ent = reveal_keys(model, &r);
            let vals: Vec<f64> = ent.iter().map(|e| val(e.0)).collect();
            let qs: Vec<f64> = ent.iter().map(|e| e.1).collect();
            let ls: Vec<f64> = ent.iter().map(|e| e.2).collect();
            let (e, w, pr) = keep_echo(&vals, &qs, r.lord.as_ref().map(|_| ls.as_slice()), mv.echoes);
            q += xp * e;
            thrown += xp * pr;
            for (j, en) in ent.iter().enumerate() {
                match dist.iter_mut().find(|d| d.0 == en.0) {
                    Some(d) => d.1 += xp * w[j],
                    None => dist.push((en.0, xp * w[j])),
                }
            }
        }
        if tot == 0.0 {
            return None;
        }
        return Some((dist, mv.cost + (q - mv.cost) / tot, bound, thrown / tot));
    }
    let d = outcomes(model, s, mv)?;
    let (mut selfp, mut acc) = (0.0, mv.cost);
    let mut dist = vec![];
    for (y, p) in d {
        let k = key_num(model, &y);
        dist.push((k, p));
        if k == key {
            selfp += p;
        } else {
            acc += p * val(k);
        }
    }
    if selfp >= 1.0 - 1e-12 {
        return None;
    }
    Some((dist, acc / (1.0 - selfp), bound, 0.0))
}
/// The one detail (a count in `hidden` at least t) that best tells a pattern's moves apart, if it's
/// right for ≥ 90% of the visits and beats always playing the most used move by 5 points.
pub(super) fn best_split(vis: &[([u8; 6], i16, f64)], label: &dyn Fn(i16) -> String) -> Option<Split> {
    let tot: f64 = vis.iter().map(|v| v.2).sum();
    if tot <= 0.0 {
        return None;
    }
    let dom = |it: &mut dyn Iterator<Item = &([u8; 6], i16, f64)>| -> (i16, f64) {
        let mut m: HashMap<i16, f64> = HashMap::new();
        for v in it {
            *m.entry(v.1).or_default() += v.2;
        }
        m.into_iter().max_by(|a, b| a.1.total_cmp(&b.1)).unwrap_or((-3, 0.0))
    };
    let (_, base) = dom(&mut vis.iter());
    let mut best: Option<(f64, usize, u8, i16, i16)> = None;
    for f in 0..6 {
        for t in 1..=3u8 {
            let (yes, yw) = dom(&mut vis.iter().filter(|v| v.0[f] >= t));
            let (no, nw) = dom(&mut vis.iter().filter(|v| v.0[f] < t));
            if yes == no || yes == -3 || no == -3 {
                continue;
            }
            let agree = (yw + nw) / tot;
            if best.is_none_or(|b| agree > b.0 + 1e-9) {
                best = Some((agree, f, t, yes, no));
            }
        }
    }
    let (agree, f, t, yes, no) = best?;
    if agree < 0.9 || agree < base / tot + 0.05 {
        return None;
    }
    let side = if f < 3 { "prefix" } else { "suffix" };
    let n = if t == 1 {
        format!("an unwanted {side} is")
    } else {
        format!("{t} unwanted {side}es are")
    };
    let any = if t == 1 {
        format!("a {side} is")
    } else {
        format!("{t} {side}es are")
    };
    let test = match f % 3 {
        0 => format!("{n} below the lowest wanted"),
        1 => format!("{any} desecrated"),
        _ => format!("{any} crafted"),
    };
    Some(Split {
        test,
        yes: label(yes),
        no: label(no),
        agree,
    })
}

pub(super) fn answer(model: &mut Model, solved: &Solved, it: &PlanItem) -> Answer {
    match classify(model, &solved.req, it) {
        Err(e) => Answer {
            error: Some(e),
            ..Default::default()
        },
        Ok((s, Some((side, floor)))) => {
            // The fresh three's expected value, unexplored outcomes at 1e12 (never kept).
            let e0 = reveal_dist(model, &s, side, floor, it.lord.as_deref()).map(|r| {
                let ent = reveal_keys(model, &r);
                let vals: Vec<f64> = ent.iter().map(|e| solved.val(e.0).unwrap_or(1e12)).collect();
                let qs: Vec<f64> = ent.iter().map(|e| e.1).collect();
                let ls: Vec<f64> = ent.iter().map(|e| e.2).collect();
                keep_echo(&vals, &qs, r.lord.as_ref().map(|_| ls.as_slice()), None).0
            });
            Answer {
                pending: Some(Pending {
                    side: if side == 0 { "prefix" } else { "suffix" },
                    floor,
                }),
                e0,
                label: Some(state_label(model, &solved.req, &s)),
                ..Default::default()
            }
        }
        Ok((s, None)) => {
            let k = key_num(model, &s);
            let back = restart_div(model, &solved.req) - restart_cost(model, &solved.req, &s).1;
            Answer {
                v: solved.val(k),
                best: Some(solved.best_of(k).unwrap_or(-3)),
                goal: is_goal(model, &s),
                salvage: (back > 0.0).then_some(back),
                extract: back > 0.0 && start_over_div(model, &solved.req, &s).1,
                label: Some(state_label(model, &solved.req, &s)),
                pattern: Some(pattern_label(model, &solved.req, &s)),
                stage: Some(stage_name(model, &solved.req, stage_mask(model, &s))),
                held: held_names(&solved.req, &s),
                ..Default::default()
            }
        }
    }
}

/// `Answer::held`: the targets at a wanted tier, by short name, sorted and once each.
pub(super) fn held_names(req: &Request, s: &ItemState) -> Vec<String> {
    let mut v: Vec<String> = s
        .mods
        .iter()
        .filter(|m| m.k == K_OK)
        .map(|m| short_text(&req.targets[m.i as usize].text))
        .collect();
    v.sort();
    v.dedup();
    v
}

pub(super) fn route(
    model: &mut Model,
    solved: &Solved,
    moves: &[Move],
    from: Option<ItemState>,
    max: usize,
) -> Vec<RouteRow> {
    let mut rows = vec![];
    let mut key = key_num(model, &from.unwrap_or(fresh()));
    let mut seen = HashSet::new();
    let (rst, _) = restart_of(model, &solved.req);
    let v_start = solved.val(key_num(model, &rst));
    while rows.len() < max && seen.insert(key) {
        let s = unkey(model, key);
        // Starting over from here (the item's sale credited) and everything after it.
        let fresh = v_start.map(|v| v + restart_cost(model, &solved.req, &s).0);
        let (Some(v), Some(b)) = (solved.val(key), solved.best_of(key)) else {
            break;
        };
        if is_goal(model, &s) || b < 0 {
            break;
        }
        let mv = &moves[b as usize];
        let Some((dist, q, _, _)) = move_dist(model, solved, &s, mv) else {
            break;
        };
        // Why this move: the next best moves' expected cost to finish (and a new base's).
        let alts: Vec<Alt> = choices(model, solved, moves, &s)
            .into_iter()
            .filter(|c| c.mv != b)
            .take(3)
            .map(|c| Alt {
                label: c.label,
                q: c.q,
                bound: c.bound,
            })
            .collect();
        // Where it lands, grouped by what comes next.
        let mut groups: Vec<Outcome> = vec![];
        let mut states: Vec<Vec<(String, f64)>> = vec![];
        let (mut forward, mut next, mut next_p) = (0.0, None, 0.0);
        for (k2, p) in dist {
            if p <= 0.0 {
                continue;
            }
            let (Some(v2), Some(nb)) = (solved.val(k2), solved.best_of(k2)) else {
                continue;
            };
            let s2 = unkey(model, k2);
            let (kind, then) = if k2 == key {
                ("same", mv.label.clone())
            } else if is_goal(model, &s2) {
                ("done", "Done".to_string())
            } else if nb == -1 {
                ("bricked", restart_label(model, &solved.req).into())
            } else if nb >= 0 && moves[nb as usize].kind == Kind::Annul && v2 >= v - 1e-12 {
                ("bricked", moves[nb as usize].label.clone())
            } else if nb >= 0 {
                (
                    if v2 < v - 1e-12 { "forward" } else { "no closer" },
                    moves[nb as usize].label.clone(),
                )
            } else {
                ("no closer", "?".into())
            };
            if v2 < v - 1e-12 {
                forward += p;
                if p > next_p {
                    next_p = p;
                    next = Some(k2);
                }
            }
            let gi = match groups.iter().position(|g| g.kind == kind && g.then == then) {
                Some(i) => i,
                None => {
                    groups.push(Outcome {
                        kind,
                        then,
                        p: 0.0,
                        lo: f64::INFINITY,
                        hi: 0.0,
                        states: vec![],
                        more: 0,
                    });
                    states.push(vec![]);
                    groups.len() - 1
                }
            };
            let g = &mut groups[gi];
            g.p += p;
            g.lo = g.lo.min(v2);
            g.hi = g.hi.max(v2);
            let label = state_label(model, &solved.req, &s2);
            match states[gi].iter_mut().find(|x| x.0 == label) {
                Some(x) => x.1 += p,
                None => states[gi].push((label, p)),
            }
        }
        for (g, mut st) in groups.iter_mut().zip(states) {
            st.sort_by(|a, b| b.1.total_cmp(&a.1));
            g.more = st.len().saturating_sub(2);
            g.states = st.into_iter().take(2).map(|x| x.0).collect();
        }
        groups.sort_by(|a, b| b.p.total_cmp(&a.p));
        rows.push(RouteRow {
            state: state_label(model, &solved.req, &s),
            step: step_label(&solved.req, &s),
            value: v,
            mv: mv.label.clone(),
            cost: mv.price,
            q,
            alts,
            fresh,
            forward,
            outcomes: groups,
        });
        match next {
            Some(k) => key = k,
            None => break,
        }
    }
    rows
}

/// Answers about a kept solve.
pub fn query(id: u64, q: &Query) -> Result<QueryOut> {
    let solved = kept(id)?;
    let mut model = build(&solved.pool, &solved.req)?;
    let (moves, _) = move_list(&model, &solved.req);
    let mut out = QueryOut {
        answers: q.items.iter().map(|it| answer(&mut model, &solved, it)).collect(),
        ..Default::default()
    };
    if let Some(r) = &q.route {
        let from = match &r.from {
            Some(it) => match classify(&model, &solved.req, it) {
                Ok((s, None)) => Some(s),
                _ => None,
            },
            None => None,
        };
        out.route = Some(if r.from.is_some() && from.is_none() {
            vec![]
        } else {
            route(&mut model, &solved, &moves, from, r.max.unwrap_or(16))
        });
    }
    if let Some(r) = &q.playbook {
        let from = r.from.as_ref().and_then(|it| match classify(&model, &solved.req, it) {
            Ok((s, None)) => Some(s),
            _ => None,
        });
        if r.from.is_none() || from.is_some() {
            let root = from
                .as_ref()
                .map(|s| key_num(&model, s))
                .unwrap_or_else(|| key_num(&model, &fresh()));
            let full = kept_playbook(id, root, || {
                playbook(&mut model, &solved, &moves, from, usize::MAX, 300_000)
            });
            out.playbook = Some(full.trimmed(r.max.unwrap_or(14)));
        }
    }
    if let Some(it) = &q.choices {
        out.choices = Some(match classify(&model, &solved.req, it) {
            Ok((s, None)) => choices(&mut model, &solved, &moves, &s),
            _ => vec![],
        });
    }
    Ok(out)
}
