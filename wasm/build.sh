#!/usr/bin/env bash
# Build qemu-system-arm for WebAssembly inside the emsdk container.
# Usage: wasm/build.sh [jit|tci]   default jit
# Output: build/wasm/ (jit) or build/wasm-tci/ (interpreter only).
# JOBS caps parallelism (default 8). QEMU_SRC skips the source preparation.
# PROFILE: file of wasm/pgo.sh, or "none". The build is optimised for what ran
# most in it and across files (LTO). Needs its own BUILD_DIR, or an empty one.
# Default: wasm/profile.profdata if wasm/profile.sha256 holds a SHA-256, else none.
# A file that is missing or has another SHA-256 than that ends the script. tci has
# no profile and wants "none" said where the default is another.
# CHECKS: 1 keeps the checks at each cast of a QEMU object and the trace points,
# which this build leaves out. The native build has them. A profile and the build
# that uses it need the same choice.
# RELEASE: 1 wants a decision in wasm/profile.sha256, a SHA-256 or the word
# "none", and an empty BUILD_DIR. It ends with an error, without output, if
# more than LIMIT functions do not fit the profile. The last line of the log says
# how many, and whether the build has a profile and LTO at all.
# EMCC_EXTRA: further flags for every compile and link, after QEMU's own. ninja
# does not see a change of it: give each set its own BUILD_DIR.
# The container sees the source as /src and the objects as /obj, and file names
# lose that prefix, so the output does not depend on where the build ran.
set -euo pipefail

variant=${1:-jit}
checks=${CHECKS:-0}
[[ $checks = [01] ]] || { echo "CHECKS is 0 or 1, not $checks" >&2; exit 2; }
release=${RELEASE:-0}
[[ $release = [01] ]] || { echo "RELEASE is 0 or 1, not $release" >&2; exit 2; }
# A profile of the same source fits every function, see docs/wasm.md.
limit=0
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
pin=$root/wasm/profile.sha256
profile=${PROFILE:-}
decided=
[[ ! -e $pin ]] || decided=$(<"$pin")
if [[ $release = 1 && -z $decided ]]; then
    echo "wasm/profile.sha256 is missing or empty: a release needs the SHA-256 of its profile there, or the word none" >&2
    exit 2
fi
if [[ $release = 1 && $profile = none && $decided != none ]]; then
    echo "PROFILE=none, but wasm/profile.sha256 names a profile: a release is built as decided there" >&2
    exit 2
fi
[[ -n $profile || ! -e $pin || $decided = none ]] || profile=$root/wasm/profile.profdata
[[ $profile != none ]] || profile=
if [[ -n $profile ]]; then
    hint="PROFILE=none builds without a profile, which gives another file"
    [[ $variant = jit ]] || { echo "The profile is for jit, not $variant: $hint" >&2; exit 2; }
    want=$(grep -sxE '[0-9a-f]{64}' "$pin") ||
        { echo "wasm/profile.sha256 holds no SHA-256: $hint" >&2; exit 2; }
    [[ -f $profile ]] || { echo "The profile $profile is missing: $hint" >&2; exit 2; }
    have=$(sha256sum <"$profile")
    have=${have%% *}
    [[ $have = "$want" ]] ||
        { echo "$profile is not the profile of this source: its SHA-256 is $have, not $want. $hint" >&2; exit 2; }
    echo "Build with the profile $have"
else
    echo "Build without a profile"
fi
src=${QEMU_SRC:-$("$root/scripts/qemu-prepare.sh")}
tag=$("$root/wasm/image.sh" "$src")

case $variant in
jit) out=${BUILD_DIR:-$root/build/wasm}; args=() ;;
tci) out=${BUILD_DIR:-$root/build/wasm-tci}; args=(--enable-tcg-interpreter) ;;
*) echo "unknown variant: $variant" >&2; exit 2 ;;
esac

[[ $checks = 1 ]] || args+=(--disable-qom-cast-debug --enable-trace-backends=nop)

obj=$out/obj
log=$obj/build.log
if [[ $release = 1 && -e $obj ]]; then
    echo "$obj is there: a release is built in an empty BUILD_DIR" >&2
    exit 2
fi
# Objects configured for other paths cannot be used again.
if [[ -f $obj/build.ninja ]] && ! grep -q ' \.\./src/' "$obj/build.ninja"; then
    rm -rf "${obj:?}"
fi
# Nor those of the other choice of CHECKS: configure does not run again.
if [[ -f $obj/build.ninja ]] &&
    [[ $checks != "$(grep -c '^#define CONFIG_QOM_CAST_DEBUG' "$obj/config-host.h")" ]]; then
    rm -rf "${obj:?}"
fi
mkdir -p "$obj"
# ninja does not see that the profile is another one and would keep the objects.
if [[ -f $obj/build.ninja ]] && ! cmp -s "${profile:-/dev/null}" "$obj/qemu.profdata" &&
    [[ -n $profile || -f $obj/qemu.profdata ]]; then
    echo "$out was built with another profile: use an empty BUILD_DIR" >&2
    exit 2
fi
if [[ -n $profile ]]; then
    cp "$profile" "$obj/qemu.profdata"
    # A function whose control flow changed since then loses its counts, and
    # the compiler says so. With the same control flow it keeps the old ones.
    EMCC_EXTRA="-fprofile-use=/obj/qemu.profdata -flto ${EMCC_EXTRA:-}"
fi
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
    -e EMCC_CFLAGS="-ffile-prefix-map=../src/= -ffile-prefix-map=/src/= ${EMCC_EXTRA:-}" \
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
    ' build "${args[@]}" | tee -a "$log"

# The log of all runs in this directory: ninja compiles only what changed. Stubs
# have the names of real functions, whose counts never fit them.
unfit=$(sed -nE 's/^.*warning: ([^ ]+): function control flow change detected \(hash mismatch\) ([^ ]+) Hash = [0-9]+ up to ([0-9]+) count discarded.*$/\3 \2 \1/p' "$log" |
    awk '$3 !~ /stub/ && !seen[$2, $3]++' | sort -rn)
count=$(grep -c . <<<"$unfit") || true
if [[ -n $profile && $count -gt 0 ]]; then
    echo "$count functions do not fit the profile. The highest counts that were lost:"
    head -n 5 <<<"$unfit"
fi
if [[ $release = 1 && $count -gt $limit ]]; then
    echo "The profile is of another source: $count functions do not fit, $limit may. Record it again with wasm/pgo.sh" >&2
    exit 1
fi

"$root/wasm/check-paths.sh" "$obj"/qemu-system-arm.{js,wasm}
cp "$obj"/qemu-system-arm.js "$obj"/qemu-system-arm.wasm "$out/"
ls -l "$out"/qemu-system-arm.*
if [[ -n $profile ]]; then
    echo "$out is built WITH the profile $have and LTO, $count functions do not fit"
else
    echo "$out is built WITHOUT a profile and LTO"
fi
