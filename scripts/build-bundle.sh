#!/usr/bin/env bash
# Make the archive that runs the native printer without anything installed:
# build/ad5m-emulator-native-linux-x64.tar.gz.
# Usage: scripts/build-bundle.sh RELEASE_DIR
#   RELEASE_DIR has the base pack, recipe and bootloader that
#   web/src/disk/published-packs.json pins, from tools/verify/packs.ts stage.
# Run scripts/build-local.sh and scripts/build-bundle-qemu.sh first. The same
# input gives the same bytes.
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
from=${1:?usage: scripts/build-bundle.sh RELEASE_DIR}
name=ad5m-emulator-native-linux-x64
out=${OUT:-$root/build}
exe=${EXECUTABLE:-$root/build/ad5m-emulator}
qemu=${QEMU_DIR:-$root/build/bundle-qemu}

mkdir -p "$out"
work=$(mktemp -d "$out/bundle.XXXXXX")
trap 'rm -rf "$work"' EXIT
dir=$work/$name
mkdir "$dir"
# QEMU stays a program of its own: it is GPL-2.0-only as a whole, and
# ad5m-emulator with Bun in it goes only with version 3.
install -m 755 "$exe" "$dir/ad5m-emulator"
install -m 755 "$qemu/qemu-system-arm" "$qemu/qemu-img" "$dir/"
install -m 644 "$root/scripts/bundle/README.txt" "$dir/"
bun "$root/tools/bundle-files.ts" "$from" "$dir"
find "$dir" -type f ! -perm /111 -exec chmod 644 {} +
chmod 755 "$dir"

# gzip, since every tar takes it.
tar -C "$work" --sort=name --mtime=@1767225600 --owner=0 --group=0 --numeric-owner \
    --format=ustar -cf "$work/tar" "$name"
gzip -n -9 "$work/tar"
mv "$work/tar.gz" "$out/$name.tar.gz"
ls -l "$dir" "$out/$name.tar.gz"
sha256sum "$out/$name.tar.gz"
