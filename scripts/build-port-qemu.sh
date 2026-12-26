#!/usr/bin/env bash
# Build qemu-system-arm and qemu-img for Windows or macOS, each one file that
# needs nothing but the system. The devices are those of scripts/build-bundle-qemu.sh.
# Usage: scripts/build-port-qemu.sh windows-x64|macos-arm64|macos-x64
# Output: build/port-qemu/TARGET/{qemu-system-arm,qemu-img}, on Windows with .exe.
# windows-x64 is a cross build and needs docker. Both macOS targets are built on
# Apple silicon, macos-x64 as a cross build with the same tools. They need Xcode's command line tools and, from Homebrew:
# bash bison coreutils flock gpatch meson ninja pkgconf.
# The gnubin directory of coreutils has to be in front in PATH: realpath of macOS
# has no --relative-to.
# Also makes OUTPUT/maths, scripts/port/probe/maths.c with the same functions; its
# output has to be scripts/port/probe/expected.txt.
# JOBS caps the compiler (default 8, or what the computer has), CPUS the
# container (as JOBS).
# CHECKS: 1 keeps QOM cast checks and trace points, 0 leaves them out (default 0,
# matching wasm/build.sh).
# LTO: none (default), thin, or full (clang). Changing LTO needs an empty BUILD_DIR.
# PROFILE: optional clang .profdata file. Needs an empty BUILD_DIR.
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

checks=${CHECKS:-0}
[[ $checks = [01] ]] || { echo "CHECKS is 0 or 1, not $checks" >&2; exit 2; }
lto=${LTO:-none}
case $lto in
    none | thin | full) ;;
    *) echo "LTO is none, thin or full, not $lto" >&2; exit 2 ;;
esac
profile=${PROFILE:-}
[[ -z $profile || -f $profile ]] || { echo "PROFILE $profile is missing" >&2; exit 2; }
[[ -z $profile ]] || profile=$(realpath "$profile")
opt_cflags=""
opt_ldflags=""
if [[ $lto = thin ]]; then
    opt_cflags="-flto=thin"
    opt_ldflags="-flto=thin"
elif [[ $lto = full ]]; then
    opt_cflags="-flto"
    opt_ldflags="-flto"
fi
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
target=${1:-}
case $target in
    windows-x64) ;;
    macos-arm64 | macos-x64)
        [[ $(uname -sm) == "Darwin arm64" ]] ||
            { echo "$target is built on a Mac with Apple silicon" >&2; exit 2; } ;;
    *) echo "usage: scripts/build-port-qemu.sh windows-x64|macos-arm64|macos-x64" >&2; exit 2 ;;
esac
src=${QEMU_SRC:-$("$root/scripts/qemu-prepare.sh")}
out=${BUILD_DIR:-$root/build/port-qemu/$target}
cores=$(nproc)
jobs=${JOBS:-$((cores < 8 ? cores : 8))}
# The same source gives the same files: without the first, scripts of QEMU write
# functions in another order each time.
export PYTHONHASHSEED=0 SOURCE_DATE_EPOCH=0 ZERO_AR_DATE=1
obj=$out/obj
if [[ -f $obj/build.ninja && -f $obj/config-host.h ]] &&
    [[ $checks != "$(grep -c '^#define CONFIG_QOM_CAST_DEBUG' "$obj/config-host.h" || true)" ]]; then
    rm -rf "${obj:?}"
fi
mkdir -p "$obj"
mak=$src/configs/devices/arm-softmmu/ad5m-bundle.mak
cmp -s "$root/wasm/devices.mak" "$mak" || cp "$root/wasm/devices.mak" "$mak"

# As in scripts/build-bundle-qemu.sh, without --static.
options=(--target-list=arm-softmmu --without-default-features --without-default-devices
    --with-devices-arm=ad5m-bundle --enable-system --enable-tcg
    --enable-slirp --enable-fdt=internal --enable-tools --disable-docs --disable-werror)
[[ $checks = 1 ]] || options+=(--disable-qom-cast-debug --enable-trace-backends=nop)
# Equal numbers on every system: no joined multiply and add, and the functions of
# scripts/maths, which the compiler must not replace.
maths=$(<"$root/scripts/maths/flags")

models=("$root"/qemu/overlay/hw/arm/ad5m/{plant-motion,plant-thermal,plant-sensors,tmc2209,adxl345}.c)
includes=("-I$root/tests/plant/shim" "-I$root/qemu/overlay/include" "-I$root/qemu/overlay/hw/arm/ad5m")

# Last, after all is made, so that a trial can still start what fails here:
# nothing of the build computer in the programs.
check_paths() {
    for f in "$@"; do
        # The text of a property in hw/core/qdev-properties-system.c, not a path.
        LC_ALL=C sed 's#unspecified/root/aux#unspecified/aux#' "$f" >"$check/$(basename "$f")"
    done
    "$root/wasm/check-paths.sh" "$check"/*
}
check=$(mktemp -d "$out/check.XXXXXX")
trap 'rm -rf "$check"' EXIT

if [[ $target == macos-* ]]; then
    # The oldest system that the programs start on.
    oldest=13.0
    export MACOSX_DEPLOYMENT_TARGET=$oldest CFLAGS="-mmacosx-version-min=$oldest" LDFLAGS="-mmacosx-version-min=$oldest"
    prefix=$out/libs
    arch=arm64 host='' cc=clang cross=()
    if [[ $target == macos-x64 ]]; then
        # Scripts, not links: the tools of Xcode go by the name they are called with.
        arch=x86_64 host=x86_64-apple-darwin cc=$host-clang
        cross=("--cross-prefix=$host-" --cpu=x86_64 --host-cc=clang "--cxx=$host-clang++")
        mkdir -p "$out/cross"
        for tool in clang clang++; do
            printf '#!/bin/sh\nexec %s -arch x86_64 -mmacosx-version-min=%s "$@"\n' "$tool" "$oldest" >"$out/cross/$host-$tool"
        done
        for tool in ar ranlib nm strip ld; do
            printf '#!/bin/sh\nexec %s "$@"\n' "$tool" >"$out/cross/$host-$tool"
        done
        chmod +x "$out"/cross/*
        export PATH="$out/cross:$PATH"
    fi
    recipe=$(cat "$root/scripts/port/libs.sh" "$root"/scripts/maths/* "$root"/scripts/port/macos/* | sha256sum | cut -c1-12)
    if [[ ! -f $prefix/$recipe ]]; then
        rm -rf "$prefix" "$obj"
        mkdir -p "$obj"
        mkdir -p "$out/libs-work"
        cp "$root/scripts/port/macos/cross.ini" "$out/libs-work/"
        PREFIX=$prefix HOST=$host CC=clang JOBS=$jobs "$root/scripts/port/libs.sh" "$out/libs-work"
        # shellcheck disable=SC2086
        $cc $CFLAGS -O2 -c "$root/scripts/port/macos/no-browser.c" -o "$prefix/lib/no-browser.o"
        printf '#!/bin/sh\nexec pkg-config --static "$@"\n' >"$prefix/pkg-config"
        chmod +x "$prefix/pkg-config"
        touch "$prefix/$recipe"
    fi
    rel=$(realpath --relative-to="$obj" "$src")
    cd "$obj"
    # -S: no table of the object files. It has their full paths, and the UUID of
    # the program is a hash over it. The names of the functions stay.
    if [[ ! -f build.ninja ]]; then
        mac_profile=""
        [[ -z $profile ]] || mac_profile=" -fprofile-use=$profile -Wno-profile-instr-out-of-date -Wno-profile-instr-unprofiled"
        PKG_CONFIG=$prefix/pkg-config PKG_CONFIG_LIBDIR=$prefix/lib/pkgconfig \
            "$src/configure" --cc="$cc" ${cross[@]+"${cross[@]}"} "${options[@]}" \
            --extra-cflags="$maths $CFLAGS -ffile-prefix-map=$rel/= -ffile-prefix-map=$src/= -ffile-prefix-map=$prefix/=${opt_cflags:+ $opt_cflags}$mac_profile" \
            --extra-ldflags="$LDFLAGS${opt_ldflags:+ $opt_ldflags} -Wl,-S -Wl,-reproducible -Wl,-map,link.map $prefix/lib/no-browser.o -Wl,-force_load,$prefix/lib/libad5mmaths.a"
    fi
    for f in qemu-system-arm qemu-img; do
        nice -n 10 ninja -j"$jobs" "$f"
        # For the list of licences: what the linker took from which library.
        # The map also has the text of the program, which is not all UTF-8.
        if [[ link.map -nt $out/$f.parts ]]; then
            LC_ALL=C sed -n '/^# Object files:/,/^# Sections:/s/^\[ *[0-9]*\] //p' link.map |
                LC_ALL=C sed -nE 's#^.*/(lib[^/]*\.(a|tbd|dylib)[^/]*)$#\1#p' | LC_ALL=C sort -u >"$out/$f.parts"
        fi
        echo "$f has parts of:"
        LC_ALL=C sed 's/[([].*//' "$out/$f.parts" | LC_ALL=C sort | LC_ALL=C uniq -c
        strip -o "$f.stripped" "$f"
        # Last, since each change makes the signature void. Without one arm64 does not start it.
        codesign --force --sign - --identifier "$f" "$f.stripped"
        codesign --verify --strict "$f.stripped"
        [[ $(lipo -archs "$f.stripped") == "$arch" ]] || { echo "$f is not for $arch" >&2; exit 1; }
        # Only libraries of macOS itself.
        if otool -L "$f.stripped" | tail -n +2 | grep -vE '^[[:space:]](/usr/lib/|/System/Library/)'; then
            echo "$f needs a library that is not part of macOS" >&2
            exit 1
        fi
        made_for=$(otool -l "$f.stripped" | awk '$1 == "minos" || seen && $1 == "version" { print $2; exit } /LC_VERSION_MIN_MACOSX/ { seen = 1 }')
        [[ $made_for == "$oldest" ]] || { echo "$f needs macOS $made_for, not $oldest" >&2; exit 1; }
        install -m 755 "$f.stripped" "$out/$f"
    done
    # shellcheck disable=SC2086
    $cc $CFLAGS -std=gnu11 -O2 $maths "${includes[@]}" "$root/scripts/port/probe/maths.c" "${models[@]}" \
        "$prefix/lib/libad5mmaths.a" -o "$out/maths"
    # The packages of Homebrew have no pinned version: write down what was used.
    {
        sw_vers
        echo "SDK $(xcrun --show-sdk-version), minimum macOS $oldest, for $arch"
        clang --version | head -n 1
        ld -v 2>&1 | head -n 1
        echo "meson $("$obj/pyvenv/bin/meson" --version) for QEMU, $(meson --version) for the libraries"
        echo "ninja $(ninja --version)"
        python3 --version
    } | tee "$out/tools.txt"
    sha256sum "$out"/qemu-{system-arm,img}
    check_paths "$out"/qemu-{system-arm,img}
    exit 0
fi

cpus=${CPUS:-$((jobs < cores ? jobs : cores))}
tag=ad5m-port-qemu:$(cd "$root/scripts" && cat port/Dockerfile port/libs.sh maths/* port/windows/{cross.ini,utf8.rc,utf8.manifest} | sha256sum | cut -c1-12)
docker image inspect "$tag" >/dev/null 2>&1 ||
    docker build --build-arg "JOBS=$jobs" --cpu-period 100000 --cpu-quota "${jobs}00000" \
        -t "$tag" -f "$root/scripts/port/Dockerfile" "$root/scripts" >&2

win_mounts=()
win_flags="$maths -I/port-include -DLIBSLIRP_STATIC -ffile-prefix-map=../src/= -ffile-prefix-map=/src/=${opt_cflags:+ $opt_cflags}"
if [[ -n $profile ]]; then
    win_mounts=(-v "$(realpath "$profile"):/profile.profdata:ro")
    win_flags="$win_flags -fprofile-use=/profile.profdata -Wno-profile-instr-out-of-date -Wno-profile-instr-unprofiled"
fi
# The source tree links to the overlay by its path on the host.
docker run --rm --init --name "ad5m-port-build-$$" --user "$(id -u):$(id -g)" \
    --cpus "$cpus" -v "$src:/src" -v "$obj:/obj" -w /obj \
    -v "$root/qemu/overlay:$root/qemu/overlay:ro" \
    -v "$root/scripts/port/windows/include:/port-include:ro" \
    ${win_mounts[@]+"${win_mounts[@]}"} \
    -e HOME=/tmp -e JOBS="$jobs" -e PYTHONHASHSEED -e SOURCE_DATE_EPOCH \
    -e OPTIONS="${options[*]}" -e FLAGS="$win_flags" -e OPT_LDFLAGS="$opt_ldflags" \
    "$tag" nice -n 10 bash -euo pipefail -c '
        if [[ ! -f build.ninja ]]; then
            PKG_CONFIG=pkg-config PKG_CONFIG_LIBDIR=$PREFIX/lib/pkgconfig \
            ../src/configure --cross-prefix="$HOST-" --cc="$HOST-clang" --cxx="$HOST-clang++" --static $OPTIONS \
                --extra-cflags="$FLAGS" \
                --extra-ldflags="${OPT_LDFLAGS:+$OPT_LDFLAGS }$PREFIX/lib/utf8.o -Wl,--no-insert-timestamp -Wl,--whole-archive $PREFIX/lib/libad5mmaths.a -Wl,--no-whole-archive"
        fi
        ninja -j"$JOBS" qemu-system-arm.exe qemu-img.exe
        # Thread-local variables of Windows, not a function call for each access.
        if "$HOST-nm" qemu-system-arm.exe | grep -q __emutls_v; then
            echo "qemu-system-arm has emulated thread-local variables" >&2
            exit 1
        fi
        for f in qemu-system-arm qemu-img; do "$HOST-strip" -o "$f.stripped.exe" "$f.exe"; done
        for f in qemu-system-arm qemu-img; do
            "$HOST-objdump" -p "$f.stripped.exe" | sed -n "s/^\tDLL Name: //p" | sort -u >"$f.dlls"
        done
    '

for f in qemu-system-arm qemu-img; do
    # Only libraries of Windows itself.
    if grep -viE '^(api-ms-win-.*|kernel32|user32|advapi32|ws2_32|winmm|iphlpapi|shell32|ole32|shlwapi|dnsapi|pathcch|synchronization|gdi32|bcrypt|ntdll)\.dll$' "$obj/$f.dlls"; then
        echo "$f needs a library that is not part of Windows" >&2
        exit 1
    fi
    install -m 755 "$obj/$f.stripped.exe" "$out/$f.exe"
done
docker run --rm --init --name "ad5m-port-maths-$$" --user "$(id -u):$(id -g)" --cpus "$cpus" \
    -v "$root:$root:ro" -v "$out:$out" -e MATHS="$maths" "$tag" bash -euo pipefail -c '
        "$HOST-gcc" -std=gnu11 -O2 -static $MATHS "${@:2}" "$PREFIX/lib/libad5mmaths.a" -o "$1"
    ' - "$out/maths.exe" "${includes[@]}" "$root/scripts/port/probe/maths.c" "${models[@]}"
sha256sum "$out"/qemu-*.exe
check_paths "$out"/qemu-*.exe
