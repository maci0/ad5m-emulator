#!/bin/sh
# Run a command in the builder container with the work directory at /work, this
# directory at /tools and tools/image next to it, for the imports of compose.ts. Neutral paths keep the home directory of the
# builder out of the binaries.
# usage: enter.sh WORKDIR command [args]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=$1
shift
exec docker run --rm --init --cpus "${CPUS:-2}" --cpu-shares 128 \
    --user "$(id -u):$(id -g)" -e HOME=/work/home -e JOBS="${JOBS:-2}" \
    -e SOURCE_DATE_EPOCH=1700000000 -e LC_ALL=C.UTF-8 \
    -v "$work:/work" -v "$here:/tools:ro" -v "$here/../image:/image:ro" -w /work \
    ad5m-rootfs-builder "$@"
