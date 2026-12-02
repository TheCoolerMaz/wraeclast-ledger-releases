# Third-party code

## poe2db (crafting data)

The Craft tab's mod pools come from poe2db's item-class pages
(https://poe2db.tw/us/Rings, `Body_Armours_str_dex`, `Sapphire`, …): mod tiers, spawn weights
(DropChance), roll ranges, spawn tags, essences, desecrated mods with their lords, corruption
outcomes, Liquid Emotions. Pages are downloaded on a click (5 s apart, at most weekly each) and
cached locally; no code is taken from the site.
Thanks to its authors;
the simulation rules in `src/craftSim.ts` are this project's own. Base types (tags, properties,
drop levels) come from repoe-fork's `base_items.json` (https://repoe-fork.github.io/poe2/), and the tablet mods
and their spawn weights in `src/tabletMods.ts` from its `mods.json` (`scripts/tablet-mods.py`).
The item data bundled into the app for networks that can't reach repoe-fork
(`src-tauri/data/items-snapshot.json`: names, classes, stack sizes, exchange gold fees and categories, vendor gold) is
derived from its `base_items.json` and its dat-export CSVs (`ledger items-snapshot`).

## Craft of Exile (data)

Craft of Exile's PoE2 data file (https://www.craftofexile.com, `json/poe2/main/poec_data.json`)
is read only to turn the ids in its simulator exports into names (the Craft tab's import box).
Downloaded on a click and cached locally; no code is taken from the site.

## Exiled Exchange 2

Ported from Exiled Exchange 2, a fork of Awakened PoE Trade: https://github.com/Kvan7/Exiled-Exchange-2

- `src-tauri/src/trade/limiter.rs` (rate-limit header handling, refuse-instead-of-queue) and the
  request/response shapes in `src-tauri/src/trade/types.rs` and `filters.rs` (`TradeRequest`
  filter groups and stat group types): `renderer/src/web/price-check/trade/` `RateLimiter.ts`,
  `common.ts`, `pathofexile-trade.ts`.
- The listing card in `src-tauri/src/trade/types.rs` (`item_card`: property / requirement lines,
  mod blocks, tiers from `mods[].tier` or `extended.mods` + `extended.hashes`, markup stripping):
  `parseFetchResult`, `buildNameBlock`, `buildItemProps`, `parseModBlock`, `getTier`, `getTierV2`
  in `pathofexile-trade.ts` and `parseAffixStrings` in `renderer/src/parser/Parser.ts`.
- `src-tauri/src/trade/item.rs` (item-text parser): `renderer/src/parser/Parser.ts`,
  `advanced-mod-desc.ts`, `stat-translations.ts`, English `public/data/en/client_strings.js`.
- `src-tauri/src/trade/stats.rs` (mod line → trade stat matching): `stat-translations.ts`,
  `modifiers.ts`, `background/TradeData.ts`.
- `src-tauri/src/trade/price_check.rs` (query defaults): `renderer/src/web/price-check/filters/`
  `create-presets.ts`, `create-item-filters.ts`, `create-stat-filters.ts`, `util.ts`, `common.ts`,
  `pseudo/index.ts`, `pseudo/item-property.ts`, `parser/calc-q20.ts`, and `createTradeRequest` in
  `trade/pathofexile-trade.ts`.

```
MIT License

Copyright (c) 2020 Alexander Drozdov

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Path of Building Community (PoE2)

https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2. The app runs an unmodified source
checkout headless (`src-tauri/src/pob.rs`, `src-tauri/pob/`); none of it is copied into this repo
except what's listed below. The distribution build ships PoB's `src/` (without images), `runtime/lua/`,
`manifest.xml` and, on Windows, `runtime/z.dll` unmodified at the commit in `scripts/pob-pin.env`
(`scripts/pob-bundle.sh`), with PoB's licence beside them (`LICENSE-PathOfBuilding.md`).

- `tradeItemToText` in `src-tauri/pob/sidecar.lua`: the trade fetch item → PoB item text
  conversion inlined in `Classes/TradeQueryRequests.lua` (`FetchResultBlock`), with additions
  (string-form mods, separate fractured / desecrated / crafted / mutated arrays).
- The slot filter and scoring call in `sidecar.lua` follow `ItemsTab:AddItemTooltip` and
  `TradeQuery:GetResultEvaluation`; the sortable stats are PoB's `data.powerStatList`.
- Passive tree (`src-tauri/pob/tree.lua`): the arc geometry of the export follows
  `PassiveTree:BuildConnector`, the pathing rules (no paths through masteries or other classes'
  starts, ascendancies apart, unlock constraints) follow `PassiveSpec:GetAllocationPath`, scoring
  uses the misc calculator's `addNodes` / `removeNodes` override as `CalcsTab:PowerBuilder` does,
  and attribute nodes are switched as in `PassiveSpec:SwitchAttributeNode`. The search itself
  (`treeopt.lua`) is our own.
- Trade tab "Find best" (`src-tauri/pob/findbest.lua`, `src-tauri/src/trade/find_best.rs`): a port
  of PoB's Trader "Find best" (`Classes/TradeQueryGenerator.lua`: `GenerateModWeights` builds each
  test mod line from PoB's `Data/QueryMods.lua` and `FinishQuery` the weighted-sum query and its
  complexity budget), read at run time from the checkout; the objective (log ratios), the floors,
  the minimum from the item's own weighted sum and the threshold flag are ours.
- Character tab Skills view gem advice (`src-tauri/pob/gems.lua`): PoB's gem list sort by DPS
  (`Classes/GemSelectControl.lua`: `CalcOutputWithThisGem` puts a gem into the group's list and runs
  the misc calculator, `UpdateSortCache` picks supports with `calcLib.canGrantedEffectSupportActiveSkill`,
  `SkillsTab:ProcessGemLevel` the level the character allows); the family rule, the swaps and the
  support worths are ours.

PoB's generated game data files are "(c) Grinding Gear Games" and aren't copied here.

```
Copyright (c) 2016 David Gowor

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## LuaJIT

https://luajit.org/ (Mike Pall), MIT licence. The distribution build ships a `luajit` executable built from
the LuaJIT source at the commit in `scripts/pob-pin.env` (`scripts/pob-bundle.sh`) to run Path of Building,
with LuaJIT's `COPYRIGHT` beside it (`LICENSE-LuaJIT`).

## TradingView Lightweight Charts

The Market tab's chart (`src/PriceChart.tsx`) is TradingView Lightweight Charts™
(`lightweight-charts`, https://github.com/tradingview/lightweight-charts), Copyright 2023 TradingView, Inc., under the
Apache License 2.0; it incorporates parts of tslib, (c) Microsoft Corporation, under the BSD Zero Clause License. Its
licence asks that TradingView be named as the product creator with a link to https://www.tradingview.com/ where users
see it: the chart's own TradingView attribution logo (its default `attributionLogo` option) is kept on for that, the
one credit shown in the app.

## Simple Icons (Ko-fi logo)

The header's Ko-fi cup (`KofiIcon` in `src/App.tsx`) is the `kofi` path from Simple Icons 13.21.0
(https://github.com/simple-icons/simple-icons), CC0 1.0. The Ko-fi name and logo are Ko-fi Labs Limited's; used only
to link to the app author's Ko-fi page.

## Fonts

Bundled through npm, served from the app (no network at runtime), both under the SIL Open Font
License 1.1:

- **IBM Plex Sans** (`@fontsource/ibm-plex-sans`), Copyright © 2017 IBM Corp., with Reserved Font
  Name "Plex". The interface font.
- **Alegreya** (`@fontsource-variable/alegreya`), Copyright 2011 The Alegreya Project Authors. Item
  names, item tooltips and each view's main answer.

## Sources (credited here, not in the app)

Numbers, rules and ideas the app rests on that come from other people's work. The app describes what each figure is
(a counted sample, unconfirmed, …) but doesn't name or link its source.

- **Search strings** (Craft › Search strings, `src/searchRegex.ts`): the idea of a regex generator comes from poe2.re
  (https://poe2.re), Exile-UI and ExileCompass; the engine is this project's own. The search box's syntax is from
  Boostmatch, saif3r's forum guide and Maxroll.
- **Emulator rules** (`src/craftSim.ts`): Liquid Emotions on jewels and the 1–5% catalyst figure come from community
  crafting guides.
