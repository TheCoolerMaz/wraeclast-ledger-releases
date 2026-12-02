//! The linear algebra under the solve: strongly connected components and the iterative solvers
//! (Gauss-Seidel per component, BiCGSTAB for the large ones).

/// Strongly connected components of the rows' graph (iterative Tarjan); comp id per row, in reverse
/// topological order (a component's successors get lower ids).
pub(super) fn sccs(ptr: &[usize], cols: &[u32]) -> (Vec<u32>, usize) {
    let n = ptr.len() - 1;
    let un = u32::MAX;
    let (mut idx, mut low, mut comp) = (vec![un; n], vec![0u32; n], vec![un; n]);
    let (mut on, mut st, mut call): (Vec<bool>, Vec<u32>, Vec<(u32, usize)>) = (vec![false; n], vec![], vec![]);
    let (mut next, mut nc) = (0u32, 0usize);
    for root in 0..n {
        if idx[root] != un {
            continue;
        }
        call.push((root as u32, ptr[root]));
        idx[root] = next;
        low[root] = next;
        next += 1;
        st.push(root as u32);
        on[root] = true;
        while let Some(top) = call.last_mut() {
            let v = top.0 as usize;
            if top.1 < ptr[v + 1] {
                let w = cols[top.1] as usize;
                top.1 += 1;
                if idx[w] == un {
                    idx[w] = next;
                    low[w] = next;
                    next += 1;
                    st.push(w as u32);
                    on[w] = true;
                    call.push((w as u32, ptr[w]));
                } else if on[w] {
                    low[v] = low[v].min(idx[w]);
                }
            } else {
                call.pop();
                if let Some(&(u, _)) = call.last() {
                    low[u as usize] = low[u as usize].min(low[v]);
                }
                if low[v] == idx[v] {
                    loop {
                        let w = st.pop().unwrap() as usize;
                        on[w] = false;
                        comp[w] = nc as u32;
                        if w == v {
                            break;
                        }
                    }
                    nc += 1;
                }
            }
        }
    }
    (comp, nc)
}
/// Prints the components' sizes and their exit chances (diagnostics).
pub(super) fn scc_report(ptr: &[usize], cols: &[u32], ps: &[f64]) {
    let (comp, nc) = sccs(ptr, cols);
    let mut size = vec![0usize; nc];
    let mut leak = vec![0f64; nc];
    for r in 0..comp.len() {
        let c = comp[r] as usize;
        size[c] += 1;
        let inside: f64 = (ptr[r]..ptr[r + 1])
            .filter(|&k| comp[cols[k] as usize] as usize == c)
            .map(|k| ps[k])
            .sum();
        leak[c] += 1.0 - inside;
    }
    let mut big: Vec<usize> = (0..nc).filter(|&c| size[c] > 1).collect();
    big.sort_by_key(|&c| std::cmp::Reverse(size[c]));
    let tot: usize = big.iter().map(|&c| size[c]).sum();
    let closed = big.iter().filter(|&&c| leak[c] < 1e-9).count();
    eprintln!(
        "    scc: {} components, {} with >1 row holding {} rows, {} closed; largest: {}",
        nc,
        big.len(),
        tot,
        closed,
        big.iter()
            .take(8)
            .map(|&c| format!("{} rows (mean exit {:.2e})", size[c], leak[c] / size[c] as f64))
            .collect::<Vec<_>>()
            .join(", ")
    );
}
/// Solves x = c + P x (rows `ptr`/`cols`/`ps`, unit diagonal) component by component: the strongly
/// connected components of the rows' graph (`comp`, `nc` from `sccs`: successors first), each once
/// its successors are final, so the system's slow modes (sets of states left only rarely, e.g.
/// rerolls among fillers) are solved one at a time. One row: direct; up to `dense_max` rows: dense
/// elimination with partial pivoting; larger: BiCGSTAB on the component (relative residual `tol`).
/// Some(BiCGSTAB iterations) when every component is solved.
pub(super) fn scc_solve(
    ptr: &[usize],
    cols: &[u32],
    ps: &[f64],
    comp: &[u32],
    nc: usize,
    c: &[f64],
    x: &mut [f64],
    tol: f64,
    max_it: usize,
    dense_max: usize,
) -> Option<usize> {
    scc_solve_with(ptr, cols, ps, comp, nc, c, x, tol, max_it, dense_max, true)
}
/// `scc_solve`; `need_exit` refuses a component its rows' chances never leave. Off for a transposed
/// system (the playbook's visits: x_j = c_j + Σ p_ij x_i), whose rows aren't chances.
#[allow(clippy::too_many_arguments)]
pub(super) fn scc_solve_with(
    ptr: &[usize],
    cols: &[u32],
    ps: &[f64],
    comp: &[u32],
    nc: usize,
    c: &[f64],
    x: &mut [f64],
    tol: f64,
    max_it: usize,
    dense_max: usize,
    need_exit: bool,
) -> Option<usize> {
    let n = c.len();
    let mut start = vec![0usize; nc + 1];
    for &k in comp {
        start[k as usize + 1] += 1;
    }
    for k in 0..nc {
        start[k + 1] += start[k];
    }
    let mut fill = start.clone();
    let mut rows = vec![0u32; n];
    for r in 0..n {
        let k = comp[r] as usize;
        rows[fill[k]] = r as u32;
        fill[k] += 1;
    }
    let mut local = vec![u32::MAX; n];
    let mut its = 0usize;
    let (mut lp, mut lc, mut lv, mut rhs, mut lx): (Vec<usize>, Vec<u32>, Vec<f64>, Vec<f64>, Vec<f64>) =
        (vec![], vec![], vec![], vec![], vec![]);
    let mut dense: Vec<f64> = vec![];
    for k in 0..nc {
        let rs = &rows[start[k]..start[k + 1]];
        let m = rs.len();
        if m == 1 {
            let r = rs[0] as usize;
            let mut v = c[r];
            for j in ptr[r]..ptr[r + 1] {
                v += ps[j] * x[cols[j] as usize];
            }
            x[r] = v;
            continue;
        }
        for (q, &r) in rs.iter().enumerate() {
            local[r as usize] = q as u32;
        }
        // The component's rows: in-component entries local, the rest (final) into the right-hand side.
        lp.clear();
        lp.push(0);
        lc.clear();
        lv.clear();
        rhs.clear();
        for &r in rs {
            let r = r as usize;
            let mut v = c[r];
            for j in ptr[r]..ptr[r + 1] {
                let w = cols[j] as usize;
                if comp[w] as usize == k {
                    lc.push(local[w]);
                    lv.push(ps[j]);
                } else {
                    v += ps[j] * x[w];
                }
            }
            rhs.push(v);
            lp.push(lc.len());
        }
        // A component nothing leaves (an improper choice) has no finite solution.
        if need_exit
            && (0..m)
                .map(|q| 1.0 - lv[lp[q]..lp[q + 1]].iter().sum::<f64>())
                .sum::<f64>()
                <= 1e-9
        {
            return None;
        }
        lx.clear();
        if m <= dense_max {
            // (I − P) x = rhs, dense, partial pivoting.
            dense.clear();
            dense.resize(m * m, 0.0);
            for q in 0..m {
                dense[q * m + q] = 1.0;
                for j in lp[q]..lp[q + 1] {
                    dense[q * m + lc[j] as usize] -= lv[j];
                }
            }
            lx.extend_from_slice(&rhs);
            for col in 0..m {
                let mut piv = col;
                for q in col + 1..m {
                    if dense[q * m + col].abs() > dense[piv * m + col].abs() {
                        piv = q;
                    }
                }
                if dense[piv * m + col].abs() < 1e-300 {
                    return None;
                }
                if piv != col {
                    for t in 0..m {
                        dense.swap(col * m + t, piv * m + t);
                    }
                    lx.swap(col, piv);
                }
                let d = dense[col * m + col];
                for q in col + 1..m {
                    let f = dense[q * m + col] / d;
                    if f != 0.0 {
                        for t in col..m {
                            dense[q * m + t] -= f * dense[col * m + t];
                        }
                        lx[q] -= f * lx[col];
                    }
                }
            }
            for col in (0..m).rev() {
                let mut v = lx[col];
                for t in col + 1..m {
                    v -= dense[col * m + t] * lx[t];
                }
                lx[col] = v / dense[col * m + col];
            }
        } else {
            lx.extend(rs.iter().map(|&r| x[r as usize]));
            its += bicgstab(&lp, &lc, &lv, &rhs, &mut lx, tol, max_it)?;
        }
        // Costs and restart shares are never negative: a negative value means a near-singular
        // component the solve can't be trusted on.
        let big = lx.iter().chain(rhs.iter()).fold(1.0f64, |a, v| a.max(v.abs()));
        if !lx.iter().all(|v| v.is_finite() && *v >= -1e-9 * big) {
            return None;
        }
        for (q, &r) in rs.iter().enumerate() {
            x[r as usize] = lx[q];
        }
    }
    Some(its)
}
/// Solves x = c + P x (rows `ptr`/`cols`/`ps`, unit diagonal) by BiCGSTAB from `x`; Some(iterations)
/// when the relative residual gets under `tol`.
pub(super) fn bicgstab(
    ptr: &[usize],
    cols: &[u32],
    ps: &[f64],
    c: &[f64],
    x: &mut [f64],
    tol: f64,
    max_it: usize,
) -> Option<usize> {
    let n = c.len();
    let mv = |v: &[f64], out: &mut [f64]| {
        for r in 0..n {
            let mut s = v[r];
            for k in ptr[r]..ptr[r + 1] {
                s -= ps[k] * v[cols[k] as usize];
            }
            out[r] = s;
        }
    };
    let dot = |a: &[f64], b: &[f64]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f64>();
    let bn = dot(c, c).sqrt();
    if bn == 0.0 {
        // x = 0 solves it (the only solution when the system is regular).
        x.iter_mut().for_each(|v| *v = 0.0);
        return Some(0);
    }
    let mut r = vec![0.0; n];
    mv(x, &mut r);
    for k in 0..n {
        r[k] = c[k] - r[k];
    }
    if dot(&r, &r).sqrt() / bn < tol {
        return Some(0);
    }
    let rh = r.clone();
    let (mut rho, mut alpha, mut omega) = (1.0f64, 1.0f64, 1.0f64);
    let (mut v, mut p, mut s, mut t) = (vec![0.0; n], vec![0.0; n], vec![0.0; n], vec![0.0; n]);
    for it in 1..=max_it {
        let rho_n = dot(&rh, &r);
        if rho_n.abs() < 1e-300 {
            return None;
        }
        let beta = (rho_n / rho) * (alpha / omega);
        for k in 0..n {
            p[k] = r[k] + beta * (p[k] - omega * v[k]);
        }
        mv(&p, &mut v);
        let d = dot(&rh, &v);
        if d.abs() < 1e-300 {
            return None;
        }
        alpha = rho_n / d;
        for k in 0..n {
            s[k] = r[k] - alpha * v[k];
        }
        if dot(&s, &s).sqrt() / bn < tol {
            for k in 0..n {
                x[k] += alpha * p[k];
            }
            return Some(it);
        }
        mv(&s, &mut t);
        let tt = dot(&t, &t);
        if tt < 1e-300 {
            return None;
        }
        omega = dot(&t, &s) / tt;
        for k in 0..n {
            x[k] += alpha * p[k] + omega * s[k];
            r[k] = s[k] - omega * t[k];
        }
        if !x.iter().all(|v| v.is_finite()) {
            return None;
        }
        if dot(&r, &r).sqrt() / bn < tol {
            return Some(it);
        }
        if omega.abs() < 1e-300 {
            return None;
        }
        rho = rho_n;
    }
    None
}

/// Keep weights over a reveal (best of three, a lord's option one of them): fills `w`, returns E.
pub(super) fn keep(vals: &[f64], q: &[f64], lq: Option<&[f64]>, order: &mut Vec<u32>, w: &mut Vec<f64>) -> f64 {
    let n = vals.len();
    if order.len() != n {
        *order = (0..n as u32).collect();
    }
    for a in 1..n {
        let x = order[a];
        let vx = vals[x as usize];
        let mut b = a;
        while b > 0 && vals[order[b - 1] as usize] > vx {
            order[b] = order[b - 1];
            b -= 1;
        }
        order[b] = x;
    }
    w.clear();
    w.resize(n, 0.0);
    let (mut f, mut lc, mut prev, mut e) = (0.0, 0.0, 1.0, 0.0);
    for &j in order.iter() {
        let j = j as usize;
        f += q[j];
        if let Some(l) = lq {
            lc += l[j];
        }
        let g = match lq {
            Some(_) => (1.0f64 - f).max(0.0).powi(2) * (1.0f64 - lc).max(0.0),
            None => (1.0f64 - f).max(0.0).powi(3),
        };
        w[j] = (prev - g).max(0.0);
        e += vals[j] * w[j];
        prev = g;
    }
    e
}
