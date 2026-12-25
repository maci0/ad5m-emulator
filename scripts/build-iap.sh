#!/usr/bin/env bash
# Build the eboard bootloader from firmware/eboard_iap.
# Usage: scripts/build-iap.sh [OUT_DIR] [CFLAGS...]
# Output: OUT_DIR/eboard_iap_64k.bin (default: build/iap), padded with 0xFF to
# the 64 KiB slot. The Arm toolchain is pinned and kept in the cache.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
name=gcc-arm-none-eabi-10.3-2021.10
url=https://developer.arm.com/-/media/Files/downloads/gnu-rm/10.3-2021.10/$name-x86_64-linux.tar.bz2
sha256=97dbb4f019ad1650b732faffcc881689cedc14e2b7ee863d390e0a41ef16c9a3

cache=${AD5M_CACHE:-$HOME/.cache/ad5m-emulator}/toolchains
bin=$cache/$name/bin
src=$root/firmware/eboard_iap
out=${1:-$root/build/iap}
(($#)) && shift

if [[ ! -x $bin/arm-none-eabi-gcc ]]; then
    mkdir -p "$cache"
    tmp=$(mktemp -d "$cache/tmp.XXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    echo "Downloading the compiler for the controller boards, 157 MB" >&2
    curl -fL --progress-bar --connect-timeout 30 --speed-limit 1000 --speed-time 60 \
        -o "$tmp/tc.tar.bz2" "$url"
    echo "$sha256  $tmp/tc.tar.bz2" | sha256sum -c --quiet -
    tar -xf "$tmp/tc.tar.bz2" -C "$tmp"
    # Another build may have put it there meanwhile. Then that one is used.
    mv "$tmp/$name" "$cache/" || [[ -x $bin/arm-none-eabi-gcc ]]
    rm -rf "$tmp"
fi

# Several builds may share OUT_DIR: only finished files appear there.
mkdir -p "$out"
work=$(mktemp -d "$out/tmp.XXXXXX")
trap 'rm -rf "$work"' EXIT
"$bin/arm-none-eabi-gcc" -mcpu=cortex-m4 -mfpu=fpv4-sp-d16 -mfloat-abi=softfp \
    -mthumb -Os -Wall -Wextra -Werror -ffunction-sections -fdata-sections \
    -fno-common -ffreestanding "$@" \
    -T "$src/eboard_iap.ld" -nostdlib -nostartfiles -Wl,--gc-sections \
    -Wl,--build-id=none "$src/eboard_iap.c" -lgcc -o "$work/eboard_iap.elf"
"$bin/arm-none-eabi-objcopy" -O binary "$work/eboard_iap.elf" "$work/eboard_iap.bin"
size=$(stat -c %s "$work/eboard_iap.bin")
{
    cat "$work/eboard_iap.bin"
    head -c $((65536 - size)) /dev/zero | tr '\0' '\377'
} >"$work/eboard_iap_64k.bin"
mv "$work"/eboard_iap* "$out/"
echo "$out/eboard_iap_64k.bin"
