/*
 * Preloaded into QEMU by scripts/port/late.ts. After each timed wait that ends
 * by itself the main loop sleeps for another LATE_MS, so it is late for its
 * timers. At the end it says how often it did so, and how many mutexes the
 * other threads took: each round of the vCPU thread takes some. The thread of
 * the main loop is the first one that waits like that: on macOS it is not the
 * thread that the program starts with (system/main.c).
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#define _GNU_SOURCE
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/select.h>
#include <sys/time.h>
#include <time.h>

static _Atomic(pthread_t) main_loop;
static int late_ms;
static unsigned long times;
static atomic_ulong locks;

static void report(void)
{
    fprintf(stderr, "late: %lu times, locks %lu\n", times,
            atomic_load(&locks));
}

static void __attribute__((constructor)) start(void)
{
    late_ms = atoi(getenv("LATE_MS") ?: "0");
    atexit(report);
}

static int after_wait(int ret, int timed)
{
    struct timespec t = { .tv_nsec = late_ms * 1000000L };

    if (timed) {
        pthread_t none = 0;

        atomic_compare_exchange_strong(&main_loop, &none, pthread_self());
        if (!ret && late_ms && pthread_equal(pthread_self(), main_loop)) {
            times++;
            nanosleep(&t, NULL);
        }
    }
    return ret;
}

static void count_lock(void)
{
    if (!pthread_equal(pthread_self(), main_loop)) {
        atomic_fetch_add_explicit(&locks, 1, memory_order_relaxed);
    }
}

#ifdef __APPLE__
/* glib waits with select() on macOS. The name depends on its options. */
#ifdef __x86_64__
#define PLAIN "_select$1050"
#else
#define PLAIN "_select"
#endif
int plain_select(int, fd_set *, fd_set *, fd_set *, struct timeval *)
    __asm(PLAIN);
int ext_select(int, fd_set *, fd_set *, fd_set *, struct timeval *)
    __asm("_select$DARWIN_EXTSN");

static int late_plain(int n, fd_set *r, fd_set *w, fd_set *e, struct timeval *t)
{
    int timed = t && (t->tv_sec || t->tv_usec);

    return after_wait(plain_select(n, r, w, e, t), timed);
}

static int late_ext(int n, fd_set *r, fd_set *w, fd_set *e, struct timeval *t)
{
    int timed = t && (t->tv_sec || t->tv_usec);

    return after_wait(ext_select(n, r, w, e, t), timed);
}

static int counted_lock(pthread_mutex_t *mutex)
{
    count_lock();
    return pthread_mutex_lock(mutex);
}

/* dyld leaves the calls of this library itself alone. */
__attribute__((used, section("__DATA,__interpose")))
static const struct { const void *new, *old; } interpose[] = {
    { late_plain, plain_select },
    { late_ext, ext_select },
    { counted_lock, pthread_mutex_lock },
};
#else
#include <dlfcn.h>
#include <poll.h>

int ppoll(struct pollfd *fds, nfds_t n, const struct timespec *t,
          const sigset_t *set)
{
    static int (*real)(struct pollfd *, nfds_t, const struct timespec *,
                       const sigset_t *);

    if (!real) {
        real = dlsym(RTLD_NEXT, "ppoll");
    }
    return after_wait(real(fds, n, t, set), t && (t->tv_sec || t->tv_nsec));
}

int pthread_mutex_lock(pthread_mutex_t *mutex)
{
    static int (*real)(pthread_mutex_t *);

    if (!real) {
        real = dlsym(RTLD_NEXT, "pthread_mutex_lock");
    }
    count_lock();
    return real(mutex);
}
#endif
