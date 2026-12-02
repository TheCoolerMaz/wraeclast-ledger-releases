# Wraeclast Ledger

A desktop companion for Path of Exile 2's economy. It keeps the Currency Exchange's hourly history in a
local database and turns it into prices, trading orders and crafting answers. It runs on Linux and Windows.

**Download:** the latest AppImage (Linux) or setup.exe (Windows) is on the
[Releases page](https://github.com/TheCoolerMaz/wraeclast-ledger-releases/releases/latest). Installed copies
update themselves: the footer's Updates line checks for new releases when the app starts, and you install them
from there. Windows builds aren't code-signed, so SmartScreen will warn you ("More info → Run anyway").

## What it does

- **Market**: every traded item valued in Divine, Exalted or Chaos, with VWAP charts and each hour's trading range.
- **Spreads**: the exact "I have / I want" orders to post in each market for your budget, with expected fill times
  and profit per hour. You can plan for re-posting while you play or for leaving orders up for 4 or 8 hours.
  Arbitrage lists routes through three markets that end with more than they started with, and Screener puts every
  spread and route in sortable tables. Figures are scaled by how the engine's picks did out of sample on the
  stored history.
- **Gold**: what a million gold is worth in Divine, by buying on the exchange or by vendoring.
- **Trade**: trade-site search laid out like the in-game Market. Paste an item (Ctrl+V) to fill the filters from
  it. Nothing is searched until you click.
- **Craft**: a crafting emulator (paste an item to start from it), a solver for the cheapest route to a target
  item, saved solves, a Craft of Exile import, and stash / vendor search-string builders.
- **Character**: your builds through Path of Building (run headless, bundled with the app): items, a passive tree
  optimiser, and skill gem advice. Builds come from pasted PoB codes.

## How it treats GGG's services

- The Currency Exchange history comes from GGG's public, documented exchange API.
- The trade site is used only when you click, anonymously (no login, no cookies), within the rate limits the
  server sends. It never whispers, buys or acts on your account.
- It never reads or touches game files or game memory, and never sends input to the game.
- It reads the clipboard only when you paste.

Not affiliated with or endorsed by Grinding Gear Games.

## Building from source

You need Node.js 20+, Rust (stable) and, on Linux, Tauri's system packages
([prerequisites](https://v2.tauri.app/start/prerequisites/)).

```sh
npm ci
npm run tauri dev
```

`npm run tauri dev` runs the app from source. In that mode the Character tab looks for a Path of Building PoE2
checkout in `~/Games/PathOfBuilding-PoE2-src` (or `WL_POB_SRC`) and `luajit` on your PATH.

```sh
scripts/build-dist.sh
```

`scripts/build-dist.sh` builds the release configuration. It fetches Path of Building and LuaJIT at the commits in
`scripts/pob-pin.env` and bundles them with the app. By default it builds a plain binary under
`src-tauri/target-dist/release/`. To build an installer, pass `--bundles appimage` (Linux) or `--bundles nsis`
(Windows); installers are also signed for the updater, so set `TAURI_SIGNING_PRIVATE_KEY` (make a key pair with
`npx tauri signer generate`).

The command-line tool shares the app's database:

```sh
cd src-tauri && cargo run --bin ledger -- help
```

## Licence

MIT, see [LICENSE](LICENSE). Third-party code, data and their licences are listed in
[THIRD_PARTY.md](THIRD_PARTY.md).
