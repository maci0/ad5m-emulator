#!/usr/bin/env bash
# The plant models give the same bits with and without FMA, and those of the
# other systems (scripts/port/probe/expected.txt). Needs docker, a processor with
# FMA, and the image that scripts/build-bundle-qemu.sh made.
# Usage: scripts/maths/test.sh IMAGE
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
grep -qw fma /proc/cpuinfo || { echo "this processor has no FMA" >&2; exit 2; }
docker run --rm --init -v "$root:/r:ro" "${1:?usage: scripts/maths/test.sh IMAGE}" bash -euo pipefail -c '
    ad5m=/r/qemu/overlay/hw/arm/ad5m
    build() {
        out=$1; shift
        gcc -std=gnu11 -O2 -static $(</r/scripts/maths/flags) -I/r/tests/plant/shim -I/r/qemu/overlay/include -I$ad5m \
            /r/scripts/port/probe/maths.c $ad5m/{plant-motion,plant-thermal,plant-sensors,tmc2209,adxl345}.c "$@" -lm -o "/tmp/$out"
    }
    build ours /opt/static/lib/libad5mmaths.a
    build debian
    off=glibc.cpu.hwcaps=-FMA,-AVX2
    cd /tmp
    ./ours >ours.fma & GLIBC_TUNABLES=$off ./ours >ours.plain &
    ./debian >debian.fma & GLIBC_TUNABLES=$off ./debian >debian.plain &
    wait
    for f in ours.fma ours.plain; do diff /r/scripts/port/probe/expected.txt $f; echo "$f: as expected"; done
    # Without this the two runs above would prove nothing.
    if cmp -s debian.fma debian.plain; then echo "FMA could not be turned off" >&2; exit 1; fi
    echo "library of Debian: with and without FMA differ in"
    diff debian.fma debian.plain | grep "^<" || true
    diff /r/scripts/port/probe/expected.txt debian.plain >/dev/null && echo "library of Debian without FMA: as expected" || echo "library of Debian without FMA: differs from ours"
'
