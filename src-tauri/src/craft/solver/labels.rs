//! Human-readable labels for states and stages ("2 of 3 resistances, a free prefix").

use super::*;

pub(super) fn short_text(t: &str) -> String {
    let t = t.strip_prefix('+').unwrap_or(t);
    let t = t.strip_prefix("#%").or_else(|| t.strip_prefix('#')).unwrap_or(t);
    let t = t.strip_prefix(' ').unwrap_or(t);
    let t = t.strip_prefix("to ").unwrap_or(t);
    t.replace("#%", "#")
}
/// A group's members by name, words they share at the start and end said once ("Fire / Cold /
/// Lightning Resistance", "Adds # to # Cold / Lightning Damage to Attacks").
pub(super) fn group_name(req: &Request, ms: &[usize]) -> String {
    let names: Vec<Vec<String>> = ms
        .iter()
        .map(|&i| short_text(&req.targets[i].text).split(' ').map(String::from).collect())
        .collect();
    let shortest = names.iter().map(|n| n.len()).min().unwrap_or(0);
    let same = |f: &dyn Fn(&Vec<String>) -> &String| names.iter().all(|n| f(n) == f(&names[0]));
    let mut pre = 0;
    while pre < shortest && same(&|n: &Vec<String>| &n[pre]) {
        pre += 1;
    }
    let mut suf = 0;
    while suf < shortest - pre && same(&|n: &Vec<String>| &n[n.len() - 1 - suf]) {
        suf += 1;
    }
    if pre + suf == shortest {
        return names.iter().map(|n| n.join(" ")).collect::<Vec<_>>().join(" / ");
    }
    let mid: Vec<String> = names.iter().map(|n| n[pre..n.len() - suf].join(" ")).collect();
    let mut parts: Vec<String> = vec![];
    if pre > 0 {
        parts.push(names[0][..pre].join(" "));
    }
    parts.push(mid.join(" / "));
    if suf > 0 {
        parts.push(names[0][names[0].len() - suf..].join(" "));
    }
    parts.join(" ")
}
/// Each "at least N of these" group (two or more members) with a member on the item, as "2 of Fire /
/// Cold / Lightning Resistance: 1 ✓" (the members' own parts follow).
pub(super) fn group_parts(req: &Request, s: &ItemState) -> Vec<String> {
    let Ok(gs) = goal_groups(req) else { return vec![] };
    gs.iter()
        .filter(|(ms, _)| ms.len() > 1 && ms.iter().any(|&i| present(s, i)))
        .map(|(ms, need)| {
            format!(
                "{} of {}: {} ✓",
                need,
                group_name(req, ms),
                ms.iter().filter(|&&i| has_ok(s, i)).count()
            )
        })
        .collect()
}
/// "Rare · Life ✓ (fractured) · Fire Resistance slot taken · 2 other suffixes (1 desecrated)"
pub(super) fn state_label(model: &Model, req: &Request, s: &ItemState) -> String {
    if s.r == 0 {
        return "a new base".into();
    }
    let flags = |m: &Mod| {
        [(FR, "fractured"), (DES, "desecrated"), (CR, "crafted")]
            .iter()
            .filter(|(f, _)| m.flags & f != 0)
            .map(|(_, n)| *n)
            .collect::<Vec<_>>()
            .join(", ")
    };
    let mut parts = vec![if s.r == 1 {
        "Magic".to_string()
    } else {
        "Rare".to_string()
    }];
    parts.extend(group_parts(req, s));
    for m in s.mods.iter().filter(|m| m.k != K_F) {
        let f = flags(m);
        parts.push(format!(
            "{} {}{}",
            short_text(&req.targets[m.i as usize].text),
            if m.k == K_OK {
                "✓"
            } else {
                blk_word(model, m.i as usize)
            },
            if f.is_empty() { String::new() } else { format!(" ({f})") }
        ));
    }
    for si in 0..2u8 {
        let fs: Vec<&Mod> = s.mods.iter().filter(|m| m.k == K_F && m.side == si).collect();
        if fs.is_empty() {
            continue;
        }
        let mut f: Vec<String> = fs.iter().map(|m| flags(m)).filter(|x| !x.is_empty()).collect();
        f.sort(); // one label per situation, whatever order the mods are in
        let li = line_idx(model, s);
        let low = fs.iter().filter(|m| is_below(model, m, li)).count();
        if low > 0 {
            f.insert(0, format!("{low} below the lowest wanted"));
        }
        let side = if si == 0 { "prefix" } else { "suffix" };
        parts.push(format!(
            "{} unwanted {}{}{}",
            fs.len(),
            side,
            if fs.len() > 1 { "es" } else { "" },
            if f.is_empty() {
                String::new()
            } else {
                format!(" ({})", f.join("; "))
            }
        ));
    }
    parts.extend(quality_parts(req, s));
    parts.join(" · ")
}

pub(super) const STAGE_DONE: u32 = u32::MAX;
/// Stage bits: a fractured target (bits 0–14), a target's slot fractured by something else (15–29),
/// an unwanted prefix / suffix fractured (30, 31).
pub(super) const ST_BLK: u32 = 15;
pub(super) const ST_SIDE: u32 = 30;
pub(super) const ST_OK_BITS: u32 = (1 << ST_BLK) - 1;
/// Which milestone a state is in (bits above; a target and its slot can't both be set, so
/// `STAGE_DONE` is never a mask).
pub(super) fn stage_mask(model: &Model, s: &ItemState) -> u32 {
    if is_goal(model, s) {
        return STAGE_DONE;
    }
    s.mods.iter().filter(|m| m.flags & FR != 0).fold(0u32, |a, m| {
        a | match m.k {
            K_OK => 1 << m.i,
            K_BLK => 1 << (ST_BLK + m.i as u32),
            _ => 1 << (ST_SIDE + m.side as u32),
        }
    })
}
/// A stage is dead when the slots fractured by something else leave some group fewer members than
/// it needs (groups of one: any).
pub(super) fn stage_dead(model: &Model, m: u32) -> bool {
    m != STAGE_DONE
        && model
            .gs
            .iter()
            .any(|(ms, need)| ms.iter().filter(|&&i| m & 1 << (ST_BLK + i as u32) == 0).count() < *need)
}
/// A target whose slot something else holds: "too low" when only lower tiers of it can, else "blocked".
pub(super) fn blk_word(model: &Model, i: usize) -> &'static str {
    if model.blk_lower.get(i).copied().unwrap_or(false) {
        "too low"
    } else {
        "blocked"
    }
}
/// "Nothing fractured yet", "Spirit fractured", "an unwanted prefix fractured", "Done".
pub(super) fn stage_name(model: &Model, req: &Request, m: u32) -> String {
    if m == STAGE_DONE {
        return "Done".into();
    }
    if m == 0 {
        return "Nothing fractured yet".into();
    }
    let mut t: Vec<String> = (0..model.k)
        .filter(|i| m & 1 << i != 0)
        .map(|i| short_text(&req.targets[i].text))
        .collect();
    t.extend((0..model.k).filter(|&i| m & 1 << (ST_BLK as usize + i) != 0).map(|i| {
        if model.blk_lower[i] {
            format!("a lower {}", short_text(&req.targets[i].text))
        } else {
            format!("a mod blocking {}", short_text(&req.targets[i].text))
        }
    }));
    for (b, side) in [(ST_SIDE, "an unwanted prefix"), (ST_SIDE + 1, "an unwanted suffix")] {
        if m & 1 << b != 0 {
            t.push(side.into());
        }
    }
    format!("{} fractured", t.join(" + "))
}
/// `state_label` without what a player can't see at a glance or that rarely decides: mods' levels
/// against the lowest wanted, desecrated and essence marks ("Rare · Spirit ✓ · Spell Skills slot
/// taken · 1 unwanted prefix · 2 unwanted suffixes"). Fractured stays.
/// "34% Sibilant quality" (reached) / "20% Sibilant quality", "max quality 40% (crafted)".
pub(super) fn quality_parts(req: &Request, s: &ItemState) -> Vec<String> {
    let mut v = vec![];
    if let Some(g) = &req.quality {
        match s.q {
            2 => v.push(format!("{}% {} quality", g.min, g.catalyst)),
            1 => v.push(format!("20% {} quality", g.catalyst)),
            _ => {}
        }
    }
    if s.mq {
        v.push("max quality 40% (crafted)".into());
    }
    if s.ast {
        v.push("Astrid's Creativity".into());
    }
    v
}
pub(super) fn pattern_label(model: &Model, req: &Request, s: &ItemState) -> String {
    if s.r == 0 {
        return "a new base".into();
    }
    let mut parts = vec![if s.r == 1 {
        "Magic".to_string()
    } else {
        "Rare".to_string()
    }];
    parts.extend(group_parts(req, s));
    let mut ts: Vec<(usize, String)> = s
        .mods
        .iter()
        .filter(|m| m.k != K_F)
        .map(|m| {
            (
                m.i as usize,
                format!(
                    "{} {}{}",
                    short_text(&req.targets[m.i as usize].text),
                    if m.k == K_OK {
                        "✓"
                    } else {
                        blk_word(model, m.i as usize)
                    },
                    if m.flags & FR != 0 { " (fractured)" } else { "" }
                ),
            )
        })
        .collect();
    ts.sort();
    parts.extend(ts.into_iter().map(|x| x.1));
    for si in 0..2u8 {
        let fs: Vec<&Mod> = s.mods.iter().filter(|m| m.k == K_F && m.side == si).collect();
        if fs.is_empty() {
            continue;
        }
        let fr = fs.iter().any(|m| m.flags & FR != 0);
        let side = if si == 0 { "prefix" } else { "suffix" };
        parts.push(format!(
            "{} unwanted {}{}{}",
            fs.len(),
            side,
            if fs.len() > 1 { "es" } else { "" },
            if fr { " (1 fractured)" } else { "" }
        ));
    }
    parts.extend(quality_parts(req, s));
    parts.join(" · ")
}

/// What `pattern_label` leaves out, per side: unwanted mods below the lowest wanted mod's level,
/// desecrated mods, essence mods ([prefix below, desecrated, essence, suffix …]).
pub(super) fn hidden(model: &Model, s: &ItemState) -> [u8; 6] {
    let mut f = [0u8; 6];
    let li = line_idx(model, s);
    for m in &s.mods {
        let o = 3 * m.side as usize;
        if m.k == K_F && is_below(model, m, li) {
            f[o] += 1;
        }
        if m.flags & DES != 0 {
            f[o + 1] += 1;
        }
        if m.flags & CR != 0 {
            f[o + 2] += 1;
        }
    }
    f
}
