#!/bin/bash
# Build the publishable root filesystem from pinned inputs.
#
# usage: build.sh WORKDIR [STEP...]
#
# steps, all by default:
#   fetch    clone Buildroot, download and check every archive
#   image    build the container with the host tools
#   opt      libraries and programs in /opt
#   python   Python, its modules, Klipper and OpenSSL 1.1.1w
#   system   BusyBox and the rest of the system, with Buildroot
#   base     C library and bash
#   compose  WORKDIR/rootfs/rootfs.tar, checked against manifest.tsv
#
# WORKDIR needs about 12 GB and must be outside this repository. JOBS and CPUS
# limit the load (default 2 and 2). opt has to run before python.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
[ $# -ge 1 ] || { sed -n '4,17s/^# \{0,1\}//p' "$0"; exit 2; }
mkdir -p "$1"
work=$(cd "$1" && pwd)
shift
[ $# -gt 0 ] || set -- fetch image opt python system base compose

buildroot_url=https://gitlab.com/buildroot.org/buildroot.git
buildroot_rev=cd8011d7c9965e1bcfc9c18d4272943f9c333b68 # 2026.08.2

clone_at() {
    [ -d "$3/.git" ] && return 0
    git init -q "$3"
    git -C "$3" fetch -q --depth 1 "$1" "$2"
    git -C "$3" checkout -q FETCH_HEAD
}

unpack() { # archive directory marker
    [ -e "$2/$3" ] && return 0
    mkdir -p "$2"
    tar -xf "$1" -C "$2"
}

# A slow connection may take as long as it needs. One that brings less than
# 1000 bytes/s for a minute is cut, and the next try goes on where it ended, as
# does the next run of this script.
download() { # url file sha256
    local try code status part=$2.part
    for try in 1 2 3 4 5; do
        code=0
        status=$(curl -fsSL -C - --connect-timeout 30 --speed-limit 1000 \
            --speed-time 60 -w '%{http_code}' -o "$part" "$1") || code=$?
        # With a complete part, a server answers that the range is empty (416).
        if [ -f "$part" ] && echo "$3  $part" | sha256sum -c --status; then
            mv "$part" "$2"
            return 0
        fi
        # Complete, but not the file; or the server cannot go on in the middle.
        case $code:$status in 0:* | 22:416 | 33:* | 36:*) rm -f "$part" ;; esac
        [ "$try" = 5 ] || sleep "${RETRY_S:-5}"
    done
    echo "$1: no file with SHA-256 $3 after 5 tries, last exit $code of curl" >&2
    return 1
}

step_fetch() {
    local name file want url _ p
    clone_at "$buildroot_url" "$buildroot_rev" "$work/vendor/buildroot"
    mkdir -p "$work/src-dl"
    while IFS=$'\t' read -r name _ _ file want url _; do
        case "$name" in '#'* | '') continue ;; esac
        p=$work/src-dl/$file
        [ -f "$p" ] || download "$url" "$p" "$want"
        echo "$want  $p" | sha256sum -c --quiet
    done < "$here/sources.tsv"
    cd "$work"
    unpack src-dl/gcc-linaro-4.9.4-2017.01-x86_64_arm-linux-gnueabi.tar.xz \
        build/toolchains gcc-linaro-4.9.4-2017.01-x86_64_arm-linux-gnueabi
    unpack src-dl/gcc-linaro-5.3.1-2016.05-x86_64_arm-linux-gnueabi.tar.xz \
        vendor/toolchains gcc-linaro-5.3.1-2016.05-x86_64_arm-linux-gnueabi
    unpack src-dl/wqy-microhei-0.2.0-beta.tar.gz src-dl/x/wqy wqy-microhei
    if [ ! -d src-dl/x/qt ]; then
        mkdir -p src-dl/x/qt.part
        tar -xf src-dl/qt-everywhere-opensource-src-4.8.6.tar.gz \
            -C src-dl/x/qt.part --strip-components=1
        mv src-dl/x/qt.part src-dl/x/qt
    fi
}

step_image() { docker build -q -t ad5m-rootfs-builder - < "$here/Dockerfile"; }
step_opt() { "$here/enter.sh" "$work" /tools/stage-opt.sh; }
step_python() { "$here/enter.sh" "$work" /tools/stage-python.sh; }
step_system() { "$here/enter.sh" "$work" /tools/stage-buildroot.sh; }
step_base() { "$here/enter.sh" "$work" /tools/stage-base.sh; }
step_compose() {
    # The container has the same Python for every builder, and the target
    # paths in .pyc files do not name the work directory.
    "$here/enter.sh" "$work" bun /tools/compose.ts --work /work \
        --out /work/rootfs
}

for step in "$@"; do
    echo "=== $step" >&2
    (step_"$step")
done
