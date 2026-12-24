#!/bin/sh
# Installs ad5m-emulator for this user, or a newer version over an older:
#
#   curl -fsSL https://raw.githubusercontent.com/maci0/ad5m-emulator/main/scripts/install.sh | sh
#
# It is one file, ~/.local/bin/ad5m-emulator. An update keeps the version
# before as ad5m-emulator.previous. No root. Printers are kept elsewhere, in
# ${XDG_CACHE_HOME:-~/.cache}/ad5m-emulator; this script does not touch them.
#
# The checksum finds a download that is broken. It does not help against
# somebody who controls the project's GitHub account: this script and the
# checksums come from there too.
# SPDX-License-Identifier: GPL-2.0-or-later

set -u

say() { printf '%s\n' "$*"; }
fail() {
    printf 'Not installed: %s\n' "$*" >&2
    exit 1
}

sum_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum <"$1"
    else
        shasum -a 256 <"$1"
    fi | cut -d ' ' -f 1
}

get() { curl -fL --retry 3 --connect-timeout 30 --speed-limit 1000 --speed-time 60 "$@"; }

# All in one function, called in the last line: a script that is cut off runs nothing.
main() {
    releases=https://github.com/maci0/ad5m-emulator/releases

    system="$(uname -s) $(uname -m)"
    case $system in
    'Linux x86_64' | 'Linux amd64') asset=ad5m-emulator-linux-x64 ;;
    *) fail "there is a program for Linux on x86-64 only, and this is $system. The printer runs in the browser too: https://maci0.github.io/ad5m-emulator/" ;;
    esac
    for tool in curl grep mktemp; do
        command -v "$tool" >/dev/null 2>&1 || fail "the program $tool is missing."
    done
    command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || fail 'the program sha256sum is missing.'
    [ -n "${HOME:-}" ] || fail 'HOME is not set.'

    bin=$HOME/.local/bin
    program=$bin/ad5m-emulator
    if [ -L "$program" ] || { [ -e "$program" ] && ! grep -q 'github.com/maci0/ad5m-emulator' "$program" 2>/dev/null; }; then
        fail "$program is there already and is not from this project. Move it away first."
    fi
    mkdir -p "$bin" || fail "$bin cannot be made."

    # Beside its place, so that it can be moved there in one step.
    new=$(mktemp -d "$bin/.ad5m-emulator-XXXXXX") || fail "nothing can be written to $bin."
    trap 'rm -rf "$new"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM HUP

    # The address of the latest version leads to that of its number.
    page=$(get -sS -o /dev/null -w '%{url_effective}' "$releases/latest") || fail 'GitHub could not be reached. The reason stands above. Start this again later.'
    version=${page##*/tag/v}
    case $version in
    *[!0-9.]* | '' | .*) fail 'GitHub names no version of ad5m-emulator.' ;;
    esac
    get -sS -o "$new/sums" "$releases/download/v$version/SHA256SUMS" || fail 'the list of checksums did not come. The reason stands above. Start this again.'
    sum=$(grep " [ *]$asset\$" "$new/sums" | cut -d ' ' -f 1)
    [ -n "$sum" ] || fail "version $version has no program for this system."

    if [ -e "$program" ] && [ "$(sum_of "$program")" = "$sum" ]; then
        say "ad5m-emulator $version is installed already: $program"
    else
        say "Downloading ad5m-emulator $version"
        get --progress-bar -o "$new/program" "$releases/download/v$version/$asset" || fail 'the download did not end well. The reason stands above. Start this again.'
        [ "$(sum_of "$new/program")" = "$sum" ] || fail 'the file that came is not the one of the release. Start this again.'
        chmod 755 "$new/program" || fail "$new/program cannot be made a program."
        "$new/program" --version >/dev/null </dev/null || fail 'the program does not start on this computer. It needs glibc, so not Alpine, and a processor of about 2008 or later.'
        if [ -e "$program" ]; then
            # A copy first: the command is never missing.
            { cp -p "$program" "$new/previous" && mv -f "$new/previous" "$program.previous"; } || fail "$program.previous could not be made."
        fi
        mv -f "$new/program" "$program" || fail "$program could not be made."
        say "Installed ad5m-emulator $version: $program"
    fi

    case :${PATH:-}: in
    *:"$bin":*) say 'Start it with: ad5m-emulator' ;;
    *)
        say "Start it with: $program"
        say "$bin is not on your PATH. To start it by its name, add this line to ~/.profile and log in again:"
        # shellcheck disable=SC2016
        say '    export PATH="$HOME/.local/bin:$PATH"'
        ;;
    esac
}

main "$@"
