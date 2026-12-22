#!/bin/bash
# Build the system part with Linaro GCC 5.3.1. Runs inside the container.
set -euo pipefail
out=/work/br-out
ext=/work/br-external
mkdir -p "$HOME" "$out"
cat "$ext/configs/ad5m_stock_abi_defconfig" /tools/stock_abi.fragment \
    > "$out/defconfig.in"
make -C /work/vendor/buildroot O="$out" BR2_EXTERNAL="$ext" \
    BR2_DEFCONFIG="$out/defconfig.in" defconfig
make -C "$out"
make -C "$out" legal-info
