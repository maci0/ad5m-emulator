#!/usr/bin/env bash
# Build the boot area of the eMMC image from source: boot0, both TOC1
# packages (U-Boot, OP-TEE, device tree) and the U-Boot environment.
#
# Usage: tools/bootchain/build.sh OUT_DIR
#   OUT_DIR gets boot-area.bin, env.bin and layout.json (see bootarea.py).
#
#   AD5M_DECOMP      checkout of ad5m-decomp, only cloned from
#                    (default ~/Projects/ad5m-decomp)
#   AD5M_BOOT_CACHE  downloads, toolchains and build trees
#                    (default ~/.cache/ad5m-emulator/bootchain)
#   JOBS             parallel jobs (default 2)
#
# Archives are listed with their SHA-256 in sources.tsv. Linaro no longer
# serves GCC 5.3.1; put that archive into $AD5M_BOOT_CACHE/downloads by hand.
# Every output is compared with the hash of the stock part. A difference ends
# the build.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
[[ $# == 1 && $1 != -* ]] || { sed -n '5,17s/^# \?//p' "$0" >&2; exit 2; }
out=$1
decomp=${AD5M_DECOMP:-$HOME/Projects/ad5m-decomp}
cache=${AD5M_BOOT_CACHE:-$HOME/.cache/ad5m-emulator/bootchain}
export JOBS=${JOBS:-2} MAKEFLAGS=
export BUILD_JOBS=$JOBS

# The boot0 patch and the OP-TEE sources only match their archives at EXACT;
# later commits edited them. The board data only exists at BOARD.
EXACT=ae6640a3bdf45433b723dfb6fa3a4b0652950b20
BOARD=d39b115ef4d83f279d2498d8c774b8bce77a921e

dl=$cache/downloads tc=$cache/toolchains work=$cache/build
mkdir -p "$dl" "$tc" "$work"

while IFS=$'\t' read -r sha name urls; do
    [[ $sha == \#* ]] && continue
    if [[ ! -f $dl/$name ]]; then
        [[ $urls != - ]] || { echo "missing: $dl/$name ($sha)" >&2; exit 1; }
        rm -f "$dl/$name.part"
        for url in $urls; do
            curl -fsSL --max-time 900 "$url" >>"$dl/$name.part"
        done
        echo "$sha  $dl/$name.part" | sha256sum -c --quiet -
        mv "$dl/$name.part" "$dl/$name"
    fi
    echo "$sha  $dl/$name" | sha256sum -c --quiet -
done <"$here/sources.tsv"

for name in gcc46.tar.bz2 gcc53.tar.xz gcc72.tar.xz; do
    dir=$tc/${name%%.*}
    if [[ ! -d $dir ]]; then
        rm -rf "$dir.part"
        mkdir "$dir.part"
        tar -xf "$dl/$name" -C "$dir.part" --strip-components=1
        mv "$dir.part" "$dir"
    fi
done
gcc46=$tc/gcc46/bin/arm-linux-gnueabi-
gcc53=$tc/gcc53/bin/arm-linux-gnueabi-
gcc72=$tc/gcc72/bin/arm-linux-gnueabi-

tree() {
    if [[ ! -d $cache/$1 ]]; then
        git clone -q --no-checkout "$decomp" "$cache/$1.part"
        git -C "$cache/$1.part" checkout -q --detach "$2"
        mv "$cache/$1.part" "$cache/$1"
    fi
}
tree exact "$EXACT"
tree board "$BOARD"

# step NAME SHA256 FILE COMMAND...: skip a part that is already right
step() {
    local name=$1 sha=$2 file=$3
    shift 3
    if ! echo "$sha  $work/$name/$file" | sha256sum -c --status - 2>/dev/null; then
        rm -rf "${work:?}/$name"
        echo "building $name, log in $work/$name.log"
        if ! nice -n 10 "$@" >"$work/$name.log" 2>&1; then
            tail -n 20 "$work/$name.log" >&2
            exit 1
        fi
    fi
    echo "$sha  $work/$name/$file" | sha256sum -c -
}

x=$cache/exact/tools/build b=$cache/board/tools/build
step board 2629b7fca484cad18a8a80094a6d3dcc544720637ea3ff0f28fb7ab385672c29 \
    toc-padded.dtb python3 "$b/build-stock-board-data.py" "$work/board"
step boot0 f9397c286a0faba8cf19d7583b8f508470ce5e2ea1e6c53621d77d9f9b66093e \
    artifacts/boot0.bin "$x/build-stock-boot0.sh" --commit-label 5224261 \
    "$dl/boot0-src.tar.gz" "$gcc72" "$gcc46" "$work/boot0"
step uboot-2023 31aaa8a085b4985dafdad87d97637fcc1d35a300101295edfaf51c826ff53019 \
    u-boot.bin "$b/build-stock-uboot.sh" --profile 2023-primary \
    "$dl/uboot-src.zip" "$gcc72" "$work/uboot-2023"
step uboot-2025 b31940650d2072b403cd109b4def5e435abf1326f8fd1292d67c83d0898ecfe3 \
    u-boot.bin "$b/build-stock-uboot.sh" --profile 2025-backup \
    "$dl/uboot-src.zip" "$gcc72" "$work/uboot-2025"
step optee 7ccd7a54ae2142f68d6bac60e3e2b36ccbfa2ec677aa6ce84342cc6f1b821c99 \
    artifacts/optee.bin env "CROSS_COMPILE=$gcc53" OPTEE_STOCK_METADATA=1 \
    "$x/build-stock-optee.sh" "$dl/optee-src.tar.gz" "$work/optee"

dtc -q -I dts -O dtb -o "$work/toc-backup.dtb" \
    "$cache/board/br-external/board/ad5m/stock/toc-backup.dts"
truncate -s 59392 "$work/toc-backup.dtb"

python3 "$b/pack-stock-toc1.py" "$work/uboot-2023/u-boot.bin" \
    "$work/optee/artifacts/optee.bin" "$work/board/toc-padded.dtb" "$work/toc1.bin"
python3 "$b/pack-stock-toc1.py" "$work/uboot-2025/u-boot.bin" \
    "$work/optee/artifacts/optee.bin" "$work/toc-backup.dtb" "$work/toc1-backup.bin"
sha256sum -c - <<EOF
9345c28b17c90b994e7688bf611ca275b5be230ce6e9a0e9e74b8c7983f1bc07  $work/toc1.bin
8f6d733683e8e3bba479584983002be88fca56de01b08b4ddc8f0d84a9664849  $work/toc1-backup.bin
6c8985dc584a50782267ff6a01fa8e886901ab5e48c550a0a2055dfd806628d7  $work/board/env.bin
EOF

python3 "$here/bootarea.py" pack --boot0 "$work/boot0/artifacts/boot0.bin" \
    --toc1 "$work/toc1.bin" --toc1-backup "$work/toc1-backup.bin" \
    --env "$work/board/env.bin" --out "$out"
