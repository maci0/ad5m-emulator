#!/usr/bin/env bash
# Records which parts of QEMU run most in the browser, for PROFILE of
# wasm/build.sh. To be repeated when patches or the emulated devices change:
# until then a changed function has no counts, or those of its old form.
# Usage: wasm/pgo.sh [OUT]     default wasm/profile.profdata, about 7 minutes with 4 processors
#   Two runs do not give the same file. Keep it: whoever repeats the build needs
#   this one. The SHA-256 of the default goes into wasm/profile.sha256: commit
#   both. With another OUT the pin stays as it is.
#   It builds an instrumented module in build/wasm-gen, always from an empty
#   directory, and runs it from power on (60 virtual s) and from the home screen,
#   the settings page and a print (20 virtual s each).
# CHECKS as in wasm/build.sh, default 0: the build with the profile needs the same.
# Needs the output of wasm/bench/prepare.sh. JOBS as in wasm/build.sh.
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
pinned=$root/wasm/profile.profdata
out=$(realpath -m "${1:-$pinned}")
cd "$root"
# profraw.ts takes the build relative to the repository only.
gen=build/wasm-gen
speed=.scratch/speed
for f in test.img {menu,settings,print}.state; do
    [[ -f $speed/$f ]] || { echo "$speed/$f is missing: run wasm/bench/prepare.sh" >&2; exit 2; }
done
src=${QEMU_SRC:-$(scripts/qemu-prepare.sh)}
tag=$(wasm/image.sh "$src")
export QEMU_SRC=$src CHECKS=${CHECKS:-0} PROFILE=none RELEASE=0

rm -rf "${gen:?}"
mkdir -p "$gen"
flags='-fprofile-generate -Wno-unused-command-line-argument
 -sEXPORTED_FUNCTIONS=_main,___llvm_profile_write_file'
flags=${flags//$'\n'/}
# The records of the profile keep qemu_daemon() alive, and Emscripten has no
# daemon(), so the first link fails. configure must not see the option that
# allows it: every function it asks for would seem to exist.
EMCC_EXTRA=$flags BUILD_DIR=$root/$gen wasm/build.sh >"$gen/build.log" 2>&1 || true
EMCC_EXTRA="$flags -sERROR_ON_UNDEFINED_SYMBOLS=0" BUILD_DIR=$root/$gen \
    wasm/build.sh >>"$gen/build.log" 2>&1 || { tail -n 20 "$gen/build.log" >&2; exit 1; }

# NAME, virtual seconds, saved machine
run() {
    SPAN=$2 LIMIT=1500 timeout 1600 bun wasm/test/profraw.ts "$gen" \
        "$speed/test.img" "$gen/$1.profraw" ${3:+"$3"} >"$gen/$1.log" 2>&1 ||
        { tail -n 20 "$gen/$1.log" >&2; return 1; }
}
run boot 60 &
boot=$!
failed=0
for s in menu settings print; do
    run "$s" 20 "$speed/$s.state" || failed=1
done
wait "$boot" || failed=1
[[ $failed = 0 ]] || exit 1

docker run --rm --user "$(id -u):$(id -g)" -v "$root/$gen:/w" "$tag" \
    /emsdk/upstream/bin/llvm-profdata merge -o /w/qemu.profdata \
    /w/boot.profraw /w/menu.profraw /w/settings.profraw /w/print.profraw
cp "$gen/qemu.profdata" "$out"
if [[ $out = "$pinned" ]]; then
    have=$(sha256sum <"$out")
    echo "${have%% *}" >wasm/profile.sha256
fi
ls -l "$out"
