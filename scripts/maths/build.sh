#!/usr/bin/env bash
# Makes libad5mmaths.a: log, exp and pow of musl and cbrt of glibc. The
# thermistor model calls them, and the last bits of those of a system depend on
# the system, in glibc also on whether the processor has FMA. The first three are
# what glibc uses on a processor without it.
# Usage: CC=... AR=... CFLAGS=... scripts/maths/build.sh MUSL_SOURCE GLIBC_SOURCE OUT.a
# Callers compile with the flags of scripts/maths/flags and link the whole archive.
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
musl=$1 glibc=$2 out=$3
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
flags=(-std=gnu11 -ffp-contract=off -U__FP_FAST_FMA -fno-builtin -Dhidden= "-I$here" "-I$musl/src/internal")
for f in log log_data exp exp_data pow pow_data __math_divzero __math_invalid \
    __math_oflow __math_uflow __math_xflow; do
    # shellcheck disable=SC2086
    ${CC:-cc} ${CFLAGS-} "${flags[@]}" -c "$musl/src/math/$f.c" -o "$work/$f.o"
done
# shellcheck disable=SC2086
${CC:-cc} ${CFLAGS-} "${flags[@]}" -D__cbrt=cbrt -D__frexp=frexp -D__ldexp=ldexp \
    -c "$glibc/sysdeps/ieee754/dbl-64/s_cbrt.c" -o "$work/cbrt.o"
rm -f "$out"
(cd "$work" && ${AR:-ar} rcs lib.a ./*.o)
cp "$work/lib.a" "$out"
