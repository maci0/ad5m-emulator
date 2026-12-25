#!/usr/bin/env bash
# Build block/ad5m-chunk.c for the host and compare what the guest reads with
# what it wrote, while the worker of the page answers at once, late or not at all.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
src=${QEMU_SRC:-$("$root/scripts/qemu-prepare.sh")}
out=$root/.scratch/disk-tests
mkdir -p "$out"
inc=$(mktemp -d "$out/inc-XXXXXX")
trap 'rm -rf "$inc"' EXIT
# The driver finds the stand-ins under the names of QEMU's headers.
mkdir -p "$inc"/{qemu,qapi,qobject,block,migration,system}
for h in qemu/{osdep,error-report,iov,module,option,units} qapi/error \
    qobject/qdict block/block_int migration/{qemu-file-types,qemu-file,register}; do
    echo '#include "shim.h"' >"$inc/$h.h"
done
cp "$src/include/system/wasm-bridge.h" "$inc/system/"
cp "$src/block/ad5m-chunk.c" "$inc/block/"
${CC:-cc} -std=gnu11 -O2 -g -Wall -Wextra -Wno-unused-parameter \
    -Wno-sign-compare -Wno-pointer-to-int-cast \
    -fsanitize=undefined -fno-sanitize-recover=undefined \
    -I"$root/tests/disk/shim" -I"$inc" \
    "$root/tests/disk/test_chunk.c" -o "$inc/test_chunk"
printf '%s\n' backwards answers 1 2 3 |
    xargs -P 4 -I{} nice -n 10 timeout 100 "$inc/test_chunk" {}
