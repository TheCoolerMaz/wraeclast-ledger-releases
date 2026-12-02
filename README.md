# Wraeclast Ledger

A desktop companion for Path of Exile 2's economy, for Linux and Windows. It keeps the Currency Exchange's hourly
history in a local database and turns it into prices, trading orders and crafting answers.

## Install

Download the AppImage (Linux) or `setup.exe` (Windows) from the
[latest release](https://github.com/TheCoolerMaz/wraeclast-ledger-releases/releases/latest).

- **Windows**: the installer isn't code-signed, so SmartScreen warns about it: More info → Run anyway.
- **Linux**: `chmod +x` the AppImage and run it. A blank window (Wayland with NVIDIA) is fixed by starting it with
  `WEBKIT_DISABLE_DMABUF_RENDERER=1`.
- **First launch** fetches 30 days of exchange history and offers to download the Trade and Craft data in one
  click (a few minutes; the app stays usable meanwhile, and each tab has its own button if you skip it).
- **Updates**: the footer's Updates line checks for a new release at launch (it can be turned off) and installs it
  when you click.

Your data stays on your machine, in `~/.local/share/dev.local.wraeclast-ledger/` (Linux) or
`%APPDATA%\dev.local.wraeclast-ledger\` (Windows).

## What it does

- **Market**: every traded item valued in Divine, Exalted or Chaos, with VWAP charts and each hour's trading range.
- **Spreads**: the exact "I have / I want" orders to post in each market for your budget, with expected fill times
  and profit per hour, either re-posted while you play or left up for 4 or 8 hours. **Arbitrage** finds routes
  through three markets that end with more than they started with; **Screener** puts every spread and route in
  sortable tables. Figures are scaled by how the engine's picks did out of sample on the stored history.
- **Gold**: what a million gold is worth in Divine, bought on the exchange or vendored.
- **Trade**: trade-site search laid out like the in-game Market. Paste an item (Ctrl+V) to fill the filters from
  it, and load a PoB build to compare each listing with your gear. Nothing is searched until you click.
- **Craft**: a crafting emulator (paste an item to start from it), a solver for the cheapest route to a target
  item, your saved solves, a Craft of Exile import, and search strings for gear, waystones and tablets.
- **Character**: your builds through Path of Building (bundled, run headless), from pasted PoB codes: items, a
  passive tree optimiser and skill gem advice.

The exchange history syncs at launch and every 10 minutes; the footer's Data line shows how fresh it is.

## How it treats GGG's services

- Exchange history comes from GGG's public, documented Currency Exchange API.
- The trade site is used only when you click, anonymously (no login, no cookies), within the rate limits the
  server sends. It never whispers, buys or acts on your account.
- It never reads or touches game files or game memory, and never sends input to the game.
- It reads the clipboard only when you paste.

Not affiliated with or endorsed by Grinding Gear Games.

## Building from source

Needs Node.js 20+, Rust (stable) and Tauri's [system prerequisites](https://v2.tauri.app/start/prerequisites/)
(Debian / Ubuntu: `libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev`). On Windows, run the
`scripts/` commands from Git Bash.

```sh
npm ci
scripts/pob-bundle.sh       # Path of Building + LuaJIT at the pinned commits, into src-tauri/target-pob/pob
WL_POB_SRC=$PWD/src-tauri/target-pob/pob PATH=$PWD/src-tauri/target-pob/pob/bin:$PATH npm run tauri dev
```

Path of Building is used by the Character tab and the Trade tab's build comparison; without it, skip
`pob-bundle.sh` and the two variables. With your own PoB PoE2 checkout and `luajit` installed, point `WL_POB_SRC`
at the checkout instead.

**A release build** is what the published releases are made from, with Path of Building and LuaJIT bundled (pins
in `scripts/pob-pin.env`). It still checks this project's releases for updates (`src-tauri/tauri.dist.conf.json`).

```sh
scripts/build-dist.sh                                 # binary in src-tauri/target-dist/release/
scripts/build-dist.sh --bundles appimage --no-sign    # installer; --bundles nsis on Windows
```

**The command-line tool** works on the same database as the app:

```sh
cd src-tauri && cargo run --bin ledger -- help
```

**Checks**: `npx tsc --noEmit` and `npm run format:check` for the UI; `cd src-tauri && cargo check` and
`cargo fmt --check` for the Rust.

## Finding your way around

A Tauri 2 app: Rust and SQLite behind a React / TypeScript UI, with Path of Building run headless as a Lua
sidecar. Most files start with a comment saying what they do and why.

| Where | What |
|---|---|
| `src-tauri/src/cx.rs`, `ingest.rs`, `db.rs` | Fetching and storing the Currency Exchange's hourly pages |
| `src-tauri/src/valuation.rs`, `query.rs` | Every item valued in one currency; the Market board and price series |
| `src-tauri/src/spreads/`, `src/tabs/spreads/strategy.ts` | The Spreads engine: price ladders, fill rates, arbitrage routes, the orders it picks |
| `src/tabs/spreads/calibration.ts` | The backtest factors the Spreads figures are scaled by |
| `src-tauri/src/trade/` | Trade-site client; `limiter.rs` follows the rate limits the server sends |
| `src-tauri/src/craft/`, `src/tabs/craft/craftSim.ts` | Crafting data, the solver (`craft/solver/`) and the emulator |
| `src-tauri/src/pob.rs`, `src-tauri/pob/*.lua` | The Path of Building sidecar: build stats, item scoring, the tree optimiser |
| `src-tauri/src/commands/` | The Tauri commands the UI calls, one file per area |
| `src-tauri/src/bin/ledger/` | The command-line tool, one function per command |
| `src/App.tsx`, `src/api/` | The UI's shell; typed wrappers of the Tauri commands, one file per area |
| `src/tabs/<tab>/` | One folder per tab, its main file named after it (`Market.tsx`, `Spreads.tsx`, …) |
| `src/components/`, `src/shell/`, `src/lib/` | Widgets shared across tabs; the header and footer; non-UI helpers |
| `src/styles/` | The CSS, one file per area, tokens on `:root` |

## Licence

MIT, see [LICENSE](LICENSE). Third-party code, data and their licences are in [THIRD_PARTY.md](THIRD_PARTY.md).
