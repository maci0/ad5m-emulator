#!/bin/bash
# Build Python 3.7.11, its extension modules, libffi 3.4.4 and the Klipper C
# helper with Linaro GCC 4.9.4, and OpenSSL 1.1.1w for hostapd from the OTA.
# Runs inside the container, after stage-opt.sh openssl.
#
# Stock starts /opt/Python-3.7.11/bin/python3.7 from /opt/klipper/start.sh and
# its site-packages hold greenlet 1.1.2, Jinja2 3.1.2, MarkupSafe 2.1.2,
# pyserial 3.5, pycparser 2.21 and numpy 1.20.2. cffi is newer than stock.
# usage: stage-python.sh [step...]
set -euo pipefail

src=/work/src-dl
b=/work/py-build
stage=$b/rootfs
host=$b/host
pfx=/opt/Python-3.7.11
tc=/work/build/toolchains/gcc-linaro-4.9.4-2017.01-x86_64_arm-linux-gnueabi/bin/arm-linux-gnueabi-
flags="-O2 -march=armv7-a -mtune=cortex-a7 -mfloat-abi=soft -mfpu=vfpv3-d16 -mthumb"
ssl=/work/opt-build/rootfs/opt/openssl-1.0.2d
export SOURCE_DATE_EPOCH LC_ALL PYTHONHASHSEED=0
mkdir -p "$stage" "$host" "$HOME"

# Unpack an archive from sources.tsv into its own new directory.
unpack() {
    local want
    want=$(awk -F'\t' -v f="$1" '$4 == f { print $5 }' /tools/sources.tsv)
    echo "$want  $src/$1" | sha256sum -c --quiet
    rm -rf "${b:?}/$2"
    mkdir -p "$b/$2"
    case "$1" in
        *.zip) unzip -q "$src/$1" -d "$b/$2.zip" && mv "$b/$2.zip"/*/* "$b/$2"/ \
            && rm -rf "$b/$2.zip" ;;
        *) tar -xf "$src/$1" -C "$b/$2" --strip-components=1 ;;
    esac
    cd "$b/$2"
}

step_openssl11() {
    unpack openssl-1.1.1w.tar.gz openssl11
    ./Configure linux-armv4 shared no-asm no-tests no-engine \
        --cross-compile-prefix="$tc" --prefix=/usr --openssldir=/etc/ssl \
        $flags
    make -j"$JOBS" build_libs
    install -D -m 755 libssl.so.1.1 "$stage/usr/lib/libssl.so.1.1"
    install -D -m 755 libcrypto.so.1.1 "$stage/usr/lib/libcrypto.so.1.1"
}

step_libffi() {
    unpack libffi-3.4.4.tar.gz libffi
    CC="${tc}gcc" CFLAGS="$flags" ./configure --host=arm-linux-gnueabi \
        --prefix=/opt/libffi-3.4.4 --disable-static --disable-docs \
        --disable-multi-os-directory
    make -j"$JOBS"
    make DESTDIR="$stage" install
}

step_zlib() {
    unpack zlib-1.3.1.tar.gz zlib
    CHOST=arm-linux-gnueabi CC="${tc}gcc" AR="${tc}ar" RANLIB="${tc}ranlib" \
        CFLAGS="$flags -fPIC" ./configure --static --prefix="$b/sysroot"
    make -j"$JOBS" libz.a
    install -D -m 644 libz.a "$b/sysroot/lib/libz.a"
    install -D -m 644 zlib.h "$b/sysroot/include/zlib.h"
    install -D -m 644 zconf.h "$b/sysroot/include/zconf.h"
}

step_hostpython() {
    unpack Python-3.7.11.tar.xz hostpython
    ./configure --prefix="$host" --with-ensurepip=install
    make -j"$JOBS"
    make install
}

step_python() {
    unpack Python-3.7.11.tar.xz python
    # GCC 4.9 ignores SOURCE_DATE_EPOCH, so sys.version gets its date here.
    sed -i "1i #define DATE \"$(date -u -d "@$SOURCE_DATE_EPOCH" '+%b %d %Y')\"\n#define TIME \"$(date -u -d "@$SOURCE_DATE_EPOCH" +%T)\"" \
        Modules/getbuildinfo.c
    printf 'ac_cv_file__dev_ptmx=yes\nac_cv_file__dev_ptc=no\n' > config.site
    export PATH="$host/bin:$PATH"
    CONFIG_SITE=$PWD/config.site CC="${tc}gcc" CXX="${tc}g++" AR="${tc}ar" \
        RANLIB="${tc}ranlib" READELF="${tc}readelf" CFLAGS="$flags" \
        CPPFLAGS="-I$b/sysroot/include -I$stage/opt/libffi-3.4.4/include" \
        LDFLAGS="-L$b/sysroot/lib -L$stage/opt/libffi-3.4.4/lib" \
        ./configure --host=arm-linux-gnueabi --build=x86_64-linux-gnu \
        --prefix=$pfx --enable-shared --disable-ipv6 --without-ensurepip \
        --with-openssl="$ssl" \
        LDFLAGS="-L$b/sysroot/lib -L$stage/opt/libffi-3.4.4/lib -Wl,-rpath-link,$ssl/lib"
    make -j"$JOBS"
    make DESTDIR="$stage" install
}

# Build an extension with the host interpreter and the target configuration.
cross_setup() {
    local lib=$stage$pfx/lib/python3.7
    (
        export PATH="$host/bin:$PATH"
        export _PYTHON_HOST_PLATFORM=linux-armv7l
        export _PYTHON_SYSCONFIGDATA_NAME=_sysconfigdata_m_linux_arm-linux-gnueabi
        export _PYTHON_PROJECT_BASE=$b/python
        export PYTHONPATH=$b/sysconfig
        export CC="${tc}gcc $flags" CXX="${tc}g++ $flags" AR="${tc}ar"
        export LDSHARED="${tc}gcc $flags -shared"
        export CFLAGS="-I$b/python/Include -I$b/python -I$stage/opt/libffi-3.4.4/include -fPIC"
        export LDFLAGS="-L$stage/opt/libffi-3.4.4/lib -L$stage$pfx/lib"
        export NPY_BLAS_ORDER='' NPY_LAPACK_ORDER='' BLAS=None LAPACK=None ATLAS=None
        mkdir -p "$PYTHONPATH"
        cp "$lib/$_PYTHON_SYSCONFIGDATA_NAME.py" "$PYTHONPATH/"
        python3.7 setup.py "$@"
    )
}

install_pkg() {
    cross_setup install --root="$stage" --prefix=$pfx \
        --single-version-externally-managed --no-compile
}

step_modules() {
    local f
    for f in pycparser-2.21 cffi-1.15.1 greenlet-1.1.2 MarkupSafe-2.1.2 \
        Jinja2-3.1.2 pyserial-3.5; do
        unpack "$f.tar.gz" "${f%-*}"
        install_pkg
    done
}

step_numpy() {
    # The numpy archive has no generated C files. Cython stays on the host.
    unpack Cython-0.29.37.tar.gz cython
    "$host/bin/python3.7" setup.py -q install --no-cython-compile \
        --single-version-externally-managed --root=/
    unpack numpy-1.20.2.zip numpy
    cross_setup build -j "$JOBS"
    install_pkg
}

step_klipper() {
    unpack klipper-e02b72560206.tar.gz klipper
    local d=$stage/opt/klipper s
    for s in /tools/patches/klipper/*.patch; do
        [ -f "$s" ] && patch -p1 < "$s"
    done
    rm -rf "$d"
    mkdir -p "$d"
    cp COPYING "$d/"
    # softfp keeps the calling convention of the rest and uses the VFP unit,
    # as the factory's helper does. Without it the step calculation takes so
    # long that a print stops with "Timer too close".
    # The source list comes from Klipper itself, so it cannot go stale.
    s=$(sed -n '/^SOURCE_FILES/,/^]/p' klippy/chelper/__init__.py \
        | grep -o "[a-z_0-9]*\.c")
    (cd klippy/chelper && "${tc}gcc" $flags -mfloat-abi=softfp -Wall \
        -shared -fPIC -flto -fwhole-program -fno-use-linker-plugin \
        -o c_helper.so $s -lm)
    "${tc}objdump" -d klippy/chelper/c_helper.so | grep -c "vmul\.f64" \
        || { echo "c_helper.so has no VFP code" >&2; exit 1; }
    cp -r klippy "$d/"
}

for s in "${@:-openssl11 libffi zlib hostpython python modules numpy klipper}"; do
    for t in $s; do
        echo "=== $t"
        "step_$t"
    done
done
echo "=== done"
