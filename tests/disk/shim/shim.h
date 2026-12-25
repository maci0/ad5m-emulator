/*
 * The parts of QEMU that block/ad5m-chunk.c needs, for a build on the host.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef SHIM_H
#define SHIM_H

#include <assert.h>
#include <errno.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/uio.h>

#define KiB 1024
#define MiB (1024 * 1024)
#define GiB (1024 * 1024 * 1024)
#define MIN(a, b) ((a) < (b) ? (a) : (b))
#define MAX(a, b) ((a) > (b) ? (a) : (b))
#define container_of(p, t, m) ((t *)((char *)(p) - offsetof(t, m)))
#define DIV_ROUND_UP(n, d) (((n) + (d) - 1) / (d))
#define BDRV_SECTOR_SIZE 512
#define coroutine_fn
#define g_autofree
#define g_malloc test_malloc
#define g_malloc0(n) calloc(1, n)
#define g_new0(t, n) ((t *)calloc(n, sizeof(t)))
#define g_free free
#define g_strcmp0(a, b) strcmp((a) ? (a) : "", (b) ? (b) : "")
#define g_clear_pointer(p, f) (f(*(p)), *(p) = NULL)

/* One thread */
#define qatomic_read(p) (*(p))
#define qatomic_set(p, v) (*(p) = (v))
#define qatomic_load_acquire(p) (*(p))
#define qatomic_store_release(p, v) (*(p) = (v))
#define qatomic_inc(p) ((*(p))++)
typedef int QemuMutex;
#define qemu_mutex_init(m) ((void)(m))
#define qemu_mutex_destroy(m) ((void)(m))
#define QEMU_LOCK_GUARD(m) ((void)(m))

/* In test_chunk.c: a request holds 32 bits of an address. */
void *test_malloc(size_t n);

/* The worker, in test_chunk.c */
void worker_notify(void);
void worker_wait(int *state);
#define __builtin_wasm_memory_atomic_notify(p, n) worker_notify()
#define __builtin_wasm_memory_atomic_wait32(p, v, t) worker_wait(p)

typedef struct Error Error;
#define error_abort NULL
#define error_report(...) (fprintf(stderr, __VA_ARGS__), fputc('\n', stderr))
#define error_setg(errp, ...) ((void)(errp), error_report(__VA_ARGS__))

/* The test opens the disk by itself. */
typedef struct QDict QDict;
typedef struct QemuOpts QemuOpts;
typedef struct QemuOptsList {
    const char *name;
    int head;
    struct { const char *name; int type; const char *help; } desc[4];
} QemuOptsList;
enum { QEMU_OPT_SIZE = 1, QEMU_OPT_STRING };
#define BLOCK_OPT_SIZE "size"
#define QTAILQ_HEAD_INITIALIZER(h) 0
#define qemu_opts_create(l, id, f, e) ((void)(l), (QemuOpts *)NULL)
#define qemu_opts_absorb_qdict(o, d, e) ((void)(d))
#define qemu_opts_del(o) ((void)(o))
#define qemu_opt_get(o, n) ((const char *)NULL)
uint64_t qemu_opt_get_size(QemuOpts *o, const char *name, uint64_t value);

typedef struct QEMUFile QEMUFile;
#define qemu_put_be32(f, v) ((void)(f), (void)(v))
#define qemu_put_buffer(f, p, n) ((void)(p))
#define qemu_get_be32(f) UINT32_MAX
#define qemu_get_buffer(f, p, n) ((void)(p))
#define qemu_file_set_error(f, e) ((void)(e))
#define qemu_file_get_error(f) 0
typedef struct SaveVMHandlers {
    void (*save_state)(QEMUFile *f, void *opaque);
    int (*load_state)(QEMUFile *f, void *opaque, int version_id);
} SaveVMHandlers;
#define register_savevm_live(n, i, v, h, o) ((void)(h))
#define unregister_savevm(d, n, o) ((void)(o))

typedef struct QEMUIOVector { int niov; struct iovec *iov; } QEMUIOVector;
typedef int BdrvRequestFlags;
#define BDRV_REQ_MAY_UNMAP 4
typedef struct BlockDriverState {
    void *opaque;
    int supported_zero_flags;
} BlockDriverState;
typedef struct BlockDriver {
    const char *format_name;
    size_t instance_size;
    int (*bdrv_open)(BlockDriverState *, QDict *, int, Error **);
    void (*bdrv_close)(BlockDriverState *);
    int64_t (*bdrv_co_getlength)(BlockDriverState *);
    int (*bdrv_co_preadv)(BlockDriverState *, int64_t, int64_t, QEMUIOVector *,
                          BdrvRequestFlags);
    int (*bdrv_co_pwritev)(BlockDriverState *, int64_t, int64_t,
                           QEMUIOVector *, BdrvRequestFlags);
    int (*bdrv_co_pwrite_zeroes)(BlockDriverState *, int64_t, int64_t,
                                 BdrvRequestFlags);
    int (*bdrv_sync_rw)(BlockDriverState *, uint64_t, uint32_t, void *, bool);
    int (*bdrv_sync_flush)(BlockDriverState *);
    const char *const *strong_runtime_opts;
} BlockDriver;
#define bdrv_register(d) ((void)(d))
#define block_init(f) void test_init(void); void test_init(void) { f(); }

#endif
