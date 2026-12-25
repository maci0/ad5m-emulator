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
static uint8_t *dest[WASM_DISK_SLOTS];      /* where the answer goes */
static void *recent[64];    /* the last blocks from g_malloc */
static unsigned n_recent;
static unsigned late;       /* reads that stay open unless waited for */
static uint32_t seed;
static uint32_t refused = UINT32_MAX;   /* a chunk without data */
static uint32_t reading = UINT32_MAX;   /* the only chunk to wait for */
static int bad_waits;

uint64_t qemu_opt_get_size(QemuOpts *o, const char *name, uint64_t value)
{
    return strcmp(name, BLOCK_OPT_SIZE) ? value : SIZE;
}

void *test_malloc(size_t n)
{
    return recent[n_recent++ % 64] = malloc(n);
}

static uint8_t *find_block(uint32_t addr)
{
    for (unsigned n = 1; n <= 64; n++) {
        void *p = recent[(n_recent - n) % 64];

        if (p && (uint32_t)(uintptr_t)p == addr) {
            return p;
        }
    }
    assert(!"a request for memory that the driver did not allocate");
    return NULL;
}

static bool holds(struct WasmDiskSlot *slot, uint32_t chunk)
{
    uint64_t offset = (uint64_t)chunk * CHUNK_SIZE;

    return offset >= slot->offset && offset < slot->offset + slot->len;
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
        bool error = holds(slot, refused);

        if (!error) {
            memcpy(dest[n], taken[n], slot->len);
        }
        g_clear_pointer(&taken[n], free);
        if (error) {
            slot->state = WASM_DISK_ERROR;
            return;
        }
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
                dest[n] = find_block(slot[n].addr);
                taken[n] = malloc(slot[n].len);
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
    struct WasmDiskSlot *slot = container_of(word, struct WasmDiskSlot, state);
    int n = slot - emmc_slot.ring.slot;

    if (n < WASM_DISK_SLOTS) {
        if (!taken[n]) {
            printf("a wait for 0x%" PRIx64 " without a bell\n", slot->offset);
            exit(1);
        }
        if (reading != UINT32_MAX &&
            (slot->offset != (uint64_t)reading * CHUNK_SIZE ||
             slot->len > CHUNK_SIZE)) {
            printf("chunk %u waits for 0x%x bytes at 0x%" PRIx64 "\n",
                   reading, slot->len, slot->offset);
            bad_waits++;
        }
    }
    answer(n);
}

static void open_disk(bool stores)
{
    memset(&state, 0, sizeof(state));
    bs.opaque = &state;
    wasm_bridge_state.disk_stores = stores;
    assert(!chunk_open(&bs, NULL, 0, NULL));
}

/* The disk before the first write: each word tells where it is. */
static void start(bool stores, unsigned l)
{
    late = l;
    for (uint32_t i = 0; i < SIZE / 4; i++) {
        ((uint32_t *)disk)[i] = i ^ 0xa5000000;
    }
    memcpy(want, disk, SIZE);
    open_disk(stores);
}

/* Returns whether it is what was written last. */
static bool check(const char *name, uint32_t offset, uint32_t len)
{
    static uint8_t got[MAX_BYTES];
    uint32_t i = 0;

    if (chunk_rw(&bs, offset, len, got, false)) {
        printf("%s: 0x%x cannot be read\n", name, offset);
        return false;
    }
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

/* A chunk without data does not harm the chunks beside it. */
static int refuse(bool stores)
{
    const char *name = stores ? "refused, stored" : "refused, in memory";
    static uint8_t data[512];
    int bad = 0;

    start(stores, WASM_DISK_SLOTS);
    refused = 6;
    for (uint32_t i = 4; i < 8; i++) {
        if (i != refused) {
            bad += !check(name, i * CHUNK_SIZE, CHUNK_SIZE);
        } else if (chunk_rw(&bs, i * CHUNK_SIZE, 512, data, false) != -EIO) {
            printf("%s: chunk %u reads without data\n", name, i);
            bad++;
        }
    }
    refused = UINT32_MAX;
    bad += !check(name, 6 * CHUNK_SIZE, CHUNK_SIZE);
    chunk_close(&bs);

    /* Reads in a row leave the next chunks open. */
    start(stores, WASM_DISK_SLOTS);
    refused = 10;
    for (uint32_t i = 0; i < 5; i++) {
        bad += !check(name, i * CHUNK_SIZE, CHUNK_SIZE);
    }
    memset(data, 0x5a, sizeof(data));
    if (chunk_rw(&bs, 9 * CHUNK_SIZE, sizeof(data), data, true)) {
        printf("%s: chunk 9 cannot be written\n", name);
        bad++;
    } else {
        memcpy(want + 9 * CHUNK_SIZE, data, sizeof(data));
    }
    bad += !check(name, 9 * CHUNK_SIZE, CHUNK_SIZE);
    chunk_close(&bs);
    refused = UINT32_MAX;
    return bad;
}

/* The guest waits for the chunk that it reads and for no other. */
static int wait_for_one(bool stores)
{
    int bad = 0;

    bad_waits = 0;
    start(stores, WASM_DISK_SLOTS);
    for (reading = 0; reading < 64; reading++) {
        bad += !check("late", reading * CHUNK_SIZE, CHUNK_SIZE);
    }
    for (reading = 200; reading < 1000; reading += 5) {
        bad += !check("late", reading * CHUNK_SIZE, CHUNK_SIZE);
    }
    reading = UINT32_MAX;
    chunk_close(&bs);
    return bad + bad_waits;
}

/*
 * A disk that is kept in the browser, without network: chunk 4 is there and
 * the ones beside it never come.
 */
static int kept(void)
{
    static uint8_t data[CHUNK_SIZE];
    int bad = 0;

    bad_waits = 0;
    start(true, 0);
    memset(data, 0x5a, sizeof(data));
    memcpy(want + 4 * CHUNK_SIZE, data, sizeof(data));
    assert(!chunk_rw(&bs, 4 * CHUNK_SIZE, sizeof(data), data, true));
    chunk_close(&bs);

    late = WASM_DISK_SLOTS;
    open_disk(true);
    reading = 4;
    bad += !check("kept", 4 * CHUNK_SIZE, CHUNK_SIZE);
    if (bad_waits) {
        printf("kept: the machine stands still without network\n");
    }
    reading = UINT32_MAX;
    chunk_close(&bs);
    return bad + bad_waits;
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
    if (argc > 1 && !strcmp(argv[1], "answers")) {
        bad = refuse(false) + refuse(true);
        bad += wait_for_one(false) + wait_for_one(true);
        bad += kept();
        printf("answers: %d wrong\n", bad);
        return bad != 0;
    }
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
