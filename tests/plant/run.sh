#!/usr/bin/env bash
# Build the plant models for the host and run every case in parallel.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
src=$root/qemu/overlay/hw/arm/ad5m
out=$root/.scratch/plant-tests
mkdir -p "$out"
${CC:-cc} -std=gnu11 -O2 -g -Wall -Wextra -Wno-unused-parameter \
    -Wno-sign-compare -Wno-missing-field-initializers \
    -fsanitize=address,undefined -fno-sanitize-recover=undefined \
    -I"$root/tests/plant/shim" -I"$root/qemu/overlay/include" -I"$src" \
    "$root/tests/plant/test_models.c" \
    "$src"/{plant-motion,plant-thermal,plant-sensors,tmc2209,adxl345}.c \
    -lm -o "$out/test_models"
cases=(thermistor tmc motion limits polling deposit heat sensors adxl)
printf '%s\n' "${cases[@]}" |
    xargs -P 4 -I{} nice -n 10 timeout 60 "$out/test_models" {}
${CC:-cc} -shared -fPIC -O2 -Wall -Wextra -I"$root/qemu/overlay/include" \
    -o "$out/vclock.so" "$root/tests/plant/vclock.c"
VCLOCK=$out/vclock.so bun test "$root/tests/plant/vclock.test.ts"
