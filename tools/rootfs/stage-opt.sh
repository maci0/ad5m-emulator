#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright 2026 Marcel W. Wysocki
#
# Build the libraries and programs in /opt with Linaro GCC 4.9.4, in the
# versions and at the paths of the factory system. Runs inside the container.
# Archives come from sources.tsv, the result is in /work/opt-build/rootfs.
#
# usage: stage-opt.sh [PACKAGE...]
#
# The order counts: curl needs openssl, socketio needs boost and openssl,
# ffmpeg needs x264 and qt needs tslib.
set -euo pipefail

SRC=/work/src-dl
QT_SRC_DIR=$SRC/x/qt
STAGE_DIR=/work/opt-build/rootfs
SRC_DIR=/work/opt-build/src
BLD_DIR=/work/opt-build/build
TOOLCHAIN_PREFIX=/work/build/toolchains/gcc-linaro-4.9.4-2017.01-x86_64_arm-linux-gnueabi/bin/arm-linux-gnueabi-

# The flags of the factory's libraries.
STOCK_ARCH_FLAGS="-march=armv7-a -mtune=cortex-a9 -mfloat-abi=soft -mfpu=vfpv3-d16 -mthumb"
STOCK_CFLAGS="-O2 ${STOCK_ARCH_FLAGS}"
STOCK_CXXFLAGS="-O2 ${STOCK_ARCH_FLAGS}"

# Unpack an archive from sources.tsv into its own new directory.
unpack() {
    local want
    want=$(awk -F'\t' -v f="$1" '$4 == f { print $5 }' /tools/sources.tsv)
    echo "$want  $SRC/$1" | sha256sum -c --quiet
    rm -rf "$2"
    mkdir -p "$2"
    tar -xf "$SRC/$1" -C "$2" --strip-components=1
}

build_tslib() {
    local bdir="$BLD_DIR/tslib-1.12"
    unpack tslib-1.12.tar.xz "$bdir"
    (
        cd "$bdir"
        CC="${TOOLCHAIN_PREFIX}gcc" \
        CXX="${TOOLCHAIN_PREFIX}g++" \
        AR="${TOOLCHAIN_PREFIX}ar" \
        RANLIB="${TOOLCHAIN_PREFIX}ranlib" \
        STRIP="${TOOLCHAIN_PREFIX}strip" \
        CFLAGS="$STOCK_CFLAGS" \
        ac_cv_func_malloc_0_nonnull=yes \
        ac_cv_func_realloc_0_nonnull=yes \
        ./configure \
            --host=arm-linux-gnueabi \
            --prefix=/opt/tslib-1.12 \
            --enable-shared \
            --disable-static
        make -j"$JOBS"
        make DESTDIR="$STAGE_DIR" install
    )
}

build_openssl() {
    local bdir="$BLD_DIR/openssl-1.0.2d"
    unpack openssl-1.0.2d.tar.gz "$bdir"
    (
        cd "$bdir"
        # no-asm: the assembly does not build with -mthumb.
        CC="${TOOLCHAIN_PREFIX}gcc" \
        AR="${TOOLCHAIN_PREFIX}ar r" \
        RANLIB="${TOOLCHAIN_PREFIX}ranlib" \
        NM="${TOOLCHAIN_PREFIX}nm" \
        perl ./Configure linux-armv4 \
            shared \
            no-asm \
            --prefix=/opt/openssl-1.0.2d \
            --openssldir=/opt/openssl-1.0.2d/ssl \
            $STOCK_CFLAGS
        # OpenSSL 1.0.2d Makefile is not parallel-safe
        make -j1 \
            CC="${TOOLCHAIN_PREFIX}gcc" \
            AR="${TOOLCHAIN_PREFIX}ar r" \
            RANLIB="${TOOLCHAIN_PREFIX}ranlib"
        make -j1 INSTALL_PREFIX="$STAGE_DIR" install_sw
    )
}

build_curl() {
    local ssl_dir="$STAGE_DIR/opt/openssl-1.0.2d"
    local sdir="$SRC_DIR/curl-7.55.1"
    local bdir="$BLD_DIR/curl-7.55.1"
    unpack curl-7.55.1.tar.gz "$sdir"
    rm -rf "$bdir" && mkdir -p "$bdir"
    (
        cd "$bdir"
        CC="${TOOLCHAIN_PREFIX}gcc" \
        AR="${TOOLCHAIN_PREFIX}ar" \
        RANLIB="${TOOLCHAIN_PREFIX}ranlib" \
        STRIP="${TOOLCHAIN_PREFIX}strip" \
        CFLAGS="$STOCK_CFLAGS" \
        CPPFLAGS="-I${ssl_dir}/include" \
        LDFLAGS="-L${ssl_dir}/lib -Wl,-rpath-link,${ssl_dir}/lib" \
        LIBS="-ldl" \
        PKG_CONFIG_LIBDIR="${ssl_dir}/lib/pkgconfig" \
        "$sdir/configure" \
            --host=arm-linux-gnueabi \
            --prefix=/opt/cloud/curl-7.55.1-https \
            --with-ssl="$ssl_dir" \
            --enable-shared \
            --disable-static \
            --disable-manual \
            --disable-ldap \
            --disable-ldaps \
            --without-zlib \
            --without-librtmp \
            --without-libidn2 \
            --without-nghttp2
        make -j"$JOBS"
        make DESTDIR="$STAGE_DIR" install
    )
}

build_boost() {
    local bdir="$BLD_DIR/boost_1_58_0"
    unpack boost_1_58_0.tar.bz2 "$bdir"
    (
        cd "$bdir"
        ./bootstrap.sh --with-libraries=random,system,date_time
        cat > user-config.jam <<EOF
using gcc : arm : ${TOOLCHAIN_PREFIX}g++ : <compileflags>"${STOCK_CXXFLAGS}" <linkflags>"${STOCK_ARCH_FLAGS}" ;
EOF
        ./b2 -j"$JOBS" \
            --user-config="$bdir/user-config.jam" \
            toolset=gcc-arm \
            target-os=linux \
            architecture=arm \
            address-model=32 \
            variant=release \
            link=shared \
            threading=multi \
            runtime-link=shared \
            --with-random \
            --with-system \
            --with-date_time \
            --prefix="$STAGE_DIR/opt/cloud/boost" \
            install
    )
}

build_socketio() {
    local boost_dir="$STAGE_DIR/opt/cloud/boost"
    local ssl_dir="$STAGE_DIR/opt/openssl-1.0.2d"
    local sdir="$SRC_DIR/socketio-1.6.1"
    local bdir="$BLD_DIR/socketio-1.6.1"
    unpack socket.io-client-cpp-1.6.1.tar.gz "$sdir"
    unpack rapidjson-a36110e11874.tar.gz "$sdir/lib/rapidjson"
    unpack websocketpp-ac5d7ea5af97.tar.gz "$sdir/lib/websocketpp"

    rm -rf "$bdir" && mkdir -p "$bdir"
    cp -r "$sdir/src" "$bdir/src"

    # The symbols that firmwareExe imports from libssioclient_arm.so.1 are in
    # namespace ssio instead of sio and use io_emit instead of emit, which Qt
    # defines as a macro.
    python3 - "$bdir/src" <<'PY'
import os, re, sys
root = sys.argv[1]
for dirpath, _, filenames in os.walk(root):
    for fn in filenames:
        if not fn.endswith(('.h', '.cpp')):
            continue
        p = os.path.join(dirpath, fn)
        with open(p, 'r') as f:
            s = f.read()
        s = re.sub(r'\bnamespace\s+sio\b', 'namespace ssio', s)
        s = re.sub(r'\bsio::', 'ssio::', s)
        if fn in ('sio_socket.h', 'sio_socket.cpp'):
            s = re.sub(r'\bemit\b', 'io_emit', s)
        with open(p, 'w') as f:
            f.write(s)
PY

    (
        cd "$bdir"
        local cxx="${TOOLCHAIN_PREFIX}g++"
        local common_flags=(
            $STOCK_CXXFLAGS
            -std=c++11
            -fPIC
            -DSIO_TLS
            -DBOOST_DATE_TIME_NO_LIB
            -DBOOST_REGEX_NO_LIB
            -I"$bdir/src"
            -I"$sdir/lib/websocketpp"
            -I"$sdir/lib/rapidjson/include"
            -I"${boost_dir}/include"
            -I"${ssl_dir}/include"
        )
        "$cxx" "${common_flags[@]}" -c "$bdir/src/sio_client.cpp" -o "$bdir/sio_client.o"
        "$cxx" "${common_flags[@]}" -c "$bdir/src/sio_socket.cpp" -o "$bdir/sio_socket.o"
        "$cxx" "${common_flags[@]}" -c "$bdir/src/internal/sio_client_impl.cpp" -o "$bdir/sio_client_impl.o"
        "$cxx" "${common_flags[@]}" -c "$bdir/src/internal/sio_packet.cpp" -o "$bdir/sio_packet.o"
        "$cxx" $STOCK_ARCH_FLAGS -shared \
            -Wl,-soname,libssioclient_arm.so.1 \
            "$bdir/sio_client.o" \
            "$bdir/sio_socket.o" \
            "$bdir/sio_client_impl.o" \
            "$bdir/sio_packet.o" \
            -L"${boost_dir}/lib" \
            -L"${ssl_dir}/lib" \
            -Wl,-rpath-link,"${boost_dir}/lib" \
            -Wl,-rpath-link,"${ssl_dir}/lib" \
            -lboost_system -lboost_date_time -lboost_random \
            -lssl -lcrypto -lpthread \
            -o "$bdir/libssioclient_arm.so.1"

        mkdir -p "$STAGE_DIR/opt/cloud/socketio/lib" "$STAGE_DIR/opt/cloud/socketio/include"
        install -m 0755 "$bdir/libssioclient_arm.so.1" "$STAGE_DIR/opt/cloud/socketio/lib/libssioclient_arm.so.1"
        ln -sf libssioclient_arm.so.1 "$STAGE_DIR/opt/cloud/socketio/lib/libssioclient_arm.so"
        install -m 0644 "$bdir/src/sio_client.h" "$bdir/src/sio_message.h" "$bdir/src/sio_socket.h" \
            "$STAGE_DIR/opt/cloud/socketio/include/"
    )
}

build_x264() {
    local bdir="$BLD_DIR/x264-snapshot-20170101-2245-stable"
    unpack x264-snapshot-20170101-2245-stable.tar.bz2 "$bdir"
    (
        cd "$bdir"
        # --disable-asm: the assembly is ARM mode and NEON code.
        ./configure \
            --host=arm-linux-gnueabi \
            --cross-prefix="$TOOLCHAIN_PREFIX" \
            --prefix=/opt/x264 \
            --enable-shared \
            --enable-pic \
            --disable-cli \
            --disable-asm \
            --extra-cflags="$STOCK_CFLAGS" \
            --extra-ldflags="$STOCK_ARCH_FLAGS"
        make -j"$JOBS"
        make DESTDIR="$STAGE_DIR" install
    )
}

build_ffmpeg() {
    local x264_dir="$STAGE_DIR/opt/x264"
    local sdir="$SRC_DIR/ffmpeg-4.0.2"
    local bdir="$BLD_DIR/ffmpeg-4.0.2"
    unpack ffmpeg-4.0.2.tar.xz "$sdir"
    rm -rf "$bdir" && mkdir -p "$bdir"
    (
        cd "$bdir"
        PKG_CONFIG_LIBDIR="${x264_dir}/lib/pkgconfig" \
        "$sdir/configure" \
            --enable-cross-compile \
            --cross-prefix="$TOOLCHAIN_PREFIX" \
            --arch=arm \
            --cpu=cortex-a9 \
            --target-os=linux \
            --prefix=/opt/ffmpeg-4.0.2 \
            --enable-shared \
            --disable-static \
            --enable-gpl \
            --enable-libx264 \
            --enable-avutil \
            --enable-avformat \
            --enable-avcodec \
            --enable-avdevice \
            --enable-avfilter \
            --enable-postproc \
            --enable-swresample \
            --enable-swscale \
            --enable-thumb \
            --disable-neon \
            --disable-vfp \
            --disable-doc \
            --disable-ffplay \
            --disable-ffprobe \
            --disable-debug \
            --extra-cflags="${STOCK_CFLAGS} -I${x264_dir}/include" \
            --extra-ldflags="${STOCK_ARCH_FLAGS} -L${x264_dir}/lib -Wl,-rpath-link,${x264_dir}/lib"
        make -j"$JOBS"
        make DESTDIR="$STAGE_DIR" install
    )
}

build_qt() {
    local bdir="$BLD_DIR/qt-4.8.6"
    local wdir="/work/opt-build/qt-wrappers/bin"
    local p
    for p in /tools/patches/qt/*.patch; do
        # Applied already when the reverse patch fits.
        patch -d "$QT_SRC_DIR" -p1 -R -f -s --dry-run < "$p" > /dev/null \
            || patch -d "$QT_SRC_DIR" -p1 -N -F0 < "$p"
    done
    rm -rf "$wdir"
    mkdir -p "$bdir" "$wdir"

    # Qt's qws/linux-arm-gnueabi-g++ mkspec calls arm-none-linux-gnueabi-*.
    cat > "$wdir/arm-none-linux-gnueabi-gcc" <<EOF
#!/usr/bin/env bash
exec "${TOOLCHAIN_PREFIX}gcc" ${STOCK_ARCH_FLAGS} "\$@"
EOF
    cat > "$wdir/arm-none-linux-gnueabi-g++" <<EOF
#!/usr/bin/env bash
exec "${TOOLCHAIN_PREFIX}g++" ${STOCK_ARCH_FLAGS} "\$@"
EOF
    chmod +x "$wdir/arm-none-linux-gnueabi-gcc" "$wdir/arm-none-linux-gnueabi-g++"
    for tool in ar objcopy strip ranlib ld nm; do
        ln -sf "${TOOLCHAIN_PREFIX}${tool}" "$wdir/arm-none-linux-gnueabi-${tool}"
    done

    # The host tools (qmake, moc, rcc, uic) are C++98.
    local host_gcc host_gxx
    host_gcc="$(command -v gcc)"
    host_gxx="$(command -v g++)"
    cat > "$wdir/g++" <<EOF
#!/usr/bin/env bash
exec "${host_gxx}" -std=gnu++98 -Wno-narrowing -Wno-deprecated-declarations "\$@"
EOF
    cat > "$wdir/gcc" <<EOF
#!/usr/bin/env bash
exec "${host_gcc}" -Wno-deprecated-declarations "\$@"
EOF
    # configure writes the day of the build into libQtCore.so.
    cat > "$wdir/date" <<EOF
#!/usr/bin/env bash
exec "$(command -v date)" -u -d 2026-12-22 "\$@"
EOF
    chmod +x "$wdir/g++" "$wdir/gcc" "$wdir/date"

    local tslib_dir="$STAGE_DIR/opt/tslib-1.12"

    (
        export PATH="$wdir:$PATH"
        cd "$bdir"
        if [[ ! -f "$bdir/Makefile" ]]; then
            "$QT_SRC_DIR/configure" \
                -prefix /opt/qt-4.8.6 \
                -opensource \
                -confirm-license \
                -release \
                -shared \
                -embedded arm \
                -little-endian \
                -xplatform qws/linux-arm-gnueabi-g++ \
                -depths 16,24,32,generic \
                -no-feature-CURSOR \
                -qt-zlib \
                -qt-libpng \
                -qt-libjpeg \
                -qt-freetype \
                -qt-gfx-linuxfb \
                -qt-gfx-transformed \
                -qt-kbd-linuxinput \
                -qt-mouse-linuxinput \
                -qt-mouse-tslib "-I${tslib_dir}/include" "-L${tslib_dir}/lib" \
                -no-webkit \
                -no-script \
                -no-scripttools \
                -no-declarative \
                -no-qt3support \
                -no-phonon \
                -no-multimedia \
                -no-audio-backend \
                -no-svg \
                -no-xmlpatterns \
                -no-opengl \
                -no-dbus \
                -no-sql-sqlite \
                -no-nis \
                -no-cups \
                -no-pch \
                -no-glib \
                -no-gtkstyle \
                -no-openssl \
                -nomake examples \
                -nomake demos \
                -nomake docs \
                -nomake tools \
                -nomake translations
        fi

        # Q_FOREACH has a `break` in a statement expression of the for clause.
        # With GCC 9 and later `continue` then ends the loop after the first
        # element, which breaks uic.
        if [[ -f "$bdir/include/QtCore/qglobal.h" ]] && ! grep -q "QT4_GCC9_FOREACH_FIX" "$bdir/include/QtCore/qglobal.h"; then
            cat >> "$bdir/include/QtCore/qglobal.h" <<'QGLOBAL_EOF'

/* QT4_GCC9_FOREACH_FIX: host GCC >= 9 safe Q_FOREACH (target GCC 4.9.4 unaffected) */
#if defined(__GNUC__) && (__GNUC__ >= 9) && defined(Q_FOREACH)
#undef Q_FOREACH
#define Q_FOREACH(variable, container) \
for (QForeachContainer<__typeof__(container)> _container_(container); \
     !_container_.brk && _container_.i != _container_.e; \
     __extension__ ({ ++_container_.brk; ++_container_.i; })) \
    for (variable = *_container_.i; !_container_.brk; --_container_.brk)
#endif
QGLOBAL_EOF
        fi

        make -j"$JOBS" sub-tools-bootstrap
        make -j"$JOBS" sub-moc sub-rcc sub-uic
        make -j"$JOBS" sub-corelib
        make -j"$JOBS" sub-network
        make -j"$JOBS" sub-gui
        make -j"$JOBS" sub-plugins
        make INSTALL_ROOT="$STAGE_DIR" \
            sub-corelib-install_subtargets \
            sub-network-install_subtargets \
            sub-gui-install_subtargets \
            sub-plugins-install_subtargets
    )
}

build_mjpg-streamer() {
    local sdir="$SRC_DIR/mjpg-streamer-2.0-310b29f4"
    local bdir="$BLD_DIR/mjpg-streamer-2.0-310b29f4"
    unpack mjpg-streamer-310b29f4a94c.tar.gz "$sdir"
    rm -rf "$bdir" && mkdir -p "$bdir"

    local exp="$sdir/mjpg-streamer-experimental"
    local cc="${TOOLCHAIN_PREFIX}gcc"
    (
        cd "$bdir"
        # The plugins are found through the run path. input_uvc.so takes
        # parse_resolution_opt from the program, hence -rdynamic.
        "$cc" $STOCK_CFLAGS -Wall -DLINUX -D_GNU_SOURCE \
            -DGIT_HASH="\"310b29f4a94c46652b20c4b7b6e5cf24e532af39\"" \
            -I"$exp" \
            "$exp/mjpg_streamer.c" \
            "$exp/utils.c" \
            -rdynamic \
            -Wl,--enable-new-dtags -Wl,-rpath,/opt/mjpg-streamer \
            -lpthread -ldl \
            -o "$bdir/mjpg_streamer"

        # NO_LIBJPEG: pass the camera's MJPEG on. The factory has no libjpeg.
        "$cc" $STOCK_CFLAGS -Wall -fPIC -shared -DLINUX -D_GNU_SOURCE -DNO_LIBJPEG \
            -I"$exp" \
            -Wl,-soname,input_uvc.so \
            "$exp/plugins/input_uvc/dynctrl.c" \
            "$exp/plugins/input_uvc/input_uvc.c" \
            "$exp/plugins/input_uvc/v4l2uvc.c" \
            -o "$bdir/input_uvc.so"

        "$cc" $STOCK_CFLAGS -Wall -fPIC -shared -DLINUX -D_GNU_SOURCE \
            -I"$exp" \
            -Wl,-soname,output_http.so \
            "$exp/plugins/output_http/httpd.c" \
            "$exp/plugins/output_http/output_http.c" \
            -o "$bdir/output_http.so"

        "$cc" $STOCK_CFLAGS -Wall -fPIC -shared -DLINUX -D_GNU_SOURCE \
            -I"$exp" \
            -Wl,-soname,input_file.so \
            "$exp/plugins/input_file/input_file.c" \
            -o "$bdir/input_file.so"

        "$cc" $STOCK_CFLAGS -Wall -fPIC -shared -DLINUX -D_GNU_SOURCE \
            -I"$exp" \
            -Wl,-soname,output_file.so \
            "$exp/plugins/output_file/output_file.c" \
            -o "$bdir/output_file.so"

        local dst="$STAGE_DIR/opt/mjpg-streamer"
        mkdir -p "$dst/bin" "$dst/www"
        install -m 0755 "$bdir/mjpg_streamer" "$dst/mjpg_streamer"
        ln -sf ../mjpg_streamer "$dst/bin/mjpg_streamer"
        install -m 0755 "$bdir/input_uvc.so" "$dst/input_uvc.so"
        install -m 0755 "$bdir/output_http.so" "$dst/output_http.so"
        install -m 0755 "$bdir/input_file.so" "$dst/input_file.so"
        install -m 0755 "$bdir/output_file.so" "$dst/output_file.so"
        cp -a "$exp/www/." "$dst/www/"
    )
}

# The factory's programs find a library by its soname and load soft-float code
# only.
verify() {
    local file=$STAGE_DIR/$1 soname=$2 got
    got=$(readelf -h "$file")
    if [[ ! "$got" =~ Flags:\ *0x5000202, ]]; then
        echo "$1: not a soft-float EABI5 file" >&2
        return 1
    fi
    if [[ -n "$soname" ]]; then
        got=$(readelf -d "$file" | sed -n 's/.*(SONAME).*\[\(.*\)\]$/\1/p')
    else
        got=$(readelf -l "$file" | sed -n 's/.*interpreter: \(.*\)\]$/\1/p')
        soname=/lib/ld-linux.so.3
    fi
    if [[ "$got" != "$soname" ]]; then
        echo "$1: $got instead of $soname" >&2
        return 1
    fi
}

# Package, file, soname. A file without a soname is a program.
EXPECTED='
tslib opt/tslib-1.12/lib/libts.so.0 libts.so.0
openssl opt/openssl-1.0.2d/lib/libssl.so.1.0.0 libssl.so.1.0.0
openssl opt/openssl-1.0.2d/lib/libcrypto.so.1.0.0 libcrypto.so.1.0.0
openssl opt/openssl-1.0.2d/bin/openssl
curl opt/cloud/curl-7.55.1-https/lib/libcurl.so.4 libcurl.so.4
boost opt/cloud/boost/lib/libboost_random.so.1.58.0 libboost_random.so.1.58.0
boost opt/cloud/boost/lib/libboost_system.so.1.58.0 libboost_system.so.1.58.0
boost opt/cloud/boost/lib/libboost_date_time.so.1.58.0 libboost_date_time.so.1.58.0
socketio opt/cloud/socketio/lib/libssioclient_arm.so.1 libssioclient_arm.so.1
x264 opt/x264/lib/libx264.so.148 libx264.so.148
ffmpeg opt/ffmpeg-4.0.2/lib/libavutil.so.56 libavutil.so.56
ffmpeg opt/ffmpeg-4.0.2/lib/libavformat.so.58 libavformat.so.58
ffmpeg opt/ffmpeg-4.0.2/lib/libavcodec.so.58 libavcodec.so.58
ffmpeg opt/ffmpeg-4.0.2/lib/libavdevice.so.58 libavdevice.so.58
ffmpeg opt/ffmpeg-4.0.2/lib/libavfilter.so.7 libavfilter.so.7
ffmpeg opt/ffmpeg-4.0.2/lib/libpostproc.so.55 libpostproc.so.55
ffmpeg opt/ffmpeg-4.0.2/lib/libswresample.so.3 libswresample.so.3
ffmpeg opt/ffmpeg-4.0.2/lib/libswscale.so.5 libswscale.so.5
qt opt/qt-4.8.6/lib/libQtCore.so.4 libQtCore.so.4
qt opt/qt-4.8.6/lib/libQtGui.so.4 libQtGui.so.4
qt opt/qt-4.8.6/lib/libQtNetwork.so.4 libQtNetwork.so.4
mjpg-streamer opt/mjpg-streamer/mjpg_streamer
mjpg-streamer opt/mjpg-streamer/input_uvc.so input_uvc.so
mjpg-streamer opt/mjpg-streamer/output_http.so output_http.so
mjpg-streamer opt/mjpg-streamer/input_file.so input_file.so
mjpg-streamer opt/mjpg-streamer/output_file.so output_file.so
'

[[ $# -gt 0 ]] || set -- tslib openssl curl boost socketio x264 ffmpeg \
    mjpg-streamer qt
mkdir -p "$SRC_DIR" "$BLD_DIR" "$STAGE_DIR" "$HOME"
for package in "$@"; do
    echo "=== $package" >&2
    "build_$package"
    while read -r owner file soname; do
        [[ "$owner" != "$package" ]] || verify "$file" "$soname"
    done <<< "$EXPECTED"
done
