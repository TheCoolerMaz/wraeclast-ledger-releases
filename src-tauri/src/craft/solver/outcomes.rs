//! What a move does to a state: the outcome distribution of each currency, bone reveals and stages.

use super::*;

pub(super) fn base<'b>(
    model: &'b mut Model,
    s: &ItemState,
    reveal: bool,
    allow: [bool; 2],
    floor: i32,
) -> &'b DrawBase {
    let (pm, om) = masks(s);
    let key = (
        u8::from(reveal),
        floor,
        u8::from(allow[0]) | (u8::from(allow[1]) << 1),
        pm,
        om,
    );
    if !model.cache.contains_key(&key) {
        let mut fams: HashSet<&str> = HashSet::new();
        let mut adds: HashSet<&str> = HashSet::new();
        for i in 0..model.k {
            if pm & (1 << i) != 0 {
                fams.extend(model.t[i].families.iter().map(|x| x.as_str()));
            }
            if om & (1 << i) != 0 {
                adds.extend(model.t[i].adds.iter().map(|x| x.as_str()));
            }
        }
        let mut hits: Vec<(u8, i8, u8, u8, f64)> = vec![];
        let mut junk = [[0.0; NB_MAX]; 2];
        let mut fam_w: [HashMap<&str, f64>; 2] = [HashMap::new(), HashMap::new()];
        let iter: Box<dyn Iterator<Item = &Candidate>> = if reveal {
            Box::new(model.cands.iter().chain(model.dcands.iter()))
        } else {
            Box::new(model.cands.iter())
        };
        for c in iter {
            if !allow[c.side as usize] {
                continue;
            }
            if !c.des && !meets_min(model, c.m, floor) {
                continue;
            }
            if c.m.families.iter().any(|f| fams.contains(f.as_str())) {
                continue;
            }
            if c.m.blocks.iter().any(|b| adds.contains(b.as_str())) {
                continue;
            }
            if c.k != K_F && pm & (1 << c.i) != 0 {
                continue;
            }
            let w = if c.des { model.dw } else { c.m.weight };
            let band = if c.k == K_OK {
                0
            } else {
                band_of(model, c.m.level as i32)
            };
            if c.k == K_F {
                junk[c.side as usize][band as usize] += w;
                *fam_w[c.side as usize].entry(c.fam.as_str()).or_default() += w;
            } else if let Some(h) = hits
                .iter_mut()
                .find(|h| h.0 == c.k && h.1 == c.i && h.2 == c.side && h.3 == band)
            {
                h.4 += w;
            } else {
                hits.push((c.k, c.i, c.side, band, w));
            }
        }
        let jg = [0usize, 1].map(|si| {
            let (mut s1, mut s2) = (0.0, 0.0);
            for &w in fam_w[si].values() {
                s1 += w;
                s2 += w * w;
            }
            if s1 > 0.0 { s2 / s1 } else { 0.0 }
        });
        model.cache.insert(
            key,
            DrawBase {
                hits,
                junk,
                junk_group: jg,
            },
        );
    }
    &model.cache[&key]
}
pub(super) fn junk_after(b: &DrawBase, s: &ItemState, si: u8) -> [f64; NB_MAX] {
    let j = s.mods.iter().filter(|m| m.k == K_F && m.side == si).count() as f64;
    let row = b.junk[si as usize];
    let tot: f64 = row.iter().sum();
    if tot <= 0.0 {
        return row;
    }
    let f = (tot - j * b.junk_group[si as usize]).max(0.0) / tot;
    row.map(|w| w * f)
}
pub(super) fn draw(model: &mut Model, s: &ItemState, allow_sides: [bool; 2], floor: i32, flags: u8) -> Option<Outs> {
    let allow = [allow_sides[0] && room(model, s, 0), allow_sides[1] && room(model, s, 1)];
    if !allow[0] && !allow[1] {
        return None;
    }
    let nb = model.nb;
    let b = base(model, s, false, allow, floor);
    let mut out: Outs = vec![];
    let mut total = 0.0;
    for &(k, i, side, band, w) in &b.hits {
        out.push((
            with_mod(
                s,
                Mod {
                    k,
                    i,
                    side,
                    band,
                    flags,
                },
                s.r,
            ),
            w,
        ));
        total += w;
    }
    for si in 0..2u8 {
        if !allow[si as usize] {
            continue;
        }
        let ja = junk_after(b, s, si);
        for band in 0..nb as usize {
            let w = ja[band];
            if w > 0.0 {
                out.push((
                    with_mod(
                        s,
                        Mod {
                            k: K_F,
                            i: -1,
                            side: si,
                            band: band as u8,
                            flags,
                        },
                        s.r,
                    ),
                    w,
                ));
                total += w;
            }
        }
    }
    if total <= 0.0 {
        return None;
    }
    Some(out.into_iter().map(|(x, w)| (x, w / total)).collect())
}
pub(super) struct Reveal {
    pub(super) out: Outs,
    pub(super) lord: Option<Outs>,
}
pub(super) fn reveal_dist(
    model: &mut Model,
    s: &ItemState,
    side: u8,
    floor: i32,
    lord: Option<&str>,
) -> Option<Reveal> {
    let allow = [side == 0, side == 1];
    let nb = model.nb;
    let b = base(model, s, true, allow, floor);
    let mut out: Outs = vec![];
    let mut total = 0.0;
    for &(k, i, sd, band, w) in &b.hits {
        out.push((
            with_mod(
                s,
                Mod {
                    k,
                    i,
                    side: sd,
                    band,
                    flags: DES,
                },
                s.r,
            ),
            w,
        ));
        total += w;
    }
    let ja = junk_after(b, s, side);
    for band in 0..nb as usize {
        let w = ja[band];
        if w > 0.0 {
            out.push((
                with_mod(
                    s,
                    Mod {
                        k: K_F,
                        i: -1,
                        side,
                        band: band as u8,
                        flags: DES,
                    },
                    s.r,
                ),
                w,
            ));
            total += w;
        }
    }
    if total <= 0.0 {
        return None;
    }
    let mut lord_out = None;
    if let Some(l) = lord {
        // The lord's mods that can land here (what the item's targets block), as (k, i, band); cached
        // by side, lord and the targets present / at a wanted tier (all it depends on).
        let (pm, om) = masks(s);
        let li = model.lords.iter().position(|x| x == l).unwrap_or(usize::MAX) as u8;
        let key = (side, li, pm, om);
        if !model.lcache.contains_key(&key) {
            let mut fams: HashSet<&str> = HashSet::new();
            let mut adds: HashSet<&str> = HashSet::new();
            for i in 0..model.k {
                if pm & (1 << i) != 0 {
                    fams.extend(model.t[i].families.iter().map(|x| x.as_str()));
                }
                if om & (1 << i) != 0 {
                    adds.extend(model.t[i].adds.iter().map(|x| x.as_str()));
                }
            }
            let ls: Vec<(u8, i8, u8)> = model
                .dcands
                .iter()
                .filter(|c| {
                    c.side == side
                        && c.lord.as_deref() == Some(l)
                        && !c.m.families.iter().any(|f| fams.contains(f.as_str()))
                        && !c.m.blocks.iter().any(|x| adds.contains(x.as_str()))
                        && !(c.k != K_F && pm & (1 << c.i) != 0)
                })
                .map(|c| {
                    (
                        c.k,
                        c.i,
                        if c.k == K_OK {
                            0
                        } else {
                            band_of(model, c.m.level as i32)
                        },
                    )
                })
                .collect();
            model.lcache.insert(key, ls);
        }
        let ls = &model.lcache[&key];
        if !ls.is_empty() {
            let n = ls.len() as f64;
            lord_out = Some(
                ls.iter()
                    .map(|&(k, i, band)| {
                        (
                            with_mod(
                                s,
                                Mod {
                                    k,
                                    i,
                                    side,
                                    band,
                                    flags: DES,
                                },
                                s.r,
                            ),
                            1.0 / n,
                        )
                    })
                    .collect(),
            );
        }
    }
    Some(Reveal {
        out: out.into_iter().map(|(x, w)| (x, w / total)).collect(),
        lord: lord_out,
    })
}
pub(super) fn remove(
    model: &Model,
    s: &ItemState,
    filter: &dyn Fn(&Mod) -> bool,
    lowest: bool,
) -> Option<Vec<(ItemState, f64, u8)>> {
    let mut idx: Vec<usize> = (0..s.mods.len())
        .filter(|&j| s.mods[j].flags & FR == 0 && filter(&s.mods[j]))
        .collect();
    if lowest && !idx.is_empty() {
        // Whittling: the lowest band among the mods below the line (each lower than every wanted mod;
        // ties within a band at random), else the wanted mods at the line.
        let li = line_idx(model, s);
        let sinks: Vec<usize> = idx
            .iter()
            .copied()
            .filter(|&j| is_below(model, &s.mods[j], li))
            .collect();
        if let Some(lo) = sinks.iter().map(|&j| s.mods[j].band).min() {
            idx = sinks.into_iter().filter(|&j| s.mods[j].band == lo).collect();
        } else {
            let line = thr(model, s);
            let low: Vec<usize> = idx
                .iter()
                .copied()
                .filter(|&j| s.mods[j].k == K_OK && model.min_ok[s.mods[j].i as usize] == line)
                .collect();
            if !low.is_empty() {
                idx = low;
            }
        }
    }
    if idx.is_empty() {
        return None;
    }
    let n = idx.len() as f64;
    Some(idx.iter().map(|&j| (without(s, j), 1.0 / n, s.mods[j].side)).collect())
}
/// The Whittling floor's removal: candidate `c` (0-based) among the distinct mods (by code) the real
/// rule could take in some configuration of the level bands: every unfractured non-target-tier mod (a
/// filler or a blocker may sit below the line), and the unfractured wanted mods at the line (taken
/// when nothing is below it; with none, every non-wanted mod is below the infinite line).
pub(super) fn whittle_pick(model: &Model, s: &ItemState, c: usize) -> Option<Vec<(ItemState, f64, u8)>> {
    let line = s
        .mods
        .iter()
        .filter(|m| m.k == K_OK && m.flags & FR == 0)
        .map(|m| model.min_ok[m.i as usize])
        .min()
        .unwrap_or(INF);
    let mut cand: Vec<(u32, usize)> = (0..s.mods.len())
        .filter(|&j| {
            let m = &s.mods[j];
            m.flags & FR == 0 && (m.k != K_OK || model.min_ok[m.i as usize] == line)
        })
        .map(|j| (pack(model, &s.mods[j]), j))
        .collect();
    cand.sort_unstable();
    cand.dedup_by_key(|x| x.0);
    let &(_, j) = cand.get(c)?;
    Some(vec![(without(s, j), 1.0, s.mods[j].side)])
}
pub(super) fn merge(model: &Model, list: Outs) -> Outs {
    let mut order: Vec<u128> = vec![];
    let mut m: FxMap<u128, (ItemState, f64)> = FxMap::default();
    for (x, p) in list {
        let k = key_num(model, &x);
        match m.get_mut(&k) {
            Some(e) => e.1 += p,
            None => {
                order.push(k);
                m.insert(k, (x, p));
            }
        }
    }
    order.into_iter().map(|k| m.remove(&k).unwrap()).collect()
}
pub(super) fn after(
    model: &mut Model,
    rm: Option<Vec<(ItemState, f64, u8)>>,
    then: &mut dyn FnMut(&mut Model, &ItemState, u8) -> Option<Outs>,
) -> Option<Outs> {
    let rm = rm?;
    let mut out: Outs = vec![];
    let mut ok = 0.0;
    for (x, p, sd) in rm {
        let Some(a) = then(model, &x, sd) else { continue };
        ok += p;
        for (y, q) in a {
            out.push((y, p * q));
        }
    }
    if ok <= 0.0 {
        return None;
    }
    let o: Outs = out.into_iter().map(|(y, q)| (y, q / ok)).collect();
    Some(merge(model, o))
}
pub(super) fn outcomes(model: &mut Model, s: &ItemState, mv: &Move) -> Option<Outs> {
    let l = min_level(mv.kind, mv.tier);
    let sd = side_of(mv.omen);
    let side_filter = move |m: &Mod| sd.is_none_or(|x| m.side == x);
    match mv.kind {
        Kind::Transmute => {
            if s.r != 0 {
                return None;
            }
            let magic = ItemState {
                r: 1,
                mods: s.mods.clone(),
                q: s.q,
                mq: s.mq,
                ast: s.ast,
            };
            // A base that leaves a magic item no room (Absent Amulet): magic, nothing added.
            if !room(model, &magic, 0) && !room(model, &magic, 1) {
                return Some(vec![(magic, 1.0)]);
            }
            draw(model, &magic, [true, true], l, 0)
        }
        // Without room it adds nothing (the emulator uses it up on such a base): never offered.
        Kind::Augment => (s.r == 1 && s.mods.len() < 2)
            .then(|| draw(model, s, [true, true], l, 0))
            .flatten(),
        Kind::Regal => (s.r == 1)
            .then(|| {
                draw(
                    model,
                    &ItemState {
                        r: 2,
                        mods: s.mods.clone(),
                        q: s.q,
                        mq: s.mq,
                        ast: s.ast,
                    },
                    side_allow(mv.omen),
                    l,
                    0,
                )
            })
            .flatten(),
        Kind::Alchemy => {
            if s.r != 0 {
                return None;
            }
            let mut cur: Outs = vec![(
                ItemState {
                    r: 2,
                    mods: s.mods.clone(),
                    q: s.q,
                    mq: s.mq,
                    ast: s.ast,
                },
                1.0,
            )];
            for _ in 0..4 {
                let mut nx: Outs = vec![];
                for (x, p) in cur {
                    let al = match sd {
                        Some(side) => {
                            if room(model, &x, side) {
                                side_allow(mv.omen)
                            } else {
                                [side != 0, side != 1]
                            }
                        }
                        None => [true, true],
                    };
                    match draw(model, &x, al, 0, 0) {
                        None => nx.push((x, p)),
                        Some(o) => nx.extend(o.into_iter().map(|(y, q)| (y, p * q))),
                    }
                }
                cur = merge(model, nx);
            }
            Some(cur)
        }
        Kind::Exalt => {
            if s.r != 2 {
                return None;
            }
            if mv.omen == Omen::Greater {
                let first = draw(model, s, [true, true], l, 0)?;
                let mut out: Outs = vec![];
                for (x, p) in first {
                    match draw(model, &x, [true, true], l, 0) {
                        Some(sec) => out.extend(sec.into_iter().map(|(y, q)| (y, p * q))),
                        None => out.push((x, p)),
                    }
                }
                return Some(merge(model, out));
            }
            draw(model, s, side_allow(mv.omen), l, 0)
        }
        Kind::Chaos => {
            if s.r != 2 {
                return None;
            }
            let rm = if mv.omen == Omen::Whittling && mv.arg > 0 {
                whittle_pick(model, s, mv.arg - 1)
            } else {
                remove(model, s, &side_filter, mv.omen == Omen::Whittling)
            };
            after(model, rm, &mut |model, x, _| draw(model, x, [true, true], l, 0))
        }
        Kind::Annul => {
            if s.r == 0 {
                return None;
            }
            let rm = if mv.omen == Omen::Light {
                remove(model, s, &|m: &Mod| m.flags & DES != 0, false)
            } else {
                remove(model, s, &side_filter, false)
            };
            rm.map(|v| merge(model, v.into_iter().map(|(x, p, _)| (x, p)).collect()))
        }
        Kind::Fracture => fracture_outs(model, s, 0),
        Kind::Essence => {
            let e = &model.essences[mv.arg];
            let (ei, eside, eremoves, elevel, eg, emq) = (e.i, e.side, e.removes, e.level, e.g, e.mq);
            // One crafted mod (two with Astrid's Creativity), counted before the essence's own removal.
            if s.mods.iter().filter(|m| m.flags & CR != 0).count() >= 1 + s.ast as usize
                || (ei >= 0 && present(s, ei as usize))
            {
                return None;
            }
            if eg >= 0 && s.mods.iter().any(|m| m.k == K_F && m.flags & FR != 0 && m.i == eg) {
                return None;
            }
            let put = |model: &mut Model, x: &ItemState| -> Option<Outs> {
                if !room(model, x, eside) {
                    return None;
                }
                let m = if ei >= 0 {
                    Mod {
                        k: K_OK,
                        i: ei,
                        side: eside,
                        band: 0,
                        flags: CR,
                    }
                } else {
                    Mod {
                        k: K_F,
                        i: -1,
                        side: eside,
                        band: band_of(model, elevel),
                        flags: CR,
                    }
                };
                let mut y = with_mod(x, m, x.r);
                // Another essence (with Astrid's) leaves Breach's mod and its 40% cap in place.
                y.mq = x.mq || emq;
                Some(vec![(y, 1.0)])
            };
            if !eremoves {
                if s.r != 1 {
                    return None;
                }
                return put(
                    model,
                    &ItemState {
                        r: 2,
                        mods: s.mods.clone(),
                        q: s.q,
                        mq: s.mq,
                        ast: s.ast,
                    },
                );
            }
            if s.r != 2 {
                return None;
            }
            let rm = remove(model, s, &side_filter, false);
            after(model, rm, &mut |model, x, _| put(model, x))
        }
        Kind::Desecrate => None,
        Kind::Astrid => (s.r == 2 && !s.ast).then(|| vec![(ItemState { ast: true, ..s.clone() }, 1.0)]),
        Kind::Catalyst => {
            // Up to the goal from the quality the item has; the cap is 20%, 40% with the max-quality mod.
            let (_, min) = model.qgoal.as_ref()?;
            if s.q != mv.arg as u8 || 20 + if s.mq { 20 } else { 0 } < *min {
                return None;
            }
            Some(vec![(ItemState { q: 2, ..s.clone() }, 1.0)])
        }
    }
}
/// A Fracturing Orb's outcomes: one of the (revealed) mods fractured, uniformly. `unrevealed` = mods
/// waiting to be revealed, which count toward the four mods it needs but are never fractured.
pub(super) fn fracture_outs(model: &mut Model, s: &ItemState, unrevealed: usize) -> Option<Outs> {
    if s.r != 2
        || s.mods.len() + unrevealed < 4
        || s.mods.iter().any(|m| m.flags & FR != 0)
        || !s.mods.iter().any(|m| m.k == K_OK)
    {
        return None;
    }
    // A filler fractured: which filler essence's group it's in, by the fillers' weights.
    let p = 1.0 / s.mods.len() as f64;
    let mut list: Outs = vec![];
    for (j, x) in s.mods.iter().enumerate() {
        let fr = |i: i8| ItemState {
            r: s.r,
            mods: s
                .mods
                .iter()
                .enumerate()
                .map(|(jj, y)| {
                    if jj == j {
                        Mod {
                            flags: y.flags | FR,
                            band: 0,
                            i,
                            ..*y
                        }
                    } else {
                        *y
                    }
                })
                .collect(),
            q: s.q,
            mq: s.mq,
            ast: s.ast,
        };
        if x.k != K_F || x.flags & CR != 0 || model.egroups.is_empty() {
            list.push((fr(x.i), p));
            continue;
        }
        let mut rest = 1.0;
        for (g, &q) in model.eg_share[if x.flags & DES != 0 { 1 } else { 0 }][x.side as usize]
            .iter()
            .enumerate()
        {
            if q > 0.0 {
                list.push((fr(g as i8), p * q));
                rest -= q;
            }
        }
        if rest > 1e-12 {
            list.push((fr(-1), p * rest));
        }
    }
    Some(merge(model, list))
}
pub(super) struct Stage {
    pub(super) p: f64,
    pub(super) side: u8,
    pub(super) base: ItemState,
}
pub(super) fn bone_stages(model: &Model, s: &ItemState, mv: &Move) -> Option<Vec<Stage>> {
    if s.r != 2 || s.mods.iter().any(|m| m.flags & DES != 0) {
        return None;
    }
    if mv.arg == 0 && model.ilvl > 64 {
        return None;
    }
    let sd = side_of(mv.omen);
    let sides: Vec<u8> = match sd {
        Some(x) => vec![x],
        None => vec![0, 1],
    };
    let open: Vec<u8> = sides.into_iter().filter(|&x| room(model, s, x)).collect();
    if !open.is_empty() {
        let n = open.len() as f64;
        return Some(
            open.into_iter()
                .map(|side| Stage {
                    p: 1.0 / n,
                    side,
                    base: s.clone(),
                })
                .collect(),
        );
    }
    let rm = remove(model, s, &move |m: &Mod| sd.is_none_or(|x| m.side == x), false)?;
    Some(rm.into_iter().map(|(x, p, side)| Stage { p, side, base: x }).collect())
}
pub(super) fn bone_floor(mv: &Move) -> i32 {
    if mv.arg == 2 { 40 } else { 0 }
}
/// A bone's reveals as (chance, the item before the reveal, the side): its stages, each fractured
/// first for a `fracture` move (None when a stage can't take the fracture).
pub(super) fn bone_groups(model: &mut Model, s: &ItemState, mv: &Move) -> Option<Vec<(f64, ItemState, u8)>> {
    let st = bone_stages(model, s, mv)?;
    if !mv.fracture {
        return Some(st.into_iter().map(|x| (x.p, x.base, x.side)).collect());
    }
    let mut out = vec![];
    for x in st {
        for (y, q) in fracture_outs(model, &x.base, 1)? {
            out.push((x.p * q, y, x.side));
        }
    }
    Some(out)
}
