#!/usr/bin/env bash
# Inspect configured compiler flags and build clean flag variants for 0240/0241.
# Run ONLY on a build VM (never locally).
# Usage: bash wasm/bench/flags.sh inspect [BUILD_DIR]
#        bash wasm/bench/flags.sh build VARIANT [BUILD_DIR]
# Variants:
#   base        no extra flags
#   memset16    inline up to 16 stores for memset/memcpy (non-LTO and LTO)
#   memset32    inline up to 32 stores for memset/memcpy (non-LTO and LTO)
#   memset8     inline up to 8 stores for memset/memcpy (non-LTO and LTO)
#   no-traps    -fno-trapping-math -fno-math-errno
#   no-prot     -fno-stack-protector -fomit-frame-pointer
#   emmalloc    -sMALLOC=emmalloc
#   simd128     -msimd128
#   no-autozero -ftrivial-auto-var-init=uninitialized
# Note: passes both -mllvm (non-LTO) and -Wl,-mllvm (LTO codegen in wasm-ld)
# only when LTO is enabled via PROFILE.
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

mode=${1:?usage: flags.sh inspect|build ...}
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)

case $mode in
inspect)
    dir=${2:-$root/build/wasm}
    ninja="$dir/obj/build.ninja"
    [[ -f $ninja ]] || { echo "missing $ninja" >&2; exit 2; }
    echo "=== meson / configure args ==="
    grep -m1 '^# ' "$ninja" || true
    echo "=== sample compile line (cputlb) ==="
    grep -m1 -E 'rule c_COMPILER|COMMAND =.*emcc' "$ninja" -A1 || true
    grep -E 'libsystem|cputlb\.c\.o:' "$ninja" -A4 | head -n 20 || true
    echo "=== link line ==="
    grep -E 'build qemu-system-arm\.js:' "$ninja" -A6 | head -n 20 || true
    echo "=== flag hits ==="
    for f in -O2 -O3 -flto -ftrivial-auto-var-init -fstack-protector \
             -fno-stack-protector -fomit-frame-pointer -fno-trapping-math \
             -fno-math-errno -mbulk-memory -msign-ext -mnontrapping-fptoint \
             -msimd128 -DNDEBUG G_DISABLE_ASSERT QOM_CAST_DEBUG \
             wasm-opt emmalloc dlmalloc; do
        count=$(grep -c -- "$f" "$ninja" || true)
        printf '%-28s %s\n' "$f" "$count"
    done
    ;;
build)
    variant=${2:?missing variant}
    out=${3:-$root/build/wasm-flag-$variant}
    lto=0
    if [[ -n ${PROFILE:-} && ${PROFILE:-} != none ]] ||
       [[ -z ${PROFILE:-} && -e $root/wasm/profile.sha256 ]]; then
        lto=1
    fi
    mllvm() {
        local flag=$1
        if [[ $lto = 1 ]]; then
            printf '%s ' "-Wl,-mllvm,$flag"
        else
            printf '%s ' "-mllvm $flag"
        fi
    }
    case $variant in
    base) extra="" ;;
    memset8) extra="$(mllvm -max-store-memset=8)$(mllvm -max-store-memcpy=8)" ;;
    memset16) extra="$(mllvm -max-store-memset=16)$(mllvm -max-store-memcpy=16)" ;;
    memset32) extra="$(mllvm -max-store-memset=32)$(mllvm -max-store-memcpy=32)" ;;
    no-traps) extra="-fno-trapping-math -fno-math-errno" ;;
    no-prot) extra="-fno-stack-protector -fomit-frame-pointer" ;;
    emmalloc) extra="-sMALLOC=emmalloc" ;;
    simd128) extra="-msimd128" ;;
    no-autozero) extra="-ftrivial-auto-var-init=uninitialized" ;;
    *) echo "unknown variant: $variant" >&2; exit 2 ;;
    esac
    # Extra flags override meson's default only when wasm/build.sh forwards
    # EMCC_EXTRA (present with perf/v12-build-hold / 23a8ef7).
    if ! grep -q 'EMCC_EXTRA' "$root/wasm/build.sh"; then
        echo "wasm/build.sh does not forward EMCC_EXTRA yet; apply 23a8ef7 first" >&2
        exit 2
    fi
    echo "Building $variant (lto=$lto) with EMCC_EXTRA='$extra' -> $out"
    rm -rf "${out:?}"
    EMCC_EXTRA=$extra BUILD_DIR=$out JOBS=${JOBS:-4} bash "$root/wasm/build.sh"
    sha256sum "$out/qemu-system-arm.wasm" "$out/qemu-system-arm.js"
    stat -c '%s %n' "$out/qemu-system-arm.wasm" "$out/qemu-system-arm.js"
    ;;
*)
    echo "unknown mode: $mode" >&2
    exit 2
    ;;
esac
