#!/usr/bin/env bash
# Trial of patch 0169 in the program itself, with a QEMU that has 0199-trial.patch.
# Usage: trial-program.sh program PROGRAM PARTS   from power on to the home screen:
#            old, repaired, repaired, old, then a table. Ends with 1 if a run fails
#        trial-program.sh late QEMU_DIR WORK      late.ts with both
# The runs hold files of FlashForge in TMPDIR: no artifact, no cache.
# SPDX-License-Identifier: GPL-2.0-or-later
set -uo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
[[ $# == 3 ]] || { echo 'usage: trial-program.sh program PROGRAM PARTS | late QEMU_DIR WORK' >&2; exit 2; }
failed=0

program() {
    local logs n=0 on name home counts table=''
    logs=$(mktemp -d)
    for on in bound '' '' bound; do
        n=$((n + 1))
        name=${on:+old} name=${name:-repaired}
        counts=$logs/$n.counts
        echo "=== the program, ${on:-repaired}"
        AD5M_TRIAL_FIRST=1 AD5M_ON=$on AD5M_COUNTS=$counts \
            bun "$root/tools/verify/try-native.ts" "$1" "$2" 2>&1 | tee "$logs/$n.log" || { failed=1; name+=' FAILED'; }
        home=$(sed -n 's/^ok  the home screen, //p' "$logs/$n.log")
        # The counts say which of the two really ran.
        if ! grep -qxF "count: on '$on'" "$counts" 2>/dev/null; then failed=1; name+=' NO COUNTS'; fi
        table+="$n | $name | ${home:-no home screen} | $(sed -n 's/^count: cpu_exec //p' "$counts" 2>/dev/null) | $(sed -n 's/^count: empty //p' "$counts" 2>/dev/null)"$'\n'
        sed 's/^count: /  /' "$counts" 2>/dev/null
    done
    printf '\nrun | QEMU | from power on to the home screen | rounds | of them empty\n%s' "$table"
}

late() {
    local out usual
    if [[ $(uname -s) == Darwin ]]; then
        codesign -dv "$1/qemu-system-arm" 2>&1 | grep -E 'flags|Signature'
        nm -u "$1/qemu-system-arm" | grep -E '_(select|poll|ppoll|pthread_mutex_lock)'
    fi
    echo '=== late main loop, repaired'
    out=$(AD5M_ON='' bun "$root/scripts/port/late.ts" --qemu "$1" --work "$2" 2>&1) || failed=1
    echo "$out"
    usual=$(sed -n 's/^main loop 0 ms late: .* times, \([0-9]*\) locks.*/\1/p' <<<"$out")
    echo '=== late main loop, old'
    AD5M_ON=bound bun "$root/scripts/port/late.ts" --qemu "$1" --work "$2" --fails ${usual:+--usual "$usual"} 2>&1 || failed=1
}

case $1 in
    program | late) "$@" ;;
    *) echo "no $1" >&2; exit 2 ;;
esac
exit "$failed"
