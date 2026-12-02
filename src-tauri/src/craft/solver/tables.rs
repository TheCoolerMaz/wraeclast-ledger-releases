//! Game tables the moves read: bone tiers, omen names, item-level minimums.

use super::*;

pub(super) const BONE_TIERS: [&str; 3] = ["Gnawed", "Preserved", "Ancient"];
pub(super) fn tier_name(kind: Kind, t: usize) -> &'static str {
    match kind {
        Kind::Transmute => [
            "Orb of Transmutation",
            "Greater Orb of Transmutation",
            "Perfect Orb of Transmutation",
        ][t],
        Kind::Augment => [
            "Orb of Augmentation",
            "Greater Orb of Augmentation",
            "Perfect Orb of Augmentation",
        ][t],
        Kind::Regal => ["Regal Orb", "Greater Regal Orb", "Perfect Regal Orb"][t],
        Kind::Exalt => ["Exalted Orb", "Greater Exalted Orb", "Perfect Exalted Orb"][t],
        Kind::Chaos => ["Chaos Orb", "Greater Chaos Orb", "Perfect Chaos Orb"][t],
        _ => "",
    }
}
pub(super) fn min_level(kind: Kind, t: usize) -> i32 {
    match kind {
        Kind::Transmute | Kind::Augment => [0, 44, 70][t],
        Kind::Regal | Kind::Exalt | Kind::Chaos => [0, 35, 50][t],
        _ => 0,
    }
}
pub(super) fn omen_name(kind: Kind, o: Omen) -> Option<&'static str> {
    use Omen::{Dex, Greater, Light, Sin, Whittling};
    Some(match (kind, o) {
        (Kind::Regal, Sin) => "Omen of Sinistral Coronation",
        (Kind::Regal, Dex) => "Omen of Dextral Coronation",
        (Kind::Alchemy, Sin) => "Omen of Sinistral Alchemy",
        (Kind::Alchemy, Dex) => "Omen of Dextral Alchemy",
        (Kind::Exalt, Sin) => "Omen of Sinistral Exaltation",
        (Kind::Exalt, Dex) => "Omen of Dextral Exaltation",
        (Kind::Exalt, Greater) => "Omen of Greater Exaltation",
        (Kind::Chaos, Whittling) => "Omen of Whittling",
        (Kind::Chaos, Sin) => "Omen of Sinistral Erasure",
        (Kind::Chaos, Dex) => "Omen of Dextral Erasure",
        (Kind::Annul, Sin) => "Omen of Sinistral Annulment",
        (Kind::Annul, Dex) => "Omen of Dextral Annulment",
        (Kind::Annul, Light) => "Omen of Light",
        (Kind::Essence, Sin) => "Omen of Sinistral Crystallisation",
        (Kind::Essence, Dex) => "Omen of Dextral Crystallisation",
        (Kind::Desecrate, Sin) => "Omen of Sinistral Necromancy",
        (Kind::Desecrate, Dex) => "Omen of Dextral Necromancy",
        _ => return Option::None,
    })
}
pub(super) fn lord_omen(l: &str) -> &'static str {
    match l {
        "Ulaman" => "Omen of the Sovereign",
        "Amanamu" => "Omen of the Liege",
        _ => "Omen of the Blackblooded",
    }
}
pub(super) fn bone_kind(item_class: &str) -> Option<&'static str> {
    match item_class {
        "Rings" | "Amulets" | "Belts" => Some("Collarbone"),
        "Body Armours" | "Helmets" | "Gloves" | "Boots" | "Shields" | "Bucklers" | "Foci" | "Quivers" => Some("Rib"),
        "Jewels" => Some("Cranium"),
        "Life Flasks" | "Mana Flasks" | "Charms" | "Waystones" | "Tablet" | "" => None,
        _ => Some("Jawbone"),
    }
}
pub(super) fn pool_scale(pool: &Pool) -> f64 {
    let mx = pool.mods.iter().map(|m| m.weight).fold(0.0, f64::max);
    let s = (mx / 1000.0).min(1.0);
    if s > 0.0 { s } else { 1.0 }
}
