#!/usr/bin/env bash
# Build the boot area that may be published: our own loader and a U-Boot
# without the parts whose licence is unclear. See docs/bootchain-own.md.
#
# Usage: tools/bootchain/own/build.sh [--optee FILE] OUT_DIR
#   OUT_DIR gets boot-area.bin, env.bin and layout.json like ../build.sh, and
#   licences.md, the licence of every source file in the two programs.
#   With --optee the loader starts that program first, in the secure state, and
#   it starts U-Boot. Without, QEMU does its work. FILE comes from optee.sh.
#
#   AD5M_BOOT_CACHE  downloads, toolchain and build tree
#                    (default ~/.cache/ad5m-emulator/bootchain)
#   JOBS             parallel jobs (default 2)
#
# Needs a host C compiler and the tools checked below. No vendor file is read.
set -euo pipefail

own=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
here=$(dirname "$own")
optee=
if [[ ${1:-} == --optee && -f ${2:-} ]]; then
    optee=$(realpath "$2")
    shift 2
fi
[[ $# == 1 && $1 != -* ]] || { sed -n '5,18s/^# \?//p' "$0" >&2; exit 2; }
missing=()
for tool in bzip2 cc curl dtc make patch python3 xxd xz; do
    command -v "$tool" >/dev/null || missing+=("$tool")
done
((${#missing[@]} == 0)) || { echo "not installed: ${missing[*]}" >&2; exit 1; }
mkdir -p "$1"
out=$(cd "$1" && pwd)
cache=${AD5M_BOOT_CACHE:-$HOME/.cache/ad5m-emulator/bootchain}
jobs=${JOBS:-2}

dl=$cache/downloads tc=$cache/toolchains work=$cache/build/own
mkdir -p "$dl" "$tc" "$work"
# shellcheck source=tools/bootchain/fetch.sh
source "$here/fetch.sh"
# The archive that is published. Without it, make it from the original.
cut=u-boot-2018.05-fc662c13f3fd-cut.tar.bz2
if [[ ! -f $dl/$cut ]]; then
    fetch uboot-src.zip
    python3 -I "$own/source.py" "$dl/uboot-src.zip" "$dl/$cut"
fi
fetch "$cut"
toolchain gcc72.tar.xz
cross=$tc/gcc72/bin/arm-linux-gnueabi-

# A new tree whenever one of its inputs changed.
src=$work/u-boot
stamp=$(cat "$own"/{u-boot.patch,u-boot.config,ad5m.dts} "$dl/$cut" | sha256sum)
if [[ $(cat "$work/stamp" 2>/dev/null) != "$stamp" ]]; then
    rm -rf "$src" "$work/unpack" "$work/stamp"
    mkdir "$work/unpack"
    tar -xf "$dl/$cut" -C "$work/unpack"
    mv "$work"/unpack/* "$src"
    rmdir "$work/unpack"
    patch -s -d "$src" -p1 <"$own/u-boot.patch"
    cp "$own/ad5m.dts" "$src/arch/arm/dts/"
    cp "$own/u-boot.config" "$src/configs/ad5m_own_defconfig"
    # The vendor makefiles copy results to these two places.
    mkdir -p "$work/inst/bin"
    # Host tools: GCC 10 needs -fcommon, and mkimage wants PLAIN_VERSION
    # before the header that defines it exists.
    echo '#define PLAIN_VERSION "2018.05"' >"$work/host.h"
    echo "$stamp" >"$work/stamp"
fi
# On the command line, or the Makefile takes the date from a git log.
export MAKEFLAGS=
uboot_make() {
    nice -n 10 make -C "$src" SOURCE_DATE_EPOCH=1735689600 ARCH=arm "PWD=$src" "CROSS_COMPILE=$cross" \
        DTC="$(command -v dtc)" "LICHEE_CHIP_CONFIG_DIR=$work/inst" \
        "LICHEE_PLAT_OUT=$work/inst" -j"$jobs" \
        "HOSTCFLAGS=-O2 -fcommon -include $work/host.h" "$@"
}
echo "building U-Boot, log in $work/u-boot.log"
{ uboot_make ad5m_own_defconfig && uboot_make; } >"$work/u-boot.log" 2>&1 ||
    { tail -n 20 "$work/u-boot.log" >&2; exit 1; }

"${cross}gcc" -Os -Wall -Wextra -Werror -ffreestanding -nostdlib -marm \
    -mcpu=cortex-a7 -mfloat-abi=soft -fno-common -I"$src/include" \
    ${optee:+-DOPTEE} -T "$own/loader.ld" -Wl,--build-id=none -Wl,-Map="$work/loader.map" \
    -o "$work/loader.elf" "$own/start.S" "$own/loader.c" -lgcc
"${cross}objcopy" -O binary "$work/loader.elf" "$work/loader.bin"

python3 "$here/bootarea.py" own --loader "$work/loader.bin" \
    --uboot "$src/u-boot.bin" --env "$own/env.txt" --out "$out" \
    ${optee:+--optee "$optee"}
python3 "$own/licences.py" "$src" "${cross}readelf" "$out/licences.md"
[[ -z $optee ]] || cat "$(dirname "$optee")/licences.md" >>"$out/licences.md"
sha256sum "$out"/{boot-area.bin,env.bin}
