/*
 * LD_PRELOAD for QEMU: the vCPU thread sleeps for UNLOCK_US after each 7th
 * mutex that it gives back. A thread that waits for the lock gets it, and does
 * its work, before the vCPU thread goes on. Needs -name debug-threads=on.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int pthread_mutex_unlock(pthread_mutex_t *mutex)
{
    static int (*real)(pthread_mutex_t *);
    static __thread int here = -1;
    static __thread unsigned count;
    char name[16] = "";
    int ret;

    if (!real) {
        real = (int (*)(pthread_mutex_t *))dlsym(RTLD_NEXT,
                                                 "pthread_mutex_unlock");
    }
    ret = real(mutex);
    if (here < 0) {
        pthread_getname_np(pthread_self(), name, sizeof(name));
        if (!strncmp(name, "ALL CPUs", 8)) {
            here = 1;
        } else if (name[0] && strncmp(name, "qemu", 4)) {
            here = 0;
        }
    }
    if (here == 1 && ++count % 7 == 0) {
        usleep(atoi(getenv("UNLOCK_US") ? getenv("UNLOCK_US") : "0"));
    }
    return ret;
}
