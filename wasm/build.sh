#!/usr/bin/env bash
# Build qemu-system-arm for WebAssembly inside the emsdk container.
# Usage: wasm/build.sh [jit|tci]   default jit
# Output: build/wasm/ (jit) or build/wasm-tci/ (interpreter only).
# JOBS caps parallelism (default 8). QEMU_SRC skips the source preparation.
set -euo pipefail

variant=${1:-jit}
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
src=${QEMU_SRC:-$("$root/scripts/qemu-prepare.sh")}
tag=$("$root/wasm/image.sh" "$src")

case $variant in
jit) out=${BUILD_DIR:-$root/build/wasm}; args=() ;;
tci) out=${BUILD_DIR:-$root/build/wasm-tci}; args=(--enable-tcg-interpreter) ;;
*) echo "unknown variant: $variant" >&2; exit 2 ;;
esac

obj=$out/obj
mkdir -p "$obj" "$root/.scratch/emcache"
mak=$src/configs/devices/arm-softmmu/ad5m-wasm.mak
drop='^$'
# a tree without our overlay, for comparisons
[[ -d $src/hw/arm/ad5m ]] || drop=AD5M
# Unchanged, it must keep its date, or meson runs again.
grep -v "$drop" "$root/wasm/devices.mak" | cmp -s - "$mak" ||
    grep -v "$drop" "$root/wasm/devices.mak" >"$mak"

docker run --rm --init --name "ad5m-wasm-build-$$" --user "$(id -u):$(id -g)" \
    -v "$root:$root" -v "$src:$src" -w "$obj" \
    -e EM_CACHE="$root/.scratch/emcache" -e HOME=/tmp -e JOBS="${JOBS:-8}" \
    -e SRC="$src" "$tag" bash -euo pipefail -c '
        if [[ ! -f build.ninja ]]; then
            emconfigure "$SRC/configure" --static --cpu=wasm64 \
                --target-list=arm-softmmu --without-default-features \
                --without-default-devices --with-devices-arm=ad5m-wasm \
                --enable-system --enable-fdt=internal --disable-tools \
                --disable-docs --disable-pie --disable-werror \
                --enable-wasm64-32bit-address-limit "$@"
        fi
        ninja -k0 -j"$JOBS" qemu-system-arm.js
    ' build "${args[@]}"

cp "$obj"/qemu-system-arm.js "$obj"/qemu-system-arm.wasm "$out/"
ls -l "$out"/qemu-system-arm.*
