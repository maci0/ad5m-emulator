#!/usr/bin/env bash
# Build qemu-system-arm with the ad5m machine for the host.
# Output: build/native/qemu-system-arm. JOBS caps parallelism (default 8).
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
src=$("$root/scripts/qemu-prepare.sh")
out=${BUILD_DIR:-$root/build/native}

# Worktrees share compiled objects through ccache.
export CCACHE_BASEDIR=$root CCACHE_NOHASHDIR=1

mkdir -p "$out"
cd "$out"
if [[ ! -f build.ninja ]]; then
    "$src/configure" --target-list=arm-softmmu --without-default-features \
        --enable-system --enable-tcg --enable-slirp --enable-fdt=internal \
        --enable-vnc --enable-png --enable-pixman --enable-tools \
        --disable-docs --disable-werror
fi
ninja -j"${JOBS:-8}" qemu-system-arm qemu-img qemu-io
