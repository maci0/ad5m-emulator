#!/usr/bin/env bash
# Build and run maths.c. Usage: CC=... CFLAGS=... scripts/port/probe/maths.sh OUTDIR [RUNNER]
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
out=${1:?usage: scripts/port/probe/maths.sh OUTDIR [RUNNER]}
src=$root/qemu/overlay/hw/arm/ad5m
mkdir -p "$out"
# shellcheck disable=SC2086
${CC:-cc} -std=gnu11 -O2 ${CFLAGS-} -I"$root/tests/plant/shim" -I"$root/qemu/overlay/include" -I"$src" \
    "$root/scripts/port/probe/maths.c" "$src"/{plant-motion,plant-thermal,plant-sensors,tmc2209,adxl345}.c \
    -lm -o "$out/maths.exe"
cd "$out"
${2:-} ./maths.exe edges.txt | tr -d '\r' | tee results.txt
