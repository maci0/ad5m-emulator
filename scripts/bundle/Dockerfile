# Compiler and static libraries for scripts/build-bundle-qemu.sh. Base image,
# date of the Debian packages and source archives are pinned; the archives are
# those of the group "native" in tools/image/licence-sources.json, which also
# has the source of the C library and of the compiler's own library. libslirp
# comes from Debian because GitLab does not keep the bytes of its archives.
# SPDX-License-Identifier: GPL-2.0-or-later
FROM docker.io/library/debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
ARG DAY=20261218T000000Z
# apt checks the signatures. An old day has no valid date any more.
RUN rm /etc/apt/sources.list.d/* && \
    for s in "debian trixie" "debian trixie-updates" "debian-security trixie-security"; do \
        set -- $s; \
        echo "deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.pgp] http://snapshot.debian.org/archive/$1/$DAY $2 main"; \
    done >/etc/apt/sources.list && \
    apt-get -o Acquire::Retries=5 update && \
    apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
        bison bzip2 ca-certificates curl flex g++ gcc git libc6-dev libffi-dev \
        make meson ninja-build patch pkg-config python3-packaging python3-venv xz-utils && \
    rm -rf /var/lib/apt/lists/* && \
    test "$(dpkg-query -W -f '${Version}' libc6-dev)" = 2.41-12+deb13u6 && \
    test "$(dpkg-query -W -f '${Version}' gcc-14)" = 14.2.0-19

ENV PREFIX=/opt/static PKG_CONFIG_PATH=/opt/static/lib/pkgconfig CFLAGS="-O2 -ffile-prefix-map=/build/=" \
    PYTHONHASHSEED=0 SOURCE_DATE_EPOCH=0
ARG JOBS=8
COPY maths /opt/maths
RUN set -e; mkdir /build; cd /build; \
    get() { \
        curl -fsSL --retry 5 -o "$1.tar" "$2"; \
        echo "$3  $1.tar" | sha256sum -c -; \
        mkdir "$1"; tar -xf "$1.tar" -C "$1" --strip-components=1; \
    }; \
    get zlib https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.xz \
        d7a0654783a4da529d1bb793b7ad9c3318020af77667bcae35f95d0e42a792f3; \
    get pcre2 https://github.com/PCRE2Project/pcre2/releases/download/pcre2-10.50/pcre2-10.50.tar.bz2 \
        7fab184d17d8f24f52deb4eb3782af7484541913cbc75295c5d292b1cf9e1a1d; \
    get glib https://download.gnome.org/sources/glib/2.84/glib-2.84.0.tar.xz \
        f8823600cb85425e2815cfad82ea20fdaa538482ab74e7293d58b3f64a5aff6a; \
    get slirp https://snapshot.debian.org/file/adb5990113b6703d23880dace53412570bad5e5f \
        f801d68e0d296fea5df3bb450e5462f187d0a0c0ed9de9e49e4293007c012d2d; \
    get musl https://snapshot.debian.org/file/36210d3423172a40ddcf83c762207c5f760b60a6 \
        a9a118bbe84d8764da0ea0d28b3ab3fae8477fc7e4085d90102b8596fc7c75e4; \
    get glibc https://snapshot.debian.org/file/ecf54de179ba3fb468949af843c8270979e53cc8 \
        f24aa441021121a79266f0d75242706cab8843a47901fefe74527491807f1998; \
    mkdir -p $PREFIX/lib; /opt/maths/build.sh musl glibc $PREFIX/lib/libad5mmaths.a; \
    (cd zlib && ./configure --static --prefix=$PREFIX && make -j$JOBS install); \
    (cd pcre2 && ./configure --prefix=$PREFIX --libdir=$PREFIX/lib --disable-shared --enable-jit=no && make -j$JOBS install); \
    set -- --prefix=$PREFIX --libdir=lib --default-library=static --buildtype=plain --wrap-mode=nodownload; \
    meson setup glib/_b glib "$@" -Dtests=false -Dintrospection=disabled -Dnls=disabled -Dman-pages=disabled \
        -Dlibmount=disabled -Dselinux=disabled -Dxattr=false -Dglib_debug=disabled -Dglib_assert=false; \
    ninja -C glib/_b -j$JOBS; meson install -C glib/_b --quiet; \
    meson setup slirp/_b slirp "$@"; \
    ninja -C slirp/_b -j$JOBS; meson install -C slirp/_b --quiet; \
    rm -rf /build
