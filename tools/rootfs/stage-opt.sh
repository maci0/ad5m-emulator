#!/bin/bash
# Build the /opt libraries with Linaro GCC 4.9.4. Runs inside the container.
# usage: stage-opt.sh PACKAGE[,PACKAGE...]
set -euo pipefail
mkdir -p /work/opt-build/downloads "$HOME"
cut -f4,5 /tools/sources.tsv > /work/opt-build/sources.lock
for f in /work/src-dl/*; do
    [ -f "$f" ] && ln -sf "$f" /work/opt-build/downloads/
done
export SOURCES_LOCK=/work/opt-build/sources.lock
export QT_SRC_DIR=/work/src-dl/x/qt
exec tools/build/build-stock-opt-libs.sh --only "$1" --verify \
    --work-dir /work/opt-build -j "$JOBS"
