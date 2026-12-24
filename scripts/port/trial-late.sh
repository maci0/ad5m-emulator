#!/usr/bin/env bash
# Trial: what a late main loop, the mutex policy and the class of the threads cost.
# Usage: trial-late.sh QEMU_DIR WORK
# SPDX-License-Identifier: GPL-2.0-or-later
set -uo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
qemu=$1 work=$2
disk=$(bun "$here/disk.ts" "$work" | tail -n 1)
mcus=$(bun "$here/controllers.ts" "$work" | tail -n 1)
# NAME SWITCHES SECONDS [ARGUMENT...]
run() {
    local name=$1 on=$2 until=$3
    shift 3
    echo "=== $name"
    AD5M_ON=$on bun "$here/start.ts" --qemu "$qemu" --work "$work/run" --image "$disk" --mcus "$mcus" \
        --icount shift=0,sleep=on,align=on --arg=-global --arg=n32g455-tim.burst-us=200 \
        --until "$until" --mark 2.2 --limit 300 "$@" 2>&1 |
        grep -E '^(speed|count|processor|input)|rror' | sed "s/^/$name: /"
}
one() {
    case $1 in
        old) run old bound 8 --as-program ;;
        new) run new "" 8 --as-program ;;
        old-fair) run old-fair bound,fair 8 --as-program ;;
        new-fair) run new-fair fair 8 --as-program ;;
        old-class) run old-class bound,qos 8 --as-program ;;
        new-class) run new-class qos 8 --as-program ;;
        old-script) run old-script bound 8 ;;
        new-script) run new-script "" 8 ;;
        new-hs200) run new-hs200 "" 8 --as-program --machine emmc=hs200 ;;
    esac
}
for r in old new old-fair new-class old-script new-script old-class new-fair new-hs200 new old new-fair old-class new-script old-script new-class old-fair; do one "$r"; done
run inputs-new "" 40 --as-program --inputs
run inputs-old bound 40 --as-program --inputs
