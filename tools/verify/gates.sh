#!/usr/bin/env bash
# Runs automated checks for docs/PLAN.md gates and prints a status table.
# A gate row may say PASS only if the command it names ran in this invocation
# and tested what docs/PLAN.md defines. Otherwise it prints NOT RUN or FAIL.
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

print_row() {
    printf "%-10s | %-8s | %s\n" "$1" "$2" "$3"
}

printf "%-10s | %-8s | %s\n" "CHECK" "STATUS" "EVIDENCE / REASON"
printf "%s\n" "-----------+----------+--------------------------------------------------"

print_row "G1" "NOT RUN" "requires feat/soc native kernel boot log on ttyS3"
print_row "G2" "NOT RUN" "requires feat/display framebuffer and touch test"
print_row "G3" "NOT RUN" "requires feat/mcu MCU identify/get_config tests"
print_row "G4" "NOT RUN" "requires feat/soc + feat/mcu klippy ready log"
print_row "G5" "NOT RUN" "requires Cube-PLA-Test.gx trace and compare-path.ts"
print_row "G6" "NOT RUN" "requires feat/plant open thermistor shutdown run"
print_row "G7" "NOT RUN" "requires feat/wasm build and headless Chromium boot"

if [ -n "${AD5M_SITE_URL:-}" ]; then
    tmp_dir="$(mktemp -d)"
    trap 'rm -rf "$tmp_dir"' EXIT
    if ! fetched="$(bun "$ROOT/tools/verify/site-files.ts" fetch "$AD5M_SITE_URL" "$tmp_dir/site" 2>&1)"; then
        printf "%s\n" "$fetched" >&2
        print_row "G8" "FAIL" "$AD5M_SITE_URL: file list missing, or a file is missing or differs"
        exit 1
    elif ! scanned="$(bun "$ROOT/tools/verify/scan-artifact.ts" "$tmp_dir/site" 2>&1)"; then
        printf "%s\n" "$scanned" >&2
        print_row "G8" "FAIL" "$AD5M_SITE_URL: scan-artifact.ts found a match or could not run"
        exit 1
    else
        print_row "G8" "PASS" "$AD5M_SITE_URL: ${fetched#\[site-files\] }, scan clean"
    fi
else
    print_row "G8" "NOT RUN" "AD5M_SITE_URL not set (Pages deployment not live)"
fi

if [ -d "$ROOT/dist" ]; then
    if bun "$ROOT/tools/verify/scan-artifact.ts" "$ROOT/dist" >/dev/null 2>&1; then
        print_row "local-dist" "PASS" "tools/verify/scan-artifact.ts dist (not a gate)"
    else
        print_row "local-dist" "FAIL" "tools/verify/scan-artifact.ts dist found matches"
        exit 1
    fi
else
    print_row "local-dist" "NOT RUN" "dist not built yet (not a gate)"
fi
