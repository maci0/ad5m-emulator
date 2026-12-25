#!/usr/bin/env bash
# Build qemu-system-arm for WebAssembly inside the emsdk container.
# Usage: wasm/build.sh [jit|tci]   default jit
# Output: build/wasm/ (jit) or build/wasm-tci/ (interpreter only).
# JOBS caps parallelism (default 8). QEMU_SRC skips the source preparation.
# CHECKS=1 keeps the checks at each cast of a QEMU object and the trace points,
# which this build leaves out. The native build has them.
# The container sees the source as /src and the objects as /obj, and file names
# lose that prefix, so the output does not depend on where the build ran.
set -euo pipefail

variant=${1:-jit}
checks=${CHECKS:-0}
[[ $checks = [01] ]] || { echo "CHECKS is 0 or 1, not $checks" >&2; exit 2; }
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
src=${QEMU_SRC:-$("$root/scripts/qemu-prepare.sh")}
tag=$("$root/wasm/image.sh" "$src")

case $variant in
jit) out=${BUILD_DIR:-$root/build/wasm}; args=() ;;
tci) out=${BUILD_DIR:-$root/build/wasm-tci}; args=(--enable-tcg-interpreter) ;;
*) echo "unknown variant: $variant" >&2; exit 2 ;;
esac

[[ $checks = 1 ]] || args+=(--disable-qom-cast-debug --enable-trace-backends=nop)

obj=$out/obj
# Objects configured for other paths cannot be used again.
if [[ -f $obj/build.ninja ]] && ! grep -q ' \.\./src/' "$obj/build.ninja"; then
    rm -rf "$obj"
fi
# Nor those of the other choice of CHECKS: configure does not run again.
if [[ -f $obj/build.ninja ]] &&
    [[ $checks != "$(grep -c '^#define CONFIG_QOM_CAST_DEBUG' "$obj/config-host.h")" ]]; then
    rm -rf "${obj:?}"
fi
mkdir -p "$obj"
mak=$src/configs/devices/arm-softmmu/ad5m-wasm.mak
drop='^$'
# a tree without our overlay, for comparisons
[[ -d $src/hw/arm/ad5m ]] || drop=AD5M
# Unchanged, it must keep its date, or meson runs again.
grep -v "$drop" "$root/wasm/devices.mak" | cmp -s - "$mak" ||
    grep -v "$drop" "$root/wasm/devices.mak" >"$mak"

# The source tree links to the overlay by its path on the host. The cross file
# of QEMU overrides --extra-cflags, so the flags go to emcc. decodetree.py
# writes sets in hash order.
docker run --rm --init --name "ad5m-wasm-build-$$" --user "$(id -u):$(id -g)" \
    -v "$src:/src" -v "$obj:/obj" -w /obj \
    -v "$root/qemu/overlay:$root/qemu/overlay:ro" \
    -e EMCC_CFLAGS="-ffile-prefix-map=../src/= -ffile-prefix-map=/src/=" \
    -e PYTHONHASHSEED=0 -e HOME=/tmp -e JOBS="${JOBS:-8}" "$tag" bash -euo pipefail -c '
        if [[ ! -f build.ninja ]]; then
            emconfigure ../src/configure --static --cpu=wasm64 \
                --target-list=arm-softmmu --without-default-features \
                --without-default-devices --with-devices-arm=ad5m-wasm \
                --enable-system --enable-fdt=internal --disable-tools \
                --disable-docs --disable-pie --disable-werror \
                --enable-wasm64-32bit-address-limit "$@"
        fi
        ninja -k0 -j"$JOBS" qemu-system-arm.js
    ' build "${args[@]}"

"$root/wasm/check-paths.sh" "$obj"/qemu-system-arm.{js,wasm}
cp "$obj"/qemu-system-arm.js "$obj"/qemu-system-arm.wasm "$out/"
ls -l "$out"/qemu-system-arm.*
