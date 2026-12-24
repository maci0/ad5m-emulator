/*
 * What single events cost on this computer, in nanoseconds: those that QEMU
 * makes many of while it runs the printer.  Goes with the counters of a trial.
 * cc -O2 -pthread costs.c -o costs
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#define _GNU_SOURCE
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#ifdef __APPLE__
#include <pthread/qos.h>
#endif
#include <setjmp.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/select.h>
#include <time.h>
#include <unistd.h>

static int64_t now(void)
{
    struct timespec t;

    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000000000LL + t.tv_nsec;
}

#define COST(name, n, ...) do { \
        int64_t t0 = now(); \
        for (int i = 0; i < (n); i++) { \
            __VA_ARGS__; \
        } \
        printf("cost: %-28s %9.1f ns\n", name, (double)(now() - t0) / (n)); \
    } while (0)

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cond = PTHREAD_COND_INITIALIZER;
static int turn;
static int wake[2];
static __thread int own;

/* Half of a hand-over: wait for @me, then give the turn to the other one. */
static void pass(int me)
{
    pthread_mutex_lock(&lock);
    while (turn != me) {
        pthread_cond_wait(&cond, &lock);
    }
    turn = !me;
    pthread_cond_signal(&cond);
    pthread_mutex_unlock(&lock);
}

enum { PASSES = 20000 };

static void *other(void *arg)
{
    for (int i = 0; i < PASSES; i++) {
        pass(1);
    }
    return NULL;
}

/* As the main loop: sleeps in poll() and empties the pipe. */
static void *sleeper(void *arg)
{
    struct pollfd p = { wake[0], POLLIN, 0 };
    char b[512];

    for (;;) {
        poll(&p, 1, -1);
        if (read(wake[0], b, sizeof(b)) == 1 && b[0] == 'q') {
            return NULL;
        }
        pthread_mutex_lock(&lock);
        turn = 0;
        pthread_cond_signal(&cond);
        pthread_mutex_unlock(&lock);
    }
}

int main(int argc, char **argv)
{
    static volatile int hit = 0;
    sigjmp_buf env;
    pthread_t t;
    char b[512];

#ifdef __APPLE__
    if (argc > 1) {
        pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
    }
    printf("class %#x\n", (int)qos_class_self());
#endif
    COST("clock_gettime, monotonic", 1000000, now());
#ifdef __APPLE__
    COST("clock_gettime, monotonic raw", 1000000,
         struct timespec c; clock_gettime(CLOCK_MONOTONIC_RAW, &c));
    COST("clock_gettime, uptime raw", 1000000,
         struct timespec c; clock_gettime(CLOCK_UPTIME_RAW, &c));
#endif
    COST("sigsetjmp, siglongjmp", 1000000,
         if (!sigsetjmp(env, 0)) { siglongjmp(env, 1); } else { hit = i; });
    COST("mutex, free", 1000000,
         pthread_mutex_lock(&lock); pthread_mutex_unlock(&lock));
    COST("thread variable", 10000000, own += i; __asm__ volatile(""
         : : "r"(&own) : "memory"));
#if defined(__APPLE__) && defined(__aarch64__)
    pthread_jit_write_protect_np(1);
    COST("jit protect, same state", 1000000, pthread_jit_write_protect_np(1));
    COST("jit protect, changed", 1000000, pthread_jit_write_protect_np(i & 1));
#endif
    if (pipe(wake)) {
        return 1;
    }
    fcntl(wake[0], F_SETFL, O_NONBLOCK);
    COST("pipe write, read", 100000,
         if (write(wake[1], "x", 1) != 1 || read(wake[0], b, 512) != 1) {
             return 1;
         });
    struct pollfd p = { wake[0], POLLIN, 0 };
    COST("poll, no wait", 100000, poll(&p, 1, 0));
    COST("poll, 1 ms", 300, poll(&p, 1, 1));
    static const int waits[] = { 5, 20, 100, 500, 1000, 5000 };
    for (int k = 0; k < 6; k++) {
        struct timespec ts = { 0, waits[k] * 1000 };
        char name[40];
        fd_set rd;

        snprintf(name, sizeof(name), "pselect, %d us", waits[k]);
        COST(name, 200, FD_ZERO(&rd); FD_SET(wake[0], &rd);
             pselect(wake[0] + 1, &rd, NULL, NULL, &ts, NULL));
        snprintf(name, sizeof(name), "nanosleep, %d us", waits[k]);
        COST(name, 200, nanosleep(&ts, NULL));
    }
    pthread_create(&t, NULL, other, NULL);
    COST("hand-over of a lock, 2 ways", PASSES, pass(0));
    pthread_join(t, NULL);
    pthread_create(&t, NULL, sleeper, NULL);
    COST("wake the loop, wait for it", 20000,
         pthread_mutex_lock(&lock); turn = 1;
         if (write(wake[1], "x", 1) != 1) { return 1; }
         while (turn) { pthread_cond_wait(&cond, &lock); }
         pthread_mutex_unlock(&lock));
    if (write(wake[1], "q", 1) != 1) {
        return 1;
    }
    pthread_join(t, NULL);
    return 0;
}
