/*
 * block/ad5m-chunk.c on the host, with a worker that answers when the test
 * wants it to. What the guest reads must not depend on that.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "block/ad5m-chunk.c"

#define SIZE      (160 * MiB)
#define OPS       30000
#define MAX_BYTES (3 * CHUNK_SIZE)

struct WasmBridge wasm_bridge_state;
static BlockDriverState bs;
static ChunkState state;
static uint8_t *disk;       /* as the worker has it */
static uint8_t *want;       /* as the guest has to see it */
static uint8_t *taken[WASM_DISK_SLOTS];     /* read by the worker, not sent */
static unsigned late;       /* reads that stay open unless waited for */
static uint32_t seed;

uint64_t qemu_opt_get_size(QemuOpts *o, const char *name, uint64_t value)
{
    return strcmp(name, BLOCK_OPT_SIZE) ? value : SIZE;
}

static uint32_t rnd(uint32_t n)
{
    seed ^= seed << 13;
    seed ^= seed >> 17;
    seed ^= seed << 5;
    return seed % n;
}

static void answer(int n)
{
    struct WasmDiskSlot *slot = &emmc_slot.ring.slot[n];

    if (n == WASM_DISK_SLOTS) {
        if (slot->erase) {
            memset(disk + slot->offset, 0, slot->len);
        } else {
            memcpy(disk + slot->offset, state.write, slot->len);
        }
    } else {
        memcpy(state.chunks[slot->offset / CHUNK_SIZE].data, taken[n],
               slot->len);
        g_clear_pointer(&taken[n], free);
    }
    slot->state = WASM_DISK_DONE;
}

void worker_notify(void)
{
    struct WasmDiskSlot *slot = emmc_slot.ring.slot;
    unsigned open = 0;

    for (int n = 0; n < WASM_DISK_SLOTS; n++) {
        if (slot[n].state == WASM_DISK_REQUESTED) {
            open++;
            if (!taken[n]) {
                taken[n] = malloc(CHUNK_SIZE);
                memcpy(taken[n], disk + slot[n].offset, slot[n].len);
            }
        }
    }
    for (int n = 0; n < WASM_DISK_SLOTS && open > late; n++) {
        if (slot[n].state == WASM_DISK_REQUESTED) {
            answer(n);
            open--;
        }
    }
}

void worker_wait(int *word)
{
    answer(container_of(word, struct WasmDiskSlot, state) -
           emmc_slot.ring.slot);
}

/* The disk before the first write: each word tells where it is. */
static void start(bool stores, unsigned l)
{
    late = l;
    for (uint32_t i = 0; i < SIZE / 4; i++) {
        ((uint32_t *)disk)[i] = i ^ 0xa5000000;
    }
    memcpy(want, disk, SIZE);
    memset(&state, 0, sizeof(state));
    bs.opaque = &state;
    wasm_bridge_state.disk_stores = stores;
    assert(!chunk_open(&bs, NULL, 0, NULL));
}

/* Returns whether it is what was written last. */
static bool check(const char *name, uint32_t offset, uint32_t len)
{
    static uint8_t got[MAX_BYTES];
    uint32_t i = 0;

    assert(!chunk_rw(&bs, offset, len, got, false));
    while (i < len && got[i] == want[offset + i]) {
        i++;
    }
    if (i < len) {
        printf("%s: 0x%x reads as %02x, not %02x\n", name, offset + i, got[i],
               want[offset + i]);
    }
    return i == len;
}

/* Each chunk once, from the last to the first */
static int backwards(void)
{
    int bad = 0;

    start(false, 0);
    for (uint32_t i = state.n_chunks; i-- > 0;) {
        bad += !check("backwards", i * CHUNK_SIZE, CHUNK_SIZE);
    }
    chunk_close(&bs);
    return bad;
}

/* A write that finds no room changes nothing. */
static int full(void)
{
    static uint8_t data[CHUNK_SIZE];
    int bad = 0;

    start(false, 0);
    state.n_dirty = DIRTY_LIMIT / CHUNK_SIZE;
    for (uint32_t len = CHUNK_SIZE / 2; len <= CHUNK_SIZE; len *= 2) {
        memset(data, 0x5a, len);
        assert(chunk_rw(&bs, len * 8, len, data, true) == -ENOSPC);
        bad += !check("full", len * 8, len);
    }
    state.n_dirty = 0;
    chunk_close(&bs);
    return bad;
}

static int mixed(bool stores, unsigned l, uint32_t s)
{
    static uint8_t data[MAX_BYTES];
    uint32_t next = 0;
    int bad = 0;

    seed = s;
    start(stores, l);
    for (int n = 0; n < OPS && !bad; n++) {
        uint32_t len = (rnd(4) ? 1 + rnd(16) : 1 + rnd(MAX_BYTES / 512)) * 512;
        uint32_t offset = rnd(3) ? next : rnd(SIZE / 512) * 512;
        uint32_t what = rnd(20);

        if (offset + len > SIZE) {
            offset = 0;
        }
        next = offset + len;
        if (what < 13) {
            bad += !check(stores ? "stored" : "in memory", offset, len);
        } else if (what < 19) {
            memset(data, rnd(256), len);
            memcpy(data, &n, sizeof(n));
            memcpy(want + offset, data, len);
            assert(!chunk_rw(&bs, offset, len, data, true));
            if (rnd(2)) {
                assert(!chunk_flush(&bs));
            }
        } else {
            memset(want + offset, 0, len);
            assert(!chunk_co_pwrite_zeroes(&bs, offset, len, 0));
        }
    }
    chunk_close(&bs);
    if (stores && memcmp(disk, want, SIZE)) {
        printf("stored: the worker has other data than the guest\n");
        bad++;
    }
    printf("%s, %u late, seed %u: %s\n", stores ? "stored" : "in memory", l, s,
           bad ? "WRONG" : "ok");
    return bad;
}

int main(int argc, char **argv)
{
    uint32_t s = argc > 1 ? atoi(argv[1]) : 0;
    int bad = 0;

    disk = malloc(SIZE);
    want = malloc(SIZE);
    if (!s) {
        bad = backwards();
        printf("backwards: %d chunks wrong\n", bad);
        bad += full();
        return bad != 0;
    }
    for (unsigned l = 0; l <= 24; l += 12) {
        bad += mixed(false, l, s);
        bad += mixed(true, l, s);
    }
    return bad != 0;
}
