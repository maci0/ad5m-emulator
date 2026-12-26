#!/usr/bin/env bash
# Makes what the measurements need, on a computer that has only this clone and
# a build in BUILD (default build/wasm): packages, Playwright's Chromium, the
# eboard bootloader, a disk with firmware 5.1.9 from the published release and
# the official package, and three saved machines: on the home screen, on the settings
# page with nothing moving, and 10 virtual s into a print. What is there already
# stays. Each state is loaded and its page checked, old ones too: until
# 2026-12-25 menu.state was the settings page.
# Usage: wasm/bench/prepare.sh      about 20 minutes, mostly the way to the print
# Output: .scratch/speed/{test.img,menu.state,settings.state,print.state}
# The printer starts with the options of a visitor's new one, or with START, see
# wasm/test/start-options.ts. They are noted in NAME.state.start; an old state
# with other options is an error.
# test.img.recipe names the recipe of the disk. A test.img of another recipe or without
# that note is an error: its boot area can be older than that of a visitor.
# Needs bun, node, sfdisk and debugfs. The files stay local.
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"
out=.scratch/speed
version=5.1.9
mkdir -p "$out"
export PLAYWRIGHT_BROWSERS_PATH=0 PATH=$PATH:/usr/sbin:/sbin

for d in web tools tests/e2e; do
    [[ -d $d/node_modules ]] || bun install --cwd "$d" --frozen-lockfile
done
if ! command -v chromium >/dev/null; then
    (cd tests/e2e && node node_modules/.bin/playwright install chromium)
fi
[[ -f build/iap/eboard_iap_64k.bin ]] || scripts/build-iap.sh

recipe=$(VERSION=$version bun -e '
    const { packs } = await Bun.file("web/src/disk/published-packs.json").json();
    console.log(packs.find((p) => p.version === process.env.VERSION).recipe.sha256);')
if [[ -f $out/test.img && $(cat "$out/test.img.recipe" 2>/dev/null) != "$recipe" ]]; then
    echo "$out/test.img is not from recipe ${recipe:0:8} of this tree. Move it and the *.state files away." >&2
    exit 1
fi
if [[ ! -f $out/test.img ]]; then
    cat >"$out/disk.ts" <<'TS'
const [root, dir, version] = process.argv.slice(2) as [string, string, string];
const l = await import(`${root}/tools/local.ts`);
const files = await l.getFiles(l.openSource(), version, dir);
console.log(await l.getDisk(files, dir));
TS
    bun "$out/disk.ts" "$root" "$root/$out" "$version"
    bun wasm/bench/no-password.ts "$out/disk-$version.img" "$out/test.img"
    echo "$recipe" >"$out/test.img.recipe"
fi

# NAME, EXTRA of printer.ts, page that the state has to show
state() {
    [[ -f $out/$1.state ]] || KEEP=$out/$1.state EXTRA=$2 LIMIT=1700 timeout 1800 \
        bun wasm/test/printer.ts "$out/test.img" 40,344 >"$out/$1.log" 2>&1 ||
        { rm -f "${out:?}/${1:?}.state"; tail -5 "$out/$1.log" >&2; return 1; }
    BUILD=${BUILD:-build/wasm} bun wasm/test/screen.ts "$out/$1.state" "$out/test.img" "$3"
}
state print print print &
one=$!
failed=0
state menu home home || failed=1
state settings '' settings || failed=1
wait "$one" || failed=1
ls -l "$out"
exit "$failed"
