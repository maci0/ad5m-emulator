#!/bin/bash
# Build the system part with Linaro GCC 5.3.1. Runs inside the container.
set -euo pipefail
out=/work/br-out
mkdir -p "$HOME" "$out"
make -C /work/vendor/buildroot O="$out" \
    BR2_DEFCONFIG=/tools/buildroot_defconfig defconfig
make -C "$out"
make -C "$out" legal-info
