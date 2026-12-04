#!/usr/bin/env bash
# Release build: the app with in-app updates (Cargo feature `updater`, `src-tauri/tauri.dist.conf.json`:
# endpoint and public key) and its own PoB and luajit (scripts/pob-bundle.sh). Builds on Linux (AppImage)
# and Windows (NSIS setup.exe, from Git Bash).
#
#   scripts/build-dist.sh [tauri build options]   (default --no-bundle; a release: --bundles appimage or
#                                                  nsis, with TAURI_SIGNING_PRIVATE_KEY[_PASSWORD] set)
#
# Builds into src-tauri/target-dist (override CARGO_TARGET_DIR), then checks the binaries don't hold the
# builder's home directory.
set -euo pipefail
cd "$(dirname "$0")/.."
windows=0
[ "${OS:-}" = Windows_NT ] && windows=1
# native paths for cargo / node on Windows (Git Bash's /d/a/… means nothing to them)
native() { if (( windows )); then cygpath -m "$1"; else echo "$1"; fi; }
export CARGO_TARGET_DIR=$(native "${CARGO_TARGET_DIR:-$PWD/src-tauri/target-dist}")
# with MSVC's environment loaded (CI's msvc-dev-cmd), rustc runs `link.exe` from PATH, where Git Bash's
# /usr/bin/link (coreutils) comes first: put MSVC's folder ahead of it
if (( windows )) && command -v cl > /dev/null; then export PATH="$(dirname "$(command -v cl)"):$PATH"; fi
if [ $# -eq 0 ]; then set -- --no-bundle; fi
# panic locations embed source paths (~/.cargo/registry/…): keep the builder's home directory out of the binary
# (on Windows, the profile folder as rustc sees it)
home=$HOME sep=/
(( windows )) && home=$(cygpath -w "$HOME") && sep='\'
remap=("$home")
# cargo's and rustup's homes when set apart from it, and on Windows the verbatim form (\\?\C:\…) too
for d in "${CARGO_HOME:-}" "${RUSTUP_HOME:-}"; do
  [ -n "$d" ] && { (( windows )) && remap+=("$(cygpath -w "$d")") || remap+=("$d"); }
done
(( windows )) && remap+=("\\\\?\\$home")
RUSTFLAGS=${RUSTFLAGS:-}
for r in "${remap[@]}"; do RUSTFLAGS+=" --remap-path-prefix=$r=~"; done
export RUSTFLAGS
# PoB + luajit for the app to bundle (a resource in tauri.dist.conf.json; cached after the first run)
bash scripts/pob-bundle.sh
npx tauri build --config "$(native "$PWD/src-tauri/tauri.dist.conf.json")" --features updater "$@"
bin=$CARGO_TARGET_DIR/release/wraeclast-ledger
(( windows )) && bin=$bin.exe
fail=0
for b in "$CARGO_TARGET_DIR/release/wraeclast-ledger" "$CARGO_TARGET_DIR/release/ledger"; do
  (( windows )) && b=$b.exe
  if [ -f "$b" ] && grep -aqF "$home$sep" "$b"; then
    echo "$b contains the path $home$sep, e.g.:" >&2
    grep -aoE ".{0,40}$(printf %s "$home$sep" | sed 's/[][\.*^$]/\\&/g').{0,60}" "$b" | sort -u | head -5 >&2 || true
    # a CI runner's home (runneradmin) is no one's: only a local build's home is a leak
    if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "warning: CI runner home, not failing" >&2; else echo FAIL >&2; fail=1; fi
  fi
done
[ $fail -eq 0 ] && echo "ok: $bin"
exit $fail
