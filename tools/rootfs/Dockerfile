# Host tools for the root filesystem build. Nothing from this image enters the
# output. Debian 12 is used because the 2014 to 2018 sources do not configure
# with current GCC and Perl. The digest is debian:bookworm-slim of 2026-12-22.
ARG BASE=debian@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
FROM ${BASE}
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential bc bison flex cpio curl file git patch rsync tar bzip2 \
    xz-utils unzip python3 python3-dev python3-setuptools perl \
    libncurses-dev ca-certificates wget pkg-config gawk texinfo zlib1g-dev \
    libffi-dev libssl-dev \
    && rm -rf /var/lib/apt/lists/*
# Runs compose.ts.
RUN curl -fsSL --retry 5 -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-x64.zip \
    && echo "a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e  /tmp/bun.zip" | sha256sum -c - \
    && unzip -qj /tmp/bun.zip -d /usr/local/bin && rm /tmp/bun.zip
