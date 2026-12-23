/*
 * LD_PRELOAD for a Klipper host next to an emulator that runs under -icount:
 * CLOCK_MONOTONIC_RAW, which Klipper's get_monotonic() reads, returns the
 * virtual time of the twin region in AD5M_TWIN. On a slow machine both sides
 * then slow down together. Every other clock is untouched.
 *
 * poll() waits in virtual time as well. Klipper's serial thread holds a command
 * back until an earlier one is due and sleeps in poll() for that long. With the
 * emulator at twice the speed of the wall clock it would wake up too late, and
 * the MCU shuts down with "Timer too close".
 *
 * The main thread leaves the last time it read or waited for in the file
 * AD5M_BEAT, so the test can hold the emulator back when this process does not
 * get the CPU.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#define _GNU_SOURCE
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>
#include "hw/ad5m/twin_state.h"

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static const Ad5mTwinState *state;
static int64_t *beat;
static int64_t seen, seen_real, out;
static double rate = 1;
static int64_t period = AD5M_TWIN_PERIOD_NS;

static int64_t real_now(void)
{
    struct timespec t;

    syscall(SYS_clock_gettime, CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000000000LL + t.tv_nsec;
}

__attribute__((constructor)) static void vclock_open(void)
{
    const char *path = getenv("AD5M_TWIN");
    int fd = path ? open(path, O_RDONLY | O_CLOEXEC) : -1;
    const char *p = getenv("AD5M_TWIN_PERIOD");
    const char *b = getenv("AD5M_BEAT");
    const Ad5mTwinHeader *h;

    if (fd < 0) {
        return;
    }
    if (p) {
        period = atoll(p);
    }
    h = mmap(NULL, AD5M_TWIN_REGION_SIZE, PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (h != MAP_FAILED) {
        state = (const void *)((const char *)h + h->off_state);
    }
    fd = b ? open(b, O_RDWR | O_CLOEXEC) : -1;
    if (fd >= 0) {
        void *m = mmap(NULL, sizeof(*beat), PROT_READ | PROT_WRITE, MAP_SHARED,
                       fd, 0);

        close(fd);
        beat = m == MAP_FAILED ? NULL : m;
    }
}

/* Between two publications the clock runs on at the last measured rate. */
static int64_t virtual_now(void)
{
    int64_t v, r, t;

    pthread_mutex_lock(&lock);
    v = __atomic_load_n(&state->vtime_ns, __ATOMIC_ACQUIRE);
    r = real_now();
    if (v != seen) {
        if (seen && r > seen_real) {
            double now = (double)(v - seen) / (r - seen_real);

            rate += (now - rate) * 0.1;
        }
        seen = v;
        seen_real = r;
    }
    t = (r - seen_real) * rate;
    t = v + (t < period ? t : period);
    out = t > out ? t : out;
    t = out;
    pthread_mutex_unlock(&lock);
    return t;
}

/* The same, and a sign of life if this is the main thread. */
static int64_t alive_now(void)
{
    int64_t v = virtual_now();

    if (beat && gettid() == getpid()) {
        __atomic_store_n(beat, v, __ATOMIC_RELEASE);
    }
    return v;
}

/* Looks at the clock every ms of wall time. */
int poll(struct pollfd *fds, nfds_t n, int timeout)
{
    int64_t end;
    int ret;

    if (!state || timeout <= 0) {
        return syscall(SYS_poll, fds, n, timeout);
    }
    end = alive_now() + timeout * 1000000LL;
    do {
        ret = syscall(SYS_poll, fds, n, 1);
    } while (!ret && alive_now() < end);
    return ret;
}

int clock_gettime(clockid_t id, struct timespec *t)
{
    if (id == CLOCK_MONOTONIC_RAW && state) {
        int64_t v = alive_now();

        t->tv_sec = v / 1000000000;
        t->tv_nsec = v % 1000000000;
        return 0;
    }
    return syscall(SYS_clock_gettime, id, t);
}
