//! The solve itself (ILAO*: expand, evaluate, improve the policy until no state changes) and its entry points.

use super::*;

pub(super) const NO_T: i64 = -(1 << 40);
/// Policy-only sweeps between full sweeps while settling (modified policy iteration).
pub(super) const EVAL_SWEEPS: usize = 60;
pub(super) const RESTART_T: i64 = -(1 << 39);

/// How a running solve is getting on (reported at most every 150 ms): "mapping" = a pass over good
/// play from the start, working out the states it reaches for the first time (their moves and
/// outcomes); "planning" = settling every worked-out state's expected cost and best move until they
/// stop changing. The solve alternates them until a pass finds nothing new.
#[derive(Clone, Debug, Serialize)]
pub struct Progress {
    pub phase: &'static str,
    /// States met, and worked out (their moves expanded).
    pub states: usize,
    pub expanded: usize,
    /// Transition entries stored (memory).
    pub entries: usize,
    pub passes: u64,
    pub sweeps: u64,
    /// Planning: the largest relative change in the last sweep (done below 1e-7).
    pub delta: Option<f64>,
    /// The expected cost from a new base so far (a lower bound until the solve ends).
    pub estimate: Option<f64>,
    pub ms: u64,
}

/// Solves and keeps the result (its id in `Solution::id`).
pub fn solve(pool: &Pool, req: &Request, cancel: &dyn Fn() -> bool) -> Result<Solution> {
    solve_with(pool, req, cancel, &|_| {})
}
/// `solve` reporting progress.
pub fn solve_with(
    pool: &Pool,
    req: &Request,
    cancel: &dyn Fn() -> bool,
    progress: &dyn Fn(&Progress),
) -> Result<Solution> {
    let mut req = req.clone();
    let (mut lazy_used, mut edges_used) = (false, false);
    let (mut out, kept) = loop {
        match solve_inner(pool, &req, cancel, progress) {
            Err(e) => {
                if e.downcast_ref::<SizeLimit>().is_none() {
                    return Err(e);
                }
                // Solution of states or entries: once more with lazy moves (the same answer, ~40% fewer
                // entries and fewer states met: a skipped move's outcomes aren't stored; slower).
                if !req.lazy {
                    req.lazy = true;
                    lazy_used = true;
                    continue;
                }
                // Still too big with exact Whittling bands: once more with `FALLBACK_EDGES` edges (a safe
                // plan whose cost may be a little high), unless the request set its own edges or already
                // had that few.
                if req.level_edges.is_none()
                    && build(pool, &req).is_ok_and(|model| model.levels && model.th.len() > FALLBACK_EDGES as usize)
                {
                    req.level_edges = Some(FALLBACK_EDGES);
                    edges_used = true;
                    continue;
                }
                return Err(e);
            }
            Ok(r) => break r,
        }
    };
    if edges_used {
        out.level_edges = Some(FALLBACK_EDGES);
    }
    out.lazy = lazy_used;
    let mut r = req.clone();
    r.pool = None;
    out.id = store(Solved {
        pool: pool.clone(),
        req: r,
        index: kept.0,
        v: kept.1,
        best: kept.2,
    });
    Ok(out)
}
pub(super) type Kept = (KeyIndex, Vec<f64>, Vec<i16>);
/// A solve that hit the state or entry limit (`solve_with` may retry it with fewer band edges).
#[derive(Debug)]
pub(super) struct SizeLimit(String);
impl std::fmt::Display for SizeLimit {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for SizeLimit {}
/// Band edges for the retry after a too-big exact solve (the six-target wand fits at 2, not at 3 or 4).
pub(super) const FALLBACK_EDGES: u32 = 2;
/// One solve (no retries, not kept): mapping passes over good play from the roots until one finds
/// nothing new right after the values settled, a settle round whenever a pass finds nothing new, and
/// the lazy-move check at the fixpoint.
pub(super) fn solve_inner(
    pool: &Pool,
    req: &Request,
    cancel: &dyn Fn() -> bool,
    progress: &dyn Fn(&Progress),
) -> Result<(Solution, Kept)> {
    let mut solve = Solve::new(pool, req, cancel, progress)?;
    let mut after_settle = false;
    loop {
        if solve.time_up() {
            solve.out_of_time = true;
            break;
        }
        if solve.mapping_pass()? > 0 {
            after_settle = false;
        } else if after_settle {
            // Nothing new on good play and the values had settled before this pass: done, unless a lazy
            // move beats a state's choice (then it's switched on there and the solve goes on).
            let hits = solve.lazy_winners();
            if hits.is_empty() {
                break;
            }
            solve.switch_on(hits)?;
            after_settle = false;
            continue;
        } else {
            // Nothing new on good play: settle every expanded state and look again.
            if !solve.settle() {
                break;
            }
            after_settle = true;
        }
        if cancel() {
            bail!("Stopped.");
        }
    }
    Ok(solve.finish())
}

/// How a state ends (`StateTable::kind`).
const OPEN: u8 = 0;
const FINISHED: u8 = 1;
const DEAD: u8 = 2;
/// Not worked out yet.
const UNKNOWN: u8 = 255;

/// A lower bound on the cost to finish from a state, by the targets it lacks (`state_bounds`).
struct Bound {
    /// By the mask of targets not at a wanted tier.
    by_missing: Vec<f64>,
    /// With Astrid's in, starting over can pay (Orb of Extraction: the start-over less Astrid's back),
    /// so finishing may cost less than the landings: at least that start-over plus a new base's bound
    /// (the landings alone would make such states look too dear to expand).
    ast_floor: Option<f64>,
}

impl Bound {
    fn of(&self, model: &Model, s: &ItemState) -> f64 {
        let b = self.by_missing[(0..model.k)
            .filter(|&i| !has_ok(s, i))
            .fold(0usize, |a, i| a | (1 << i))];
        match self.ast_floor {
            Some(f) if s.ast => b.min(f),
            _ => b,
        }
    }
}

/// Every state met, by index: the item, what's fixed about it, and its value and choice so far.
struct StateTable {
    index: FxMap<u128, usize>,
    states: Vec<ItemState>,
    max_states: usize,
    /// Worked out: its moves' outcomes stored.
    exp: Vec<bool>,
    /// `OPEN`, `FINISHED`, `DEAD` (`UNKNOWN` until worked out).
    kind: Vec<u8>,
    /// Starting over from the state: the start-over's price less what the item sells for.
    rcost: Vec<f64>,
    /// The value A + B·y (y = the value of the state starting over buys); a lower bound until worked out.
    a_v: Vec<f64>,
    b_v: Vec<f64>,
    /// The chosen move (-1 start over, -2 none) and its transition: t for plain move t, -1 - t for bone
    /// move t, `RESTART_T` or `NO_T`.
    best: Vec<i16>,
    best_t: Vec<i64>,
}

impl StateTable {
    fn new(max_states: usize) -> Self {
        StateTable {
            index: FxMap::default(),
            states: vec![],
            max_states,
            exp: vec![],
            kind: vec![],
            rcost: vec![],
            a_v: vec![],
            b_v: vec![],
            best: vec![],
            best_t: vec![],
        }
    }

    /// The state's index, adding it if it's new (at its bound, not worked out). A finished or dead item
    /// is its one state of that kind (`terminal`).
    fn add(&mut self, model: &Model, req: &Request, bound: &Bound, s: ItemState) -> Result<usize> {
        let s: ItemState = terminal(model, &s).unwrap_or(s);
        let key = key_raw(model, &s);
        if let Some(&j) = self.index.get(&key) {
            return Ok(j);
        }
        if self.states.len() >= self.max_states {
            return Err(SizeLimit(format!("More than {} item states: too many targets and moves for one solve (untick Whittling, fracturing or bones, or drop a target).", self.max_states)).into());
        }
        let j = self.states.len();
        self.index.insert(key, j);
        self.a_v.push(bound.of(model, &s));
        self.b_v.push(0.0);
        self.best.push(-2);
        self.best_t.push(NO_T);
        self.exp.push(false);
        self.kind.push(UNKNOWN);
        self.rcost.push(restart_cost(model, req, &s).0);
        // Store the canonical form, so reading it back gives the same key.
        let (r, c) = canon(model, &s);
        self.states.push(ItemState {
            r,
            mods: c.into_iter().map(|x| unpack(model, x)).collect(),
            q: s.q,
            mq: s.mq,
            ast: s.ast,
        });
        Ok(j)
    }

    /// A state's value by key, for a move that isn't stored: met (worked out, or its bound), else
    /// finished (0), dead (starting over, exact) or its bound.
    fn value_by_key(&self, model: &Model, req: &Request, bound: &Bound, y: f64, k: u128) -> f64 {
        if let Some(&j) = self.index.get(&k) {
            return self.a_v[j] + self.b_v[j] * y;
        }
        let st = unkey(model, k);
        if is_goal(model, &st) {
            0.0
        } else if dead(model, &st) {
            restart_cost(model, req, &st).0 + y
        } else {
            bound.of(model, &st)
        }
    }
}

/// Lazy moves (`Request::lazy`, `lazy_moves`): not worked out until the check at the end shows one beats
/// a state's choice.
struct LazyMoves {
    /// Per move.
    is_lazy: Vec<bool>,
    /// Lazy moves switched on per state.
    enabled: FxMap<usize, Vec<u16>>,
    /// From the last check: each state's smallest margin (a lazy move's value less the state's), the
    /// values the check saw (by state; later states were seen at their bound) and y. Between checks no
    /// value moves by more than the largest change Δ, so a margin shrinks by at most 2Δ: a state whose
    /// margin was larger can't have a winner now and isn't checked again (exact).
    margin: Vec<f64>,
    seen: Vec<f64>,
    y: f64,
}

/// The linear system of the chosen moves over the expanded states (rows in `ex` order, CSR):
/// x = c + P x for the cost (`ca`) and the restart share (`cb`).
struct PolicySystem {
    ptr: Vec<usize>,
    cols: Vec<u32>,
    ps: Vec<f64>,
    ca: Vec<f64>,
    cb: Vec<f64>,
}

/// A solve in progress (ILAO*): mapping passes expand the states good play reaches, settle rounds
/// bring every expanded state's value and choice to the fixpoint.
struct Solve<'a> {
    req: &'a Request,
    cancel: &'a dyn Fn() -> bool,
    progress: &'a dyn Fn(&Progress),
    knobs: Knobs,
    t0: Instant,
    time_ms: u64,
    /// Transition entries, one budget in bytes: a normal move's entry (o_n + o_p) is 12 bytes, a bone
    /// reveal's (r_n + r_q + r_l) 20.
    entry_budget: usize,
    model: Model<'a>,
    moves: Vec<Move>,
    unpriced: Vec<String>,
    lazy: LazyMoves,
    bound: Bound,
    table: StateTable,
    /// The states mapping passes start from: a new base and the request's starting items.
    roots: Vec<usize>,
    /// The state starting over buys (a new base unless the request restarts on its starting item): the
    /// values are A + B × its value, and it has no start-over move of its own.
    start: usize,
    /// The value of `start`.
    y: f64,
    store: TransitionStore,
    /// Each bone group's keep order from the last sweep (a warm start for the next sort; any order works).
    orders: Vec<Vec<u32>>,
    scratch_v: Vec<f64>,
    scratch_w: Vec<f64>,
    /// Mapping passes: the states the current pass has met carry its stamp.
    stamp: u32,
    seen: Vec<u32>,
    passes: u64,
    sweeps: u64,
    evals: u64,
    krylovs: u64,
    expanded_total: usize,
    out_of_time: bool,
    last_report: Option<Instant>,
    profile: Profile,
}

impl<'a> Solve<'a> {
    /// The model, moves and bounds, with the roots and the start-over state added.
    fn new(
        pool: &'a Pool,
        req: &'a Request,
        cancel: &'a dyn Fn() -> bool,
        progress: &'a dyn Fn(&Progress),
    ) -> Result<Self> {
        let t0 = Instant::now();
        let model = build(pool, req)?;
        let (moves, unpriced) = move_list(&model, req);
        let is_lazy: Vec<bool> = if req.lazy || std::env::var("WL_SOLVE_LAZY").is_ok_and(|v| v == "1") {
            lazy_moves(&moves)
        } else {
            vec![false; moves.len()]
        };
        let by_missing = state_bounds(&model, &moves);
        let max_states = req.max_states.unwrap_or(3_000_000);
        let max_entries = req.max_entries.unwrap_or(150_000_000);
        let entry_budget = max_entries.saturating_mul(12);
        let time_ms = req.time_ms.unwrap_or(300_000);
        // Start over: its price (`start` is the state it buys).
        if req.restart_price.is_some() && restart_item(&model, req).is_none() {
            bail!("Start over on the starting item needs a starting item the solver can read.");
        }
        // Another of a dead starting item is dead too: starting over on it never finishes (the solve
        // would avoid starting over altogether).
        if let Some((s, _)) = restart_item(&model, req).filter(|(s, _)| dead(&model, s)) {
            bail!(
                "The starting item can't reach the goal ({}): starting over on another one never finishes. Leave its start-over price empty to start over on a new base.",
                state_label(&model, req, &s)
            );
        }
        let knobs = Knobs::from_env();
        let ast_floor =
            (model.extract > 0.0).then(|| restart_div(&model, req) - model.extract + by_missing[(1 << model.k) - 1]);
        let bound = Bound { by_missing, ast_floor };
        let mut table = StateTable::new(max_states);
        let mut roots = vec![table.add(&model, req, &bound, fresh())?];
        for it in &req.start {
            if let Ok((s, None)) = classify(&model, req, it) {
                roots.push(table.add(&model, req, &bound, s)?);
            }
        }
        let start = table.add(&model, req, &bound, restart_of(&model, req).0)?;
        Ok(Solve {
            req,
            cancel,
            progress,
            knobs,
            t0,
            time_ms,
            entry_budget,
            model,
            moves,
            unpriced,
            lazy: LazyMoves {
                is_lazy,
                enabled: FxMap::default(),
                margin: vec![],
                seen: vec![],
                y: 0.0,
            },
            bound,
            table,
            roots,
            start,
            y: 0.0,
            store: TransitionStore::default(),
            orders: vec![],
            scratch_v: vec![],
            scratch_w: vec![],
            stamp: 0,
            seen: vec![],
            passes: 0,
            sweeps: 0,
            evals: 0,
            krylovs: 0,
            expanded_total: 0,
            out_of_time: false,
            last_report: None,
            profile: Profile::default(),
        })
    }

    fn time_up(&self) -> bool {
        self.t0.elapsed().as_millis() as u64 > self.time_ms || self.sweeps > 10_000_000 || (self.cancel)()
    }

    /// Progress, at most every 150 ms.
    fn report(&mut self, phase: &'static str, delta: Option<f64>) {
        if self.last_report.is_none_or(|t| t.elapsed().as_millis() >= 150) {
            self.last_report = Some(Instant::now());
            (self.progress)(&Progress {
                phase,
                states: self.table.states.len(),
                expanded: self.expanded_total,
                entries: self.store.entries(),
                passes: self.passes,
                sweeps: self.sweeps,
                delta,
                estimate: (self.y < 1e11).then_some(self.y),
                ms: self.t0.elapsed().as_millis() as u64,
            });
        }
    }

    /// One pass over good play from the roots: expands what it reaches unexpanded (not following it
    /// further this pass), then backs up the states it went through, last met first. Returns how many
    /// states it expanded.
    fn mapping_pass(&mut self) -> Result<usize> {
        self.stamp += 1;
        let tp_map = Instant::now();
        let mut expanded_now = 0usize;
        let mut stack: Vec<usize> = self.roots.clone();
        let mut post: Vec<usize> = vec![];
        while let Some(i) = stack.pop() {
            while self.seen.len() < self.table.states.len() {
                self.seen.push(0);
            }
            if self.seen[i] == self.stamp {
                continue;
            }
            self.seen[i] = self.stamp;
            if !self.table.exp[i] {
                let te = Instant::now();
                self.expand(i)?;
                self.profile.expand_s += te.elapsed().as_secs_f64();
                expanded_now += 1;
                self.expanded_total += 1;
                let _ = self.backup(i);
                if expanded_now % 256 == 0 {
                    self.report("mapping", None);
                }
                if expanded_now % 2048 == 0 && (self.cancel)() {
                    bail!("Stopped.");
                }
                continue;
            }
            post.push(i);
            self.store.push_next(self.table.best_t[i], &mut stack);
        }
        for &i in post.iter().rev() {
            let _ = self.backup(i);
        }
        self.update_y();
        self.passes += 1;
        self.profile.map_s += tp_map.elapsed().as_secs_f64();
        self.report("mapping", None);
        Ok(expanded_now)
    }

    /// Works out state i: how it ends and, if it's open, its moves' outcomes (a new block of
    /// transitions; a block from an earlier expansion is left unused).
    fn expand(&mut self, i: usize) -> Result<()> {
        self.table.exp[i] = true;
        let s = self.table.states[i].clone();
        self.table.kind[i] = if is_goal(&self.model, &s) {
            FINISHED
        } else if dead(&self.model, &s) {
            DEAD
        } else {
            OPEN
        };
        self.store.begin(i);
        if self.table.kind[i] == OPEN {
            let (normal, bones) = self.move_outcomes(i, &s)?;
            self.store.append(&self.moves, &normal, &bones, &mut self.orders);
            if self.store.entry_bytes() > self.entry_budget {
                return Err(SizeLimit(
                    "Too many item states for one solve (untick Whittling, fracturing or bones, or drop a target)."
                        .into(),
                )
                .into());
            }
        }
        self.store.end(i);
        Ok(())
    }

    /// Each move's outcomes from state i (`s`), the states they reach added: plain moves with their
    /// outcomes summed per state, bone moves per reveal stage.
    fn move_outcomes(&mut self, i: usize, s: &ItemState) -> Result<(Vec<NormalOutcomes>, Vec<BoneOutcomes>)> {
        let req = self.req;
        let Solve {
            model,
            moves,
            lazy,
            bound,
            table,
            profile,
            ..
        } = self;
        let mut norm_c: Vec<NormalOutcomes> = vec![];
        let mut bone_c: Vec<BoneOutcomes> = vec![];
        let on: &[u16] = lazy.enabled.get(&i).map_or(&[], |v| v.as_slice());
        for (mi, mv) in moves.iter().enumerate() {
            if lazy.is_lazy[mi] && !on.contains(&(mi as u16)) {
                continue;
            }
            if mv.kind == Kind::Desecrate {
                let mut t_o = Instant::now();
                let Some(st) = bone_groups(model, s, mv) else { continue };
                let mut stages: Vec<RevealStage> = vec![];
                for (xp, xbase, xside) in st {
                    let Some(r) = reveal_dist(model, &xbase, xside, bone_floor(mv), mv.lord.as_deref()) else {
                        continue;
                    };
                    profile.outcomes_s += t_o.elapsed().as_secs_f64();
                    t_o = Instant::now();
                    let mut ent: Vec<(usize, f64, f64)> = vec![];
                    let mut pos: FxMap<usize, usize> = FxMap::default();
                    for (yst, q) in r.out {
                        let j = table.add(model, req, bound, yst)?;
                        match pos.get(&j) {
                            Some(&e) => ent[e].1 += q,
                            None => {
                                pos.insert(j, ent.len());
                                ent.push((j, q, 0.0));
                            }
                        }
                    }
                    let lord = r.lord.is_some();
                    if let Some(lo) = r.lord {
                        for (yst, q) in lo {
                            let j = table.add(model, req, bound, yst)?;
                            match pos.get(&j) {
                                Some(&e) => ent[e].2 += q,
                                None => {
                                    pos.insert(j, ent.len());
                                    ent.push((j, 0.0, q));
                                }
                            }
                        }
                    }
                    stages.push((xp, ent, lord));
                }
                let tot: f64 = stages.iter().map(|x| x.0).sum();
                if tot <= 0.0 {
                    continue;
                }
                let mut stages: Vec<RevealStage> = stages
                    .into_iter()
                    .map(|(p, mut ent, l)| {
                        ent.sort_by_key(|e| e.0);
                        (p / tot, ent, l)
                    })
                    .collect();
                stages.sort_by(|a, b| {
                    a.1.first()
                        .map(|e| e.0)
                        .cmp(&b.1.first().map(|e| e.0))
                        .then(a.0.total_cmp(&b.0))
                });
                bone_c.push((mi, stages));
                continue;
            }
            let t_o = Instant::now();
            let d = outcomes(model, s, mv);
            let el = t_o.elapsed().as_secs_f64();
            profile.outcomes_s += el;
            profile.kind_s[mv.kind as usize] += el;
            profile.kind_n[mv.kind as usize] += d.as_ref().map_or(0, |x| x.len());
            let Some(d) = d else { continue };
            let mut ent: Vec<(usize, f64)> = vec![];
            let mut pos: FxMap<usize, usize> = FxMap::default();
            for (yst, q) in d {
                if q <= 0.0 {
                    continue;
                }
                let j = table.add(model, req, bound, yst)?;
                match pos.get(&j) {
                    Some(&e) => ent[e].1 += q,
                    None => {
                        pos.insert(j, ent.len());
                        ent.push((j, q));
                    }
                }
            }
            if ent.is_empty() {
                continue;
            }
            ent.sort_by_key(|e| e.0);
            norm_c.push((mi, ent));
        }
        Ok((norm_c, bone_c))
    }

    /// Plain move t's value from state i (`normal_value`).
    #[inline]
    fn normal_q(&self, i: usize, t: usize) -> Option<(f64, f64)> {
        normal_value(&self.store.view(&self.moves), &self.table.a_v, &self.table.b_v, i, t)
    }

    /// Bone move t's value (`bone_value`), its groups' keep orders updated.
    #[inline]
    fn bone_q(&mut self, t: usize) -> (f64, f64) {
        let tr = self.store.view(&self.moves);
        bone_value(
            &tr,
            &self.table.a_v,
            &self.table.b_v,
            self.y,
            t,
            &mut self.orders[tr.b_a[t]..tr.b_z[t]],
            &mut self.scratch_v,
            &mut self.scratch_w,
        )
    }

    /// Bellman backup at the current y (every move scored, the best kept); returns the relative change.
    fn backup(&mut self, i: usize) -> f64 {
        let y = self.y;
        let old = self.table.a_v[i] + self.table.b_v[i] * y;
        let (mut a, mut b);
        if self.table.kind[i] == FINISHED {
            a = 0.0;
            b = 0.0;
        } else {
            let start = i == self.start;
            a = if start { f64::INFINITY } else { self.table.rcost[i] };
            b = if start { 0.0 } else { 1.0 };
            let mut bi: i16 = if start { -2 } else { -1 };
            let mut bt: i64 = if start { NO_T } else { RESTART_T };
            if self.table.kind[i] == OPEN {
                for t in self.store.p_f[i]..self.store.p_t[i] {
                    let Some((qa, qb)) = self.normal_q(i, t) else { continue };
                    if qa + qb * y < a + b * y {
                        a = qa;
                        b = qb;
                        bi = self.store.t_mi[t] as i16;
                        bt = t as i64;
                    }
                }
                for t in self.store.b_f[i]..self.store.b_t[i] {
                    let (qa, qb) = self.bone_q(t);
                    if qa + qb * y < a + b * y {
                        a = qa;
                        b = qb;
                        bi = self.store.b_mi[t] as i16;
                        bt = -1 - t as i64;
                    }
                }
            }
            if !a.is_finite() {
                a = 1e12;
                b = 0.0;
            }
            self.table.best[i] = bi;
            self.table.best_t[i] = bt;
        }
        self.table.a_v[i] = a;
        self.table.b_v[i] = b;
        let v = a + b * y;
        (v - old).abs() / v.abs().max(1e-9)
    }

    /// Policy evaluation: state i's value along its chosen move only (no other move scored; modified
    /// policy iteration's cheap sweep). Returns the relative change.
    fn evaluate(&mut self, i: usize) -> f64 {
        let bt = self.table.best_t[i];
        if self.table.kind[i] == FINISHED || bt == NO_T {
            return 0.0;
        }
        let y = self.y;
        let old = self.table.a_v[i] + self.table.b_v[i] * y;
        let (a, b) = if bt == RESTART_T {
            (self.table.rcost[i], 1.0)
        } else if bt >= 0 {
            self.normal_q(i, bt as usize)
                .unwrap_or((self.table.a_v[i], self.table.b_v[i]))
        } else {
            self.bone_q((-1 - bt) as usize)
        };
        self.table.a_v[i] = a;
        self.table.b_v[i] = b;
        let v = a + b * y;
        (v - old).abs() / v.abs().max(1e-9)
    }

    fn update_y(&mut self) {
        let b = self.table.b_v[self.start];
        self.y = if b < 1.0 - 1e-12 {
            self.table.a_v[self.start] / (1.0 - b)
        } else {
            1e12
        };
    }

    /// Settled with the lazy moves left out: checks each of them in every worked-out state against the
    /// current values (states not worked out at their lower bounds, finished and dead ones exactly),
    /// without storing them. Returns the (state, move) pairs where one beats the state's choice; when
    /// there are none, the values and plan are those of the solve with every move (the fixpoint holds
    /// for all of them).
    fn lazy_winners(&mut self) -> Vec<(usize, u16)> {
        let mut hits: Vec<(usize, u16)> = vec![];
        if !self.lazy.is_lazy.iter().any(|&l| l) {
            return hits;
        }
        let req = self.req;
        let y = self.y;
        let Solve {
            model,
            moves,
            lazy,
            bound,
            table,
            profile,
            ..
        } = self;
        let tl = Instant::now();
        let n = table.states.len();
        let ex: Vec<usize> = (0..n).filter(|&i| table.exp[i] && table.kind[i] == OPEN).collect();
        // The largest value change since the last check (none yet: check everything). Every stored
        // state is in the index, so the check sees its current value; a state stored since was seen as
        // finished (0), dead (starting over) or at its bound; outcomes still not stored are finished,
        // dead (moving with y) or at their bound (fixed).
        let delta = if lazy.seen.is_empty() {
            f64::INFINITY
        } else {
            let mut d = (y - lazy.y).abs();
            for j in 0..n {
                let now = table.a_v[j] + table.b_v[j] * y;
                let then = if j < lazy.seen.len() {
                    lazy.seen[j]
                } else if is_goal(model, &table.states[j]) {
                    0.0
                } else if dead(model, &table.states[j]) {
                    table.rcost[j] + lazy.y
                } else {
                    bound.of(model, &table.states[j])
                };
                d = d.max((now - then).abs());
            }
            d
        };
        lazy.margin.resize(n, 0.0);
        for &i in &ex {
            if lazy.margin[i] > 2.0 * delta * (1.0 + 1e-9) + 1e-12 {
                // Not checked: its margin may have shrunk by up to 2Δ (carried to the next check).
                lazy.margin[i] -= 2.0 * delta * (1.0 + 1e-9);
                continue;
            }
            let mut best_margin = f64::INFINITY;
            let s = &table.states[i];
            let v = table.a_v[i] + table.b_v[i] * y;
            let on: &[u16] = lazy.enabled.get(&i).map_or(&[], |v| v.as_slice());
            for (mi, mv) in moves.iter().enumerate() {
                if !lazy.is_lazy[mi] || on.contains(&(mi as u16)) {
                    continue;
                }
                profile.lazy_checked += 1;
                let Some(q) = lazy_value(model, req, bound, table, y, s, mv) else {
                    continue;
                };
                best_margin = best_margin.min(q - v);
                if q < v - 1e-9 * v.abs().max(1e-9) {
                    hits.push((i, mi as u16));
                }
            }
            lazy.margin[i] = best_margin;
        }
        lazy.seen = (0..n).map(|j| table.a_v[j] + table.b_v[j] * y).collect();
        lazy.y = y;
        profile.lazy_s += tl.elapsed().as_secs_f64();
        hits
    }

    /// Switches each winning lazy move on in its state and works that state out again.
    fn switch_on(&mut self, hits: Vec<(usize, u16)>) -> Result<()> {
        self.profile.lazy_rounds += 1;
        self.profile.lazy_on += hits.len();
        let mut touched: Vec<usize> = vec![];
        for (i, mi) in hits {
            self.lazy.enabled.entry(i).or_default().push(mi);
            if touched.last() != Some(&i) {
                touched.push(i);
            }
        }
        for i in touched {
            self.expand(i)?;
            let _ = self.backup(i);
        }
        self.update_y();
        Ok(())
    }

    /// A settle round over every expanded state: full sweeps until the values settle, each followed by
    /// a policy solve or policy-only sweeps; at the end the exact solve for the final choices. False when
    /// time ran out first.
    fn settle(&mut self) -> bool {
        let ex: Vec<usize> = (0..self.table.states.len()).filter(|&i| self.table.exp[i]).collect();
        let mut settled = false;
        self.profile.rounds += 1;
        let (r_full0, r_eval0, r_kry0, r_t0) = (self.sweeps, self.evals, self.krylovs, Instant::now());
        loop {
            if self.time_up() {
                self.out_of_time = true;
                break;
            }
            let (delta, changed) = self.full_sweep(&ex);
            if delta < self.knobs.tol {
                settled = true;
                // The reported values exact for the final choices.
                let ts = Instant::now();
                self.policy_solve(&ex);
                self.profile.solve_s += ts.elapsed().as_secs_f64();
                break;
            }
            // Modified policy iteration: the values flow along the moves just chosen in cheap
            // sweeps (one move per state instead of every move), until they settle for this
            // policy; the next full sweep may change the choices. Settled = a full sweep moves
            // nothing, so the answer is the same fixpoint.
            // After every full sweep the chosen moves' values are solved as one linear system
            // (BiCGSTAB; A and B, the cost and the restart share, with the same matrix): policy
            // iteration. Going component by component (strongly connected sets of states left
            // only rarely, which defeat one BiCGSTAB over everything and make Gauss-Seidel crawl)
            // with improper choices replaced by starting over, it succeeds on nearly every policy
            // (bow, four targets: 2.3 s against 58 s on cheap sweeps); the cheap sweeps are the
            // fallback. WL_SOLVE_PI=0 solves only once under 1% of the choices changed (near-ties
            // keep flipping to the end; six-target wand: 1% 57 s, 5% 67 s, every sweep 93 s,
            // none 155 s).
            let ts = Instant::now();
            let solved = (self.knobs.pi_always || changed <= ex.len() / 100 + 20) && self.policy_solve(&ex);
            self.profile.solve_s += ts.elapsed().as_secs_f64();
            self.policy_only_sweeps(&ex, if solved { 0 } else { EVAL_SWEEPS });
        }
        self.profile.round_log.push(format!(
            "round {} after pass {}: {} expanded, {} full + {} policy-only + {} solves, {:.1} s",
            self.profile.rounds,
            self.passes,
            ex.len(),
            self.sweeps - r_full0,
            self.evals - r_eval0,
            self.krylovs - r_kry0,
            r_t0.elapsed().as_secs_f64()
        ));
        settled
    }

    /// A full sweep: every state in `ex` backed up (last first), then y. Returns the largest relative
    /// change and how many choices changed.
    fn full_sweep(&mut self, ex: &[usize]) -> (f64, usize) {
        self.sweeps += 1;
        let mut delta: f64 = 0.0;
        let mut changed = 0usize;
        let tf = Instant::now();
        for &i in ex.iter().rev() {
            let was = self.table.best_t[i];
            delta = delta.max(self.backup(i));
            changed += (self.table.best_t[i] != was) as usize;
        }
        let y0 = self.y;
        self.update_y();
        delta = delta.max((self.y - y0).abs() / self.y.max(1e-9));
        self.profile.full_s += tf.elapsed().as_secs_f64();
        if self.knobs.prof >= 2 {
            eprintln!(
                "  full sweep {} delta {:.3e} changed {} y {:.6} B_start {:.9} {:.1} s",
                self.sweeps,
                delta,
                changed,
                self.y,
                self.table.b_v[self.start],
                self.t0.elapsed().as_secs_f64()
            );
        }
        self.report("planning", Some(delta));
        (delta, changed)
    }

    /// Up to `max` policy-only sweeps over `ex`, until the values settle for the current choices.
    fn policy_only_sweeps(&mut self, ex: &[usize], max: usize) {
        let tv = Instant::now();
        let ev0 = self.evals;
        let mut dlast = 0.0;
        for _ in 0..max {
            if self.time_up() {
                break;
            }
            self.evals += 1;
            let mut d: f64 = 0.0;
            for &i in ex.iter().rev() {
                d = d.max(self.evaluate(i));
            }
            let y0 = self.y;
            self.update_y();
            d = d.max((self.y - y0).abs() / self.y.max(1e-9));
            dlast = d;
            if d < self.knobs.tol * 0.5 {
                break;
            }
        }
        self.profile.eval_s += tv.elapsed().as_secs_f64();
        if self.knobs.prof >= 2 && self.evals > ev0 {
            eprintln!("    {} policy-only sweeps, last delta {:.3e}", self.evals - ev0, dlast);
        }
    }

    /// The chosen moves' values over the expanded states `ex` as one linear system (`scc_solve`, or one
    /// BiCGSTAB); false (values untouched) when it can't be solved.
    fn policy_solve(&mut self, ex: &[usize]) -> bool {
        let PolicySystem { ptr, cols, ps, ca, cb } = self.policy_system(ex);
        let Knobs {
            prof,
            use_scc,
            scc_max,
            dense_max,
            ..
        } = self.knobs;
        let mut xa: Vec<f64> = ex.iter().map(|&i| self.table.a_v[i]).collect();
        let mut xb: Vec<f64> = ex.iter().map(|&i| self.table.b_v[i]).collect();
        let (ia, ib) = if use_scc {
            let (comp, nc) = sccs(&ptr, &cols);
            let ia = scc_solve(&ptr, &cols, &ps, &comp, nc, &ca, &mut xa, 1e-12, scc_max, dense_max);
            let ib = if ia.is_some() {
                scc_solve(&ptr, &cols, &ps, &comp, nc, &cb, &mut xb, 1e-12, scc_max, dense_max)
            } else {
                None
            };
            (ia, ib)
        } else {
            let ia = bicgstab(&ptr, &cols, &ps, &ca, &mut xa, 1e-11, 500);
            let ib = if ia.is_some() {
                bicgstab(&ptr, &cols, &ps, &cb, &mut xb, 1e-11, 500)
            } else {
                None
            };
            (ia, ib)
        };
        let ok = ia.is_some() && ib.is_some();
        if ok {
            self.profile.its += (ia.unwrap() + ib.unwrap()) as u64;
            self.profile.its_max = self.profile.its_max.max(ia.unwrap()).max(ib.unwrap());
        } else {
            self.profile.solve_fails += 1;
        }
        if prof >= 3 {
            scc_report(&ptr, &cols, &ps);
        }
        if prof >= 2 {
            eprintln!("  solve rows {} nnz {} its {:?} {:?}", ex.len(), cols.len(), ia, ib);
        }
        if ok {
            self.krylovs += 1;
            for (r, &i) in ex.iter().enumerate() {
                self.table.a_v[i] = xa[r];
                self.table.b_v[i] = xb[r];
            }
            self.update_y();
        }
        ok
    }

    /// The chosen moves' system over `ex` (`policy_row` per state). Choices that never leave a set of
    /// states (infinite cost, a singular system: met mid-settling, when values below the truth make a
    /// loop look cheap) are first replaced by starting over, a proper choice; the next full sweep
    /// improves on it.
    fn policy_system(&mut self, ex: &[usize]) -> PolicySystem {
        let mut row_of = vec![u32::MAX; self.table.states.len()];
        for (r, &i) in ex.iter().enumerate() {
            row_of[i] = r as u32;
        }
        let mut sys = PolicySystem {
            ptr: vec![0usize],
            cols: vec![],
            ps: vec![],
            ca: Vec::with_capacity(ex.len()),
            cb: Vec::with_capacity(ex.len()),
        };
        let (mut ord, mut rc, mut rp) = (vec![], vec![], vec![]);
        for pass in 0..2 {
            sys.ptr.clear();
            sys.ptr.push(0);
            sys.cols.clear();
            sys.ps.clear();
            sys.ca.clear();
            sys.cb.clear();
            let tr = self.store.view(&self.moves);
            let tb = &self.table;
            for &i in ex {
                let (a, b) = policy_row(
                    &tr,
                    &tb.a_v,
                    &tb.b_v,
                    self.y,
                    i,
                    tb.best_t[i],
                    tb.kind[i] == FINISHED,
                    tb.rcost[i],
                    &row_of,
                    &mut ord,
                    &mut self.scratch_v,
                    &mut self.scratch_w,
                    &mut rc,
                    &mut rp,
                );
                sys.cols.extend_from_slice(&rc);
                sys.ps.extend_from_slice(&rp);
                sys.ptr.push(sys.cols.len());
                sys.ca.push(a);
                sys.cb.push(b);
            }
            if pass == 1 || !self.knobs.repair {
                break;
            }
            // An improper choice: a set of states whose chosen moves never leave it (its values would
            // be infinite, the system singular). Those states start over instead.
            let (comp, nc) = sccs(&sys.ptr, &sys.cols);
            let mut open = vec![false; nc];
            for r in 0..ex.len() {
                let c = comp[r];
                let inside: f64 = (sys.ptr[r]..sys.ptr[r + 1])
                    .filter(|&k| comp[sys.cols[k] as usize] == c)
                    .map(|k| sys.ps[k])
                    .sum();
                if inside < 1.0 - 1e-9 {
                    open[c as usize] = true;
                }
            }
            let mut fixed = 0usize;
            for (r, &i) in ex.iter().enumerate() {
                if !open[comp[r] as usize] && i != self.start && self.table.kind[i] != FINISHED {
                    self.table.best_t[i] = RESTART_T;
                    self.table.best[i] = -1;
                    fixed += 1;
                }
            }
            self.profile.repairs += fixed as u64;
            if fixed == 0 {
                break;
            }
        }
        sys
    }

    /// The profile and stats (when asked for) and the answer: the solution and what's kept of it.
    fn finish(self) -> (Solution, Kept) {
        let Solve {
            knobs,
            t0,
            model,
            moves,
            unpriced,
            table,
            roots,
            start,
            y,
            store,
            orders,
            passes,
            sweeps,
            evals,
            krylovs,
            out_of_time,
            profile,
            ..
        } = self;
        if knobs.prof >= 1 {
            profile.print(
                t0,
                &Work {
                    passes,
                    sweeps,
                    evals,
                    krylovs,
                    states: table.states.len(),
                    expanded: table.exp.iter().filter(|&&e| e).count(),
                    normal_moves: store.t_mi.len(),
                    normal_entries: store.o_n.len(),
                    bone_moves: store.b_mi.len(),
                    bone_groups: store.g_p.len(),
                    reveal_entries: store.r_n.len(),
                },
            );
        }
        if std::env::var("WL_SOLVE_STATS").is_ok() {
            print_stats(StatsInput {
                model: &model,
                moves: &moves,
                store: &store,
                table: &table,
                y,
                roots: &roots,
                start,
                orders,
            });
        }
        let n = table.states.len();
        let v: Vec<f64> = (0..n)
            .map(|i| {
                if table.exp[i] {
                    table.a_v[i] + table.b_v[i] * y
                } else {
                    f64::NAN
                }
            })
            .collect();
        let best_out: Vec<i16> = (0..n).map(|i| if table.exp[i] { table.best[i] } else { -3 }).collect();
        let expanded = table.exp.iter().filter(|&&e| e).count();
        let fresh_i = table.index[&key_num(&model, &fresh())];
        let index = KeyIndex::from_pairs(table.index.into_iter().map(|(k, j)| (k, j as u32)).collect());
        let out = Solution {
            id: 0,
            start_value: v[fresh_i].is_finite().then_some(v[fresh_i]).filter(|&x| x < 1e11),
            converged: !out_of_time,
            sweeps,
            evals,
            krylovs,
            ms: t0.elapsed().as_millis() as u64,
            expanded,
            states: n,
            moves: moves.iter().map(|m| move_out(&model, m)).collect(),
            unpriced,
            merged: model.sym.clone(),
            level_edges: None,
            lazy: false,
        };
        (out, (index, v, best_out))
    }
}

/// A lazy move's value from state `s` at the current values, worked out without storing it; None when
/// it doesn't apply or only loops.
fn lazy_value(
    model: &mut Model,
    req: &Request,
    bound: &Bound,
    table: &StateTable,
    y: f64,
    s: &ItemState,
    mv: &Move,
) -> Option<f64> {
    if mv.kind == Kind::Desecrate {
        let st = bone_groups(model, s, mv)?;
        let (mut q, mut tot) = (mv.cost, 0.0);
        for (xp, xbase, xside) in st {
            let Some(r) = reveal_dist(model, &xbase, xside, bone_floor(mv), mv.lord.as_deref()) else {
                continue;
            };
            let ent = reveal_keys(model, &r);
            let vals: Vec<f64> = ent
                .iter()
                .map(|e| table.value_by_key(model, req, bound, y, e.0))
                .collect();
            let qs: Vec<f64> = ent.iter().map(|e| e.1).collect();
            let ls: Vec<f64> = ent.iter().map(|e| e.2).collect();
            let (e, _, _) = keep_echo(&vals, &qs, r.lord.as_ref().map(|_| ls.as_slice()), mv.echoes);
            tot += xp;
            q += xp * e;
        }
        if tot <= 0.0 {
            return None;
        }
        Some(mv.cost + (q - mv.cost) / tot)
    } else {
        let d = outcomes(model, s, mv)?;
        let me = key_num(model, s);
        let (mut selfp, mut acc) = (0.0, mv.cost);
        for (st, p) in d {
            let k = key_num(model, &st);
            if k == me {
                selfp += p;
            } else {
                acc += p * table.value_by_key(model, req, bound, y, k);
            }
        }
        if selfp >= 1.0 - 1e-12 {
            return None;
        }
        Some(acc / (1.0 - selfp))
    }
}

/// Settings read from the environment, for measurements; the defaults are the normal method.
struct Knobs {
    /// `WL_SOLVE_TOL`: the relative change at which values count as settled.
    tol: f64,
    /// `WL_SOLVE_PROF`: 1 = a time / work breakdown on stderr at the end; 2 = also one line per full
    /// sweep; 3 = also each policy solve.
    prof: u8,
    /// `WL_SOLVE_REPAIR=0` keeps improper choices in the policy solve.
    repair: bool,
    /// `WL_SOLVE_PI=0` solves only once ≤ 1% of choices changed (with policy-only sweeps between).
    pi_always: bool,
    /// `WL_SOLVE_SCC=0` solves the whole system by one BiCGSTAB instead of per component.
    use_scc: bool,
    /// `WL_SOLVE_SCC_MAX`: a large component's BiCGSTAB iterations.
    scc_max: usize,
    /// `WL_SOLVE_DENSE`: the largest component solved densely.
    dense_max: usize,
}

impl Knobs {
    fn from_env() -> Self {
        fn num<T: std::str::FromStr>(name: &str, default: T) -> T {
            std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
        }
        let on = |name: &str| std::env::var(name).map(|v| v != "0").unwrap_or(true);
        Knobs {
            tol: num("WL_SOLVE_TOL", 1e-7),
            prof: num("WL_SOLVE_PROF", 0),
            repair: on("WL_SOLVE_REPAIR"),
            pi_always: on("WL_SOLVE_PI"),
            use_scc: on("WL_SOLVE_SCC"),
            scc_max: num("WL_SOLVE_SCC_MAX", 1000),
            dense_max: num("WL_SOLVE_DENSE", 300),
        }
    }
}

/// Where a solve's time went (seconds, `_s`) and what its settling did, for `WL_SOLVE_PROF`.
#[derive(Default)]
struct Profile {
    /// Working out outcomes (bones' reveals included), and plain moves' by kind (seconds / outcomes).
    outcomes_s: f64,
    kind_s: [f64; 16],
    kind_n: [usize; 16],
    /// Checking lazy moves: rounds, moves switched on, state × move checks.
    lazy_s: f64,
    lazy_rounds: usize,
    lazy_on: usize,
    lazy_checked: usize,
    expand_s: f64,
    map_s: f64,
    full_s: f64,
    eval_s: f64,
    solve_s: f64,
    /// Policy rows repaired, settle rounds, policy solves failed, BiCGSTAB iterations (total, max).
    repairs: u64,
    rounds: u64,
    solve_fails: u64,
    its: u64,
    its_max: usize,
    /// One line per settle round.
    round_log: Vec<String>,
}

/// The work a solve did, for the profile's report.
struct Work {
    passes: u64,
    sweeps: u64,
    evals: u64,
    krylovs: u64,
    states: usize,
    expanded: usize,
    normal_moves: usize,
    normal_entries: usize,
    bone_moves: usize,
    bone_groups: usize,
    reveal_entries: usize,
}

impl Profile {
    fn print(&self, t0: Instant, w: &Work) {
        eprintln!(
            "PROF total {:.1} s · mapping passes {} {:.1} s (expand {:.1} s) · settle rounds {} · full sweeps {} {:.1} s · policy-only {} {:.1} s · solves {} ok {} failed, {} its (max {}) {:.1} s · rows repaired {}",
            t0.elapsed().as_secs_f64(),
            w.passes,
            self.map_s,
            self.expand_s,
            self.rounds,
            w.sweeps,
            self.full_s,
            w.evals,
            self.eval_s,
            w.krylovs,
            self.solve_fails,
            self.its,
            self.its_max,
            self.solve_s,
            self.repairs
        );
        eprintln!(
            "PROF in expansion: outcomes {:.1} s · lazy moves: {} rounds, {} switched on, {} checked, {:.1} s",
            self.outcomes_s, self.lazy_rounds, self.lazy_on, self.lazy_checked, self.lazy_s
        );
        eprintln!(
            "PROF outcomes by kind (s / outcomes): {}",
            (0..16)
                .filter(|&k| self.kind_s[k] > 0.05)
                .map(|k| format!("{k}: {:.1} / {}", self.kind_s[k], self.kind_n[k]))
                .collect::<Vec<_>>()
                .join(" · ")
        );
        let (ne, nt, nb, ng, nr) = (
            w.expanded,
            w.normal_moves,
            w.bone_moves,
            w.bone_groups,
            w.reveal_entries,
        );
        eprintln!(
            "PROF states {} expanded {} · normal moves {} ({:.1}/state) entries {} ({:.1}/move) · bone moves {} ({:.1}/state) groups {} reveal entries {} ({:.1}/group)",
            w.states,
            ne,
            nt,
            nt as f64 / ne as f64,
            w.normal_entries,
            w.normal_entries as f64 / nt.max(1) as f64,
            nb,
            nb as f64 / ne as f64,
            ng,
            nr,
            nr as f64 / ng.max(1) as f64
        );
        for l in &self.round_log {
            eprintln!("PROF {l}");
        }
    }
}

/// What `print_stats` reads of a finished solve.
struct StatsInput<'a> {
    model: &'a Model<'a>,
    moves: &'a [Move],
    store: &'a TransitionStore,
    table: &'a StateTable,
    y: f64,
    roots: &'a [usize],
    start: usize,
    orders: Vec<Vec<u32>>,
}

/// `WL_SOLVE_STATS=1`: where the states and entries go (a measurement on stderr, not part of the solve).
fn print_stats(input: StatsInput) {
    let StatsInput {
        model,
        moves,
        store,
        table,
        y,
        roots,
        start,
        mut orders,
    } = input;
    let tr = &store.view(moves);
    let Transitions {
        o_n,
        t_a,
        t_z,
        t_mi,
        b_mi,
        b_a,
        b_z,
        g_a,
        g_z,
        r_n,
        ..
    } = *tr;
    let TransitionStore { p_f, p_t, b_f, b_t, .. } = store;
    let StateTable {
        states,
        exp,
        best_t,
        a_v,
        b_v,
        ..
    } = table;
    let (mut scratch_v, mut scratch_w) = (vec![], vec![]);
    let normal_q = |i: usize, t: usize| normal_value(tr, a_v, b_v, i, t);
    let mut bone_q = |t: usize| {
        bone_value(
            tr,
            a_v,
            b_v,
            y,
            t,
            &mut orders[b_a[t]..b_z[t]],
            &mut scratch_v,
            &mut scratch_w,
        )
    };
    let n = states.len();
    let term: Vec<u8> = (0..n)
        .map(|i| {
            if is_goal(model, &states[i]) {
                1
            } else if dead(model, &states[i]) {
                2
            } else {
                0
            }
        })
        .collect();
    let ne = exp.iter().filter(|&&e| e).count();
    let open_unexp = (0..n).filter(|&i| !exp[i] && term[i] == 0).count();
    let mut seen2 = vec![false; n];
    let mut st: Vec<usize> = roots.to_vec();
    st.push(start);
    let mut reach = 0usize;
    while let Some(i) = st.pop() {
        if seen2[i] {
            continue;
        }
        seen2[i] = true;
        reach += 1;
        if !exp[i] {
            continue;
        }
        let bt = best_t[i];
        if bt >= 0 {
            st.extend((t_a[bt as usize]..t_z[bt as usize]).map(|j| o_n[j] as usize));
        } else if bt != NO_T && bt != RESTART_T {
            let t = (-1 - bt) as usize;
            for g in b_a[t]..b_z[t] {
                st.extend((g_a[g]..g_z[g]).map(|j| r_n[j] as usize));
            }
        }
    }
    // Expanded open states whose choice is starting over, and their entries (a bound showing that
    // restart wins would leave them unexpanded).
    let (mut rs, mut rs_e) = (0usize, 0usize);
    for i in 0..n {
        if exp[i] && term[i] == 0 && best_t[i] == RESTART_T && p_t.len() > i {
            rs += 1;
            rs_e += (p_f[i]..p_t[i]).map(|t| t_z[t] - t_a[t]).sum::<usize>();
            rs_e += (b_f[i]..b_t[i])
                .map(|t| (b_a[t]..b_z[t]).map(|g| g_z[g] - g_a[g]).sum::<usize>())
                .sum::<usize>();
        }
    }
    let mut vals: Vec<i64> = (0..n)
        .filter(|&i| exp[i] && term[i] == 0)
        .map(|i| ((a_v[i] + b_v[i] * y).ln() * 1e9).round() as i64)
        .collect();
    vals.sort_unstable();
    vals.dedup();
    let mut nob: HashSet<u128> = HashSet::new();
    for s in states {
        let mut x = s.clone();
        for m in &mut x.mods {
            if m.k != K_OK && m.flags & FR == 0 {
                m.band = 0;
            }
        }
        nob.insert(key_num(model, &x));
    }
    eprintln!(
        "STATS states {n} (finished {}, dead {}) expanded {ne} · unexpanded open {open_unexp} · reached by the final policy {reach}",
        term.iter().filter(|&&t| t == 1).count(),
        term.iter().filter(|&&t| t == 2).count()
    );
    eprintln!(
        "STATS expanded open states choosing start over {rs} ({rs_e} of {} entries)",
        o_n.len() + r_n.len()
    );
    eprintln!(
        "STATS distinct values among expanded open states: {} · keys with unwanted mods' bands dropped: {}",
        vals.len(),
        nob.len()
    );
    // Per kind of move (orb tier, omen, bone): states it's offered in, entries it stores, states it's
    // chosen in (and in states the final plan reaches), and states it's within 1% / 10% of the best.
    let class = |mv: &Move| -> String {
        match mv.kind {
            Kind::Desecrate => format!(
                "Bone t{}{}{}{}",
                mv.arg,
                if mv.lord.is_some() { " +lord" } else { "" },
                if mv.echoes.is_some() { " +echoes" } else { "" },
                if mv.fracture { " +fracture" } else { "" }
            ),
            Kind::Essence => "Essence".into(),
            k => format!(
                "{:?} t{} {:?}{}",
                k,
                mv.tier,
                mv.omen,
                if mv.arg > 0 && k == Kind::Chaos { " pick" } else { "" }
            ),
        }
    };
    let mut by: HashMap<String, [f64; 6]> = HashMap::new();
    for i in 0..n {
        if !exp[i] || term[i] != 0 || p_t.len() <= i {
            continue;
        }
        let v = a_v[i] + b_v[i] * y;
        for t in p_f[i]..p_t[i] {
            let e = by.entry(class(&moves[t_mi[t] as usize])).or_default();
            e[0] += 1.0;
            e[1] += (t_z[t] - t_a[t]) as f64;
            if best_t[i] == t as i64 {
                e[2] += 1.0;
                if seen2[i] {
                    e[3] += 1.0;
                }
            }
            if let Some((qa, qb)) = normal_q(i, t) {
                let q = qa + qb * y;
                e[4] += (q <= v * 1.01) as u8 as f64;
                e[5] += (q <= v * 1.10) as u8 as f64;
            }
        }
        for t in b_f[i]..b_t[i] {
            let e = by.entry(class(&moves[b_mi[t] as usize])).or_default();
            e[0] += 1.0;
            e[1] += (b_a[t]..b_z[t]).map(|g| g_z[g] - g_a[g]).sum::<usize>() as f64;
            if best_t[i] == -1 - t as i64 {
                e[2] += 1.0;
                if seen2[i] {
                    e[3] += 1.0;
                }
            }
            let (qa, qb) = bone_q(t);
            let q = qa + qb * y;
            e[4] += (q <= v * 1.01) as u8 as f64;
            e[5] += (q <= v * 1.10) as u8 as f64;
        }
    }
    let mut rows: Vec<(String, [f64; 6])> = by.into_iter().collect();
    rows.sort_by(|a, b| b.1[1].total_cmp(&a.1[1]));
    eprintln!(
        "STATS moves: class · offered · entries · chosen (on the final plan's path) · within 1% / 10% of the best"
    );
    for (c, e) in rows.iter().take(40) {
        eprintln!(
            "STATS   {c:<44} {:>8} {:>10} {:>7} ({:>6}) {:>7} / {:>7}",
            e[0], e[1], e[2], e[3], e[4], e[5]
        );
    }
}

/// A request's pool: inline, else by id from the crafting data.
pub fn run(req: &Request, cancel: &dyn Fn() -> bool) -> Result<Solution> {
    run_with(req, cancel, &|_| {})
}
/// `run` reporting progress.
pub fn run_with(req: &Request, cancel: &dyn Fn() -> bool, progress: &dyn Fn(&Progress)) -> Result<Solution> {
    if let Some(p) = &req.pool {
        return solve_with(p, req, cancel, progress);
    }
    let id = req
        .pool_id
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("no pool in the request"))?;
    let d = crate::craft::data()?.ok_or_else(|| anyhow::anyhow!("Download the crafting data first (Craft tab)."))?;
    let p = d
        .pools
        .get(id)
        .ok_or_else(|| anyhow::anyhow!("no base \"{id}\" in the crafting data"))?;
    solve_with(p, req, cancel, progress)
}
