//! States as keys: packing a state into a `u128`, its canonical form, and the predicates on it
//! (goal reached, dead, room for another mod).

use super::*;

/// Bits per mod code and the quality bits' shift for `nb` bands: a code is < 768 · nb (k 3 × i 16 ×
/// side 2 × band × flags 8). Codes under 2048 (one or two bands) take 12 bits (quality at bit 100:
/// 8 codes end at bit 99), else as wide as the codes need (16 bands:
/// 14 bits, quality at bits 117–120).
pub(super) fn key_layout(nb: u32) -> (u32, u32) {
    let max = 768 * nb - 1;
    let bits = (32 - max.leading_zeros()).max(12);
    if max < 2048 { (12, 100) } else { (bits, 5 + 8 * bits) }
}
pub(super) fn pack(model: &Model, m: &Mod) -> u32 {
    // `i` takes 16 values: a target (0–5) or a fractured filler's essence group (0–14), −1 none.
    ((((m.k as u32) * 16 + (m.i + 1) as u32) * 2 + m.side as u32) * model.nb + m.band as u32) * 8 + m.flags as u32
}
pub(super) fn unpack(model: &Model, mut c: u32) -> Mod {
    let flags = (c % 8) as u8;
    c /= 8;
    let band = (c % model.nb) as u8;
    c /= model.nb;
    let side = (c % 2) as u8;
    c /= 2;
    let i = (c % 16) as i8 - 1;
    Mod {
        k: (c / 16) as u8,
        i,
        side,
        band,
        flags,
    }
}
/// The state with interchangeable targets relabelled canonically, as sorted codes.
pub(super) fn canon(model: &Model, s: &ItemState) -> (u8, Vec<u32>) {
    let mut mods = s.mods.clone();
    for g in &model.sym {
        // Each target's profile (its mods as codes with the index blanked), sorted; relabel the
        // group's targets in profile order.
        let mut prof: Vec<(Vec<u32>, usize)> = g
            .iter()
            .map(|&i| {
                let mut v: Vec<u32> = mods
                    .iter()
                    .filter(|m| m.k != K_F && m.i as usize == i)
                    .map(|m| pack(model, &Mod { i: 0, ..*m }))
                    .collect();
                v.sort();
                (v, i)
            })
            .collect();
        prof.sort();
        let map: HashMap<usize, usize> = prof.iter().zip(g.iter()).map(|((_, from), &to)| (*from, to)).collect();
        for m in &mut mods {
            if m.k != K_F {
                if let Some(&to) = map.get(&(m.i as usize)) {
                    m.i = to as i8;
                }
            }
        }
    }
    let mut c: Vec<u32> = mods.iter().map(|m| pack(model, m)).collect();
    c.sort();
    (s.r, c)
}
/// Quality, the max-quality mod and Astrid's Creativity in a key (4 bits from `qsh`, above 8 mods' codes).
pub(super) fn qbits(model: &Model, s: &ItemState) -> u128 {
    ((s.q as u128) << model.qsh) | ((s.mq as u128) << (model.qsh + 2)) | ((s.ast as u128) << (model.qsh + 3))
}
/// One state stands for every finished item and one for every dead item with the same fractured
/// mods: a finished item's value is 0 whatever else it has, a dead one's is starting over, and
/// `dead` reads only fractured mods. The finished one keeps its wanted mods (and rarity), the dead
/// one only its fractured mods on a rare (the same stage: `stage_mask`). Bench crafts: 5–52% fewer
/// states, up to a quarter fewer reveal entries (none of them have moves).
pub(super) fn terminal(model: &Model, s: &ItemState) -> Option<ItemState> {
    if is_goal(model, s) {
        let mods: Vec<Mod> = s.mods.iter().filter(|m| m.k == K_OK).copied().collect();
        return (mods.len() != s.mods.len() || s.mq || s.ast).then(|| ItemState {
            r: s.r,
            mods,
            q: s.q,
            mq: false,
            ast: false,
        });
    }
    if s.mods.iter().any(|m| m.flags & FR != 0) && dead(model, s) {
        // With sale prices a dead item's targets set what it sells for: kept; Astrid's too while an Orb
        // of Extraction gets it back.
        let mods: Vec<Mod> = s
            .mods
            .iter()
            .filter(|m| m.flags & FR != 0 || (!model.salv.is_empty() && m.k == K_OK))
            .copied()
            .collect();
        let ast = s.ast && model.extract > 0.0;
        return (mods.len() != s.mods.len() || s.r != 2 || s.q != 0 || s.mq || s.ast != ast).then(|| ItemState {
            r: 2,
            mods,
            q: 0,
            mq: false,
            ast,
        });
    }
    None
}
pub(super) fn key_num(model: &Model, s: &ItemState) -> u128 {
    match terminal(model, s) {
        Some(t) => key_raw(model, &t),
        None => key_raw(model, s),
    }
}
pub(super) fn key_raw(model: &Model, s: &ItemState) -> u128 {
    if model.sym.is_empty() && s.mods.len() <= 8 {
        // No relabelling: pack and sort in place (the hot path).
        let mut c = [0u32; 8];
        let n = s.mods.len();
        for (j, m) in s.mods.iter().enumerate() {
            c[j] = pack(model, m);
        }
        c[..n].sort_unstable();
        let mut k: u128 = s.r as u128 | ((n as u128) << 2) | qbits(model, s);
        for (j, x) in c[..n].iter().enumerate() {
            k |= (*x as u128) << (5 + model.stride as usize * j);
        }
        return k;
    }
    let (r, c) = canon(model, s);
    let mut k: u128 = r as u128 | ((c.len() as u128) << 2) | qbits(model, s);
    for (j, x) in c.iter().enumerate() {
        k |= (*x as u128) << (5 + model.stride as usize * j);
    }
    k
}
pub(super) fn limit_of(model: &Model, r: u8, side: u8) -> usize {
    match r {
        1 => model.mlim[side as usize],
        2 => model.lim[side as usize],
        _ => 0,
    }
}
/// A base type's affix-limit implicits as the change to the rare limits, [prefix, suffix]
/// ("+2 Prefix Modifiers allowed, -2 Suffix Modifiers allowed"; craftSim's `affixDelta`).
pub fn affix_delta(implicits: &[String]) -> [i32; 2] {
    let mut d = [0, 0];
    for t in implicits {
        for part in t.split(", ") {
            let mut w = part.split_whitespace();
            let (Some(n), Some(side), Some(m), Some(a)) = (w.next(), w.next(), w.next(), w.next()) else {
                continue;
            };
            if !(m == "Modifier" || m == "Modifiers") || a != "allowed" || !(n.starts_with('+') || n.starts_with('-')) {
                continue;
            }
            let Ok(n) = n.parse::<i32>() else { continue };
            match side {
                "Prefix" => d[0] += n,
                "Suffix" => d[1] += n,
                _ => {}
            }
        }
    }
    d
}
pub(super) fn count(s: &ItemState, side: u8) -> usize {
    s.mods.iter().filter(|m| m.side == side).count()
}
pub(super) fn room(model: &Model, s: &ItemState, side: u8) -> bool {
    count(s, side) < limit_of(model, s.r, side)
}
pub(super) fn has_ok(s: &ItemState, i: usize) -> bool {
    s.mods.iter().any(|m| m.k == K_OK && m.i as usize == i)
}
pub(super) fn present(s: &ItemState, i: usize) -> bool {
    s.mods.iter().any(|m| m.k != K_F && m.i as usize == i)
}
/// Every group has at least its need of members at a wanted tier (and the quality goal).
pub(super) fn is_goal(model: &Model, s: &ItemState) -> bool {
    model
        .gs
        .iter()
        .all(|(ms, need)| ms.iter().filter(|&&i| has_ok(s, i)).count() >= *need)
        && (model.qgoal.is_none() || s.q == 2)
}
/// No goal can be reached: fractured mods never leave, so a group with fewer members left (not in a
/// slot fractured by something else) than it still needs, or fractured mods leaving too little room
/// for what the groups still need, is dead. Exact as a flow: each group sends its unmet need to the
/// sides its other members are on, each side holds its rare limit less its fractured mods (the
/// four cut conditions below). Groups of one: a fractured blocker, or fractured fillers + targets
/// held + targets missing over a side's limit (the check before groups).
pub(super) fn dead(model: &Model, s: &ItemState) -> bool {
    let mut fixed = [0usize; 2];
    for m in s.mods.iter().filter(|m| m.flags & FR != 0) {
        fixed[m.side as usize] += 1;
    }
    let cap = [
        model.lim[0].saturating_sub(fixed[0]),
        model.lim[1].saturating_sub(fixed[1]),
    ];
    let (mut on0, mut on1, mut total) = (0usize, 0usize, 0usize);
    for (ms, need) in &model.gs {
        let (mut f, mut a) = (0usize, [0usize; 2]);
        for &i in ms {
            match s.mods.iter().find(|m| m.k != K_F && m.i as usize == i) {
                Some(m) if m.flags & FR != 0 && m.k == K_OK => f += 1,
                Some(m) if m.flags & FR != 0 => {} // its slot fractured by something else
                _ => a[model.t[i].side as usize] += 1,
            }
        }
        let u = need.saturating_sub(f);
        if u > a[0] + a[1] {
            return true;
        }
        on0 += u.saturating_sub(a[1]);
        on1 += u.saturating_sub(a[0]);
        total += u;
    }
    on0 > cap[0] || on1 > cap[1] || total > cap[0] + cap[1]
}
pub(super) fn with_mod(s: &ItemState, m: Mod, r: u8) -> ItemState {
    let mut mods = s.mods.clone();
    mods.push(m);
    ItemState {
        r,
        mods,
        q: s.q,
        mq: s.mq,
        ast: s.ast,
    }
}
pub(super) fn without(s: &ItemState, idx: usize) -> ItemState {
    // The crafted mod gone: if it was the max-quality one, the cap is back to 20 (the quality stays).
    // Breach's mod is a crafted filler: a crafted target (an Alloy's) going leaves it; of
    // two crafted fillers the state can't tell which went, so either clears it (pessimistic).
    let m = s.mods[idx];
    ItemState {
        r: s.r,
        mods: s
            .mods
            .iter()
            .enumerate()
            .filter(|(j, _)| *j != idx)
            .map(|(_, m)| *m)
            .collect(),
        q: s.q,
        mq: s.mq && !(m.flags & CR != 0 && m.k == K_F),
        ast: s.ast,
    }
}
pub(super) fn thr(model: &Model, s: &ItemState) -> i32 {
    if !model.levels {
        return INF;
    }
    s.mods
        .iter()
        .filter(|m| m.k == K_OK && m.flags & FR == 0)
        .map(|m| model.min_ok[m.i as usize])
        .min()
        .unwrap_or(INF)
}
/// A non-target mod's level band (`Model::th`): how many of the targets' wanted levels it's at or above.
pub(super) fn band_of(model: &Model, level: i32) -> u8 {
    if !model.levels {
        return 0;
    }
    model.th.iter().filter(|&&t| t <= level).count() as u8
}
/// The line's place among `Model::th`: the last edge at or below it (th.len() when no unfractured
/// wanted mod: an infinite line). An unwanted unfractured mod is below the line iff its band ≤ this:
/// its level is under an edge at or below the line. With every wanted level an edge that's exact;
/// with edges dropped (`Request::level_edges`), a band straddling the line counts as not below.
pub(super) fn line_idx(model: &Model, s: &ItemState) -> u8 {
    let line = thr(model, s);
    if line == INF {
        return model.th.len() as u8;
    }
    (model.th.iter().filter(|&&t| t <= line).count() as u8).saturating_sub(1)
}
/// Unwanted (a filler or a blocker), not fractured, and below the line at `li` (with Whittling).
pub(super) fn is_below(model: &Model, m: &Mod, li: u8) -> bool {
    model.levels && m.k != K_OK && m.flags & FR == 0 && m.band <= li
}
pub(super) type Outs = Vec<(ItemState, f64)>;
/// Bands at most (15 targets: 15 distinct levels + 1).
pub(super) const NB_MAX: usize = MAX_TARGETS + 1;
/// Band edges by default (`Request::level_edges`).
pub(super) const LEVEL_EDGES: u32 = MAX_TARGETS as u32;
pub(super) fn masks(s: &ItemState) -> (u32, u32) {
    let (mut p, mut o) = (0u32, 0u32);
    for m in &s.mods {
        if m.k != K_F {
            p |= 1 << m.i;
        }
        if m.k == K_OK {
            o |= 1 << m.i;
        }
    }
    (p, o)
}
pub(super) fn meets_min(model: &Model, m: &PoolMod, floor: i32) -> bool {
    m.level as i32 >= floor
        || (floor > 0 && model.tops.get(&format!("{}|{}", m.affix, m.text)).copied() == Some(m.level))
}
