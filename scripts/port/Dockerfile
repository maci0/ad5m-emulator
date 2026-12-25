# Compiler and static libraries for the Windows programs of
# scripts/build-port-qemu.sh. Base image, day of the packages and versions as in
# scripts/bundle/Dockerfile. The C library of Windows 10 and later (UCRT).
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
        bison bzip2 ca-certificates clang curl flex gcc g++-mingw-w64-ucrt64 gcc-mingw-w64-ucrt64 git libc6-dev \
        lld make meson ninja-build patch pkg-config python3-packaging python3-venv xz-utils && \
    rm -rf /var/lib/apt/lists/* && \
    test "$(dpkg-query -W -f '${Version}' mingw-w64-ucrt64-dev)" = 12.0.0-5 && \
    test "$(dpkg-query -W -f '${Version}' gcc-mingw-w64-ucrt64)" = 14.2.0-19+27+b1 && \
    test "$(dpkg-query -W -f '${Version}' clang-19)" = 1:19.1.7-3+b1
# QEMU itself is compiled with clang. That GCC has no thread-local variables of
# Windows: it asks a function for each access, 40 % of the time of the emulator.
RUN printf '#!/bin/sh\nexec clang --target=x86_64-w64-mingw32ucrt -fuse-ld=lld "$@"\n' >/usr/local/bin/x86_64-w64-mingw32ucrt-clang && \
    printf '#!/bin/sh\nexec clang++ --target=x86_64-w64-mingw32ucrt -fuse-ld=lld "$@"\n' >/usr/local/bin/x86_64-w64-mingw32ucrt-clang++ && \
    chmod +x /usr/local/bin/*

ENV PREFIX=/opt/port HOST=x86_64-w64-mingw32ucrt
ARG JOBS=8
COPY port/libs.sh /tmp/port/
COPY maths /tmp/maths
COPY port/windows/cross.ini /build/
COPY port/windows/utf8.rc port/windows/utf8.manifest /tmp/port/
RUN set -e; JOBS=$JOBS bash /tmp/port/libs.sh /build; \
    cd /tmp/port; $HOST-windres utf8.rc $PREFIX/lib/utf8.o; \
    rm -rf /build /tmp/port /tmp/maths
