//! A state's value under a move: transition rows and their expected costs.

use super::*;

/// Per target, per move: the best chance one use could ever land it (0 = never).
pub(super) fn target_chances(model: &Model, moves: &[Move]) -> Vec<Vec<f64>> {
    let blockable: HashSet<&str> = model.t.iter().flat_map(|t| t.adds.iter().map(|x| x.as_str())).collect();
    let chance = |i: usize, reveal: bool, floor: i32| -> f64 {
        let si = model.t[i].side;
        let (mut w, mut rest) = (0.0, 0.0);
        let mut fam_w: HashMap<&str, f64> = HashMap::new();
        let iter: Box<dyn Iterator<Item = &Candidate>> = if reveal {
            Box::new(model.cands.iter().chain(model.dcands.iter()))
        } else {
            Box::new(model.cands.iter())
        };
        for c in iter {
            if c.side != si {
                continue;
            }
            if !c.des && !meets_min(model, c.m, floor) {
                continue;
            }
            let wt = if c.des { model.dw } else { c.m.weight };
            if c.k == K_OK && c.i as usize == i {
                w += wt;
                continue;
            }
            if c.k != K_F {
                continue;
            }
            if c.m.blocks.iter().any(|b| blockable.contains(b.as_str())) {
                continue;
            }
            rest += wt;
            *fam_w.entry(c.fam.as_str()).or_default() += wt;
        }
        let heaviest = fam_w.values().copied().fold(0.0, f64::max);
        let rest = (rest - (model.lim[si as usize] as f64 - 1.0) * heaviest).max(0.0);
        if w > 0.0 { w / (w + rest) } else { 0.0 }
    };
    (0..model.k)
        .map(|i| {
            let tside = model.t[i].side;
            let mut row = vec![];
            for mv in moves {
                let l = min_level(mv.kind, mv.tier);
                if let Some(os) = side_of(mv.omen) {
                    if os != tside && mv.kind != Kind::Chaos && mv.kind != Kind::Annul {
                        row.push(0.0);
                        continue;
                    }
                }
                let p = match mv.kind {
                    Kind::Transmute | Kind::Augment if model.mlim[tside as usize] == 0 => 0.0,
                    Kind::Transmute | Kind::Augment | Kind::Regal | Kind::Chaos => chance(i, false, l),
                    Kind::Exalt => {
                        let p = chance(i, false, l);
                        if mv.omen == Omen::Greater {
                            1.0 - (1.0 - p).powi(2)
                        } else {
                            p
                        }
                    }
                    Kind::Alchemy => 1.0 - (1.0 - chance(i, false, 0)).powi(4),
                    Kind::Essence => {
                        if model.essences[mv.arg].i as usize == i && model.essences[mv.arg].i >= 0 {
                            1.0
                        } else {
                            0.0
                        }
                    }
                    Kind::Desecrate => {
                        let q = chance(i, true, bone_floor(mv));
                        let mut lp = 0.0;
                        if let Some(lord) = &mv.lord {
                            let mine: Vec<&Candidate> = model
                                .dcands
                                .iter()
                                .filter(|c| {
                                    c.side == tside
                                        && c.lord.as_deref() == Some(lord.as_str())
                                        && (c.k == K_F || c.i as usize == i)
                                })
                                .collect();
                            let hits = mine.iter().filter(|c| c.k == K_OK && c.i as usize == i).count();
                            if hits > 0 {
                                lp = hits as f64 / mine.len() as f64;
                            }
                        }
                        let mut p = 1.0 - (1.0 - q).powi(2) * (1.0 - if mv.lord.is_some() { lp } else { q });
                        if mv.echoes.is_some() {
                            p = 1.0 - (1.0 - p).powi(2);
                        }
                        p
                    }
                    _ => 0.0,
                };
                row.push(p);
            }
            row
        })
        .collect()
}

/// A plain move's outcomes from one state: (move, [(state, chance)] by state).
pub(super) type NormalOutcomes = (usize, Vec<(usize, f64)>);
/// One reveal stage of a bone move: (chance, [(state, chance, chance with the lord omen)] by state,
/// lord omen).
pub(super) type RevealStage = (f64, Vec<(usize, f64, f64)>, bool);
/// A bone move's outcomes from one state: (move, its reveal stages).
pub(super) type BoneOutcomes = (usize, Vec<RevealStage>);

/// The transitions worked out so far, in flat arrays appended as states are expanded (`view` gives the
/// read-only `Transitions` a sweep takes). State i's plain moves are `p_f[i]..p_t[i]` and its bone moves
/// `b_f[i]..b_t[i]`: the block from its last expansion (a state worked out again with lazy moves
/// switched on gets a new block; the old one is left unused).
#[derive(Default)]
pub(super) struct TransitionStore {
    pub(super) p_f: Vec<usize>,
    pub(super) p_t: Vec<usize>,
    pub(super) b_f: Vec<usize>,
    pub(super) b_t: Vec<usize>,
    pub(super) t_mi: Vec<u16>,
    pub(super) t_a: Vec<usize>,
    pub(super) t_z: Vec<usize>,
    pub(super) o_n: Vec<u32>,
    pub(super) o_p: Vec<f64>,
    pub(super) b_mi: Vec<u16>,
    pub(super) b_a: Vec<usize>,
    pub(super) b_z: Vec<usize>,
    pub(super) g_p: Vec<f64>,
    pub(super) g_l: Vec<bool>,
    pub(super) g_a: Vec<usize>,
    pub(super) g_z: Vec<usize>,
    pub(super) r_n: Vec<u32>,
    pub(super) r_q: Vec<f64>,
    pub(super) r_l: Vec<f64>,
}

impl TransitionStore {
    #[inline]
    pub(super) fn view<'a>(&'a self, moves: &'a [Move]) -> Transitions<'a> {
        Transitions {
            moves,
            o_n: &self.o_n,
            o_p: &self.o_p,
            t_a: &self.t_a,
            t_z: &self.t_z,
            t_mi: &self.t_mi,
            b_mi: &self.b_mi,
            b_a: &self.b_a,
            b_z: &self.b_z,
            g_p: &self.g_p,
            g_l: &self.g_l,
            g_a: &self.g_a,
            g_z: &self.g_z,
            r_n: &self.r_n,
            r_q: &self.r_q,
            r_l: &self.r_l,
        }
    }

    /// Outcome entries stored.
    pub(super) fn entries(&self) -> usize {
        self.o_n.len() + self.r_n.len()
    }

    /// The entries' memory in bytes: a normal move's entry (o_n + o_p) is 12, a bone reveal's (r_n + r_q
    /// + r_l) 20.
    pub(super) fn entry_bytes(&self) -> usize {
        self.o_n.len() * 12 + self.r_n.len() * 20
    }

    /// Opens state i's block (`append` fills it, `end` closes it).
    pub(super) fn begin(&mut self, i: usize) {
        while self.p_f.len() <= i {
            self.p_f.push(0);
            self.p_t.push(0);
            self.b_f.push(0);
            self.b_t.push(0);
        }
        self.p_f[i] = self.t_mi.len();
        self.b_f[i] = self.b_mi.len();
    }

    pub(super) fn end(&mut self, i: usize) {
        self.p_t[i] = self.t_mi.len();
        self.b_t[i] = self.b_mi.len();
    }

    /// Stores a state's moves, each bone group with an empty keep order in `orders`. A move with the
    /// same outcomes as another no dearer and with no more clicks is never chosen (an omen on the only
    /// side with room, a Whittling with one mod to take, …): not stored. The values are unchanged.
    pub(super) fn append(
        &mut self,
        moves: &[Move],
        norm_c: &[NormalOutcomes],
        bone_c: &[BoneOutcomes],
        orders: &mut Vec<Vec<u32>>,
    ) {
        let beats = |b: usize, a: usize| -> bool {
            let (ma, mb) = (&moves[a], &moves[b]);
            mb.clicks <= ma.clicks && (mb.cost < ma.cost || (mb.cost == ma.cost && (mb.clicks < ma.clicks || b < a)))
        };
        let same = |x: f64, y: f64| (x - y).abs() <= 1e-12 * x.abs().max(y.abs()).max(1e-300);
        for (mi, ent) in norm_c {
            let dup = norm_c.iter().any(|(mj, e2)| {
                mj != mi
                    && beats(*mj, *mi)
                    && e2.len() == ent.len()
                    && e2.iter().zip(ent).all(|(x, y)| x.0 == y.0 && same(x.1, y.1))
            });
            if dup {
                continue;
            }
            self.t_mi.push(*mi as u16);
            self.t_a.push(self.o_n.len());
            for &(j, q) in ent {
                self.o_n.push(j as u32);
                self.o_p.push(q);
            }
            self.t_z.push(self.o_n.len());
        }
        for (mi, st) in bone_c {
            let dup = bone_c.iter().any(|(mj, s2)| {
                mj != mi
                    && moves[*mj].echoes == moves[*mi].echoes
                    && beats(*mj, *mi)
                    && s2.len() == st.len()
                    && s2.iter().zip(st).all(|(x, y)| {
                        same(x.0, y.0)
                            && x.2 == y.2
                            && x.1.len() == y.1.len()
                            && x.1
                                .iter()
                                .zip(&y.1)
                                .all(|(u, v)| u.0 == v.0 && same(u.1, v.1) && same(u.2, v.2))
                    })
            });
            if dup {
                continue;
            }
            self.b_mi.push(*mi as u16);
            self.b_a.push(self.g_p.len());
            for (p, ent, lord) in st {
                self.g_p.push(*p);
                self.g_l.push(*lord);
                self.g_a.push(self.r_n.len());
                for &(j, q, l) in ent {
                    self.r_n.push(j as u32);
                    self.r_q.push(q);
                    self.r_l.push(l);
                }
                self.g_z.push(self.r_n.len());
                orders.push(vec![]);
            }
            self.b_z.push(self.g_p.len());
        }
    }

    /// Pushes onto `stack` the states transition `bt` (a state's `best_t`) can lead to, in stored order.
    pub(super) fn push_next(&self, bt: i64, stack: &mut Vec<usize>) {
        if bt >= 0 {
            let t = bt as usize;
            stack.extend(self.o_n[self.t_a[t]..self.t_z[t]].iter().map(|&j| j as usize));
        } else if bt != NO_T && bt != RESTART_T {
            let t = (-1 - bt) as usize;
            for g in self.b_a[t]..self.b_z[t] {
                stack.extend(self.r_n[self.g_a[g]..self.g_z[g]].iter().map(|&j| j as usize));
            }
        }
    }
}

/// The transitions a sweep reads (`TransitionStore::view`). Plain move t: move `t_mi[t]`, outcomes
/// (state `o_n`, chance `o_p`) at `t_a[t]..t_z[t]`. Bone move t: move `b_mi[t]`, reveal groups
/// `b_a[t]..b_z[t]`; group g: chance `g_p[g]`, lord omen `g_l[g]`, outcomes (state `r_n`, chance `r_q`,
/// chance with the lord omen `r_l`) at `g_a[g]..g_z[g]`.
pub(super) struct Transitions<'a> {
    pub(super) moves: &'a [Move],
    pub(super) o_n: &'a [u32],
    pub(super) o_p: &'a [f64],
    pub(super) t_a: &'a [usize],
    pub(super) t_z: &'a [usize],
    pub(super) t_mi: &'a [u16],
    pub(super) b_mi: &'a [u16],
    pub(super) b_a: &'a [usize],
    pub(super) b_z: &'a [usize],
    pub(super) g_p: &'a [f64],
    pub(super) g_l: &'a [bool],
    pub(super) g_a: &'a [usize],
    pub(super) g_z: &'a [usize],
    pub(super) r_n: &'a [u32],
    pub(super) r_q: &'a [f64],
    pub(super) r_l: &'a [f64],
}
/// A plain move's expected cost to finish (A + B·y) from state i, its self-loop solved exactly;
/// None when it only loops.
pub(super) fn normal_value(tr: &Transitions, a_v: &[f64], b_v: &[f64], i: usize, t: usize) -> Option<(f64, f64)> {
    let (mut self_p, mut qa, mut qb) = (0.0, tr.moves[tr.t_mi[t] as usize].cost, 0.0);
    for j in tr.t_a[t]..tr.t_z[t] {
        let nx = tr.o_n[j] as usize;
        if nx == i {
            self_p += tr.o_p[j];
        } else {
            qa += tr.o_p[j] * a_v[nx];
            qb += tr.o_p[j] * b_v[nx];
        }
    }
    if self_p >= 1.0 - 1e-12 {
        None
    } else {
        Some((qa / (1.0 - self_p), qb / (1.0 - self_p)))
    }
}
/// A bone move's expected cost to finish: each stage's reveal keeps the best of three for what's left
/// (Echoes thrown back when it pays). `orders` = the move's groups' sort orders (kept between sweeps
/// when the caller keeps them; any order works).
pub(super) fn bone_value(
    tr: &Transitions,
    a_v: &[f64],
    b_v: &[f64],
    y: f64,
    t: usize,
    orders: &mut [Vec<u32>],
    outcome_values: &mut Vec<f64>,
    sw: &mut Vec<f64>,
) -> (f64, f64) {
    let mv = &tr.moves[tr.b_mi[t] as usize];
    let (mut qa, mut qb) = (mv.cost, 0.0);
    for (k, g) in (tr.b_a[t]..tr.b_z[t]).enumerate() {
        let (lo, z) = (tr.g_a[g], tr.g_z[g]);
        outcome_values.clear();
        for j in lo..z {
            let nx = tr.r_n[j] as usize;
            outcome_values.push(a_v[nx] + b_v[nx] * y);
        }
        keep(
            outcome_values,
            &tr.r_q[lo..z],
            if tr.g_l[g] { Some(&tr.r_l[lo..z]) } else { None },
            &mut orders[k],
            sw,
        );
        let (mut ga, mut gb) = (0.0, 0.0);
        for j in lo..z {
            ga += sw[j - lo] * a_v[tr.r_n[j] as usize];
            gb += sw[j - lo] * b_v[tr.r_n[j] as usize];
        }
        if let Some(echo) = mv.echoes {
            let thr_v = echo + ga + gb * y;
            let (mut ea, mut eb, mut pr) = (0.0, 0.0, 0.0);
            for j in lo..z {
                let w = sw[j - lo];
                if outcome_values[j - lo] <= thr_v {
                    ea += w * a_v[tr.r_n[j] as usize];
                    eb += w * b_v[tr.r_n[j] as usize];
                } else {
                    pr += w;
                }
            }
            ga = ea + pr * (echo + ga);
            gb = eb + pr * gb;
        }
        qa += tr.g_p[g] * ga;
        qb += tr.g_p[g] * gb;
    }
    (qa, qb)
}
/// One row of the chosen-move system x_i = c_i + Σ p_ij x_j over the expanded states: `cols` (rows
/// of `row_of`) and probabilities, with what goes to the right-hand side (`ca`, `cb`: cost and the
/// values of states not worked out). Normalised so the diagonal is 1 (self-loops folded in).
#[allow(clippy::too_many_arguments)]
pub(super) fn policy_row(
    tr: &Transitions,
    a_v: &[f64],
    b_v: &[f64],
    y: f64,
    i: usize,
    bt: i64,
    goal: bool,
    base_price: f64,
    row_of: &[u32],
    orders: &mut Vec<Vec<u32>>,
    outcome_values: &mut Vec<f64>,
    sw: &mut Vec<f64>,
    cols: &mut Vec<u32>,
    ps: &mut Vec<f64>,
) -> (f64, f64) {
    cols.clear();
    ps.clear();
    if goal {
        return (0.0, 0.0);
    }
    if bt == NO_T {
        return (a_v[i], b_v[i]);
    }
    if bt == RESTART_T {
        return (base_price, 1.0);
    }
    // Entries (state, probability) and the constant cost.
    let mut ent: Vec<(usize, f64)> = vec![];
    let mut ca;
    if bt >= 0 {
        let t = bt as usize;
        ca = tr.moves[tr.t_mi[t] as usize].cost;
        for j in tr.t_a[t]..tr.t_z[t] {
            ent.push((tr.o_n[j] as usize, tr.o_p[j]));
        }
    } else {
        let t = (-1 - bt) as usize;
        let mv = &tr.moves[tr.b_mi[t] as usize];
        ca = mv.cost;
        let n = tr.b_z[t] - tr.b_a[t];
        if orders.len() < n {
            orders.resize(n, vec![]);
        }
        // The reveal's keep weights frozen at the current values (and which options Echoes throws back).
        for (k, g) in (tr.b_a[t]..tr.b_z[t]).enumerate() {
            let (lo, z) = (tr.g_a[g], tr.g_z[g]);
            outcome_values.clear();
            for j in lo..z {
                let nx = tr.r_n[j] as usize;
                outcome_values.push(a_v[nx] + b_v[nx] * y);
            }
            keep(
                outcome_values,
                &tr.r_q[lo..z],
                if tr.g_l[g] { Some(&tr.r_l[lo..z]) } else { None },
                &mut orders[k],
                sw,
            );
            let gp = tr.g_p[g];
            match mv.echoes {
                None => {
                    for j in lo..z {
                        ent.push((tr.r_n[j] as usize, gp * sw[j - lo]));
                    }
                }
                Some(echo) => {
                    let e: f64 = (lo..z).map(|j| sw[j - lo] * outcome_values[j - lo]).sum();
                    let thr_v = echo + e;
                    let pr: f64 = (lo..z)
                        .filter(|&j| outcome_values[j - lo] > thr_v)
                        .map(|j| sw[j - lo])
                        .sum();
                    for j in lo..z {
                        let w = sw[j - lo];
                        let kept = if outcome_values[j - lo] <= thr_v { w } else { 0.0 };
                        ent.push((tr.r_n[j] as usize, gp * (kept + pr * w)));
                    }
                    ca += gp * pr * echo;
                }
            }
        }
    }
    let (mut diag, mut cb) = (1.0, 0.0);
    for (nx, q) in ent {
        if q <= 0.0 {
            continue;
        }
        if nx == i {
            diag -= q;
        } else if row_of[nx] != u32::MAX {
            cols.push(row_of[nx]);
            ps.push(q);
        } else {
            ca += q * a_v[nx];
            cb += q * b_v[nx];
        }
    }
    if diag <= 1e-12 {
        cols.clear();
        ps.clear();
        return (a_v[i], b_v[i]);
    }
    for q in ps.iter_mut() {
        *q /= diag;
    }
    (ca / diag, cb / diag)
}
