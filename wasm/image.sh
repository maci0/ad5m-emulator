#!/usr/bin/env bash
# Build the cross toolchain image from QEMU's own emsdk-wasm64-cross.docker,
# with its inputs pinned by toolchain.patch.
# Usage: wasm/image.sh QEMU_SRC   prints the image tag.
# JOBS caps parallelism (default 4).
set -euo pipefail

src=${1:?usage: wasm/image.sh QEMU_SRC}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ctx=$here/../.scratch/docker-ctx
mkdir -p "$ctx"
rm -f "${ctx:?}"/*

patch --silent --output="$ctx/Dockerfile" \
    "$src/tests/docker/dockerfiles/emsdk-wasm64-cross.docker" \
    "$here/toolchain.patch"
# A changed pin gives another tag, and so another image.
tag=ad5m-wasm-emsdk:$(<"$src/VERSION")-$(sha256sum "$ctx/Dockerfile" | cut -c1-12)
sed -i "s/@JOBS@/${JOBS:-4}/g" "$ctx/Dockerfile"

docker image inspect "$tag" >/dev/null 2>&1 || docker build -t "$tag" "$ctx" >&2
echo "$tag"
