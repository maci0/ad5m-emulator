#!/usr/bin/env bash
# Build qemu-system-arm with the ad5m machine for the host.
# Output: build/native/qemu-system-arm. JOBS caps parallelism (default 8).
# CHECKS: 1 keeps QOM cast checks and trace points, 0 leaves them out (default 0,
# matching wasm/build.sh). Changing CHECKS reconfigures BUILD_DIR.
# LTO: none (default), thin (clang), or full. Changing LTO needs an empty BUILD_DIR.
# PROFILE: optional clang .profdata file (or GCC profile dir). Needs an empty BUILD_DIR.
# EXTRA_CFLAGS / EXTRA_LDFLAGS: extra flags passed to configure on a fresh dir.
set -euo pipefail

checks=${CHECKS:-0}
[[ $checks = [01] ]] || { echo "CHECKS is 0 or 1, not $checks" >&2; exit 2; }
lto=${LTO:-none}
case $lto in
    none | thin | full) ;;
    *) echo "LTO is none, thin or full, not $lto" >&2; exit 2 ;;
esac
profile=${PROFILE:-}
[[ -z $profile || -e $profile ]] || { echo "PROFILE $profile is missing" >&2; exit 2; }
[[ -z $profile ]] || profile=$(realpath "$profile")
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
src=$("$root/scripts/qemu-prepare.sh")
out=${BUILD_DIR:-$root/build/native}

# Worktrees share compiled objects through ccache.
export CCACHE_BASEDIR=$root CCACHE_NOHASHDIR=1

if [[ -f $out/build.ninja && -f $out/config-host.h ]] &&
    [[ $checks != "$(grep -c '^#define CONFIG_QOM_CAST_DEBUG' "$out/config-host.h" || true)" ]]; then
    rm -rf "${out:?}"
fi
mkdir -p "$out"
cd "$out"
if [[ ! -f build.ninja ]]; then
    args=()
    cflags=${EXTRA_CFLAGS:-}
    ldflags=${EXTRA_LDFLAGS:-}
    [[ $checks = 1 ]] || args+=(--disable-qom-cast-debug --enable-trace-backends=nop)
    if [[ $lto = thin ]]; then
        cflags="${cflags:+$cflags }-flto=thin"
        ldflags="${ldflags:+$ldflags }-flto=thin"
    elif [[ $lto = full ]]; then
        cflags="${cflags:+$cflags }-flto"
        ldflags="${ldflags:+$ldflags }-flto"
    fi
    if [[ -n $profile ]]; then
        if [[ -d $profile ]]; then
            cflags="${cflags:+$cflags }-fprofile-use=$profile"
        else
            cflags="${cflags:+$cflags }-fprofile-use=$profile -Wno-profile-instr-out-of-date -Wno-profile-instr-unprofiled"
        fi
    fi
    [[ -z $cflags ]] || args+=("--extra-cflags=$cflags")
    [[ -z $ldflags ]] || args+=("--extra-ldflags=$ldflags")
    "$src/configure" --target-list=arm-softmmu --without-default-features \
        --enable-system --enable-tcg --enable-slirp --enable-fdt=internal \
        --enable-vnc --enable-png --enable-pixman --enable-tools \
        --disable-docs --disable-werror "${args[@]}"
fi
ninja -j"${JOBS:-8}" qemu-system-arm qemu-img qemu-io
