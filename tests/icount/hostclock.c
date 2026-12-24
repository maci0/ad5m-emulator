/*
 * LD_PRELOAD for QEMU: each call of gettimeofday() is HOST_STEP seconds after
 * the one before. get_clock_realtime() is made of it.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include <stdatomic.h>
#include <stdlib.h>
#include <sys/time.h>

int gettimeofday(struct timeval *restrict tv, void *restrict tz)
{
    static atomic_long calls;
    const char *step = getenv("HOST_STEP");

    tv->tv_sec = 1798084800 + atomic_fetch_add(&calls, 1) *
                 (step ? atol(step) : 0);
    tv->tv_usec = 0;
    return 0;
}
