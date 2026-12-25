#!/usr/bin/env bash
# Build OP-TEE for the boot area from public sources: optee_os 3.7.0 and the
# T113 files of ad5m-decomp. See docs/bootchain-own.md, "OP-TEE".
#
# Usage: tools/bootchain/own/optee.sh OUT_DIR
#   OUT_DIR, which must be new, gets artifacts/optee.bin, artifacts/licences.md,
#   the source archive to publish with it and the source tree that was compiled.
#
#   AD5M_BOOT_CACHE  downloads and toolchain
#                    (default ~/.cache/ad5m-emulator/bootchain)
#   JOBS             parallel jobs (default 2)
#
# Needs git, make, patch and a python3 with pycryptodome, pyelftools and
# cryptography. No vendor file is read; the result has to have the hash below.
set -euo pipefail

own=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
here=$(dirname "$own")
[[ $# == 1 && $1 != -* && ! -e $1 ]] || { sed -n '5,14s/^# \?//p' "$0" >&2; exit 2; }
out=$(realpath -m "$1")
cache=${AD5M_BOOT_CACHE:-$HOME/.cache/ad5m-emulator/bootchain}
dl=$cache/downloads tc=$cache/toolchains
mkdir -p "$dl" "$tc"
# The last commit whose patches fit its own files; later ones edited the files.
commit=ae6640a3bdf45433b723dfb6fa3a4b0652950b20
want=7ccd7a54ae2142f68d6bac60e3e2b36ccbfa2ec677aa6ce84342cc6f1b821c99

# shellcheck source=tools/bootchain/fetch.sh
source "$here/fetch.sh"
fetch optee-src.tar.gz
toolchain gcc53.tar.xz
files=$cache/ad5m-decomp-$commit
if [[ ! -d $files ]]; then
    rm -rf "$files.part"
    git init -q "$files.part"
    git -C "$files.part" fetch -q --depth 1 \
        https://github.com/maci0/ad5m-decomp "$commit"
    git -C "$files.part" checkout -q --detach "$commit"
    mv "$files.part" "$files"
fi
# A fixed version text and date, or the program names the day it was built.
MAKEFLAGS='' BUILD_JOBS=${JOBS:-2} OPTEE_STOCK_METADATA=1 \
    CROSS_COMPILE=$tc/gcc53/bin/arm-linux-gnueabi- \
    nice -n 10 "$files/tools/build/build-stock-optee.sh" \
    "$dl/optee-src.tar.gz" "$out" >/dev/null
echo "$want  $out/artifacts/optee.bin" | sha256sum -c -
python3 "$own/optee_licences.py" "$dl/optee-src.tar.gz" "$out" \
    "$tc/gcc53/bin/arm-linux-gnueabi-readelf" "$out/artifacts/licences.md"
python3 "$own/optee_source.py" "$dl/optee-src.tar.gz" "$files" \
    "$out/artifacts/optee-3.7.0-ad5m-decomp-${commit:0:8}.tar.bz2"
