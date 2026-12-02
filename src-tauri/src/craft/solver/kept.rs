//! Solves kept in memory (and saved to disk) so the page can ask about them afterwards.

use super::*;

/// A finished solve: the pool and request (to rebuild the model) and each state's value and best
/// move by key (NaN / -3 = not worked out; best -1 = start over).
/// A kept solve's state keys → their position in `v` / `best`: sorted keys and positions, 20 bytes a
/// state (a SipHash map of u128 → u32 takes ~36 with its padding and spare room, up to ~100 MB per
/// 3M-state solve × `KEEP`). Looked up by binary search.
pub struct KeyIndex {
    pub(super) keys: Vec<u128>,
    pub(super) pos: Vec<u32>,
}
impl KeyIndex {
    /// From (key, position) pairs; a key listed twice keeps its first position.
    pub(super) fn from_pairs(mut v: Vec<(u128, u32)>) -> Self {
        v.sort_by_key(|e| e.0);
        v.dedup_by_key(|e| e.0);
        let pos = v.iter().map(|e| e.1).collect();
        let keys = v.into_iter().map(|e| e.0).collect();
        KeyIndex { keys, pos }
    }
    pub(super) fn get(&self, k: &u128) -> Option<&u32> {
        self.keys.binary_search(k).ok().map(|i| &self.pos[i])
    }
    pub(super) fn keys(&self) -> impl Iterator<Item = &u128> {
        self.keys.iter()
    }
}
impl std::ops::Index<&u128> for KeyIndex {
    type Output = u32;
    fn index(&self, k: &u128) -> &u32 {
        self.get(k).expect("state in the index")
    }
}
impl<'a> IntoIterator for &'a KeyIndex {
    type Item = (&'a u128, &'a u32);
    type IntoIter = std::iter::Zip<std::slice::Iter<'a, u128>, std::slice::Iter<'a, u32>>;
    fn into_iter(self) -> Self::IntoIter {
        self.keys.iter().zip(self.pos.iter())
    }
}
pub struct Solved {
    pub(super) pool: Pool,
    pub(super) req: Request,
    pub(super) index: KeyIndex,
    pub(super) v: Vec<f64>,
    pub(super) best: Vec<i16>,
}
impl Solved {
    pub(super) fn val(&self, k: u128) -> Option<f64> {
        self.index
            .get(&k)
            .map(|&j| self.v[j as usize])
            .filter(|v| v.is_finite())
    }
    pub(super) fn best_of(&self, k: u128) -> Option<i16> {
        self.index.get(&k).map(|&j| self.best[j as usize])
    }
}
pub(super) static STORE: std::sync::Mutex<Vec<(u64, std::sync::Arc<Solved>)>> = std::sync::Mutex::new(Vec::new());
pub(super) static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
/// The last solves kept (the Solver tab and the Craft tab's panel each hold one, saved ones opened
/// take one each; the tests run in parallel). Values and best moves only: ~30 MB at 632k states.
// Tests run in parallel and share the store: more slots there, so none is evicted mid-test.
pub(super) const KEEP: usize = if cfg!(test) { 64 } else { 8 };
pub(super) fn store(s: Solved) -> u64 {
    let id = NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let mut st = STORE.lock().unwrap();
    st.push((id, std::sync::Arc::new(s)));
    while st.len() > KEEP {
        st.remove(0);
    }
    id
}
/// A kept solve written to a file: "WLSOLVE2", the pool and request as JSON (length first), then
/// per state its key, value and best move (26 bytes each). Temp file + rename. "WLSOLVE1" = the same
/// layout without Whittling's level bands, read only for solves without Whittling.
pub fn write_kept(id: u64, path: &std::path::Path) -> Result<()> {
    use std::io::Write;
    let solved = kept(id)?;
    let head = serde_json::to_vec(&serde_json::json!({"pool": &solved.pool, "req": &solved.req}))?;
    let mut keys = vec![0u128; solved.v.len()];
    for (&k, &j) in &solved.index {
        keys[j as usize] = k;
    }
    let tmp = path.with_extension("tmp");
    {
        let mut w = std::io::BufWriter::new(std::fs::File::create(&tmp)?);
        w.write_all(b"WLSOLVE2")?;
        w.write_all(&(head.len() as u32).to_le_bytes())?;
        w.write_all(&head)?;
        w.write_all(&(keys.len() as u32).to_le_bytes())?;
        for (j, k) in keys.iter().enumerate() {
            w.write_all(&k.to_le_bytes())?;
            w.write_all(&solved.v[j].to_le_bytes())?;
            w.write_all(&solved.best[j].to_le_bytes())?;
        }
        w.flush()?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}
/// A solve written by `write_kept`, kept again under a new id.
pub fn read_kept(path: &std::path::Path) -> Result<u64> {
    let b = std::fs::read(path)?;
    let bad = || anyhow::anyhow!("{} isn't a saved solve", path.display());
    if b.len() < 16 || (&b[..8] != b"WLSOLVE1" && &b[..8] != b"WLSOLVE2") {
        return Err(bad());
    }
    let u32_at =
        |o: usize| -> Result<usize> { Ok(u32::from_le_bytes(b.get(o..o + 4).ok_or_else(bad)?.try_into()?) as usize) };
    let hl = u32_at(8)?;
    #[derive(Deserialize)]
    struct Head {
        pool: Pool,
        req: Request,
    }
    let head: Head = serde_json::from_slice(b.get(12..12 + hl).ok_or_else(bad)?)?;
    let r = &head.req;
    if &b[..8] == b"WLSOLVE1"
        && r.allow.whittling
        && !r.whittle_floor
        && r.prices.contains_key("Omen of Whittling")
        && r.prices.contains_key("Chaos Orb")
    {
        bail!("This solve was saved before Whittling's model changed: re-solve it (\"Re-solve at today's prices\").");
    }
    let n = u32_at(12 + hl)?;
    let mut o = 16 + hl;
    if b.len() != o + 26 * n {
        return Err(bad());
    }
    let (mut keys, mut v, mut best) = (Vec::with_capacity(n), Vec::with_capacity(n), Vec::with_capacity(n));
    for _ in 0..n {
        keys.push(u128::from_le_bytes(b[o..o + 16].try_into()?));
        v.push(f64::from_le_bytes(b[o + 16..o + 24].try_into()?));
        best.push(i16::from_le_bytes(b[o + 24..o + 26].try_into()?));
        o += 26;
    }
    // A base that holds fewer mods while magic ("-N … allowed"): files from older versions gave magic
    // items 1 + 1 there, so their plan rolls mods the game doesn't (refused below).
    let model = build(&head.pool, &head.req)?;
    // Keyed again as this version keys states (older files kept finished and dead items apart; a
    // merged state's values were equal already), so older files answer the same.
    let index = KeyIndex::from_pairs(
        keys.iter()
            .enumerate()
            .map(|(j, &k)| (key_num(&model, &unkey(&model, k)), j as u32))
            .collect(),
    );
    if model.mlim != [1, 1]
        && index.keys().any(|&k| {
            let s = unkey(&model, k);
            s.r == 1 && (count(&s, 0) > model.mlim[0] || count(&s, 1) > model.mlim[1])
        })
    {
        bail!(
            "This solve was saved before magic items on this base stopped holding mods the base doesn't allow: re-solve it (\"Re-solve at today's prices\")."
        );
    }
    Ok(store(Solved {
        pool: head.pool,
        req: head.req,
        index,
        v,
        best,
    }))
}
pub(super) fn kept(id: u64) -> Result<std::sync::Arc<Solved>> {
    STORE
        .lock()
        .unwrap()
        .iter()
        .find(|(i, _)| *i == id)
        .map(|(_, s)| s.clone())
        .ok_or_else(|| anyhow::anyhow!("That solve is no longer kept: solve again."))
}

/// The emulator's step for a move (src/tabs/craft/craftSim.ts `Step`).
pub(super) fn move_out(model: &Model, mv: &Move) -> MoveOut {
    use serde_json::json;
    let mut step = match mv.kind {
        Kind::Transmute => json!({"kind": "transmute", "tier": mv.tier}),
        Kind::Augment => json!({"kind": "augment", "tier": mv.tier}),
        Kind::Regal => json!({"kind": "regal", "tier": mv.tier}),
        Kind::Exalt => json!({"kind": "exalt", "tier": mv.tier}),
        Kind::Chaos if mv.omen == Omen::Whittling && mv.arg > 0 => {
            json!({"kind": "chaos", "tier": mv.tier, "floorPick": mv.arg - 1})
        }
        Kind::Chaos => json!({"kind": "chaos", "tier": mv.tier}),
        Kind::Alchemy => json!({"kind": "alchemy"}),
        Kind::Annul => json!({"kind": "annul"}),
        Kind::Essence => json!({"kind": "essence", "essence": model.essences[mv.arg].name}),
        Kind::Fracture => json!({"kind": "fracture"}),
        Kind::Desecrate => {
            json!({"kind": "desecrate", "bone": format!("{} {}", BONE_TIERS[mv.arg], model.bone.unwrap_or("Collarbone"))})
        }
        Kind::Astrid => json!({"kind": "astrid"}),
        Kind::Catalyst => {
            json!({"kind": "catalyst", "catalyst": model.qgoal.as_ref().map(|g| g.0.clone()).unwrap_or_default(), "n": mv.items.len()})
        }
    };
    let omen = match mv.omen {
        Omen::None => None,
        Omen::Sin => Some("sinistral"),
        Omen::Dex => Some("dextral"),
        Omen::Greater => Some("greater"),
        Omen::Whittling => Some("whittling"),
        Omen::Light => Some("light"),
    };
    if let Some(o) = omen {
        step["omen"] = json!(o);
    }
    MoveOut {
        label: mv.label.clone(),
        cost: mv.price,
        clicks: mv.clicks,
        echoes_q: mv.echoes,
        step,
        lord: mv.lord.clone(),
        echoes: mv.echo_price,
        fracture: mv.fracture,
        items: mv.items.clone(),
    }
}
