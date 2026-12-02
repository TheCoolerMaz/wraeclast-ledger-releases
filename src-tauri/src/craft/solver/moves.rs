//! The moves the solver may make (`Move`: a currency with its omens) and the list built for a request.

use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Kind {
    Transmute,
    Augment,
    Regal,
    Alchemy,
    Exalt,
    Chaos,
    Annul,
    Essence,
    Fracture,
    Desecrate,
    /// Catalysts up to the quality goal (`arg` = the quality before: 0 = none, 1 = 20%).
    Catalyst,
    /// Socket Astrid's Creativity (a rune: one more crafted mod allowed), rares.
    Astrid,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Omen {
    None,
    Sin,
    Dex,
    Greater,
    Whittling,
    Light,
}
#[derive(Clone, Debug)]
pub(super) struct Move {
    pub(super) kind: Kind,
    pub(super) tier: usize,
    pub(super) omen: Omen,
    /// Essence index / bone tier.
    pub(super) arg: usize,
    pub(super) lord: Option<String>,
    pub(super) echoes: Option<f64>,
    /// A bone with a Fracturing Orb before the reveal: the unrevealed mod counts toward the four
    /// mods a fracture needs but can't be fractured, so one target among three revealed mods locks
    /// one time in three.
    pub(super) fracture: bool,
    pub(super) label: String,
    /// What the solve minimises per use: `price` + the click price × `clicks`.
    pub(super) cost: f64,
    /// Divine per use.
    pub(super) price: f64,
    /// Clicks per use: one per item, + the reveal pick on a bone.
    pub(super) clicks: f64,
    /// Divine per Echoes throw-back: 0 on a bone carrying it (the omen is in `items`, paid on every
    /// use); `echoes` = it + a click at the click price.
    pub(super) echo_price: Option<f64>,
    /// What one use takes (MoveOut::items).
    pub(super) items: Vec<String>,
}
pub(super) fn side_of(o: Omen) -> Option<u8> {
    match o {
        Omen::Sin => Some(0),
        Omen::Dex => Some(1),
        _ => None,
    }
}
pub(super) fn side_allow(o: Omen) -> [bool; 2] {
    match o {
        Omen::Sin => [true, false],
        Omen::Dex => [false, true],
        _ => [true, true],
    }
}

/// Moves the solve works out only where a check shows they pay (see the end of `solve_inner`): variants
/// of a cheaper move that's also offered, which the bench crafts rarely choose (`WL_SOLVE_STATS`' move
/// table): Perfect currency next to a lower tier of it, a side omen next to the same move without
/// one, an Ancient bone next to a Preserved one carrying the same omens. Which of them win depends on
/// prices, so none is dropped: the check switches on any that beats a state's choice.
pub(super) fn lazy_moves(moves: &[Move]) -> Vec<bool> {
    moves
        .iter()
        .map(|m| match m.kind {
            Kind::Transmute | Kind::Augment | Kind::Regal | Kind::Exalt | Kind::Chaos | Kind::Annul => {
                (m.tier == 2
                    && moves
                        .iter()
                        .any(|b| b.kind == m.kind && b.omen == m.omen && b.arg == m.arg && b.tier < 2))
                    || (matches!(m.omen, Omen::Sin | Omen::Dex)
                        && moves
                            .iter()
                            .any(|b| b.kind == m.kind && b.tier == m.tier && b.arg == m.arg && b.omen == Omen::None))
            }
            Kind::Desecrate => {
                m.arg == 2
                    && moves.iter().any(|b| {
                        b.kind == Kind::Desecrate
                            && b.arg == 1
                            && b.omen == m.omen
                            && b.lord == m.lord
                            && b.echoes.is_some() == m.echoes.is_some()
                            && b.fracture == m.fracture
                    })
            }
            _ => false,
        })
        .collect()
}
pub(super) fn move_list(model: &Model, req: &Request) -> (Vec<Move>, Vec<String>) {
    let a = &req.allow;
    let mut tiers = vec![0usize];
    if a.greater {
        tiers.push(1);
    }
    if a.perfect {
        tiers.push(2);
    }
    let side_omens: Vec<Omen> = if a.omens {
        vec![Omen::None, Omen::Sin, Omen::Dex]
    } else {
        vec![Omen::None]
    };
    let mv = |kind, tier, omen, arg, lord: Option<String>, echoes: bool| (kind, tier, omen, arg, lord, echoes, false);
    let mut steps = vec![];
    for &t in &tiers {
        steps.push(mv(Kind::Transmute, t, Omen::None, 0, None, false));
        steps.push(mv(Kind::Augment, t, Omen::None, 0, None, false));
        for &o in &side_omens {
            steps.push(mv(Kind::Regal, t, o, 0, None, false));
            steps.push(mv(Kind::Exalt, t, o, 0, None, false));
            steps.push(mv(Kind::Chaos, t, o, 0, None, false));
        }
        if a.omens {
            steps.push(mv(Kind::Exalt, t, Omen::Greater, 0, None, false));
        }
        if model.levels {
            steps.push(mv(Kind::Chaos, t, Omen::Whittling, 0, None, false));
        }
        if model.wfloor {
            // One move per removable mod (by its place among the item's distinct candidates).
            for c in 0..model.lim[0] + model.lim[1] {
                steps.push(mv(Kind::Chaos, t, Omen::Whittling, c + 1, None, false));
            }
        }
    }
    for &o in &side_omens {
        steps.push(mv(Kind::Alchemy, 0, o, 0, None, false));
        steps.push(mv(Kind::Annul, 0, o, 0, None, false));
    }
    if a.bones && model.bone.is_some() {
        steps.push(mv(Kind::Annul, 0, Omen::Light, 0, None, false));
    }
    for (ei, e) in model.essences.iter().enumerate() {
        let os: Vec<Omen> = if e.removes {
            side_omens.clone()
        } else {
            vec![Omen::None]
        };
        for o in os {
            steps.push(mv(Kind::Essence, 0, o, ei, None, false));
        }
    }
    if a.fracture {
        steps.push(mv(Kind::Fracture, 0, Omen::None, 0, None, false));
    }
    if a.bones && model.bone.is_some() {
        // Omen of Abyssal Echoes is active before the reveal or not at all (it has to be used before
        // revealing, in case the reveal misses), so it's its own variant, paid on every use.
        let echo_opts: &[bool] = if req.prices.contains_key("Omen of Abyssal Echoes") {
            &[false, true]
        } else {
            &[false]
        };
        for bt in 0..3 {
            if bt == 0 && model.ilvl > 64 {
                continue;
            }
            for &o in &side_omens {
                for lord in std::iter::once(None).chain(model.lords.iter().map(|l| Some(l.clone()))) {
                    for &echoes in echo_opts {
                        steps.push(mv(Kind::Desecrate, 0, o, bt, lord.clone(), echoes));
                        if a.fracture {
                            steps.push((Kind::Desecrate, 0, o, bt, lord.clone(), echoes, true));
                        }
                    }
                }
            }
        }
    }
    let mut moves = vec![];
    let mut unpriced: HashSet<String> = HashSet::new();
    // Astrid's Creativity when two targets come from essences / Alloys (one crafted mod otherwise).
    let crafted_targets: HashSet<i8> = model
        .essences
        .iter()
        .filter(|e| e.i >= 0 && req.prices.contains_key(&e.name))
        .map(|e| e.i)
        .collect();
    if crafted_targets.len() >= 2 && !magic_only(req) {
        let item = "Astrid's Creativity".to_string();
        match req.prices.get(&item) {
            Some(&p) => moves.push(Move {
                kind: Kind::Astrid,
                tier: 0,
                omen: Omen::None,
                arg: 0,
                lord: None,
                echoes: None,
                fracture: false,
                label: item.clone(),
                cost: p,
                price: p,
                clicks: 1.0,
                echo_price: None,
                items: vec![item],
            }),
            None => {
                unpriced.insert(item);
            }
        }
    }
    if let Some((name, min)) = &model.qgoal {
        let item = format!("{name} Catalyst");
        for from in 0..2usize {
            let n = *min as i64 - if from == 1 { 20 } else { 0 };
            if n <= 0 {
                continue;
            }
            let Some(&p) = req.prices.get(&item) else {
                unpriced.insert(item.clone());
                continue;
            };
            let items = vec![item.clone(); n as usize];
            let label = format!("{n} × {item} (to {min}% quality)");
            moves.push(Move {
                kind: Kind::Catalyst,
                tier: 0,
                omen: Omen::None,
                arg: from,
                lord: None,
                echoes: None,
                fracture: false,
                label,
                cost: p * n as f64,
                price: p * n as f64,
                clicks: n as f64,
                echo_price: None,
                items,
            });
        }
    }
    // Staying magic: only the moves that keep an item normal or magic (an essence on a magic item makes
    // it rare, the rest need a rare).
    let magic = magic_only(req);
    for (kind, tier, omen, arg, lord, echoes, fracture) in steps {
        if magic && !(matches!(kind, Kind::Transmute | Kind::Augment) || (kind == Kind::Annul && omen != Omen::Light)) {
            continue;
        }
        let mut items: Vec<String> = vec![match kind {
            Kind::Alchemy => "Orb of Alchemy".into(),
            Kind::Annul => "Orb of Annulment".into(),
            Kind::Essence => model.essences[arg].name.clone(),
            Kind::Fracture => "Fracturing Orb".into(),
            Kind::Desecrate => format!("{} {}", BONE_TIERS[arg], model.bone.unwrap()),
            Kind::Catalyst | Kind::Astrid => unreachable!("listed apart"),
            _ => tier_name(kind, tier).into(),
        }];
        if let Some(o) = omen_name(kind, omen) {
            items.push(o.into());
        }
        let pick = if kind == Kind::Chaos && omen == Omen::Whittling && arg > 0 {
            format!(" (floor: removes pick {arg})")
        } else {
            String::new()
        };
        let label = items.join(" + ")
            + &pick
            + &lord
                .as_deref()
                .map(|l| format!(" + {}", lord_omen(l)))
                .unwrap_or_default()
            + if echoes { " + Omen of Abyssal Echoes" } else { "" }
            + if fracture {
                ", Fracturing Orb before revealing"
            } else {
                ""
            };
        if fracture {
            items.push("Fracturing Orb".into());
        }
        if let Some(l) = &lord {
            items.push(lord_omen(l).into());
        }
        if echoes {
            items.push("Omen of Abyssal Echoes".into());
        }
        let missing: Vec<&String> = items.iter().filter(|n| !req.prices.contains_key(*n)).collect();
        if !missing.is_empty() {
            unpriced.extend(missing.into_iter().cloned());
            continue;
        }
        let cost = items.iter().map(|n| req.prices[n]).sum();
        let clicks = items.len() as f64 + if kind == Kind::Desecrate { 1.0 } else { 0.0 };
        // The omen is paid with the move; a throw-back costs no divine, only its click.
        let echo_price = echoes.then_some(0.0);
        moves.push(Move {
            kind,
            tier,
            omen,
            arg,
            lord,
            echoes: echo_price,
            fracture,
            label,
            cost,
            price: cost,
            clicks,
            echo_price,
            items,
        });
    }
    // Clicks priced in: each move's cost and Echoes' throw-back (one click).
    let lam = click_price(req);
    for m in &mut moves {
        m.cost = m.price + lam * m.clicks;
        m.echoes = m.echo_price.map(|e| e + lam);
    }
    let mut u: Vec<String> = unpriced.into_iter().collect();
    u.sort();
    (moves, u)
}

/// Lower bound per target (`targetBounds` in the TS): the cheapest price over best-ever chance.
pub(super) fn target_bounds(moves: &[Move], p: &[Vec<f64>]) -> Vec<f64> {
    p.iter()
        .map(|row| {
            let lb = row
                .iter()
                .zip(moves)
                .filter(|(p, _)| **p > 0.0)
                .map(|(p, mv)| mv.cost / p)
                .fold(f64::INFINITY, f64::min);
            if lb.is_finite() { lb } else { 1e12 }
        })
        .collect()
}
/// Most mods one use of a move adds (a cap on how many targets it lands).
pub(super) fn move_adds(mv: &Move) -> f64 {
    match (mv.kind, mv.omen) {
        (Kind::Alchemy, _) => 4.0,
        (Kind::Exalt, Omen::Greater) => 2.0,
        (Kind::Annul | Kind::Fracture, _) => 0.0,
        _ => 1.0,
    }
}
/// Lower bound per set of missing targets (bit mask; `stateBounds` in the TS). A group missing M of
/// its members (not at a wanted tier now) still needs u = need − held of them, and every goal holds
/// at least u of those M, each landed at least once from here ("first landings"). So:
/// - when u = M, each of them is landed: the dearest one's own bound (the cheapest price over its
///   best-ever chance in one use);
/// - the group alone: per use the expected first landings it still counts are at most
///   min(mods the move adds, u, Σ its M members' chances) (Jensen: E min ≤ min E), so by Wald it
///   costs at least u × min over moves of price ÷ that;
/// - all groups together: U = Σ u first landings, each use landing at most min(mods it adds,
///   Σ over groups of min(u, Σ chances)) of them in expectation: U ÷ the most per divine (Wald).
/// The largest of these. Groups of one give the bound before groups exactly (the dearest target's
/// own bound, or m ÷ the most of the m one divine lands).
pub(super) fn state_bounds(model: &Model, moves: &[Move]) -> Vec<f64> {
    let p = target_chances(model, moves);
    let ht = target_bounds(moves, &p);
    let mut out = vec![0.0; 1 << model.k];
    let mut unmet: Vec<(f64, Vec<usize>)> = vec![];
    for (mask, o) in out.iter_mut().enumerate().skip(1) {
        let inm = |i: usize| mask & (1 << i) != 0;
        unmet.clear();
        let mut lb: f64 = 0.0;
        for (ms, need) in &model.gs {
            let miss: Vec<usize> = ms.iter().copied().filter(|&i| inm(i)).collect();
            let u = need.saturating_sub(ms.len() - miss.len());
            if u == 0 {
                continue;
            }
            if u == miss.len() {
                lb = miss.iter().map(|&i| ht[i]).fold(lb, f64::max);
            } else {
                let uf = u as f64;
                let one = moves
                    .iter()
                    .enumerate()
                    .filter(|(_, mv)| mv.cost > 0.0)
                    .map(|(j, mv)| {
                        let e = move_adds(mv).min(uf).min(miss.iter().map(|&i| p[i][j]).sum::<f64>());
                        if e > 0.0 { mv.cost / e } else { f64::INFINITY }
                    })
                    .fold(f64::INFINITY, f64::min);
                lb = lb.max(if one.is_finite() { uf * one } else { 1e12 });
            }
            unmet.push((u as f64, miss));
        }
        if unmet.is_empty() {
            continue; // every group met: 0
        }
        let m: f64 = unmet.iter().map(|x| x.0).sum();
        let mut r: f64 = 0.0;
        for (j, mv) in moves.iter().enumerate() {
            if !(mv.cost > 0.0) {
                continue;
            }
            let e: f64 = unmet
                .iter()
                .map(|(u, miss)| u.min(miss.iter().map(|&i| p[i][j]).sum::<f64>()))
                .sum();
            r = r.max(move_adds(mv).min(e) / mv.cost);
        }
        *o = lb.max(if r > 0.0 { m / r } else { 1e12 }).min(1e12);
    }
    out
}
