#!/usr/bin/env bash
# Loads files of a release that need not be published, and compares each.
# Usage: draft.sh RELEASE_ID SUMS OUT. SUMS has lines of sha256sum. GH_TOKEN must be allowed to write for a draft.
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail
[[ $1 =~ ^[0-9]+$ && -s $2 ]] || { echo "the draft or its list is not named" >&2; exit 1; }
api=repos/$GITHUB_REPOSITORY/releases
assets=$(gh api --paginate "$api/$1/assets?per_page=100" --jq '.[] | "\(.id) \(.name)"')
while read -r _ name; do
    name=${name#\*}
    id=$(awk -v name="$name" '$2 == name { print $1 }' <<<"$assets")
    [[ -n $id ]] || { echo "$name is not in the draft" >&2; exit 1; }
    gh api -H 'Accept: application/octet-stream' "$api/assets/$id" >"$3/$name"
done <"$2"
sums=$(<"$2")
cd "$3"
# The sha256sum of macOS does not check a list from stdin.
if [[ $(sha256sum --version 2>/dev/null) == *GNU* ]]; then sha256sum -c <<<"$sums"; else shasum -a 256 -c <<<"$sums"; fi
