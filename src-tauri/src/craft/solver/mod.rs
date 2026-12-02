//! The crafting solver (the only solver model: the page sends items and reads answers). A solve is
//! kept in memory (`run`
//! returns its id, the last few are kept) and `query` answers about it: an item's state, value and
//! best move, the advice for a pending bone reveal, the route, the moves from an item with their
//! expected cost. The emulator (src/tabs/craft/craftSim.ts) stays the independent check of the rules: the page
//! plays the policy on it (src/tabs/craft/solver/craftCheck.ts) asking `query` for each item it meets.
//!
//! The item is its mods: a target at a wanted tier (ok), a target's group taken by something else
//! (blocked) or a filler; each with its side, flags fractured / desecrated / crafted and, with
//! Whittling, a level band: how many of the targets' distinct wanted levels (`Model::th`) its level is
//! at or above, fixed when the mod lands (the line = the lowest unfractured wanted mod's level is
//! always one of them, so "below the line" is a band comparison, never re-drawn). Moves are the emulator's
//! rules (`src/tabs/craft/craftSim.ts`). Solved by ILAO* with each state's value affine in a fresh base's value
//! (V = A + B·y), unexpanded states at a lower bound. Interchangeable targets (same side, same
//! odds everywhere) are merged: a state is keyed with its targets relabelled in a canonical order.
//! The goal is groups of targets, each needing at least N of its members at a wanted tier ("at
//! least 2 of these 3 resistances"; a target on its own is a group of one): `goal_groups`.
use crate::craft::{EssenceMod, Pool, PoolMod};
use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::Instant;

mod kept;
mod labels;
mod linear;
mod model;
mod moves;
mod outcomes;
mod playbook;
mod query;
mod request;
mod solve;
mod states;
mod tables;
mod values;

// The public API (`Request`, `Solution`, `run`, `query`, …) and, for the sibling files, every item they share.
pub use kept::*;
pub use model::*;
pub use playbook::*;
pub use query::*;
pub use request::*;
pub use solve::*;
pub use states::*;
use {labels::*, linear::*, moves::*, outcomes::*, tables::*, values::*};

/// A fast hasher for the solve's integer keys (FxHash's rotate-xor-multiply; the keys aren't
/// attacker-chosen, so SipHash's protection buys nothing here).
#[derive(Default, Clone, Copy)]
struct Fx(u64);
impl Fx {
    #[inline]
    fn add(&mut self, x: u64) {
        self.0 = (self.0.rotate_left(5) ^ x).wrapping_mul(0x517c_c1b7_2722_0a95);
    }
}
impl std::hash::Hasher for Fx {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for c in bytes.chunks(8) {
            let mut b = [0u8; 8];
            b[..c.len()].copy_from_slice(c);
            self.add(u64::from_le_bytes(b));
        }
    }
    #[inline]
    fn write_u8(&mut self, x: u8) {
        self.add(x as u64)
    }
    #[inline]
    fn write_u32(&mut self, x: u32) {
        self.add(x as u64)
    }
    #[inline]
    fn write_i32(&mut self, x: i32) {
        self.add(x as u32 as u64)
    }
    #[inline]
    fn write_u64(&mut self, x: u64) {
        self.add(x)
    }
    #[inline]
    fn write_usize(&mut self, x: usize) {
        self.add(x as u64)
    }
    #[inline]
    fn write_u128(&mut self, x: u128) {
        self.add(x as u64);
        self.add((x >> 64) as u64)
    }
}
type FxMap<K, V> = HashMap<K, V, std::hash::BuildHasherDefault<Fx>>;
