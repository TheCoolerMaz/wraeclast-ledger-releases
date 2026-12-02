//! The playbook: the solve's policy as rules and milestones a player can follow.

use super::*;

/// One situation of the playbook: the item as the solver sees it, the move, and per finished item
/// how often you're there and what it costs.
#[derive(Clone, Debug, Serialize)]
pub struct PlayRow {
    pub state: String,
    #[serde(rename = "move")]
    pub mv: String,
    /// Uses per finished item (expected).
    pub times: f64,
    /// Divine per finished item spent here (the move's cost incl. Echoes, bases).
    pub spend: f64,
    /// Expected divine to finish from here (the range over the states merged into the row).
    pub lo: f64,
    pub hi: f64,
}
/// The policy as a playbook: every situation good play passes through from an item (or a new base),
/// with how often (expected visits until finished, restarts included) and the spend there.
#[derive(Clone, Debug, Serialize)]
pub struct Playbook {
    pub rows: Vec<PlayRow>,
    /// Situations not listed (beyond `max`), and their spend.
    pub more: usize,
    pub more_spend: f64,
    /// Total spend per finished item (= the expected cost to finish from the root) and bases bought.
    pub spend: f64,
    /// The same in divine and in clicks (spend = div + the click price × clicks; the root's own
    /// base not included, like `spend`).
    pub div: f64,
    pub clicks: f64,
    pub bases: f64,
    pub states: usize,
    /// Not every state was followed (`cap`) or the visits didn't settle: the numbers are partial.
    pub partial: bool,
    /// The craft by what's locked in: fractured targets can't be lost until a new base.
    pub milestones: Vec<Milestone>,
    pub edges: Vec<MilestoneEdge>,
    /// The items good play starts over on (the likeliest first), lumped by the targets on them: what a
    /// brick could be sold as instead.
    pub bricks: Vec<Brick>,
    /// Divine per finished item got back by selling items given up on (`Request::salvage`), or by taking
    /// Astrid's Creativity out of them with an Orb of Extraction; `div` is net of it.
    pub sold: f64,
    /// The part of `sold` that's Astrid's Creativity extracted (net of the Orbs).
    pub extracted: f64,
    /// The plan in steps: the item by progress only (rarity, targets at a wanted tier, quality, the
    /// crafted max-quality mod, Astrid's), what's used there and where it goes next (`plan_steps`).
    pub steps: Vec<PlanStep>,
}
#[derive(Clone, Debug, Serialize)]
pub struct PlanStep {
    /// "Rare · no target yet · 34% Sibilant quality", "Rare · Spirit ✓ (fractured)", "Done".
    pub label: String,
    pub done: bool,
    /// Times reached per finished item, and moves used while here per finished item.
    pub entries: f64,
    pub uses: f64,
    /// The moves used here (most used first) with their share of the uses.
    pub moves: Vec<(String, f64)>,
    /// Where it goes: (step index, or None = start over; share of the times it leaves).
    pub exits: Vec<(Option<usize>, f64)>,
}
/// Items the plan gives up on, by the targets they carry at a wanted tier (fractured or not).
#[derive(Clone, Debug, Serialize)]
pub struct Brick {
    /// Target indices on the item at a wanted tier, and those of them fractured.
    pub targets: Vec<usize>,
    pub fractured: Vec<usize>,
    /// The likeliest such item's label.
    pub label: String,
    /// Times per finished item (each one a start-over).
    pub times: f64,
    /// The milestone it's given up in.
    pub stage: usize,
}
/// A stage of the craft: the mods fractured so far (only a new base takes them away), or done.
#[derive(Clone, Debug, Serialize)]
pub struct Milestone {
    /// "Nothing fractured yet", "Spirit fractured", "Done".
    pub label: String,
    /// Fractured mods (the layer in the graph); `done` = finished.
    pub locked: usize,
    pub done: bool,
    /// Only targets fractured (else an unwanted mod, or one in a target's slot: dead).
    pub good: bool,
    /// A mod fractured in a target's slot: the target can't land (start over).
    pub dead: bool,
    /// Times reached per finished item (a new base each attempt).
    pub entries: f64,
    /// Divine per finished item spent while here (a new base bought after a brick here included).
    pub spend: f64,
    /// Expected divine to finish on arrival (the average over the items it's reached as).
    pub value: f64,
    /// The chance of finishing from arrival without starting over.
    pub clean: f64,
    /// What the player uses here (in the order first used): uses per finished item and spend.
    pub uses: Vec<MilestoneUse>,
    /// What to do here, as "if the item is like this, use that" (met on ≥ 2% of passes, the `RULES`
    /// most, ordered by how far along the item is); the rest counted.
    pub rules: Vec<Rule>,
    pub rules_more: usize,
    pub rules_more_times: f64,
    /// Targets fractured at a wanted tier in this stage (target indices).
    pub fractured: Vec<usize>,
    /// Progress within the stage: the item by the targets on it at a wanted tier (fractured or not), how
    /// often it comes to have just those, what's left to pay then and the chance of finishing without a
    /// new base (sets reached on ≥ 1% of the stage's arrivals, `RUNGS` at most, fewest targets first).
    pub rungs: Vec<Rung>,
}
#[derive(Clone, Debug, Serialize)]
pub struct Rung {
    pub targets: Vec<usize>,
    pub fractured: Vec<usize>,
    /// Times per finished item the item comes to carry just these targets.
    pub entries: f64,
    pub value: f64,
    pub clean: f64,
    /// The chance of finishing without losing any of these targets first (nor starting over), on
    /// arrival: how firmly good play holds them (side-locked rerolls keep a finished side).
    pub hold: f64,
}
/// Rungs listed per stage.
pub(super) const RUNGS: usize = 8;
#[derive(Clone, Debug, Serialize)]
pub struct MilestoneUse {
    #[serde(rename = "move")]
    pub mv: String,
    /// Per finished item (÷ the stage's arrivals = per pass through it).
    pub times: f64,
    pub spend: f64,
}
/// One line of a stage's decision table: the item as a player reads it (`pattern_label`), how many
/// times per finished item it's met, the moves used then with their share, and when more than one,
/// the visible detail that decides (`split`) if one does; the full situations behind it.
#[derive(Clone, Debug, Serialize)]
pub struct Rule {
    pub when: String,
    pub times: f64,
    pub moves: Vec<(String, f64)>,
    pub split: Option<Split>,
    /// (situation, its move, times), the most frequent first (`DETAIL`); `detail_more` others.
    pub detail: Vec<(String, String, f64)>,
    pub detail_more: usize,
}
/// "If <test>: <yes>, else <no>", right for `agree` of the pattern's visits.
#[derive(Clone, Debug, Serialize)]
pub struct Split {
    pub test: String,
    pub yes: String,
    pub no: String,
    pub agree: f64,
}
pub(super) const RULES: usize = 30;
pub(super) const DETAIL: usize = 6;
/// Times per finished item the craft moves from one milestone to another (`to` None = bricked:
/// start over, on a new base or another starting item).
#[derive(Clone, Debug, Serialize)]
pub struct MilestoneEdge {
    pub from: usize,
    pub to: Option<usize>,
    pub flow: f64,
}

pub(super) fn playbook(
    model: &mut Model,
    solved: &Solved,
    moves: &[Move],
    from: Option<ItemState>,
    max: usize,
    cap: usize,
) -> Playbook {
    // `start` = what a start-over buys (a new base, or another starting item); the root defaults to a new base.
    let (rst, _) = restart_of(model, &solved.req);
    let start = key_num(model, &rst);
    let root = from
        .as_ref()
        .map(|s| key_num(model, s))
        .unwrap_or_else(|| key_num(model, &fresh()));
    let mut keys = vec![root];
    let mut at: HashMap<u128, usize> = HashMap::from([(root, 0)]);
    // Per state: out edges (normalised, self-loop apart), self-loop chance, move, spend per visit.
    let mut edges: Vec<Vec<(usize, f64)>> = vec![];
    let mut selfp: Vec<f64> = vec![];
    let mut mv_of: Vec<i16> = vec![];
    let mut cost: Vec<f64> = vec![];
    // The same split into divine and clicks (cost = divine + the click price × clicks).
    let mut div: Vec<f64> = vec![];
    let mut clk: Vec<f64> = vec![];
    // Divine a start-over gets back by selling the item (`Request::salvage`).
    let (mut sold_v, mut ext_v): (Vec<f64>, Vec<f64>) = (vec![], vec![]);
    let rdiv = restart_div(model, &solved.req);
    let mut partial = false;
    let mut i = 0;
    while i < keys.len() {
        let k = keys[i];
        let s = unkey(model, k);
        let (mut e, mut sp, mut m, mut c, mut dv, mut ck, mut so, mut ex) =
            (vec![], 0.0, -2i16, 0.0, 0.0, 0.0, 0.0, 0.0);
        if !is_goal(model, &s) && solved.val(k).is_some() {
            match solved.best_of(k) {
                Some(-1) => {
                    m = -1;
                    let (rc, rd) = restart_cost(model, &solved.req, &s);
                    c = rc;
                    (dv, ck) = (rd, start_over_clicks(model, &solved.req, &s));
                    so = rdiv - rd;
                    if start_over_div(model, &solved.req, &s).1 {
                        ex = so;
                    }
                    let j = *at.entry(start).or_insert_with(|| {
                        keys.push(start);
                        keys.len() - 1
                    });
                    e.push((j, 1.0));
                }
                Some(b) if b >= 0 => {
                    if let Some((dist, q, _, thrown)) = move_dist(model, solved, &s, &moves[b as usize]) {
                        m = b;
                        let tot: f64 = dist.iter().map(|x| x.1).sum();
                        let mut ev = 0.0;
                        for (k2, p) in dist {
                            let p = p / tot;
                            if p <= 0.0 {
                                continue;
                            }
                            if k2 == k {
                                sp += p;
                                continue;
                            }
                            ev += p * solved.val(k2).unwrap_or(0.0);
                            let j = match at.get(&k2) {
                                Some(&j) => j,
                                None if keys.len() < cap => {
                                    keys.push(k2);
                                    at.insert(k2, keys.len() - 1);
                                    keys.len() - 1
                                }
                                None => {
                                    partial = true;
                                    continue;
                                }
                            };
                            e.push((j, p));
                        }
                        // Spend per visit: what the move costs on average (Echoes included) = its
                        // expected cost to finish less what's left after it.
                        c = (q * (1.0 - sp) - ev).max(0.0);
                        // Echoes' throw-backs per visit (a click each; no divine: the omen is in the price).
                        let mv = &moves[b as usize];
                        dv = mv.price + thrown * mv.echo_price.unwrap_or(0.0);
                        ck = mv.clicks + thrown;
                    }
                }
                _ => {}
            }
        }
        edges.push(e);
        selfp.push(sp);
        mv_of.push(m);
        cost.push(c);
        div.push(dv);
        clk.push(ck);
        sold_v.push(so);
        ext_v.push(ex);
        i += 1;
    }
    // Expected visits until finished. Restarts are taken out of the chain: one attempt (from a
    // source until it finishes or starts over) is solved component by component (`scc_solve` on the
    // transposed chain, each state's self-loop exactly), else by Gauss-Seidel in the order states
    // were met; the number of attempts is then 1 / P(an attempt finishes). Gauss-Seidel alone takes
    // ~14k sweeps (~7 s) on a 67k-state ring.
    let n = keys.len();
    let mut rev: Vec<Vec<(usize, f64)>> = vec![vec![]; n];
    for (i, e) in edges.iter().enumerate() {
        if mv_of[i] == -1 {
            continue; // a start-over ends the attempt
        }
        for &(j, p) in e {
            rev[j].push((i, p));
        }
    }
    let t_visits = Instant::now();
    let mut settled = true;
    // x_j = [j = src] / (1 − self_j) + Σ_i x_i p_ij / (1 − self_j): rows from `rev`.
    let mut vptr = vec![0usize; n + 1];
    let (mut vcols, mut vps): (Vec<u32>, Vec<f64>) = (vec![], vec![]);
    for j in 0..n {
        let dj = (1.0 - selfp[j]).max(1e-12);
        for &(i, p) in &rev[j] {
            vcols.push(i as u32);
            vps.push(p / dj);
        }
        vptr[j + 1] = vcols.len();
    }
    let (vcomp, vnc) = sccs(&vptr, &vcols);
    let mut attempt = |src: usize| -> Vec<f64> {
        let mut c = vec![0.0; n];
        c[src] = 1.0 / (1.0 - selfp[src]).max(1e-12);
        let mut x = vec![0.0; n];
        if scc_solve_with(&vptr, &vcols, &vps, &vcomp, vnc, &c, &mut x, 1e-12, 1000, 300, false).is_some() {
            return x;
        }
        x.iter_mut().for_each(|v| *v = 0.0);
        for _ in 0..100_000 {
            let mut d: f64 = 0.0;
            for j in 0..n {
                let inflow: f64 =
                    (if j == src { 1.0 } else { 0.0 }) + rev[j].iter().map(|&(i, p)| x[i] * p).sum::<f64>();
                let v = inflow / (1.0 - selfp[j]).max(1e-12);
                d = d.max((v - x[j]).abs() / v.max(1e-9));
                x[j] = v;
            }
            if d < 1e-11 {
                return x;
            }
            if t_visits.elapsed().as_secs() > 20 {
                break;
            }
        }
        settled = false;
        x
    };
    let restarts = |x: &[f64]| (0..n).filter(|&i| mv_of[i] == -1).map(|i| x[i]).sum::<f64>();
    let x_root = attempt(0);
    let mut x = x_root.clone();
    let mut bases = if root == start { 1.0 } else { 0.0 };
    let r_root = restarts(&x_root);
    if r_root > 0.0 {
        // Start over: attempts from a new base until one finishes.
        let si = *at.get(&start).expect("a start-over leads to a new base");
        let (x_start, r_start) = if si == 0 {
            (x_root.clone(), r_root)
        } else {
            let xs = attempt(si);
            let r = restarts(&xs);
            (xs, r)
        };
        let attempts = 1.0 / (1.0 - r_start).max(1e-12);
        if si == 0 {
            // From a new base: every attempt alike.
            for j in 0..n {
                x[j] = x_root[j] * attempts;
            }
            bases = attempts;
        } else {
            for j in 0..n {
                x[j] = x_root[j] + r_root * attempts * x_start[j];
            }
            bases = r_root * attempts;
        }
    }
    let spend: f64 = (0..n).map(|i| x[i] * cost[i]).sum();
    let div_total: f64 = (0..n).map(|i| x[i] * div[i]).sum();
    let clicks: f64 = (0..n).map(|i| x[i] * clk[i]).sum();
    let sold: f64 = (0..n).map(|i| x[i] * sold_v[i]).sum();
    let extracted: f64 = (0..n).map(|i| x[i] * ext_v[i]).sum();
    let (steps, step_rank) = plan_steps(model, solved, moves, &keys, &edges, &mv_of, &x, root);
    let (milestones, ms_edges, bricks) = milestones(
        model, solved, moves, &keys, &edges, &selfp, &mv_of, &cost, &x, root, &step_rank,
    );
    let mut rows: Vec<PlayRow> = vec![];
    let mut at_row: HashMap<(String, i16), usize> = HashMap::new();
    for i in 0..n {
        if mv_of[i] == -2 || x[i] < 1e-12 {
            continue;
        }
        let label = state_label(model, &solved.req, &unkey(model, keys[i]));
        let v = solved.val(keys[i]).unwrap_or(0.0);
        let r = *at_row.entry((label.clone(), mv_of[i])).or_insert_with(|| {
            rows.push(PlayRow {
                state: label,
                mv: if mv_of[i] == -1 {
                    restart_label(model, &solved.req).into()
                } else {
                    moves[mv_of[i] as usize].label.clone()
                },
                times: 0.0,
                spend: 0.0,
                lo: f64::INFINITY,
                hi: 0.0,
            });
            rows.len() - 1
        });
        rows[r].times += x[i];
        rows[r].spend += x[i] * cost[i];
        rows[r].lo = rows[r].lo.min(v);
        rows[r].hi = rows[r].hi.max(v);
    }
    rows.sort_by(|a, b| b.spend.total_cmp(&a.spend).then(b.times.total_cmp(&a.times)));
    let more = rows.len().saturating_sub(max);
    let more_spend = rows.iter().skip(max).map(|r| r.spend).sum();
    rows.truncate(max);
    Playbook {
        rows,
        more,
        more_spend,
        spend,
        div: div_total,
        clicks,
        bases,
        states: n,
        partial: partial || !settled,
        milestones,
        edges: ms_edges,
        bricks,
        sold,
        extracted,
        steps,
    }
}

/// The playbook's chain lumped by progress only (`PlanStep`): rarity, targets at a wanted tier (and which
/// are fractured), quality toward the goal, the crafted max-quality mod and Astrid's; the unwanted mods
/// aren't part of it, so "Chaos until a target lands" is one step. Steps are in the order the likeliest
/// play reaches them (from the root, the busiest exits first); a start-over is an exit of its own.
/// Also each state's step position (`usize::MAX` = a step the plan doesn't reach), which orders the
/// milestones' decision tables the same way: a setup move (Essence of the Breach, then the catalysts)
/// comes before the loop it sets up, which no ranking by the item's own properties can say.
#[allow(clippy::too_many_arguments)]
/// A state's step in the plan in steps (`plan_steps`): by progress only (rarity, targets at a wanted
/// tier and which are fractured, quality, the crafted max-quality mod, Astrid's). Not for a finished item.
pub(super) fn step_label(req: &Request, s: &ItemState) -> String {
    if s.r == 0 {
        return "a new base".into();
    }
    let mut parts = vec![if s.r == 1 {
        "Magic".to_string()
    } else {
        "Rare".to_string()
    }];
    let mut ok: Vec<&Mod> = s.mods.iter().filter(|m| m.k == K_OK).collect();
    ok.sort_by_key(|m| m.i);
    if ok.is_empty() && s.r == 2 {
        parts.push("no target yet".into());
    }
    for m in ok {
        parts.push(format!(
            "{} ✓{}",
            short_text(&req.targets[m.i as usize].text),
            if m.flags & FR != 0 { " (fractured)" } else { "" }
        ));
    }
    parts.extend(quality_parts(req, s));
    if s.ast {
        parts.push("Astrid's Creativity".into());
    }
    parts.join(" · ")
}
pub(super) fn plan_steps(
    model: &Model,
    solved: &Solved,
    moves: &[Move],
    keys: &[u128],
    edges: &[Vec<(usize, f64)>],
    mv_of: &[i16],
    x: &[f64],
    root: u128,
) -> (Vec<PlanStep>, Vec<usize>) {
    let n = keys.len();
    let sts: Vec<ItemState> = keys.iter().map(|&k| unkey(model, k)).collect();
    type PKey = (u8, Vec<(usize, bool)>, u8, bool, bool, bool);
    let pkey = |s: &ItemState| -> PKey {
        let mut ok: Vec<(usize, bool)> = s
            .mods
            .iter()
            .filter(|m| m.k == K_OK)
            .map(|m| (m.i as usize, m.flags & FR != 0))
            .collect();
        ok.sort();
        if is_goal(model, s) {
            return (0, vec![], 0, false, false, true); // one Done
        }
        (s.r, ok, s.q, s.mq, s.ast, false)
    };
    let label_of = |s: &ItemState, done: bool| -> String {
        if done {
            "Done".into()
        } else {
            step_label(&solved.req, s)
        }
    };
    let mut ids: HashMap<PKey, usize> = HashMap::new();
    let mut node_of = vec![0usize; n];
    let mut labels: Vec<(String, bool)> = vec![];
    for i in 0..n {
        let k = pkey(&sts[i]);
        let done = k.5;
        let id = *ids.entry(k).or_insert_with(|| {
            labels.push((label_of(&sts[i], done), done));
            labels.len() - 1
        });
        node_of[i] = id;
    }
    let m = labels.len();
    let start = key_num(model, &restart_of(model, &solved.req).0);
    let si = keys.iter().position(|&k| k == start);
    let ri = keys.iter().position(|&k| k == root).unwrap_or(0);
    let (mut entries, mut uses) = (vec![0.0; m], vec![0.0; m]);
    let mut mvs: Vec<HashMap<i16, f64>> = vec![HashMap::new(); m];
    let mut flow: Vec<HashMap<Option<usize>, f64>> = vec![HashMap::new(); m];
    entries[node_of[ri]] += 1.0;
    for i in 0..n {
        if x[i] < 1e-15 || mv_of[i] == -2 {
            continue;
        }
        let a = node_of[i];
        uses[a] += x[i];
        *mvs[a].entry(mv_of[i]).or_default() += x[i];
        if mv_of[i] == -1 {
            *flow[a].entry(None).or_default() += x[i];
            if let Some(si) = si {
                entries[node_of[si]] += x[i];
            }
            continue;
        }
        for &(j, p) in &edges[i] {
            let b = node_of[j];
            if b != a {
                *flow[a].entry(Some(b)).or_default() += x[i] * p;
                entries[b] += x[i] * p;
            }
        }
    }
    // Order: by the chance of the likeliest path from the root's step (the product of exit shares along
    // it), so the main line comes first and a rare early branch doesn't jump ahead of it; Done last.
    let mut best = vec![0.0f64; m];
    let mut depth = vec![usize::MAX; m];
    best[node_of[ri]] = 1.0;
    depth[node_of[ri]] = 0;
    for _ in 0..m {
        let mut changed = false;
        for a in 0..m {
            if best[a] == 0.0 {
                continue;
            }
            let tot: f64 = flow[a].values().sum();
            for (b, f) in &flow[a] {
                // A start-over leads to the start-over item's step.
                let Some(b) = b.or(si.map(|si| node_of[si])) else {
                    continue;
                };
                let v = best[a] * f / tot.max(1e-300);
                // Likelier, or as likely and fewer steps from the start.
                if v > best[b] * (1.0 + 1e-9) || (v >= best[b] * (1.0 - 1e-9) && depth[a] + 1 < depth[b]) {
                    best[b] = v;
                    depth[b] = depth[a] + 1;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    let mut order: Vec<usize> = (0..m).filter(|&a| best[a] > 0.0 || a == node_of[ri]).collect();
    let close = |p: usize, q: usize| (best[p] - best[q]).abs() <= 1e-9 * best[p].max(best[q]);
    order.sort_by(|&p, &q| {
        labels[p]
            .1
            .cmp(&labels[q].1)
            .then(if close(p, q) {
                depth[p].cmp(&depth[q])
            } else {
                best[q].total_cmp(&best[p])
            })
            .then(entries[q].total_cmp(&entries[p]))
    });
    let pos: HashMap<usize, usize> = order.iter().enumerate().map(|(p, &a)| (a, p)).collect();
    let label = |mi: i16| {
        if mi == -1 {
            restart_label(model, &solved.req).to_string()
        } else {
            moves[mi as usize].label.clone()
        }
    };
    let rank: Vec<usize> = node_of
        .iter()
        .map(|a| pos.get(a).copied().unwrap_or(usize::MAX))
        .collect();
    let steps = order
        .iter()
        .map(|&a| {
            let tot: f64 = flow[a].values().sum();
            let mut exits: Vec<(Option<usize>, f64)> = flow[a]
                .iter()
                .map(|(b, f)| (b.and_then(|b| pos.get(&b).copied()), f / tot.max(1e-300)))
                .collect();
            exits.sort_by(|p, q| q.1.total_cmp(&p.1));
            let mut ms: Vec<(String, f64)> = mvs[a]
                .iter()
                .map(|(mi, t)| (label(*mi), t / uses[a].max(1e-300)))
                .collect();
            ms.sort_by(|p, q| q.1.total_cmp(&p.1));
            PlanStep {
                label: labels[a].0.clone(),
                done: labels[a].1,
                entries: entries[a],
                uses: uses[a],
                moves: ms,
                exits,
            }
        })
        .collect();
    (steps, rank)
}
/// The playbook's chain lumped by what's locked in (the set of fractured targets: within an attempt
/// it only grows), with the flows between the stages, each stage's spend and its chance of
/// finishing without a new base. The stages' spend adds up to the playbook's.
#[allow(clippy::too_many_arguments)]
pub(super) fn milestones(
    model: &mut Model,
    solved: &Solved,
    moves: &[Move],
    keys: &[u128],
    edges: &[Vec<(usize, f64)>],
    selfp: &[f64],
    mv_of: &[i16],
    cost: &[f64],
    x: &[f64],
    root: u128,
    step_rank: &[usize],
) -> (Vec<Milestone>, Vec<MilestoneEdge>, Vec<Brick>) {
    let n = keys.len();
    let sts: Vec<ItemState> = keys.iter().map(|&k| unkey(model, k)).collect();
    let goal: Vec<bool> = sts.iter().map(|s| is_goal(model, s)).collect();
    const DONE: u32 = STAGE_DONE;
    let mask: Vec<u32> = sts.iter().map(|s| stage_mask(model, s)).collect();
    // The targets on each item at a wanted tier, (index, fractured), sorted: its rung in the stage.
    let oks: Vec<Vec<(usize, bool)>> = sts
        .iter()
        .map(|s| {
            let mut t: Vec<(usize, bool)> = s
                .mods
                .iter()
                .filter(|m| m.k == K_OK)
                .map(|m| (m.i as usize, m.flags & FR != 0))
                .collect();
            t.sort();
            t
        })
        .collect();
    // The chance of finishing before a start-over, per state: within one attempt.
    let open: Vec<bool> = (0..n).map(|i| !goal[i] && mv_of[i] >= 0).collect();
    let fcomp = finish_sccs(&open, edges);
    let f = finish_chance(&open, &goal, edges, selfp, &fcomp);
    let mut order: Vec<u32> = vec![];
    let at = |m: u32, order: &mut Vec<u32>| match order.iter().position(|&o| o == m) {
        Some(p) => p,
        None => {
            order.push(m);
            order.len() - 1
        }
    };
    let start = key_num(model, &restart_of(model, &solved.req).0);
    let ri = keys.iter().position(|&k| k == root).unwrap_or(0);
    let r0 = at(mask[ri], &mut order);
    // Arrivals: (node, divine to finish × flow, clean × flow, flow); flows between nodes.
    let mut arr: HashMap<usize, (f64, f64, f64)> = HashMap::new();
    let mut flows: HashMap<(usize, Option<usize>), f64> = HashMap::new();
    let val = |k: u128| solved.val(k).unwrap_or(0.0);
    let arrive = |arr: &mut HashMap<usize, (f64, f64, f64)>, node: usize, j: usize, w: f64| {
        let e = arr.entry(node).or_insert((0.0, 0.0, 0.0));
        e.0 += w * val(keys[j]);
        e.1 += w * f[j];
        e.2 += w;
    };
    arrive(&mut arr, r0, ri, 1.0);
    // Rungs: arrivals by (stage, targets on the item) = (divine to finish × flow, clean × flow, flow).
    // (and the arrivals themselves, for the hold chance).
    let mut rung: HashMap<(usize, Vec<(usize, bool)>), (f64, f64, f64, Vec<(usize, f64)>)> = HashMap::new();
    let step = |rung: &mut HashMap<(usize, Vec<(usize, bool)>), (f64, f64, f64, Vec<(usize, f64)>)>,
                node: usize,
                j: usize,
                w: f64| {
        let e = rung.entry((node, oks[j].clone())).or_insert((0.0, 0.0, 0.0, vec![]));
        e.0 += w * val(keys[j]);
        e.1 += w * f[j];
        e.2 += w;
        e.3.push((j, w));
    };
    step(&mut rung, r0, ri, 1.0);
    let mut spend: HashMap<usize, f64> = HashMap::new();
    // Per stage and move: (first met, times, spend).
    let mut steps: HashMap<(usize, i16), (usize, f64, f64)> = HashMap::new();
    // Per stage and pattern: first met, and its states as (hidden details, move, times, situation).
    type Vis = Vec<([u8; 6], i16, f64, usize)>;
    let mut pats: HashMap<(usize, String), (usize, Vis)> = HashMap::new();
    // Start-overs by the targets on the item: (times, the likeliest state's times, it, its stage).
    let mut bricks: HashMap<Vec<(usize, bool)>, (f64, f64, usize, usize)> = HashMap::new();
    for i in 0..n {
        if x[i] < 1e-15 {
            continue;
        }
        let a = at(mask[i], &mut order);
        *spend.entry(a).or_default() += x[i] * cost[i];
        if mv_of[i] == -2 {
            continue;
        }
        // Each move listed at the earliest plan step it's used in (then first met).
        let st = steps.entry((a, mv_of[i])).or_insert((i, 0.0, 0.0));
        if step_rank[i] < step_rank[st.0] {
            st.0 = i;
        }
        st.1 += x[i];
        st.2 += x[i] * cost[i];
        let pe = pats
            .entry((a, pattern_label(model, &solved.req, &sts[i])))
            .or_insert_with(|| (i, vec![]));
        pe.1.push((hidden(model, &sts[i]), mv_of[i], x[i], i));
        if mv_of[i] == -1 {
            let mut t: Vec<(usize, bool)> = sts[i]
                .mods
                .iter()
                .filter(|m| m.k == K_OK)
                .map(|m| (m.i as usize, m.flags & FR != 0))
                .collect();
            t.sort();
            let b = bricks.entry(t).or_insert((0.0, 0.0, i, a));
            b.0 += x[i];
            if x[i] > b.1 {
                (b.1, b.2, b.3) = (x[i], i, a);
            }
            *flows.entry((a, None)).or_default() += x[i];
            let si = keys.iter().position(|&k| k == start).unwrap_or(0);
            let b = at(mask[si], &mut order);
            arrive(&mut arr, b, si, x[i]);
            step(&mut rung, b, si, x[i]);
            continue;
        }
        for &(j, p) in &edges[i] {
            if mask[j] != mask[i] {
                let b = at(mask[j], &mut order);
                *flows.entry((a, Some(b))).or_default() += x[i] * p;
                arrive(&mut arr, b, j, x[i] * p);
                step(&mut rung, b, j, x[i] * p);
            } else if oks[j] != oks[i] {
                step(&mut rung, a, j, x[i] * p);
            }
        }
    }
    let names = |m: u32| stage_name(model, &solved.req, m);
    let mut out: Vec<Milestone> = order
        .iter()
        .enumerate()
        .map(|(a, &m)| {
            let (vw, cw, w) = arr.get(&a).copied().unwrap_or((0.0, 0.0, 0.0));
            let label = |m: i16| {
                if m == -1 {
                    restart_label(model, &solved.req).to_string()
                } else {
                    moves[m as usize].label.clone()
                }
            };
            let mut us: Vec<(usize, MilestoneUse)> = steps
                .iter()
                .filter(|((b, _), _)| *b == a)
                .map(|((_, mv), (o, t, sp))| {
                    (
                        *o,
                        MilestoneUse {
                            mv: label(*mv),
                            times: *t,
                            spend: *sp,
                        },
                    )
                })
                .collect();
            us.sort_by_key(|x| (step_rank[x.0], x.0));
            let mut rs: Vec<(usize, Rule)> = pats
                .iter()
                .filter(|((b, _), _)| *b == a)
                .map(|((_, pat), (o, vis))| {
                    let tot: f64 = vis.iter().map(|v| v.2).sum();
                    let mut by: HashMap<i16, f64> = HashMap::new();
                    for v in vis {
                        *by.entry(v.1).or_default() += v.2;
                    }
                    let mut mvs: Vec<(String, f64)> = by.iter().map(|(m, t)| (label(*m), t / tot)).collect();
                    mvs.sort_by(|p, q| q.1.total_cmp(&p.1));
                    let split = if mvs.len() > 1 {
                        best_split(&vis.iter().map(|v| (v.0, v.1, v.2)).collect::<Vec<_>>(), &label)
                    } else {
                        None
                    };
                    let mut fine: HashMap<(String, i16), f64> = HashMap::new();
                    for v in vis {
                        *fine
                            .entry((state_label(model, &solved.req, &sts[v.3]), v.1))
                            .or_default() += v.2;
                    }
                    let mut detail: Vec<(String, String, f64)> =
                        fine.into_iter().map(|((st, m), t)| (st, label(m), t)).collect();
                    detail.sort_by(|p, q| q.2.total_cmp(&p.2));
                    let detail_more = detail.len().saturating_sub(DETAIL);
                    detail.truncate(DETAIL);
                    // The pattern's earliest plan step stands for it.
                    let o = vis.iter().map(|v| v.3).min_by_key(|&j| (step_rank[j], j)).unwrap_or(*o);
                    (
                        o,
                        Rule {
                            when: pat.clone(),
                            times: tot,
                            moves: mvs,
                            split,
                            detail,
                            detail_more,
                        },
                    )
                })
                .collect();
            // The lines met on at least 2% of passes (the `RULES` most), in the order the plan reaches
            // them (its steps, `plan_steps`), then as an item progresses: rarity, targets in place,
            // mods, targets' slots taken.
            rs.sort_by(|p, q| q.1.times.total_cmp(&p.1.times));
            let keep = rs
                .iter()
                .take(RULES)
                .take_while(|r| r.1.times >= 0.02 * w.max(1e-12))
                .count();
            let rules_more = rs.len() - keep;
            let rules_more_times = rs.iter().skip(keep).map(|r| r.1.times).sum();
            rs.truncate(keep);
            let prog = |st: &ItemState| {
                (
                    st.r,
                    st.mods.iter().filter(|m| m.k == K_OK).count(),
                    st.mods.len(),
                    st.mods.iter().filter(|m| m.k == K_BLK).count(),
                )
            };
            rs.sort_by(|p, q| {
                step_rank[p.0]
                    .cmp(&step_rank[q.0])
                    .then(prog(&sts[p.0]).cmp(&prog(&sts[q.0])))
                    .then(q.1.times.total_cmp(&p.1.times))
            });
            Milestone {
                label: names(m),
                locked: if m == DONE { usize::MAX } else { m.count_ones() as usize },
                done: m == DONE,
                good: m != DONE && m & !ST_OK_BITS == 0,
                dead: stage_dead(model, m),
                entries: w,
                spend: spend.get(&a).copied().unwrap_or(0.0),
                value: if w > 0.0 { vw / w } else { 0.0 },
                clean: if w > 0.0 { cw / w } else { 0.0 },
                uses: us.into_iter().map(|x| x.1).collect(),
                rules: rs.into_iter().map(|x| x.1).collect(),
                rules_more,
                rules_more_times,
                fractured: if m == DONE {
                    vec![]
                } else {
                    (0..model.k).filter(|&i| m & (1 << i) != 0).collect()
                },
                rungs: if m == DONE {
                    vec![]
                } else {
                    rungs_of(&rung, a, w, &|t: &[usize]| {
                        hold_of(t, &oks, &goal, &open, edges, selfp, &fcomp)
                    })
                },
            }
        })
        .collect();
    for o in &mut out {
        if o.done {
            o.locked = out_max_locked(&order) + 1;
        }
    }
    let mut es: Vec<MilestoneEdge> = flows
        .into_iter()
        .filter(|(_, v)| *v > 1e-12)
        .map(|((a, b), flow)| MilestoneEdge { from: a, to: b, flow })
        .collect();
    es.sort_by(|p, q| q.flow.total_cmp(&p.flow));
    let mut bs: Vec<Brick> = bricks
        .into_iter()
        .map(|(t, (times, _, i, a))| Brick {
            targets: t.iter().map(|x| x.0).collect(),
            fractured: t.iter().filter(|x| x.1).map(|x| x.0).collect(),
            label: state_label(model, &solved.req, &sts[i]),
            times,
            stage: a,
        })
        .collect();
    bs.sort_by(|p, q| q.times.total_cmp(&p.times));
    bs.truncate(BRICKS);
    (out, es, bs)
}
/// A stage's rungs (`Milestone::rungs`) from the arrivals by (stage, targets on the item).
pub(super) type RungArr = HashMap<(usize, Vec<(usize, bool)>), (f64, f64, f64, Vec<(usize, f64)>)>;
pub(super) fn rungs_of(rung: &RungArr, a: usize, w: f64, hold: &dyn Fn(&[usize]) -> Vec<f64>) -> Vec<Rung> {
    let mut rs: Vec<(Rung, &Vec<(usize, f64)>)> = rung
        .iter()
        .filter(|((b, _), e)| *b == a && e.2 >= 0.01 * w.max(1e-12))
        .map(|((_, t), e)| {
            (
                Rung {
                    targets: t.iter().map(|x| x.0).collect(),
                    fractured: t.iter().filter(|x| x.1).map(|x| x.0).collect(),
                    entries: e.2,
                    value: e.0 / e.2,
                    clean: e.1 / e.2,
                    hold: 0.0,
                },
                &e.3,
            )
        })
        .collect();
    rs.sort_by(|p, q| q.0.entries.total_cmp(&p.0.entries));
    rs.truncate(RUNGS);
    // The hold chance only for the rungs listed (one pass over the chain each).
    let mut rs: Vec<Rung> = rs
        .into_iter()
        .map(|(mut r, arr)| {
            if !r.targets.is_empty() {
                let h = hold(&r.targets);
                r.hold = arr.iter().map(|&(j, x)| x * h[j]).sum::<f64>() / r.entries.max(1e-300);
            }
            r
        })
        .collect();
    rs.sort_by(|p, q| {
        p.targets
            .len()
            .cmp(&q.targets.len())
            .then(q.entries.total_cmp(&p.entries))
    });
    rs
}
/// Per state, the chance good play finishes without first losing any of `t` (from the item) or starting
/// over: 1 when finished, 0 once one of them is gone or on a start-over; within an attempt, settled like
/// the clean-finish chance.
pub(super) fn hold_of(
    t: &[usize],
    oks: &[Vec<(usize, bool)>],
    goal: &[bool],
    open: &[bool],
    edges: &[Vec<(usize, f64)>],
    selfp: &[f64],
    comp: &(Vec<u32>, usize),
) -> Vec<f64> {
    let held: Vec<bool> = (0..oks.len())
        .map(|j| open[j] && t.iter().all(|i| oks[j].iter().any(|x| x.0 == *i)))
        .collect();
    finish_chance(&held, goal, edges, selfp, comp)
}
/// The components of the chain among `open` states (`sccs`), shared by every `finish_chance` on a
/// subset of them: a subset's components refine these, so their order still puts successors first.
pub(super) fn finish_sccs(open: &[bool], edges: &[Vec<(usize, f64)>]) -> (Vec<u32>, usize) {
    let mut ptr = vec![0usize; open.len() + 1];
    let mut cols: Vec<u32> = vec![];
    for i in 0..open.len() {
        if open[i] {
            cols.extend(edges[i].iter().map(|&(j, _)| j as u32));
        }
        ptr[i + 1] = cols.len();
    }
    sccs(&ptr, &cols)
}
/// Per state, the chance of reaching a goal: 1 on a goal, 0 on a state not `open`, else
/// Σ p·h / (1 − self). Solved component by component (`scc_solve`; `comp` from `finish_sccs` over
/// these or more states), else by Gauss-Seidel, later states first (they were met from earlier ones).
/// Gauss-Seidel alone takes ~16k sweeps (~6 s) per call on a 67k-state ring.
pub(super) fn finish_chance(
    open: &[bool],
    goal: &[bool],
    edges: &[Vec<(usize, f64)>],
    selfp: &[f64],
    comp: &(Vec<u32>, usize),
) -> Vec<f64> {
    let n = open.len();
    let init: Vec<f64> = goal.iter().map(|&g| if g { 1.0 } else { 0.0 }).collect();
    let mut ptr = vec![0usize; n + 1];
    let (mut cols, mut ps): (Vec<u32>, Vec<f64>) = (vec![], vec![]);
    for i in 0..n {
        if open[i] {
            let d = (1.0 - selfp[i]).max(1e-12);
            for &(j, p) in &edges[i] {
                cols.push(j as u32);
                ps.push(p / d);
            }
        }
        ptr[i + 1] = cols.len();
    }
    let c: Vec<f64> = (0..n).map(|i| if open[i] { 0.0 } else { init[i] }).collect();
    let mut h = vec![0.0; n];
    if scc_solve(&ptr, &cols, &ps, &comp.0, comp.1, &c, &mut h, 1e-12, 1000, 300).is_some() {
        return h;
    }
    let mut h = init;
    for _ in 0..100_000 {
        let mut d: f64 = 0.0;
        for j in (0..n).rev() {
            if !open[j] {
                continue;
            }
            let v = ptr_row(&ptr, &cols, &ps, j, &h);
            d = d.max((v - h[j]).abs());
            h[j] = v;
        }
        if d < 1e-12 {
            break;
        }
    }
    h
}
pub(super) fn ptr_row(ptr: &[usize], cols: &[u32], ps: &[f64], j: usize, h: &[f64]) -> f64 {
    (ptr[j]..ptr[j + 1]).map(|k| ps[k] * h[cols[k] as usize]).sum()
}
/// Brick kinds listed (`Playbook::bricks`).
pub(super) const BRICKS: usize = 8;
pub(super) fn out_max_locked(order: &[u32]) -> usize {
    order
        .iter()
        .filter(|&&m| m != u32::MAX)
        .map(|m| m.count_ones() as usize)
        .max()
        .unwrap_or(0)
}

pub(super) fn choices(model: &mut Model, solved: &Solved, moves: &[Move], s: &ItemState) -> Vec<Choice> {
    let key = key_num(model, s);
    if solved.val(key).is_none() || is_goal(model, s) {
        return vec![];
    }
    let (rst, _) = restart_of(model, &solved.req);
    let start = key_num(model, &rst);
    let mut out = vec![];
    if key != start {
        if let Some(v0) = solved.val(start) {
            let (rc, rd) = restart_cost(model, &solved.req, s);
            out.push(Choice {
                label: restart_label(model, &solved.req).into(),
                mv: -1,
                q: rc + v0,
                cost: rd,
                bound: false,
            });
        }
    }
    for (mi, mv) in moves.iter().enumerate() {
        if let Some((_, q, bound, _)) = move_dist(model, solved, s, mv) {
            out.push(Choice {
                label: mv.label.clone(),
                mv: mi as i16,
                q,
                cost: mv.price,
                bound,
            });
        }
    }
    out.sort_by(|a, b| a.q.total_cmp(&b.q));
    out
}

/// Whole playbooks (every row) of kept solves by (solve, root): the Solver, the emulator's guide and
/// the Crafts view ask for the same one again with another `max` (the pasted-item panel twice per
/// change). A solve's playbook doesn't change while it's kept.
pub(super) fn kept_playbook(id: u64, root: u128, f: impl FnOnce() -> Playbook) -> std::sync::Arc<Playbook> {
    type Kept = Vec<(u64, u128, std::sync::Arc<Playbook>)>;
    static PLAYBOOKS: std::sync::Mutex<Kept> = std::sync::Mutex::new(Vec::new());
    if let Some(p) = PLAYBOOKS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .find(|e| e.0 == id && e.1 == root)
    {
        return p.2.clone();
    }
    let p = std::sync::Arc::new(f());
    let mut kept = PLAYBOOKS.lock().unwrap_or_else(|e| e.into_inner());
    kept.retain(|e| !(e.0 == id && e.1 == root));
    kept.push((id, root, p.clone()));
    if kept.len() > 6 {
        kept.remove(0);
    }
    p
}
impl Playbook {
    /// The first `max` rows; the rest counted in `more` / `more_spend`.
    pub(super) fn trimmed(&self, max: usize) -> Playbook {
        let n = self.rows.len().min(max);
        Playbook {
            rows: self.rows[..n].to_vec(),
            more: self.more + (self.rows.len() - n),
            more_spend: self.more_spend + self.rows[n..].iter().map(|r| r.spend).sum::<f64>(),
            spend: self.spend,
            div: self.div,
            clicks: self.clicks,
            bases: self.bases,
            states: self.states,
            partial: self.partial,
            milestones: self.milestones.clone(),
            edges: self.edges.clone(),
            bricks: self.bricks.clone(),
            sold: self.sold,
            extracted: self.extracted,
            steps: self.steps.clone(),
        }
    }
}
