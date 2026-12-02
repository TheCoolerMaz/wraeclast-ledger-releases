//! Characters and plans (`characters.rs`): builds the user keeps, each with tree variants; and the game
//! import in the personal build.

use super::{CmdResult, err};
use crate::{characters, pob, trade};

/// Runs a character-store operation off the UI thread (PoB work in several of them).
async fn chars<T: Send + 'static>(
    f: impl FnOnce(&characters::Store, &characters::Sidecar) -> anyhow::Result<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(move || f(&characters::Store::default_store(), &characters::Sidecar))
        .await
        .map_err(err)?
        .map_err(err)
}

/// The characters (no build codes) and the active one's id.
#[tauri::command]
pub async fn characters_list() -> CmdResult<characters::List> {
    chars(|s, p| s.list(p)).await
}

/// A pasted build as a new character (made active).
#[tauri::command]
pub async fn character_add(code: String, name: Option<String>) -> CmdResult<characters::View> {
    chars(move |s, p| s.add(p, &code, name.as_deref())).await
}

/// A newer paste of a character: replaces its base, re-applies its variants.
#[tauri::command]
/// `game_name`: the build came from the game: an app-made name becomes the character's.
pub async fn character_update(id: String, code: String, game_name: Option<String>) -> CmdResult<characters::View> {
    chars(move |s, p| match game_name {
        Some(g) => s.update_from_game(p, &id, &code, &g),
        None => s.update(p, &id, &code),
    })
    .await
}

/// Before an update: the character's base as it is now (with its DPS skill: what the change list
/// compares against, not the tree variant in use) and what the new build does to its saved trees.
#[derive(serde::Serialize)]
pub struct UpdateCheck {
    now: pob::BuildSummary,
    trees: Vec<characters::TreeCheck>,
}

#[tauri::command]
pub async fn character_update_check(id: String, code: String) -> CmdResult<UpdateCheck> {
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<UpdateCheck> {
        let s = characters::Store::default_store();
        let c = s.get(&id)?;
        let now = pob::load_code_as(&c.base, c.dps_skill())?;
        let trees = s.update_check(&characters::Sidecar, &id, &code)?;
        Ok(UpdateCheck { now, trees })
    })
    .await
    .map_err(err)?
    .map_err(err)
}

#[tauri::command]
pub async fn character_rename(id: String, name: String) -> CmdResult<characters::View> {
    chars(move |s, _| s.rename(&id, &name)).await
}

/// The skill whose DPS counts for a character (a skill group's label; null = PoB's / the strongest).
#[tauri::command]
pub async fn character_set_dps_skill(id: String, skill: Option<String>) -> CmdResult<characters::View> {
    chars(move |s, _| s.set_dps_skill(&id, skill)).await
}

#[tauri::command]
pub async fn character_delete(id: String) -> CmdResult<()> {
    chars(move |s, _| s.delete(&id)).await
}

/// Makes a character (and a variant of it, "current" = its own tree) the active build.
#[tauri::command]
pub async fn character_activate(id: String, variant: Option<String>) -> CmdResult<characters::View> {
    chars(move |s, _| s.activate(&id, variant.as_deref())).await
}

/// The Tree tab's state for a character (marks, settings, last result).
#[tauri::command]
pub async fn character_set_tree(id: String, tree: serde_json::Value) -> CmdResult<characters::View> {
    chars(move |s, _| s.set_tree(&id, tree)).await
}

/// The tree of `code` (an optimiser result) saved as a named variant of the character; `level` = a
/// tree for that level (an Optimise at a later level; a plan's at any).
#[tauri::command]
pub async fn variant_save(id: String, name: String, code: String, level: Option<u32>) -> CmdResult<characters::View> {
    chars(move |s, p| s.save_variant(p, &id, &name, &code, level)).await
}

/// Per tree of a character (its own and each saved one): its level and the build's stats as PoB counts
/// them with the character's DPS skill (one load each, in the Trade sidecar).
#[tauri::command]
pub async fn character_stops(id: String) -> CmdResult<Vec<serde_json::Value>> {
    chars(move |s, _| characters::stop_stats(s, &id)).await
}

/// The character's Build Planner file for Send to game (not written: `planner_send` does that): the
/// tree in use.
#[tauri::command]
pub async fn character_send(id: String, name: Option<String>) -> CmdResult<serde_json::Value> {
    chars(move |s, p| {
        let out = s.send(p, &id)?;
        let c = s.get(&id)?;
        let mut req = serde_json::json!({ "name": name.unwrap_or_else(|| c.name.clone()), "refund": out.refund });
        req["description"] = serde_json::json!(if out.tree == "Current" {
            format!("The tree of {}.", c.name)
        } else {
            format!("The \"{}\" tree of {}.", out.tree, c.name)
        });
        pob::planner(Some(&out.code), &req)
    })
    .await
}

/// A character copied as a plan (made active).
#[tauri::command]
pub async fn character_copy_plan(id: String, name: Option<String>) -> CmdResult<characters::View> {
    chars(move |s, p| s.copy_as_plan(p, &id, name.as_deref())).await
}

/// A new plan from a gear template at `level` (made active).
#[tauri::command]
pub async fn character_new_plan(
    spec: characters::TemplateSpec,
    level: u32,
    name: Option<String>,
) -> CmdResult<characters::View> {
    chars(move |s, p| s.new_plan(p, &spec, level, name.as_deref())).await
}

/// A plan at another character level.
#[tauri::command]
pub async fn character_set_level(id: String, level: u32) -> CmdResult<characters::View> {
    chars(move |s, p| s.set_level(p, &id, level)).await
}

/// An item into a plan's slot: item text (the Craft tab's, a paste) or a fetched Trade listing by
/// id; neither = the slot emptied.
#[tauri::command]
pub async fn character_equip(
    id: String,
    slot: String,
    text: Option<String>,
    listing: Option<String>,
) -> CmdResult<characters::View> {
    let item = match (text, listing) {
        (Some(t), _) => Some(pob::ItemSource::Text(t)),
        (None, Some(l)) => {
            let raw = trade::raw_items(std::slice::from_ref(&l));
            let (_, v) = raw
                .into_iter()
                .next()
                .ok_or_else(|| "that listing isn't in memory any more: fetch it again".to_string())?;
            Some(pob::ItemSource::Trade(v))
        }
        (None, None) => None,
    };
    chars(move |s, p| s.equip(p, &id, &slot, item.as_ref())).await
}

/// A template plan's slot back to the template's item.
#[tauri::command]
pub async fn character_reset_slot(id: String, slot: String) -> CmdResult<characters::View> {
    chars(move |s, p| s.reset_slot(p, &id, &slot)).await
}

/// The gear templates, classes / ascendancies and mod modes for "New plan".
#[tauri::command]
pub async fn plan_archetypes() -> CmdResult<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(pob::archetypes)
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
pub async fn variant_rename(id: String, variant: String, name: String) -> CmdResult<characters::View> {
    chars(move |s, _| s.rename_variant(&id, &variant, &name)).await
}

#[tauri::command]
pub async fn variant_delete(id: String, variant: String) -> CmdResult<characters::View> {
    chars(move |s, _| s.delete_variant(&id, &variant)).await
}

/// The tree of `code` made the character's own tree (gear and the rest kept).
#[tauri::command]
pub async fn character_apply_tree(id: String, code: String) -> CmdResult<characters::View> {
    chars(move |s, p| s.apply_to_base(p, &id, &code)).await
}
