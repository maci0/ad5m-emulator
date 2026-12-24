#!/usr/bin/env bash
# Build the static libraries of the QEMU programs for Windows and macOS, from
# pinned archives. The versions are those of scripts/bundle/Dockerfile, so that
# the emulated network and the clock behave as in the Linux programs.
# Usage: PREFIX=DIR [HOST=x86_64-w64-mingw32ucrt|x86_64-apple-darwin] [JOBS=4] scripts/port/libs.sh WORKDIR
# HOST names the compiler of a cross build and needs WORKDIR/cross.ini.
# Needs curl, tar, make, meson, ninja, pkg-config and a C compiler.
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=${1:?usage: PREFIX=DIR scripts/port/libs.sh WORKDIR}
: "${PREFIX:?}"
host=${HOST:-}
jobs=${JOBS:-4}
mkdir -p "$work" "$PREFIX/lib"
cd "$work"
work=$PWD

export CC=${host:+$host-}${CC:-gcc} AR=${host:+$host-}ar RANLIB=${host:+$host-}ranlib
# A multiply and an add stay two steps, as in the Linux programs.
export CFLAGS="-O2 -ffp-contract=off -ffile-prefix-map=$work/= ${CFLAGS-}"
export PKG_CONFIG_LIBDIR=$PREFIX/lib/pkgconfig PYTHONHASHSEED=0 SOURCE_DATE_EPOCH=0

sum() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
get() {
    [[ -f $1.tar && $(sum "$1.tar") == "$3" ]] || curl -fsSL --retry 5 --connect-timeout 30 -o "$1.tar" "$2"
    [[ $(sum "$1.tar") == "$3" ]] || { echo "$2 is not the expected file" >&2; exit 1; }
    rm -rf "${1:?}"
    mkdir "$1"
    tar -xf "$1.tar" -C "$1" --strip-components=1
}
get zlib https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.xz \
    d7a0654783a4da529d1bb793b7ad9c3318020af77667bcae35f95d0e42a792f3
get pcre2 https://github.com/PCRE2Project/pcre2/releases/download/pcre2-10.50/pcre2-10.50.tar.bz2 \
    7fab184d17d8f24f52deb4eb3782af7484541913cbc75295c5d292b1cf9e1a1d
get ffi https://github.com/libffi/libffi/releases/download/v3.5.2/libffi-3.5.2.tar.gz \
    f3a3082a23b37c293a4fcd1053147b371f2ff91fa7ea1b2a52e335676bac82dc
get intl https://github.com/frida/proxy-libintl/archive/33934de09af6a6627eb44e310a8079df009abdbb.tar.gz \
    4ab5af85ec6124cb526a15c58bbc0877d241807e30855779808dbf9292d861aa
get glib https://download.gnome.org/sources/glib/2.84/glib-2.84.0.tar.xz \
    f8823600cb85425e2815cfad82ea20fdaa538482ab74e7293d58b3f64a5aff6a
get slirp https://snapshot.debian.org/file/adb5990113b6703d23880dace53412570bad5e5f \
    f801d68e0d296fea5df3bb450e5462f187d0a0c0ed9de9e49e4293007c012d2d
get musl https://snapshot.debian.org/file/36210d3423172a40ddcf83c762207c5f760b60a6 \
    a9a118bbe84d8764da0ea0d28b3ab3fae8477fc7e4085d90102b8596fc7c75e4
get glibc https://snapshot.debian.org/file/ecf54de179ba3fb468949af843c8270979e53cc8 \
    f24aa441021121a79266f0d75242706cab8843a47901fefe74527491807f1998

"$here/../maths/build.sh" "$work/musl" "$work/glibc" "$PREFIX/lib/libad5mmaths.a"

# A cross build of zlib takes the name of the system from CHOST.
(cd zlib && CHOST=$host ./configure --static --prefix="$PREFIX" && make -j"$jobs" install)
auto=(--prefix="$PREFIX" --libdir="$PREFIX/lib" --disable-shared --enable-static ${host:+--host="$host"})
(cd pcre2 && ./configure "${auto[@]}" --enable-jit=no && make -j"$jobs" install)
(cd ffi && ./configure "${auto[@]}" --disable-docs --disable-multi-os-directory && make -j"$jobs" install)

opts=(--prefix="$PREFIX" --libdir=lib --default-library=static --buildtype=plain --wrap-mode=nodownload)
[[ -z $host ]] || opts+=(--cross-file "$work/cross.ini")
rm -rf glib/subprojects/proxy-libintl
cp -R intl glib/subprojects/proxy-libintl
# glib keeps its prefix as text, and so would the programs. It gets one that says
# nothing about this computer, and is moved.
meson setup glib/_b glib "${opts[@]}" --prefix=/opt/port -Dtests=false -Dintrospection=disabled -Dnls=disabled \
    -Dman-pages=disabled -Dlibmount=disabled -Dselinux=disabled -Dxattr=false \
    -Dglib_debug=disabled -Dglib_assert=false
ninja -C glib/_b -j"$jobs"
rm -rf stage
DESTDIR=$work/stage meson install -C glib/_b --quiet
for f in stage/opt/port/lib/pkgconfig/*.pc; do
    sed "s|^prefix=.*|prefix=$PREFIX|" "$f" >"$f.new"
    mv "$f.new" "$f"
done
cp -R stage/opt/port/. "$PREFIX/"
# slirp asks for iconv on Windows because of a static glib. This glib has its own
# (glib/win_iconv.c), and slirp calls none. Nothing else is changed.
sed "/dependency('iconv', static : glib_static)/d" slirp/meson.build >slirp/meson.build.new
mv slirp/meson.build.new slirp/meson.build
meson setup slirp/_b slirp "${opts[@]}"
ninja -C slirp/_b -j"$jobs"
meson install -C slirp/_b --quiet
