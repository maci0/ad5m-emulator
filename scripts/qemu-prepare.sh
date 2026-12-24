#!/usr/bin/env bash
# Fetch pinned QEMU, apply qemu/patches, and link qemu/overlay into the tree.
# Usage: scripts/qemu-prepare.sh   prints the prepared source directory.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=/dev/null
source "$root/qemu/VERSION"

# QEMU's configure says so too, but only after the download.
if [[ $root == *[[:space:]:]* ]]; then
    echo "QEMU cannot be built in $root: the path has a space or a colon. Move the clone to another directory." >&2
    exit 1
fi

cache=${AD5M_CACHE:-$HOME/.cache/ad5m-emulator}
src=${QEMU_SRC:-$root/.scratch/qemu-$QEMU_VERSION}
tarball=$cache/qemu-$QEMU_VERSION.tar.xz

mkdir -p "$cache" "$(dirname "$src")"
# The native and the browser build may start together.
exec 9>"$src.lock"
flock 9
is_whole() { [[ -f $1 ]] && echo "$QEMU_SHA256  $1" | sha256sum -c --status -; }
# stdout is for the result. A file that is damaged is loaded again.
if ! is_whole "$tarball"; then
    echo "Downloading the source of QEMU $QEMU_VERSION, 184 MB" >&2
    curl -fL --progress-bar --connect-timeout 30 --speed-limit 1000 --speed-time 60 \
        -o "$tarball.part" "$QEMU_URL"
    is_whole "$tarball.part" || { echo "$QEMU_URL is not the expected file: its SHA-256 differs" >&2; exit 1; }
    mv "$tarball.part" "$tarball"
fi

stamp=$(cat "$root"/qemu/patches/*.patch | sha256sum | cut -d' ' -f1)
if [[ ! -f $src/.ad5m-stamp || $(<"$src/.ad5m-stamp") != "$stamp" ]]; then
    echo "Unpacking the source of QEMU" >&2
    rm -rf "$src"
    mkdir -p "$src"
    tar -xf "$tarball" -C "$src" --strip-components=1
    for p in "$root"/qemu/patches/*.patch; do
        patch -d "$src" -p1 --forward --fuzz=0 --silent <"$p"
    done
    echo "$stamp" >"$src/.ad5m-stamp"
fi

# Links, so edits in the overlay rebuild without another prepare.
while IFS= read -r -d '' f; do
    rel=${f#"$root"/qemu/overlay/}
    mkdir -p "$src/$(dirname "$rel")"
    ln -sfn "$f" "$src/$rel"
done < <(find "$root/qemu/overlay" -type f -print0)

# Meson skips overlay files that do not exist yet. When the list changes, a
# newer meson.build makes ninja configure an existing build again.
files=$(cd "$root/qemu/overlay" && find . -type f | LC_ALL=C sort)
if [[ ! -f $src/.ad5m-files || $(<"$src/.ad5m-files") != "$files" ]]; then
    touch "$src/hw/arm/meson.build"
    echo "$files" >"$src/.ad5m-files"
fi

echo "$src"
