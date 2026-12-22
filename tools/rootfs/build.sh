#!/bin/bash
# Build the publishable root filesystem from pinned inputs.
#
# usage: build.sh WORKDIR [STEP...]
#
# steps, all by default:
#   fetch    clone the build recipes, download and check every archive
#   image    build the container with the host tools
#   opt      libraries and programs in /opt
#   python   Python, its modules, Klipper and OpenSSL 1.1.1w
#   system   BusyBox and the rest of the system, with Buildroot
#   compose  WORKDIR/rootfs/rootfs.tar, checked against manifest.tsv
#
# WORKDIR needs about 12 GB and must be outside this repository. JOBS and CPUS
# limit the load (default 2 and 2). opt has to run before python.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
[ $# -ge 1 ] || { sed -n '4,16s/^# \{0,1\}//p' "$0"; exit 2; }
mkdir -p "$1"
work=$(cd "$1" && pwd)
shift
[ $# -gt 0 ] || set -- fetch image opt python system compose

# The recipes: public repositories, fixed by commit.
decomp_url=https://github.com/maci0/ad5m-decomp.git
decomp_rev=d39b115ef4d83f279d2498d8c774b8bce77a921e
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

step_fetch() {
    local name file want url _ p
    clone_at "$decomp_url" "$decomp_rev" "$work/src"
    for p in "$here"/patches/ad5m-decomp/*.patch; do
        # Applied already when the reverse patch fits.
        git -C "$work/src" apply --reverse --check "$p" 2>/dev/null \
            || git -C "$work/src" apply "$p"
    done
    clone_at "$buildroot_url" "$buildroot_rev" "$work/src/vendor/buildroot"
    mkdir -p "$work/src/src-dl"
    while IFS=$'\t' read -r name _ _ file want url _; do
        case "$name" in '#'* | '') continue ;; esac
        p=$work/src/src-dl/$file
        if [ ! -f "$p" ]; then
            curl -fsSL --retry 3 --max-time 900 -o "$p.part" "$url"
            mv "$p.part" "$p"
        fi
        echo "$want  $p" | sha256sum -c --quiet
    done < "$here/sources.tsv"
    cd "$work/src"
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
step_opt() {
    "$here/enter.sh" "$work/src" /tools/stage-opt.sh \
        tslib,openssl,curl,boost,socketio,x264,ffmpeg,mjpg-streamer,qt
}
step_python() { "$here/enter.sh" "$work/src" /tools/stage-python.sh; }
step_system() { "$here/enter.sh" "$work/src" /tools/stage-buildroot.sh; }
step_compose() {
    # The container has the same Python for every builder, and the target
    # paths in .pyc files do not name the work directory.
    "$here/enter.sh" "$work/src" /tools/compose.py --work /work \
        --out /work/rootfs
}

for step in "$@"; do
    echo "=== $step" >&2
    (step_"$step")
done
