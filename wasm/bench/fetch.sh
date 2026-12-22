#!/usr/bin/env bash
# Fetch the public benchmark image: the Armbian kernel and the initramfs that
# QEMU's own functional tests use, plus S99bench as a second cpio segment.
# Output: .scratch/bench/{zImage,board.dtb,initrd.gz}
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
out=$root/.scratch/bench
deb_url=https://apt.armbian.com/pool/main/l/linux-6.18.65/linux-image-current-sunxi_26.11.4_armhf__6.18.65-S4700-D7c7d-P2865-C70ca-H4b9e-HKff8b-V014b-Bdf9b-CVEfee3-R448a.deb
deb_sum=2884801a24fa8da60b8ee07ec7650c1cc73571a4013c0bf4a986c136bd077715
ird_url=https://github.com/groeck/linux-build-test/raw/2eb0a73b5d5a28df3170c546ddaaa9757e1e0848/rootfs/arm/rootfs-armv7a.cpio.gz
ird_sum=2c8dbdb16ea7af2dfbcbea96044dde639fb07d09fd3c4fb31f2027ef71e55ddd

mkdir -p "$out"
get() { # url sha256 file
    [[ -f $3 ]] || { curl -fsSL -o "$3.part" "$1"; mv "$3.part" "$3"; }
    echo "$2  $3" | sha256sum -c --quiet -
}
get "$deb_url" "$deb_sum" "$out/kernel.deb"
get "$ird_url" "$ird_sum" "$out/rootfs.cpio.gz"

tmp=$(mktemp -d "$root/.scratch/bench-XXXXXX")
trap 'rm -rf "$tmp"' EXIT
bsdtar -xOf "$out/kernel.deb" 'data.tar*' >"$tmp/data.tar"
bsdtar -xOf "$tmp/data.tar" ./boot/vmlinuz-6.18.65-current-sunxi >"$out/zImage"
bsdtar -xOf "$tmp/data.tar" \
    ./usr/lib/linux-image-6.18.65-current-sunxi/sun8i-h3-orangepi-pc.dtb \
    >"$out/board.dtb"
install -D -m 755 "$root/wasm/bench/S99bench" "$tmp/add/etc/init.d/S99bench"
(cd "$tmp/add" && find . -mindepth 1 | cpio -o -H newc --quiet -R 0:0) |
    gzip -n >"$tmp/add.gz"
cat "$out/rootfs.cpio.gz" "$tmp/add.gz" >"$out/initrd.gz"
ls -l "$out"
