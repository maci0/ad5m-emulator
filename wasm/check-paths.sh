#!/usr/bin/env bash
# Fail if a file holds a path of the computer that built it.
# Usage: wasm/check-paths.sh FILE...
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
[[ $# -gt 0 ]] || { echo "usage: $0 FILE..." >&2; exit 2; }
bad=0
for f in "$@"; do
    [[ -s $f ]] || { echo "$f: missing or empty" >&2; exit 2; }
    # /home/web_user is the home directory in Emscripten's own file system.
    found=$({ LC_ALL=C grep -aoE '/(home|Users|root)/[A-Za-z0-9._-]+[A-Za-z0-9._/-]*' "$f" |
        grep -vE '^/home/web_user(/|$)'
        LC_ALL=C grep -aoF -e "$root/" "$f"; } | sort -u) || true
    if [[ -n $found ]]; then
        echo "$f holds paths of the build computer:" >&2
        head -n 5 <<<"$found" >&2
        bad=1
    fi
done
exit "$bad"
