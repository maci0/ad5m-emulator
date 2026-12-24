#!/usr/bin/env bash
# Build the qemu-system-arm and qemu-img that ad5m-emulator downloads on Linux:
# static, so that they run on any Linux on x86-64, and with only what the ad5m
# machine needs. Takes whatever qemu/ holds.
# Output: build/bundle-qemu/{qemu-system-arm,qemu-img}.
# Needs docker. JOBS caps the compiler (default 8, or what the computer has),
# CPUS the container (as JOBS). Docker refuses more CPUs than there are.
# The container sees the source as /src and the objects as /obj, so the output
# does not depend on where the build ran.
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
src=${QEMU_SRC:-$("$root/scripts/qemu-prepare.sh")}
out=${BUILD_DIR:-$root/build/bundle-qemu}
cores=$(nproc)
jobs=${JOBS:-$((cores < 8 ? cores : 8))}
cpus=${CPUS:-$((jobs < cores ? jobs : cores))}

# A changed pin gives another tag, and so another image.
tag=ad5m-bundle-qemu:$(cat "$root/scripts/bundle/Dockerfile" "$root"/scripts/maths/* | sha256sum | cut -c1-12)
docker image inspect "$tag" >/dev/null 2>&1 ||
    docker build --build-arg "JOBS=$jobs" --cpu-period 100000 --cpu-quota "${jobs}00000" \
        -t "$tag" -f "$root/scripts/bundle/Dockerfile" "$root/scripts" >&2

obj=$out/obj
mkdir -p "$obj"
# The same devices as in the browser. Unchanged, the file must keep its date,
# or meson runs again.
mak=$src/configs/devices/arm-softmmu/ad5m-bundle.mak
cmp -s "$root/wasm/devices.mak" "$mak" || cp "$root/wasm/devices.mak" "$mak"

# The source tree links to the overlay by its path on the host.
docker run --rm --init --name "ad5m-bundle-build-$$" --user "$(id -u):$(id -g)" \
    --cpus "$cpus" -v "$src:/src" -v "$obj:/obj" -w /obj \
    -v "$root/qemu/overlay:$root/qemu/overlay:ro" \
    -e HOME=/tmp -e JOBS="$jobs" -e CFLAGS= \
    -e FLAGS="-ffile-prefix-map=../src/= -ffile-prefix-map=/src/= $(<"$root/scripts/maths/flags")" "$tag" nice -n 10 bash -euo pipefail -c '
        if [[ ! -f build.ninja ]]; then
            ../src/configure --static --target-list=arm-softmmu \
                --without-default-features --without-default-devices \
                --with-devices-arm=ad5m-bundle --enable-system --enable-tcg \
                --enable-slirp --enable-fdt=internal --enable-tools \
                --disable-docs --disable-werror --extra-cflags="$FLAGS" \
                --extra-ldflags="-Wl,--whole-archive $PREFIX/lib/libad5mmaths.a -Wl,--no-whole-archive -lm"
        fi
        ninja -j"$JOBS" qemu-system-arm qemu-img
        for f in qemu-system-arm qemu-img; do strip -o "$f.stripped" "$f"; done
    '

check=$(mktemp -d "$out/check.XXXXXX")
trap 'rm -rf "$check"' EXIT
for f in qemu-system-arm qemu-img; do
    # The text of a property in hw/core/qdev-properties-system.c, not a path.
    LC_ALL=C sed 's#unspecified/root/aux#unspecified/aux#' "$obj/$f.stripped" >"$check/$f"
    "$root/wasm/check-paths.sh" "$check/$f"
    # A library that it would load does not come with it.
    needs=$(readelf -l "$obj/$f.stripped")
    if [[ $needs == *INTERP* ]]; then
        echo "$f is not static" >&2
        exit 1
    fi
    install -m 755 "$obj/$f.stripped" "$out/$f"
done
ls -l "$out"/qemu-*
