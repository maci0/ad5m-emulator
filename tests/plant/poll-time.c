/*
 * What Klipper's serial thread does with vclock.c: waits in poll() and reads
 * CLOCK_MONOTONIC_RAW. Prints the shortest of some waits in ms of that clock.
 *
 * usage: poll-time WAIT_MS LIMIT_MS TRIES   (ends at the first below LIMIT_MS)
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#define _GNU_SOURCE
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static double now_ms(void)
{
    struct timespec t;

    clock_gettime(CLOCK_MONOTONIC_RAW, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

int main(int argc, char **argv)
{
    double best = 1e9;

    if (argc != 4) {
        return 2;
    }
    /* The first look at the clock begins the measurement of its rate. */
    now_ms();
    nanosleep(&(struct timespec){ .tv_nsec = 50 * 1000000 }, NULL);
    for (int i = 0; i < atoi(argv[3]) && best >= atof(argv[2]); i++) {
        double start = now_ms(), took;

        poll(NULL, 0, atoi(argv[1]));
        took = now_ms() - start;
        best = took < best ? took : best;
    }
    printf("%f\n", best);
    return 0;
}
