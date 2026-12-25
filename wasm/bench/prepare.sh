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
# Needs bun, node, sfdisk, debugfs and python3. The files stay local.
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

if [[ ! -f $out/test.img ]]; then
    cat >"$out/disk.ts" <<'TS'
const [root, dir, version] = process.argv.slice(2) as [string, string, string];
const l = await import(`${root}/tools/local.ts`);
const files = await l.getFiles(l.openSource(), version, dir);
console.log(await l.getDisk(files, dir));
TS
    bun "$out/disk.ts" "$root" "$root/$out" "$version"
    # The tests ask klippy on the console, so root gets no password.
    python3 -I - "$out" "$version" <<'PY'
import json, os, re, subprocess, sys
out, version = sys.argv[1:]
# libext2fs takes the time of its stamps from here (e2fsprogs 1.47). A recording
# needs the same bytes, so test.img must not depend on when it was made. The
# value is the start time of wasm/test/repeat.ts.
os.environ['E2FSPROGS_FAKE_TIME'] = '1798027200'
part = f'{out}/test.img.part'
run = lambda *a, **k: subprocess.run(a, check=True, capture_output=True,
                                     text=True, **k).stdout
run('cp', '--sparse=always', f'{out}/disk-{version}.img', part)
table = json.loads(run('sfdisk', '-J', part))['partitiontable']
root, = [p for p in table['partitions'] if p.get('name') == 'rootfs']
fs = f"{part}?offset={root['start'] * table.get('sectorsize', 512)}"
old = run('debugfs', '-R', 'cat /etc/shadow', fs)
new = re.sub(r'^root:[^:]*:', 'root::', old, flags=re.M)
with open(f'{out}/shadow', 'w') as f:
    f.write(new)
run('debugfs', '-w', '-f', '-', fs, input=(
    f'cd /etc\nrm shadow\nwrite {out}/shadow shadow\n'
    'sif shadow mode 0100600\nsif shadow uid 0\nsif shadow gid 0\n'))
if run('debugfs', '-R', 'cat /etc/shadow', fs) != new:
    sys.exit('the disk was not changed')
run('mv', part, f'{out}/test.img')
PY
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
