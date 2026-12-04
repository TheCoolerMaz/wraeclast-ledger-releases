#!/usr/bin/env bash
# What the distribution build ships so its Path of Building features work without anything installed:
# PoB PoE2's Lua and data (MIT) at the pinned commit, without the tree's images (headless PoB only
# prints "not found" for them: ~350 MB → ~70 MB), and LuaJIT (MIT) built from source. Tauri bundles
# OUT/pob as a resource (tauri.dist.conf.json); pob.rs uses it before ~/Games/PathOfBuilding-PoE2-src.
#
#   scripts/pob-bundle.sh [OUT]          (default src-tauri/target-pob; makes OUT/pob)
#     POB_SRC=DIR   a PoB checkout to copy instead of cloning the pinned commit (must be at that commit
#                   unless WL_POB_ANY=1)
#     LUAJIT=FILE   a built luajit(.exe) to copy instead of building one (Linux: make; Windows: MSVC's
#                   msvcbuild.bat static, so no lua51.dll, from a Developer prompt)
#
# OUT/pob: src/ (PoB), runtime/lua/ (PoB's pure-Lua libraries), bin/luajit[.exe] (+ z.dll on Windows,
# PoB's own build of zlib, for run.lua's Inflate / Deflate), LICENSE-PathOfBuilding.md, LICENSE-LuaJIT,
# VERSIONS. The pins are in scripts/pob-pin.env; scripts/pob-update.sh moves the PoB one.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
# shellcheck source=pob-pin.env
. scripts/pob-pin.env
OUT=${1:-$ROOT/src-tauri/target-pob}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
CACHE=$OUT/.cache
mkdir -p "$CACHE"
windows=0
[ "${OS:-}" = Windows_NT ] && windows=1

# ---- PoB source at the pin (the local checkout when it's there and at the pin, else a shallow clone)
local_src=$HOME/Games/PathOfBuilding-PoE2-src
if [ -z "${POB_SRC:-}" ] && [ "$(git -C "$local_src" rev-parse HEAD 2>/dev/null)" = "$POB_COMMIT" ]; then
  POB_SRC=$local_src
fi
if [ -n "${POB_SRC:-}" ]; then
  src=$POB_SRC
  have=$(git -C "$src" rev-parse HEAD 2>/dev/null || echo unknown)
  if [ "$have" != "$POB_COMMIT" ] && [ "${WL_POB_ANY:-}" != 1 ]; then
    echo "$src is at $have, the pin is $POB_COMMIT (scripts/pob-pin.env; WL_POB_ANY=1 to bundle it anyway)" >&2
    exit 1
  fi
  # the working tree is what's copied: local edits would ship under the commit's name
  if [ -n "$(git -C "$src" status --porcelain -- src runtime LICENSE.md manifest.xml 2>/dev/null)" ]; then
    [ "${WL_POB_ANY:-}" = 1 ] || { echo "$src has local changes (WL_POB_ANY=1 to bundle them anyway)" >&2; exit 1; }
    have="$have+local-changes"
  fi
  pob_rev=$have
else
  pob_rev=$POB_COMMIT
  src=$CACHE/PathOfBuilding-PoE2
  if [ "$(git -C "$src" rev-parse HEAD 2>/dev/null)" != "$POB_COMMIT" ] || [ -n "$(git -C "$src" status --porcelain 2>/dev/null)" ]; then
    rm -rf "$src"
    git init -q "$src"
    git -C "$src" fetch -q --depth 1 "$POB_REPO" "$POB_COMMIT"
    git -C "$src" -c advice.detachedHead=false checkout -q FETCH_HEAD
  fi
fi
[ -f "$src/src/HeadlessWrapper.lua" ] || { echo "no PoB source at $src" >&2; exit 1; }

rm -rf "$OUT/pob"
mkdir -p "$OUT/pob/runtime" "$OUT/pob/bin"
# everything under src/ but images (the tree's and the UI's art: headless PoB never draws). A copy, then
# the images deleted (a find | xargs tar pipe splits into several archives under Windows' short command
# lines, and the unpacking tar stops after the first).
cp -r "$src/src" "$OUT/pob/src"
find "$OUT/pob/src" -type f \( -name '*.png' -o -name '*.jpg' -o -name '*.webp' -o -name '*.zst' -o -name '*.dds' \) -delete
cp -r "$src/runtime/lua" "$OUT/pob/runtime/lua"
cp "$src/LICENSE.md" "$OUT/pob/LICENSE-PathOfBuilding.md"
cp "$src/manifest.xml" "$OUT/pob/manifest.xml"  # its version, for the footer's data check (health.rs)
(( windows )) && cp "$src/runtime/z.dll" "$OUT/pob/bin/z.dll"

# ---- LuaJIT
exe=luajit
(( windows )) && exe=luajit.exe
lj=$CACHE/LuaJIT
if [ "$(git -C "$lj" rev-parse HEAD 2>/dev/null)" != "$LUAJIT_COMMIT" ]; then
  rm -rf "$lj"
  git init -q "$lj"
  git -C "$lj" fetch -q --depth 1 "$LUAJIT_REPO" "$LUAJIT_COMMIT"
  git -C "$lj" -c advice.detachedHead=false checkout -q FETCH_HEAD
fi
cp "$lj/COPYRIGHT" "$OUT/pob/LICENSE-LuaJIT"
lj_rev=$LUAJIT_COMMIT
if [ -n "${LUAJIT:-}" ]; then
  cp "$LUAJIT" "$OUT/pob/bin/$exe"
  # a binary from elsewhere: named by its digest, not the pin it may not be built from
  lj_rev="external $(sha256sum "$LUAJIT" | cut -d' ' -f1)"
elif (( windows )); then
  # MSVC (a Developer prompt's environment: CI's msvc-dev-cmd); static: no lua51.dll beside it
  command -v cl > /dev/null || { echo "no MSVC (cl) on PATH: run from a Developer prompt or pass LUAJIT=" >&2; exit 1; }
  # cmd.exe with Git Bash's argument conversion off (it would turn /c into C:\), and MSVC's folder first on
  # PATH: Git Bash's /usr/bin/link (coreutils) otherwise shadows MSVC's link.exe ("link: extra operand")
  msvc=$(dirname "$(command -v cl)")
  ( cd "$lj/src" && PATH="$msvc:$PATH" MSYS2_ARG_CONV_EXCL='*' cmd.exe /d /c "msvcbuild.bat static" ) > "$CACHE/luajit-build.log" 2>&1 || true
  [ -f "$lj/src/luajit.exe" ] || { echo "msvcbuild.bat made no luajit.exe:" >&2; tail -40 "$CACHE/luajit-build.log" >&2; exit 1; }
  cp "$lj/src/luajit.exe" "$OUT/pob/bin/luajit.exe"
else
  # the default build links the executable statically against libluajit (needs only libc / libm / libdl)
  make -s -C "$lj" -j"$(nproc)" > "$CACHE/luajit-build.log" 2>&1 || { tail -20 "$CACHE/luajit-build.log" >&2; exit 1; }
  cp "$lj/src/luajit" "$OUT/pob/bin/luajit"
fi
chmod 755 "$OUT/pob/bin/$exe"

printf 'PathOfBuilding-PoE2 %s\nLuaJIT %s\n' "$pob_rev" "$lj_rev" > "$OUT/pob/VERSIONS"
echo "ok: $OUT/pob ($(du -sh "$OUT/pob" | cut -f1)), PoB ${pob_rev:0:8}, LuaJIT ${lj_rev:0:16}"
