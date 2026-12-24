#!/usr/bin/env bash
# Make tools/local.ts one executable for Linux x86-64: build/ad5m-emulator.
# It contains the built page, web/src/disk/published-packs.json as it is now,
# and the licences. Needs the Bun version below; the bytes depend on it.
# bun compile builds only for the system it runs on.
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
want=1.5.0
[[ $(bun --version) == "$want" ]] || { echo "needs Bun $want, found $(bun --version)" >&2; exit 1; }

cd "$root"
app=build/local-app
out=${OUT:-build/ad5m-emulator}

bun install --frozen-lockfile --cwd web
# bun compile reads the types there.
bun install --frozen-lockfile --cwd tools
rm -rf "$app"
mkdir -p "$app"
(cd web && bun x vite build --config ../tools/local-site.config.ts --outDir "../$app/site" --emptyOutDir --logLevel error)
cp web/src/disk/published-packs.json "$app/"
cp tools/local-licences.txt "$app/licences.txt"
cp tools/native-parts.json "$app/"
bun tools/parts-licences.ts "$app/licences-parts.txt"
# QEMU is GPL-2.0-only as a whole and Bun has parts under Apache-2.0: they must
# not be in one file. The program downloads QEMU. The page has no other .wasm.
if find "$app" \( -iname '*.wasm' -o -iname 'qemu-system*' \) | grep . >&2 ||
    LC_ALL=C grep -rlaP '\x00asm\x01\x00\x00\x00' "$app" >&2; then
    echo "QEMU must not be in this file" >&2
    exit 1
fi
# The executable keeps the times of the files inside, and their order. With both
# fixed, the same input gives the same bytes.
find "$app" -exec touch -d @0 {} +
assets=()
while IFS= read -r file; do assets+=(--asset "$file"); done < <(find "$app" -type f | LC_ALL=C sort)

# The warnings about files that are not inside belong to starts from a clone.
bun compile --trim --minify "${assets[@]}" \
    tools/local-executable.ts --outfile "$out"

# /$bunfs/root/ is the directory inside the executable. Bun compares with it in
# machine code, 8 bytes at a time, so "fs/root/" also stands before an opcode.
# A planted path of each kind shows that the check still finds the others.
check=$(mktemp -p build)
trap 'rm -f "$check"' EXIT
# shellcheck disable=SC2016
LC_ALL=C sed -e 's#/$bunfs/root/#/bunfs/#g' -e 's#\([^/]\)fs/root/\([HI]\)#\1fs/\2#g' "$out" >"$check"
wasm/check-paths.sh "$check"
for planted in /root/planted/file /home/planted/file "$root/file"; do
    printf '\0%s\0' "$planted" | cat "$check" - >"$check.planted"
    if wasm/check-paths.sh "$check.planted" 2>/dev/null; then rm "$check.planted"; echo "check-paths.sh misses $planted" >&2; exit 1; fi
    rm "$check.planted"
done
ls -l "$out"
sha256sum "$out"
