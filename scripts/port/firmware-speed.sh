#!/usr/bin/env bash
# Speed of a QEMU with the firmware 5.2.0, twice, between two runs of
# reference.ts. The factory disk in WORK holds files of FlashForge.
# Usage: scripts/port/firmware-speed.sh QEMU_DIR WORK SERIAL_HASH
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
bun install --frozen-lockfile --cwd "$here/../../web"
bun install --frozen-lockfile --cwd "$here/../../tools"
disk=$(bun "$here/disk.ts" "$2" | tail -n 1)
bun "$here/reference.ts"
for _ in 1 2; do
    bun "$here/start.ts" --qemu "$1" --work "$2/run" --image "$disk" \
        --until 6 --mark 2.2 --limit 300 --expect "$3" | grep -E '^(speed|serial)'
done
bun "$here/reference.ts"
