//! The model a solve runs on (`Model`, built from the pool and the request) and an item's state (`ItemState`).

use super::*;

pub(super) const K_OK: u8 = 0;
pub(super) const K_BLK: u8 = 1;
pub(super) const K_F: u8 = 2;
pub(super) const FR: u8 = 1;
pub(super) const DES: u8 = 2;
pub(super) const CR: u8 = 4;
pub(super) const INF: i32 = i32::MAX;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Mod {
    pub(super) k: u8,
    pub(super) i: i8,
    pub(super) side: u8,
    pub(super) band: u8,
    pub(super) flags: u8,
}
#[derive(Clone, Debug)]
pub(super) struct ItemState {
    pub(super) r: u8,
    pub(super) mods: Vec<Mod>,
    /// Catalyst quality of the goal's type: 0 none (or another type), 1 = 20%, 2 = the goal reached.
    /// It stays when the max-quality mod goes (catalysts to 40 first, then whittle it off).
    pub(super) q: u8,
    /// The item has "+#% to Maximum Quality" (Essence of the Breach's crafted mod: the cap is 40%).
    pub(super) mq: bool,
    /// Astrid's Creativity is socketed: two crafted mods allowed (one otherwise).
    pub(super) ast: bool,
}
/// A new base.
pub(super) fn fresh() -> ItemState {
    ItemState {
        r: 0,
        mods: vec![],
        q: 0,
        mq: false,
        ast: false,
    }
}
/// What starting over buys and its price: another of the first pasted starting item at `restartPrice`
/// when the request has both (and the item reads as a state), else a new base at `basePrice`.
/// The price is what the solve weighs: divine + the click price × `restartClicks` (`restart_div` =
/// the divine alone).
pub(super) fn restart_of(model: &Model, req: &Request) -> (ItemState, f64) {
    let (s, p) = restart_item(model, req).unwrap_or((fresh(), req.base_price));
    (s, p + click_price(req) * restart_clicks(req))
}
/// Starting over from `s`: (what the solve weighs, the divine), the item's sale (`Request::salvage`)
/// credited, never below nothing in divine (a brick that sells for more than a new base isn't a
/// profit the plan farms; it gets the base back).
pub(super) fn restart_cost(model: &Model, req: &Request, s: &ItemState) -> (f64, f64) {
    let (d, ex) = start_over_div(model, req, s);
    (
        d + click_price(req) * (restart_clicks(req) + if ex { 1.0 } else { 0.0 }),
        d,
    )
}
/// Clicks starting over from `s` takes: `restartClicks`, + 1 for an Orb of Extraction first.
pub(super) fn start_over_clicks(model: &Model, req: &Request, s: &ItemState) -> f64 {
    restart_clicks(req) + if start_over_div(model, req, s).1 { 1.0 } else { 0.0 }
}
/// The divine starting over from `s` costs, and whether an Orb of Extraction takes Astrid's
/// Creativity out first (it destroys the item: that or a sale, whichever leaves less to pay). A sale
/// never takes the cost below 0; Astrid's back can (it was paid for, so it isn't farmed: socketing it
/// costs more than the extraction returns).
pub(super) fn start_over_div(model: &Model, req: &Request, s: &ItemState) -> (f64, bool) {
    let r = restart_div(model, req);
    let sold = (r - salvage_of(model, s)).max(0.0);
    if s.ast && model.extract > 0.0 && r - model.extract + click_price(req) < sold {
        (r - model.extract, true)
    } else {
        (sold, false)
    }
}
/// The dearest `Request::salvage` entry the item satisfies (0 without one).
pub(super) fn salvage_of(model: &Model, s: &ItemState) -> f64 {
    if model.salv.is_empty() {
        return 0.0;
    }
    let (mut ok, mut fr) = (0u32, 0u32);
    for m in s.mods.iter().filter(|m| m.k == K_OK) {
        ok |= 1 << m.i;
        if m.flags & FR != 0 {
            fr |= 1 << m.i;
        }
    }
    model
        .salv
        .iter()
        .filter(|e| e.0 & !ok == 0 && e.1 & !fr == 0)
        .map(|e| e.2)
        .fold(0.0, f64::max)
}
pub(super) fn restart_div(model: &Model, req: &Request) -> f64 {
    restart_item(model, req).map(|x| x.1).unwrap_or(req.base_price)
}
pub(super) fn restart_item(model: &Model, req: &Request) -> Option<(ItemState, f64)> {
    let (p, it) = (req.restart_price?, req.start.first()?);
    match classify(model, req, it) {
        Ok((s, None)) => Some((s, p)),
        _ => None,
    }
}
/// The start-over move's label (the TS side matches on "Start over").
pub(super) fn restart_label(model: &Model, req: &Request) -> &'static str {
    if restart_item(model, req).is_some() {
        "Start over on another starting item"
    } else {
        "Start over on a new base"
    }
}
pub(super) struct TargetInfo {
    pub(super) side: u8,
    pub(super) families: HashSet<String>,
    pub(super) adds: Vec<String>,
}
pub(super) struct Candidate<'a> {
    pub(super) m: &'a PoolMod,
    pub(super) side: u8,
    pub(super) k: u8,
    pub(super) i: i8,
    pub(super) fam: String,
    pub(super) lord: Option<String>,
    pub(super) des: bool,
}
pub(super) struct EssenceChoice {
    pub(super) name: String,
    /// Its mod is "+#% to Maximum Quality" (Essence of the Breach).
    pub(super) mq: bool,
    pub(super) i: i8,
    pub(super) side: u8,
    pub(super) removes: bool,
    pub(super) level: i32,
    pub(super) families: Vec<String>,
    /// The essence's mod group among `Model::egroups` (a filler essence; -1 = a target's, or untracked).
    pub(super) g: i8,
}
pub(super) struct DrawBase {
    pub(super) hits: Vec<(u8, i8, u8, u8, f64)>,
    /// Filler weight per side and level band.
    pub(super) junk: [[f64; NB_MAX]; 2],
    pub(super) junk_group: [f64; 2],
}
pub(super) struct Model<'a> {
    pub(super) ilvl: u32,
    pub(super) k: usize,
    pub(super) t: Vec<TargetInfo>,
    pub(super) cands: Vec<Candidate<'a>>,
    pub(super) dcands: Vec<Candidate<'a>>,
    /// Rare affix limits, [prefix, suffix].
    pub(super) lim: [usize; 2],
    /// Magic affix limits per side: 1, less the base's "-N … allowed" (an Absent Amulet: 0 + 0, so
    /// Transmutation adds nothing and the Regal gives the first mod). A "+N" isn't
    /// given to magic items (craftSim's `limit`).
    pub(super) mlim: [usize; 2],
    pub(super) levels: bool,
    /// The Whittling floor (`Request::whittle_floor`): no level bands, Whittling's removal picked.
    pub(super) wfloor: bool,
    pub(super) min_ok: Vec<i32>,
    /// With Whittling: the targets' distinct wanted levels (`min_ok`), ascending. A non-target mod's
    /// band = how many of them its level is at or above (0..=th.len()), set from its real level when
    /// it lands and never changed; the line is always one of them (or infinite).
    pub(super) th: Vec<i32>,
    /// Bands: th.len() + 1 (1 without Whittling).
    pub(super) nb: u32,
    /// Key layout (`key_layout`): bits per mod code and where the quality bits start.
    pub(super) stride: u32,
    pub(super) qsh: u32,
    pub(super) essences: Vec<EssenceChoice>,
    /// Priced filler essences' mod groups (≤ 15): a fractured filler carries the one it's in as its `i`, and
    /// that essence can't apply again (craftPlanner's `egroups`).
    pub(super) egroups: Vec<Vec<String>>,
    /// [normal, desecrated][side][group]: the share of filler weight in each group.
    pub(super) eg_share: [[Vec<f64>; 2]; 2],
    pub(super) lords: Vec<String>,
    pub(super) bone: Option<&'static str>,
    pub(super) dw: f64,
    pub(super) tops: HashMap<String, u32>,
    /// Groups of interchangeable targets (each sorted); targets in one group may be relabelled.
    pub(super) sym: Vec<Vec<usize>>,
    pub(super) cache: FxMap<(u8, i32, u8, u32, u32), DrawBase>,
    /// A lord omen's reveal options by (side, lord, targets present, targets at a wanted tier).
    pub(super) lcache: FxMap<(u8, u8, u32, u32), Vec<(u8, i8, u8)>>,
    /// The quality goal: catalyst type and minimum %.
    pub(super) qgoal: Option<(String, u32)>,
    /// The goal's groups (`goal_groups`: members and need) and each target's group.
    pub(super) gs: Vec<(Vec<usize>, usize)>,
    pub(super) grp: Vec<usize>,
    /// `Request::salvage` as (targets mask, fractured mask, price).
    pub(super) salv: Vec<(u32, u32, f64)>,
    /// Divine an Orb of Extraction gets back from an item with Astrid's Creativity socketed before
    /// starting over: Astrid's price less the Orb's, when both are priced and that's above 0 (else 0).
    pub(super) extract: f64,
    /// Per target: only lower tiers of it can take its slot (labels say "too low"; else "blocked": a mod
    /// that can't sit beside it, a hybrid in its group, can too).
    pub(super) blk_lower: Vec<bool>,
}
pub(super) const MAX_QUALITY: &str = "+#% to Maximum Quality";
pub(super) const ASTRID: &str = "Astrid's Creativity";
pub const EXTRACTION: &str = "Orb of Extraction";

pub(super) fn build<'a>(pool: &'a Pool, req: &Request) -> Result<Model<'a>> {
    let ilvl = req.ilvl;
    let targets = &req.targets;
    let k = targets.len();
    if !(1..=MAX_TARGETS).contains(&k) {
        bail!("Pick 1 to {MAX_TARGETS} target mods (each group member counts).");
    }
    let gs = goal_groups(req)?;
    let mut grp = vec![0usize; k];
    for (g, (ms, _)) in gs.iter().enumerate() {
        for &i in ms {
            grp[i] = g;
        }
    }
    // Targets roll (normal or desecrated mods) or come only from an essence or an Alloy (crafted).
    let all: Vec<&PoolMod> = pool
        .mods
        .iter()
        .chain(pool.desecrated.iter())
        .chain(
            pool.essences
                .iter()
                .filter(|e| e.m.affix == "prefix" || e.m.affix == "suffix")
                .map(|e| &e.m),
        )
        .collect();
    let mut t = vec![];
    for x in targets {
        let mods: Vec<&&PoolMod> = all.iter().filter(|m| m.text == x.text && m.affix == x.affix).collect();
        if mods.is_empty() {
            bail!("\"{}\" ({}) doesn't roll on {}.", x.text, x.affix, pool.base.name);
        }
        let ok: Vec<&&&PoolMod> = mods
            .iter()
            .filter(|m| m.tier <= x.max_tier && m.level <= ilvl)
            .collect();
        if ok.is_empty() {
            bail!("\"{}\" T{} or better needs a higher item level.", x.text, x.max_tier);
        }
        t.push(TargetInfo {
            side: if x.affix == "prefix" { 0 } else { 1 },
            families: mods.iter().flat_map(|m| m.families.iter().cloned()).collect(),
            adds: ok[0].adds.clone(),
        });
    }
    for a in 0..k {
        for b in a + 1..k {
            if t[a].families.iter().any(|f| t[b].families.contains(f)) {
                bail!(
                    "\"{}\" and \"{}\" share a mod group: an item can't have both.",
                    targets[a].text,
                    targets[b].text
                );
            }
        }
    }
    let half = (pool.base.max_affix / 2).max(1) as i32;
    let bi = match &req.base {
        Some(b) => Some(
            pool.base
                .items
                .iter()
                .find(|i| &i.name == b)
                .ok_or_else(|| anyhow::anyhow!("{} isn't a {} base.", b, pool.base.name))?,
        ),
        None => None,
    };
    let delta = bi.map(|b| affix_delta(&b.implicits)).unwrap_or([0, 0]);
    let lim = [(half + delta[0]).max(0) as usize, (half + delta[1]).max(0) as usize];
    let mlim = [
        (1 + delta[0].min(0)).max(0) as usize,
        (1 + delta[1].min(0)).max(0) as usize,
    ];
    // Staying magic, the item never holds more than a magic one (the goal checks and `dead` read `lim`).
    let magic = magic_only(req);
    let lim = if magic { mlim } else { lim };
    let rname = if magic { "magic" } else { "rare" };
    // The fewest targets the goal needs on each side (a group's members on the other side taken
    // first) and in all; without groups, every target.
    let total_need: usize = gs.iter().map(|g| g.1).sum();
    if total_need > lim[0] + lim[1] {
        bail!(
            "The goal needs {} targets, but a {rname} {} holds {} mods.",
            total_need,
            bi.map(|b| b.name.as_str()).unwrap_or(pool.base.name.as_str()),
            lim[0] + lim[1]
        );
    }
    for si in 0..2u8 {
        let n: usize = gs
            .iter()
            .map(|(ms, need)| need.saturating_sub(ms.iter().filter(|&&i| t[i].side != si).count()))
            .sum();
        if n > lim[si as usize] {
            let (one, many) = if si == 0 {
                ("prefix", "prefixes")
            } else {
                ("suffix", "suffixes")
            };
            bail!(
                "{} {} targets, but a {rname} {} holds {} {}.",
                n,
                one,
                bi.map(|b| b.name.as_str()).unwrap_or(pool.base.name.as_str()),
                lim[si as usize],
                many
            );
        }
    }
    let bone = bone_kind(&pool.base.item_class);
    let des_only: Vec<bool> = targets
        .iter()
        .map(|x| {
            !pool.mods.iter().any(|m| m.text == x.text && m.affix == x.affix)
                && pool.desecrated.iter().any(|m| m.text == x.text && m.affix == x.affix)
        })
        .collect();
    let crafted_only = |x: &Target| {
        !pool
            .mods
            .iter()
            .chain(pool.desecrated.iter())
            .any(|m| m.text == x.text && m.affix == x.affix)
    };
    if let Some(x) = targets.iter().find(|x| crafted_only(x)) {
        if !req.allow.essences {
            bail!("\"{}\" comes only from an essence or an Alloy: tick essences.", x.text);
        }
    }
    if des_only.iter().any(|&d| d) && (!req.allow.bones || bone.is_none()) {
        bail!("A desecrated target needs bones: tick bones.");
    }
    if magic {
        if let Some(x) = targets.iter().find(|x| crafted_only(x)) {
            bail!(
                "\"{}\" comes only from an essence or an Alloy, which makes the item rare: it can't stay magic.",
                x.text
            );
        }
        if des_only.iter().any(|&d| d) {
            bail!("A desecrated target needs bones, which only work on rares: the item can't stay magic.");
        }
        if req.start.iter().any(|it| it.rarity > 1) {
            bail!("The starting item is rare: it can't stay magic.");
        }
    }
    let whittle =
        req.allow.whittling && req.prices.contains_key("Omen of Whittling") && req.prices.contains_key("Chaos Orb");
    let min_ok: Vec<i32> = targets
        .iter()
        .map(|x| {
            all.iter()
                .filter(|m| m.text == x.text && m.affix == x.affix && m.tier <= x.max_tier && m.level <= ilvl)
                .map(|m| m.level as i32)
                .min()
                .unwrap()
        })
        .collect();
    let classify = |m: &'a PoolMod, des: bool| -> Option<Candidate<'a>> {
        if m.level > ilvl || (m.affix != "prefix" && m.affix != "suffix") {
            return None;
        }
        if !des && m.weight <= 0.0 {
            return None;
        }
        let ti = targets.iter().position(|x| x.text == m.text && x.affix == m.affix);
        let (kk, ii) = match ti {
            Some(ti) => (if m.tier <= targets[ti].max_tier { K_OK } else { K_BLK }, ti as i8),
            None => match t.iter().position(|x| m.families.iter().any(|f| x.families.contains(f))) {
                Some(bi) => (K_BLK, bi as i8),
                None => (K_F, -1),
            },
        };
        Some(Candidate {
            m,
            side: if m.affix == "prefix" { 0 } else { 1 },
            k: kk,
            i: ii,
            fam: m.families.first().cloned().unwrap_or_else(|| m.id.clone()),
            lord: if des { m.lord.clone() } else { None },
            des,
        })
    };
    let cands: Vec<Candidate> = pool.mods.iter().filter_map(|m| classify(m, false)).collect();
    let dcands: Vec<Candidate> = if req.allow.bones && bone.is_some() {
        pool.desecrated.iter().filter_map(|m| classify(m, true)).collect()
    } else {
        vec![]
    };
    let mut essences = vec![];
    if req.allow.essences {
        for e in &pool.essences {
            // Alloys (like Perfect essences: remove a random mod, add a crafted one) only for a target.
            if e.m.level > ilvl || (e.alloy && !targets.iter().any(|x| x.text == e.m.text && x.affix == e.m.affix)) {
                continue;
            }
            if pool
                .essences
                .iter()
                .filter(|o: &&EssenceMod| o.essence == e.essence)
                .count()
                != 1
            {
                continue;
            }
            if e.m.affix != "prefix" && e.m.affix != "suffix" {
                continue;
            }
            let side = if e.m.affix == "prefix" { 0 } else { 1 };
            let ti = targets.iter().position(|x| x.text == e.m.text && x.affix == e.m.affix);
            if let Some(ti) = ti {
                if e.m.tier <= targets[ti].max_tier {
                    essences.push(EssenceChoice {
                        name: e.essence.clone(),
                        mq: false,
                        i: ti as i8,
                        side,
                        removes: e.removes || e.alloy,
                        level: e.m.level as i32,
                        families: e.m.families.clone(),
                        g: -1,
                    });
                }
                continue;
            }
            if t.iter().any(|x| e.m.families.iter().any(|f| x.families.contains(f))) {
                continue;
            }
            essences.push(EssenceChoice {
                name: e.essence.clone(),
                mq: e.m.text == MAX_QUALITY,
                i: -1,
                side,
                removes: e.removes,
                level: e.m.level as i32,
                families: e.m.families.clone(),
                g: -1,
            });
        }
    }
    let mut egroups: Vec<Vec<String>> = vec![];
    for e in essences.iter_mut() {
        if e.i >= 0 || !req.prices.contains_key(&e.name) {
            continue; // unpriced: never a move
        }
        let mut g = egroups
            .iter()
            .position(|fs| fs.iter().any(|f| e.families.contains(f)))
            .map(|g| g as i8)
            .unwrap_or(-1);
        if g < 0 && egroups.len() < 15 {
            egroups.push(e.families.clone());
            g = egroups.len() as i8 - 1;
        }
        e.g = g;
    }
    // A revealed (DES-flagged) filler came from a bone's reveal, which draws normal mods at their
    // weights and desecrated ones at the desecrated weight: its group shares are over both
    // (desecrated fillers alone, at weight 1, would put nearly every revealed filler in no group, and the
    // plan would offer essences the emulator refuses on it).
    let rdw = req.desecrated_weight.unwrap_or(1000.0) * pool_scale(pool);
    let eg_share_of = |list: &[(&Candidate, f64)]| -> [Vec<f64>; 2] {
        let one = |si: u8| -> Vec<f64> {
            let fill: Vec<&(&Candidate, f64)> = list.iter().filter(|(c, _)| c.side == si && c.k == K_F).collect();
            let tot: f64 = fill.iter().fold(0.0, |a, (_, w)| a + w);
            egroups
                .iter()
                .map(|fs| {
                    if tot > 0.0 {
                        fill.iter()
                            .filter(|(c, _)| c.m.families.iter().any(|f| fs.contains(f)))
                            .fold(0.0, |a, (_, w)| a + w)
                            / tot
                    } else {
                        0.0
                    }
                })
                .collect()
        };
        [one(0), one(1)]
    };
    let normal: Vec<(&Candidate, f64)> = cands.iter().map(|c| (c, c.m.weight)).collect();
    let revealed: Vec<(&Candidate, f64)> = normal.iter().copied().chain(dcands.iter().map(|c| (c, rdw))).collect();
    let eg_share = [eg_share_of(&normal), eg_share_of(&revealed)];
    let mut lords: Vec<String> = dcands
        .iter()
        .filter(|c| c.k == K_OK)
        .filter_map(|c| c.lord.clone())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    lords.sort();
    let mut tops: HashMap<String, u32> = HashMap::new();
    for m in &pool.mods {
        if m.level > ilvl {
            continue;
        }
        let e = tops.entry(format!("{}|{}", m.affix, m.text)).or_insert(0);
        if m.level > *e {
            *e = m.level;
        }
    }
    let dw = req.desecrated_weight.unwrap_or(1000.0) * pool_scale(pool);
    let wfloor = whittle && req.whittle_floor;
    let levels = whittle && !wfloor;
    let mut th: Vec<i32> = if levels { min_ok.clone() } else { vec![] };
    th.sort_unstable();
    th.dedup();
    // Over the cap: drop the upper of the two closest edges (the lowest edge always stays, so every
    // finite line has an edge at or below it).
    let cap = req.level_edges.unwrap_or(LEVEL_EDGES).max(1) as usize;
    while th.len() > cap {
        let j = (1..th.len())
            .min_by_key(|&j| (th[j] - th[j - 1], std::cmp::Reverse(j)))
            .unwrap();
        th.remove(j);
    }
    let nb = th.len() as u32 + 1;
    let (stride, qsh) = key_layout(nb);
    let mut salv = vec![];
    for e in &req.salvage {
        if e.targets.iter().chain(&e.fractured).any(|&i| i >= k)
            || !e.fractured.iter().all(|i| e.targets.contains(i))
            || !(e.price >= 0.0)
        {
            bail!("A sale price names targets the craft doesn't have.");
        }
        salv.push((
            e.targets.iter().fold(0u32, |a, &i| a | 1 << i),
            e.fractured.iter().fold(0u32, |a, &i| a | 1 << i),
            e.price,
        ));
    }
    // Orb of Extraction: "Destroys an Equipment item, returning any non Socket-Bound Augments socketed in
    // it" (game data); Astrid's Creativity isn't socket-bound, so it comes back.
    let extract = match (req.prices.get(ASTRID), req.prices.get(EXTRACTION)) {
        (Some(&a), Some(&o)) if a - o > 0.0 => a - o,
        _ => 0.0,
    };
    let blk_lower: Vec<bool> = (0..k)
        .map(|i| {
            cands
                .iter()
                .chain(dcands.iter())
                .filter(|c| c.k == K_BLK && c.i as usize == i)
                .all(|c| c.m.text == targets[i].text && c.m.affix == targets[i].affix)
        })
        .collect();
    let mut model = Model {
        ilvl,
        k,
        t,
        cands,
        dcands,
        lim,
        mlim,
        levels,
        wfloor,
        min_ok,
        th,
        nb,
        stride,
        qsh,
        essences,
        egroups,
        eg_share,
        lords,
        bone,
        dw,
        tops,
        sym: vec![],
        cache: FxMap::default(),
        lcache: FxMap::default(),
        qgoal: req.quality.as_ref().map(|g| (g.catalyst.clone(), g.min)),
        gs,
        grp,
        salv,
        extract,
        blk_lower,
    };
    if !req.no_merge {
        model.sym = symmetry(&model, &req.allow);
    }
    Ok(model)
}

/**
 * Interchangeable targets: same side, same wanted-tier level, the same odds in every draw (the
 * weights of their wanted and lower tiers and of the mods that block them, by level, both pools),
 * the same tags, lords and essences. A state with two of them swapped is the same craft, so states
 * are keyed with such targets relabelled in a canonical order (fewer states, same answer).
 */
pub(super) fn symmetry(model: &Model, allow: &Allow) -> Vec<Vec<usize>> {
    // A mod's level matters only through the thresholds it's compared with: the offered currency's
    // minimum levels, an Ancient bone's floor, and (with Whittling) the targets' lines. Mods on the
    // same side of each are interchangeable (fire T4 at 48 and cold T4 at 50 differ only where a
    // Perfect orb's 50 is offered).
    let mut th: Vec<i32> = vec![];
    if allow.greater {
        th.extend([35, 44]);
    }
    if allow.perfect {
        th.extend([50, 70]);
    }
    if model.bone.is_some() && !model.dcands.is_empty() {
        th.push(40);
    }
    if model.levels {
        th.extend(model.min_ok.iter().copied());
    }
    let class = |level: u32| th.iter().filter(|&&t| level as i32 >= t).count();
    let sig = |i: usize| -> String {
        let mut parts: Vec<String> = vec![];
        for (pool, cs) in [("n", &model.cands), ("d", &model.dcands)] {
            let mut v: Vec<String> = cs
                .iter()
                .filter(|c| c.k != K_F && c.i as usize == i)
                .map(|c| {
                    let top = model.tops.get(&format!("{}|{}", c.m.affix, c.m.text)).copied() == Some(c.m.level);
                    format!(
                        "{}{}{}{}{}:{}:{}:{}",
                        pool,
                        c.k,
                        c.side,
                        class(c.m.level),
                        u8::from(top),
                        c.m.weight,
                        c.lord.as_deref().unwrap_or(""),
                        c.m.blocks.join("/")
                    )
                })
                .collect();
            v.sort();
            parts.extend(v);
        }
        // An essence names its target (another target's essence is another move): never merged.
        let mut es: Vec<String> = model
            .essences
            .iter()
            .filter(|e| e.i >= 0 && e.i as usize == i)
            .map(|e| e.name.clone())
            .collect();
        es.sort();
        parts.extend(es);
        // Only members of one goal group, or targets each needed on its own, are interchangeable
        // (a swap keeps every group's count).
        let g = model.grp[i];
        let gk = if model.gs[g].0.len() == 1 {
            "own".to_string()
        } else {
            format!("g{g}")
        };
        format!(
            "{}|{}|{}|{}|{}",
            gk,
            model.t[i].side,
            model.min_ok[i],
            model.t[i].adds.join("/"),
            parts.join(";")
        )
    };
    let sigs: Vec<String> = (0..model.k).map(sig).collect();
    // Mods that block two targets would tie them together: only merge targets nothing else links.
    let mut groups: Vec<Vec<usize>> = vec![];
    let mut used = vec![false; model.k];
    for a in 0..model.k {
        if used[a] {
            continue;
        }
        let g: Vec<usize> = (a..model.k).filter(|&b| !used[b] && sigs[b] == sigs[a]).collect();
        for &b in &g {
            used[b] = true;
        }
        // Sale prices (`Request::salvage`) must read the same after swapping any two of them.
        if g.len() > 1
            && g.iter()
                .all(|&a| g.iter().all(|&b| salvage_symmetric(&model.salv, a, b)))
        {
            groups.push(g);
        }
    }
    groups
}
/// The sale price list unchanged (as a multiset) by swapping targets `a` and `b` in every entry.
pub(super) fn salvage_symmetric(salv: &[(u32, u32, f64)], a: usize, b: usize) -> bool {
    let swap = |m: u32| {
        let (x, y) = (m >> a & 1, m >> b & 1);
        (m & !(1 << a) & !(1 << b)) | (y << a) | (x << b)
    };
    let key = |e: &(u32, u32, f64)| (e.0, e.1, e.2.to_bits());
    let mut orig: Vec<_> = salv.iter().map(key).collect();
    let mut swapped: Vec<_> = salv.iter().map(|e| key(&(swap(e.0), swap(e.1), e.2))).collect();
    orig.sort_unstable();
    swapped.sort_unstable();
    orig == swapped
}
