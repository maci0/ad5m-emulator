#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright 2026 Marcel W. Wysocki
#
# Build the C library and bash with Linaro GCC 5.3.1. Runs inside the
# container. Results in /work/base-build/rootfs.
#
# The factory system has glibc 2.25, the toolchain has 2.21. The programs are
# built against 2.21 and run on 2.25, which keeps all older symbol versions.
# The source is the end of the 2.25 stable branch: the release resolves system()
# and longjmp() in libpthread with IFUNC, which can run before relocation.
# usage: stage-base.sh [step...]
set -euo pipefail

src=/work/src-dl
b=/work/base-build
stage=$b/rootfs
host=arm-linux-gnueabi
tc=/work/vendor/toolchains/gcc-linaro-5.3.1-2016.05-x86_64_arm-linux-gnueabi
export PATH=$tc/bin:$PATH
mkdir -p "$stage" "$HOME"

# Unpack an archive from sources.tsv into its own new directory.
unpack() {
    local want
    want=$(awk -F'\t' -v f="$1" '$4 == f { print $5 }' /tools/sources.tsv)
    echo "$want  $src/$1" | sha256sum -c --quiet
    rm -rf "${b:?}/$2"
    mkdir -p "$b/$2"
    tar -xf "$src/$1" -C "$b/$2" --strip-components=1
}

step_glibc() {
    unpack glibc-a0408ec51ea8.tar.gz glibc
    rm -rf "$b/glibc-build" "$b/glibc-root"
    mkdir "$b/glibc-build"
    cd "$b/glibc-build"
    # 3.2.0 is the oldest kernel in the ABI note of the factory's library.
    ../glibc/configure --prefix=/usr --host=$host \
        --build="$(../glibc/scripts/config.guess)" \
        --with-headers=$tc/$host/libc/usr/include --enable-kernel=3.2.0 \
        --disable-profile --disable-werror --without-selinux \
        libc_cv_slibdir=/lib
    make -j"$JOBS"
    make install install_root="$b/glibc-root"

    # The files that Buildroot takes from a toolchain.
    mkdir -p "$stage/lib" "$stage/usr/bin"
    local f name
    for name in ld libc libdl libm libnsl libresolv librt libutil libpthread \
        libnss_files libnss_dns libanl libcrypt; do
        cp -a "$b/glibc-root/lib/$name-2.25.so" "$stage/lib/"
        for f in "$b/glibc-root/lib/$name".so.* "$b/glibc-root/lib/$name"-linux.so.*; do
            [[ ! -L "$f" ]] || cp -a "$f" "$stage/lib/"
        done
    done
    install -m 755 "$b/glibc-root/usr/bin/ldd" "$stage/usr/bin/ldd"
}

# With its own readline and termcap, so it needs only the C library and no
# other program is linked with readline (GPL-3.0-or-later).
step_bash() {
    unpack bash-5.2.37.tar.gz bash
    cd "$b/bash"
    # psize.sh measures a pipe of the build host, which is smaller when the
    # user has many open. 65536 is the size on the printer's kernel.
    # shellcheck disable=SC2016 # text of psize.sh
    sed -i 's/^\.\/psize\.aux .*/echo 65536 > "$TMPFILE"/' builtins/psize.sh
    grep -q '^echo 65536' builtins/psize.sh
    # As in Buildroot's bash.mk: tests that cannot run when cross compiling.
    bash_cv_getcwd_malloc=yes bash_cv_job_control_missing=present \
        bash_cv_sys_named_pipes=present bash_cv_func_sigsetjmp=present \
        bash_cv_printf_a_format=yes \
        ./configure --host=$host --prefix=/usr --bindir=/bin \
        --without-bash-malloc --disable-nls
    make -j"$JOBS"
    install -D -m 755 bash "$stage/bin/bash"
}

[[ $# -gt 0 ]] || set -- glibc bash
for step in "$@"; do
    echo "=== $step" >&2
    (step_"$step")
done
