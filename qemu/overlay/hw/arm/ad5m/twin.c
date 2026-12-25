/*
 * AD5M twin region: mapping, publication, rings and the command consumer.
 *
 * Memory ordering, for readers in another process or thread:
 *
 *   State   Seqlock. The writer stores an odd seq, writes the fields, then
 *           stores the next even seq with release ordering. A reader loads
 *           seq with acquire ordering, copies, issues an acquire fence and
 *           loads seq again; it retries if the values differ or are odd.
 *   Rings   dep_head, uart_head and mmio_head are outside the seqlock. The
 *           record is written first, then the head with release ordering. A
 *           reader loads the head with acquire ordering. It has lost records
 *           if head - its own position exceeds the ring length, and must
 *           check that again after copying a record.
 *   Command The outside producer writes the record, then cmd_head with
 *           release ordering, and must keep cmd_head - cmd_tail within the
 *           ring length. QEMU stores cmd_tail with release ordering once a
 *           record is consumed.
 *   Header  magic is stored last, with release ordering.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/atomic.h"
#include "qemu/cutils.h"
#include "qemu/main-loop.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "qemu/units.h"
#include "exec/icount.h"
#include "hw/core/qdev.h"
#include "hw/core/qdev-properties.h"
#include "migration/vmstate.h"
#include "system/reset.h"
#include "system/runstate.h"
#include "ui/input.h"
#include "hw/ad5m/twin.h"
#include "t113.h"
#include "twin-skip.h"
#ifndef EMSCRIPTEN
#include <sys/mman.h>
#endif

#define TYPE_AD5M_TWIN "ad5m-twin"
OBJECT_DECLARE_SIMPLE_TYPE(Ad5mTwin, AD5M_TWIN)

/* Host time between looks at the command ring, also while the VM idles. */
#define CMD_POLL_MS         8
#define DRAM_DECAY_NS       500000000

enum {
    OFF_HEADER     = 0,
    OFF_STATE      = 0x1000,
    OFF_MMIO_COUNT = 0x2000,
    OFF_MMIO_DESC  = 0x3000,
    OFF_DRAM_HEAT  = 0x6000,
    OFF_CMD        = 0x8000,
    OFF_MMIO_RING  = 0x10000,
    OFF_UART_RING  = 0x50000,
    OFF_DEP_RING   = 0x100000,
    OFF_FB         = 0x300000,
};

QEMU_BUILD_BUG_ON(sizeof(Ad5mTwinState) > OFF_MMIO_COUNT - OFF_STATE);
QEMU_BUILD_BUG_ON(sizeof(Ad5mMmioCount) * AD5M_MMIO_REGIONS >
                  OFF_MMIO_DESC - OFF_MMIO_COUNT);
QEMU_BUILD_BUG_ON(sizeof(Ad5mMmioDesc) * AD5M_MMIO_REGIONS >
                  OFF_DRAM_HEAT - OFF_MMIO_DESC);
QEMU_BUILD_BUG_ON(AD5M_DRAM_PAGES > OFF_CMD - OFF_DRAM_HEAT);
QEMU_BUILD_BUG_ON(sizeof(Ad5mCmdRecord) * AD5M_CMD_RING_LEN >
                  OFF_MMIO_RING - OFF_CMD);
QEMU_BUILD_BUG_ON(sizeof(Ad5mMmioRecord) * AD5M_MMIO_RING_LEN >
                  OFF_UART_RING - OFF_MMIO_RING);
QEMU_BUILD_BUG_ON(sizeof(Ad5mUartRecord) * AD5M_UART_RING_LEN >
                  OFF_DEP_RING - OFF_UART_RING);
QEMU_BUILD_BUG_ON(sizeof(Ad5mDepRecord) * AD5M_DEP_RING_LEN >
                  OFF_FB - OFF_DEP_RING);
QEMU_BUILD_BUG_ON(AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4 >
                  AD5M_TWIN_REGION_SIZE - OFF_FB);
/* The region is little-endian and written with plain stores. */
QEMU_BUILD_BUG_ON(HOST_BIG_ENDIAN);

struct Ad5mTwin {
    DeviceState parent_obj;

    char *path;
    QEMUTimer publish_timer;
    QEMUTimer cmd_timer;
    uint32_t dram_decay;        /* publications since the last halving */
    uint32_t period_ns;
    /* Hold work.boot_stage and configured_mcus while a state is saved. */
    uint32_t saved_stage;
    uint32_t saved_mcus;
};

typedef struct WatchedRegion {
    MemoryRegionOps ops;
    const MemoryRegionOps *orig;
    void *opaque;
    uint32_t base;
    int region;
} WatchedRegion;

/* Incremental decoder for MCU to host Klipper frames (msgproto.py). */
typedef struct KlipperSniffer {
    uint8_t buf[64];
    uint8_t len;
} KlipperSniffer;

/* Only in the browser, see system/wasm-bridge.c */
__attribute__((weak)) void wasm_bridge_tick(int64_t now);

static uint8_t twin_static[AD5M_TWIN_REGION_SIZE] QEMU_ALIGNED(4096);
static uint8_t *twin_base = twin_static;
static Ad5mTwinState work;
static Ad5mTwin *twin_dev;
static int region_count;
static uint32_t trace_cores;
static char console_line[128];
static unsigned console_len;
static KlipperSniffer sniffer[2];
static uint32_t configured_mcus;

static NotifierList refresh_notifiers =
    NOTIFIER_LIST_INITIALIZER(refresh_notifiers);
static NotifierList command_notifiers =
    NOTIFIER_LIST_INITIALIZER(command_notifiers);

static inline Ad5mTwinState *shared_state(void)
{
    return (Ad5mTwinState *)(twin_base + OFF_STATE);
}

static inline uint32_t vtime_us(void)
{
    return qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) / SCALE_US;
}

void *ad5m_twin_region(void)
{
    return twin_base;
}

Ad5mTwinState *ad5m_twin_state(void)
{
    return &work;
}

static void twin_store(void)
{
    /* One block from boot_stage to fb_seq; the ring heads follow it. */
    const size_t first = offsetof(Ad5mTwinState, boot_stage);
    const size_t end = offsetof(Ad5mTwinState, dep_head);
    const size_t hardware = offsetof(Ad5mTwinState, cpu_khz);
    Ad5mTwinState *s = shared_state();

    qatomic_set(&s->seq, ++work.seq);
    smp_wmb();
    memcpy((uint8_t *)s + first, (uint8_t *)&work + first, end - first);
    memcpy((uint8_t *)s + hardware, (uint8_t *)&work + hardware,
           sizeof(work) - hardware);
    s->dep_dropped = work.dep_dropped;
    qatomic_store_release(&s->seq, ++work.seq);
}

static void twin_publish(void)
{
    work.vtime_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    work.insns_total = icount_enabled() ? icount_get_insns() : 0;
    notifier_list_notify(&refresh_notifiers, &work);
    twin_store();
}

/* Rings */

void ad5m_twin_deposit(const Ad5mDepRecord *rec)
{
    Ad5mDepRecord *ring = (Ad5mDepRecord *)(twin_base + OFF_DEP_RING);
    uint32_t head = work.dep_head;

    ring[head % AD5M_DEP_RING_LEN] = *rec;
    if (head >= AD5M_DEP_RING_LEN) {
        work.dep_dropped++;     /* the oldest record was overwritten */
    }
    work.dep_head = head + 1;
    qatomic_store_release(&shared_state()->dep_head, work.dep_head);
}

/*
 * Message id of "config is_config=%c crc=%u is_shutdown=%c move_count=%hu" in
 * the identify dictionary of both stock images
 * (ad5m-decomp lab/mcu-rebrew/src/mcu_boot/identify_dict.json).
 */
#define KLIPPER_MSG_CONFIG 82

static bool klipper_config_reply(KlipperSniffer *k, uint8_t byte)
{
    bool hit = false, whole = false;

    if (k->len == sizeof(k->buf)) {
        k->len = 0;
    }
    k->buf[k->len++] = byte;
    if (byte != 0x7e) {
        return false;
    }
    /* Frame: length, sequence (0x1n), payload, CRC16, 0x7e. */
    for (unsigned i = 0; i + 7 <= k->len; i++) {
        const uint8_t *f = &k->buf[i];

        if (f[0] == k->len - i && (f[1] & 0xf0) == 0x10) {
            hit = f[2] == KLIPPER_MSG_CONFIG && f[3] == 1;
            whole = true;
            break;
        }
    }
    /* 0x7e may also be data, so an incomplete frame stays buffered. */
    if (whole || k->buf[0] == k->len || k->len < 5) {
        k->len = 0;
    }
    return hit;
}

static void console_byte(uint8_t byte)
{
    static const struct {
        const char *text;
        Ad5mBootStage stage;
    } marks[] = {
        { "BOOT0 is starting", AD5M_STAGE_BOOT0 },
        { "U-Boot 20", AD5M_STAGE_UBOOT },
        { "Linux version ", AD5M_STAGE_KERNEL },
        { "Run /", AD5M_STAGE_USERSPACE },
        { "init started", AD5M_STAGE_USERSPACE },
    };

    if (byte != '\n' && byte != '\r') {
        if (console_len < sizeof(console_line) - 1) {
            console_line[console_len++] = byte;
        }
        return;
    }
    console_line[console_len] = '\0';
    console_len = 0;
    for (unsigned i = 0; i < ARRAY_SIZE(marks); i++) {
        if (strstr(console_line, marks[i].text)) {
            ad5m_twin_set_stage(marks[i].stage);
        }
    }
}

void ad5m_twin_uart(uint8_t port, uint8_t dir, uint8_t byte)
{
    Ad5mUartRecord *ring = (Ad5mUartRecord *)(twin_base + OFF_UART_RING);
    uint32_t head = work.uart_head;

    ring[head % AD5M_UART_RING_LEN] = (Ad5mUartRecord) {
        .vtime_us = vtime_us(), .port = port, .dir = dir, .byte = byte,
    };
    work.uart_head = head + 1;
    qatomic_store_release(&shared_state()->uart_head, work.uart_head);

    if (port == 3 && dir == 0) {
        console_byte(byte);
    } else if ((port == 1 || port == 5) && dir == 1) {
        if (klipper_config_reply(&sniffer[port == 5], byte)) {
            configured_mcus |= 1u << (port == 5);
            if (configured_mcus == 3) {
                ad5m_twin_set_stage(AD5M_STAGE_KLIPPER);
            }
        }
    }
}

/* Stages only advance; OFF restarts the sequence. */
void ad5m_twin_set_stage(Ad5mBootStage stage)
{
    if (stage == AD5M_STAGE_OFF) {
        configured_mcus = 0;
        console_len = 0;
        memset(sniffer, 0, sizeof(sniffer));
        work.boot_stage = stage;
    } else if (stage > work.boot_stage) {
        work.boot_stage = stage;
    }
}

/* MMIO table */

int ad5m_twin_add_region(const char *name, uint32_t base, uint32_t size,
                         unsigned core, bool stub)
{
    Ad5mMmioDesc *desc = (Ad5mMmioDesc *)(twin_base + OFF_MMIO_DESC);

    /* The last row stays empty: it ends the table. */
    if (region_count >= AD5M_MMIO_REGIONS - 1) {
        return -1;
    }
    desc += region_count;
    desc->base = base;
    desc->size = size;
    desc->core = core;
    desc->flags = stub ? 1 : 0;
    pstrcpy(desc->name, sizeof(desc->name), name);
    return region_count++;
}

void ad5m_twin_mmio(int region, uint32_t addr, uint32_t value,
                    unsigned size, bool is_write)
{
    Ad5mMmioCount *count = (Ad5mMmioCount *)(twin_base + OFF_MMIO_COUNT);
    Ad5mMmioRecord *ring;
    uint32_t core, head;

    if (region < 0) {
        return;
    }
    if (is_write) {
        count[region].writes++;
    } else {
        count[region].reads++;
    }
    if (likely(!trace_cores)) {
        return;
    }
    core = ((Ad5mMmioDesc *)(twin_base + OFF_MMIO_DESC))[region].core;
    if (!(trace_cores & (1u << core))) {
        return;
    }
    ring = (Ad5mMmioRecord *)(twin_base + OFF_MMIO_RING);
    head = work.mmio_head;
    ring[head % AD5M_MMIO_RING_LEN] = (Ad5mMmioRecord) {
        .vtime_us = vtime_us(), .addr = addr, .value = value,
        .core = core, .is_write = is_write, .size = size, .region = region,
    };
    work.mmio_head = head + 1;
    qatomic_store_release(&shared_state()->mmio_head, work.mmio_head);
}

static MemTxResult watch_read(void *opaque, hwaddr addr, uint64_t *data,
                              unsigned size, MemTxAttrs attrs)
{
    WatchedRegion *w = opaque;
    MemTxResult r = MEMTX_OK;

    if (w->orig->read_with_attrs) {
        r = w->orig->read_with_attrs(w->opaque, addr, data, size, attrs);
    } else {
        *data = w->orig->read(w->opaque, addr, size);
    }
    ad5m_twin_mmio(w->region, w->base + addr, *data, size, false);
    return r;
}

static MemTxResult watch_write(void *opaque, hwaddr addr, uint64_t data,
                               unsigned size, MemTxAttrs attrs)
{
    WatchedRegion *w = opaque;

    ad5m_twin_mmio(w->region, w->base + addr, data, size, true);
    if (w->orig->write_with_attrs) {
        return w->orig->write_with_attrs(w->opaque, addr, data, size, attrs);
    }
    w->orig->write(w->opaque, addr, data, size);
    return MEMTX_OK;
}

bool ad5m_twin_skip(MemoryRegion *mr, uint32_t reads, uint32_t writes)
{
    if (trace_cores) {
        return false;
    }
    if (mr->ops->read_with_attrs == watch_read) {
        WatchedRegion *w = mr->opaque;

        if (w->region >= 0) {
            Ad5mMmioCount *count =
                (Ad5mMmioCount *)(twin_base + OFF_MMIO_COUNT) + w->region;

            count->reads += reads;
            count->writes += writes;
        }
    }
    return true;
}

static void watch_leaves(MemoryRegion *mr, uint32_t base, int region)
{
    MemoryRegion *sub;
    WatchedRegion *w;

    if (mr->alias) {
        watch_leaves(mr->alias, base - mr->alias_offset, region);
        return;
    }
    QTAILQ_FOREACH(sub, &mr->subregions, subregions_link) {
        watch_leaves(sub, base + sub->addr, region);
    }
    if (memory_region_is_ram(mr) || mr->rom_device || !mr->ops ||
        mr->ops->read_with_attrs == watch_read ||
        !(mr->ops->read || mr->ops->read_with_attrs) ||
        !(mr->ops->write || mr->ops->write_with_attrs)) {
        return;
    }
    w = g_new0(WatchedRegion, 1); /* lives as long as the machine */
    w->orig = mr->ops;
    w->opaque = mr->opaque;
    w->base = base;
    w->region = region;
    w->ops = *mr->ops;
    w->ops.read = NULL;
    w->ops.write = NULL;
    w->ops.read_with_attrs = watch_read;
    w->ops.write_with_attrs = watch_write;
    mr->ops = &w->ops;
    mr->opaque = w;
}

int ad5m_twin_watch(MemoryRegion *mr, const char *name, uint32_t base,
                    uint32_t size, unsigned core, bool stub)
{
    int region = ad5m_twin_add_region(name, base, size, core, stub);

    if (region >= 0) {
        watch_leaves(mr, base, region);
    }
    return region;
}

void ad5m_twin_watch_container(MemoryRegion *container, unsigned core)
{
    MemoryRegion *mr;

    QTAILQ_FOREACH(mr, &container->subregions, subregions_link) {
        bool leaf = QTAILQ_EMPTY(&mr->subregions);

        if (mr->alias || mr->rom_device || memory_region_is_ram(mr) ||
            (leaf && !mr->ops)) {
            continue;
        }
        /* create_unimplemented_devices() maps at a negative priority. */
        ad5m_twin_watch(mr, memory_region_name(mr), mr->addr,
                        memory_region_size(mr), core, mr->priority < 0);
    }
}

void ad5m_twin_dram_touch(uint64_t addr, uint32_t len)
{
    uint8_t *heat = twin_base + OFF_DRAM_HEAT;
    uint64_t page, last;

    if (addr < T113_DRAM_BASE || !len) {
        return;
    }
    page = (addr - T113_DRAM_BASE) / AD5M_DRAM_PAGE_SIZE;
    last = (addr - T113_DRAM_BASE + len - 1) / AD5M_DRAM_PAGE_SIZE;
    for (; page <= last && page < AD5M_DRAM_PAGES; page++) {
        if (heat[page] < UINT8_MAX) {
            heat[page]++;
        }
    }
}

/* Commands */

void ad5m_twin_add_refresh_notifier(Notifier *n)
{
    notifier_list_add(&refresh_notifiers, n);
}

void ad5m_twin_add_command_notifier(Notifier *n)
{
    notifier_list_add(&command_notifiers, n);
}

/*
 * QEMU's input layer drops events while the VM is stopped. A button state that
 * repeats goes through: the panel ignores it, and after a load only the panel
 * knows whether it is pressed.
 */
static void twin_touch(uint32_t x, uint32_t y, bool down)
{
    qemu_input_queue_abs(NULL, INPUT_AXIS_X, MIN(x, AD5M_FB_WIDTH - 1),
                         0, AD5M_FB_WIDTH);
    qemu_input_queue_abs(NULL, INPUT_AXIS_Y, MIN(y, AD5M_FB_HEIGHT - 1),
                         0, AD5M_FB_HEIGHT);
    qemu_input_queue_btn(NULL, INPUT_BUTTON_LEFT, down);
    qemu_input_event_sync();
}

/*
 * With -icount catchup=on, commands are taken on the publish tick only, and
 * at_ns returns its time: sent again with these times to an equal machine, the
 * commands have the same effect on it.
 */
static bool twin_run_commands(int64_t now)
{
    Ad5mCmdRecord *ring = (Ad5mCmdRecord *)(twin_base + OFF_CMD);
    Ad5mTwinState *s = shared_state();
    uint32_t head = qatomic_load_acquire(&s->cmd_head);
    uint32_t tail = work.cmd_tail;
    bool any = head != tail;

    if (head - tail > AD5M_CMD_RING_LEN) {
        tail = head - AD5M_CMD_RING_LEN; /* the producer overran us */
    }
    while (tail != head) {
        /* Copied, because the producer can rewrite the slot. */
        Ad5mCmdRecord *slot = &ring[tail % AD5M_CMD_RING_LEN];
        Ad5mCmdRecord cmd = *slot;

        if (icount_catchup_enabled()) {
            if (cmd.at_ns > now) {
                break;
            }
            slot->at_ns = now;
        }
        switch (cmd.op) {
        case AD5M_CMD_NOP:
            break;
        case AD5M_CMD_TOUCH:
            twin_touch(cmd.arg0, cmd.arg1, cmd.arg2);
            break;
        case AD5M_CMD_MMIO_TRACE:
            trace_cores = cmd.arg0;
            break;
        case AD5M_CMD_RESET:
            notifier_list_notify(&command_notifiers, &cmd);
            qemu_system_reset_request(SHUTDOWN_CAUSE_HOST_UI);
            break;
        default:
            notifier_list_notify(&command_notifiers, &cmd);
            break;
        }
        work.cmd_tail = ++tail;
        qatomic_store_release(&s->cmd_tail, tail);
    }
    return any;
}

/* Device */

static void twin_cmd_tick(void *opaque)
{
    Ad5mTwin *t = opaque;

    /* A stopped VM does not run the publish timer. */
    if (twin_run_commands(-1)) {
        twin_publish();
    }
    timer_mod(&t->cmd_timer,
              qemu_clock_get_ms(QEMU_CLOCK_REALTIME) + CMD_POLL_MS);
}

static void twin_publish_tick(void *opaque)
{
    Ad5mTwin *t = opaque;
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);

    if (++t->dram_decay >= DRAM_DECAY_NS / t->period_ns) {
        uint8_t *heat = twin_base + OFF_DRAM_HEAT;

        t->dram_decay = 0;
        for (unsigned i = 0; i < AD5M_DRAM_PAGES; i++) {
            heat[i] >>= 1;
        }
    }
    if (icount_catchup_enabled()) {
        if (now % ICOUNT_REPEAT_NS < t->period_ns) {
            icount_repeat_point();
        }
        twin_run_commands(now);
    }
    twin_publish();
    if (wasm_bridge_tick) {
        wasm_bridge_tick(now);
    }
    timer_mod(&t->publish_timer,
              QEMU_ALIGN_DOWN(now, t->period_ns) + t->period_ns);
}

static uint8_t *twin_map_file(const char *path, Error **errp)
{
#ifdef EMSCRIPTEN
    error_setg(errp, "ad5m-twin: a file mapping needs a native host");
    return NULL;
#else
    void *map;
    int fd = qemu_create(path, O_RDWR, 0600, errp);

    if (fd < 0) {
        return NULL;
    }
    /* Never shrunk: a reader may still have an old mapping of it. */
    if (ftruncate(fd, AD5M_TWIN_REGION_SIZE) < 0) {
        error_setg_errno(errp, errno, "ad5m-twin: cannot size '%s'", path);
        close(fd);
        return NULL;
    }
    map = mmap(NULL, AD5M_TWIN_REGION_SIZE, PROT_READ | PROT_WRITE,
               MAP_SHARED, fd, 0);
    if (map == MAP_FAILED) {
        error_setg_errno(errp, errno, "ad5m-twin: cannot map '%s'", path);
        close(fd);
        return NULL;
    }
    close(fd);
    return map;
#endif
}

static void twin_reset(void *opaque)
{
    ad5m_twin_set_stage(AD5M_STAGE_OFF);
    /* The page looks while the machine is paused after the reset. */
    twin_store();
}

static void ad5m_twin_realize(DeviceState *dev, Error **errp)
{
    Ad5mTwin *t = AD5M_TWIN(dev);
    Ad5mTwinHeader *h;

    if (twin_dev) {
        error_setg(errp, "only one ad5m-twin can exist");
        return;
    }
    if (t->period_ns < 10000 || t->period_ns > DRAM_DECAY_NS) {
        error_setg(errp, "period-ns must be within 10000 and %d",
                   DRAM_DECAY_NS);
        return;
    }
    if (t->path && t->path[0]) {
        uint8_t *map = twin_map_file(t->path, errp);

        if (!map) {
            return;
        }
        /* Regions may already be registered in the static buffer. */
        qatomic_set(&((Ad5mTwinHeader *)map)->magic, 0);
        smp_wmb();
        memcpy(map + sizeof(uint32_t), twin_static + sizeof(uint32_t),
               AD5M_TWIN_REGION_SIZE - sizeof(uint32_t));
        twin_base = map;
    }
    twin_dev = t;

    h = (Ad5mTwinHeader *)twin_base;
    h->abi = AD5M_TWIN_ABI;
    h->region_size = AD5M_TWIN_REGION_SIZE;
    h->off_state = OFF_STATE;
    h->off_mmio_count = OFF_MMIO_COUNT;
    h->off_mmio_desc = OFF_MMIO_DESC;
    h->off_dram_heat = OFF_DRAM_HEAT;
    h->off_dep_ring = OFF_DEP_RING;
    h->off_uart_ring = OFF_UART_RING;
    h->off_mmio_ring = OFF_MMIO_RING;
    h->off_cmd_ring = OFF_CMD;
    h->off_fb = OFF_FB;
    ((Ad5mTwinState *)(twin_base + OFF_STATE))->features =
        AD5M_FEATURE_RESTART | AD5M_FEATURE_POWER | AD5M_FEATURE_HARDWARE;
    qatomic_store_release(&h->magic, AD5M_TWIN_MAGIC);

    qemu_register_reset(twin_reset, t);
    timer_init_ns(&t->publish_timer, QEMU_CLOCK_VIRTUAL, twin_publish_tick, t);
    timer_init_ms(&t->cmd_timer, QEMU_CLOCK_REALTIME, twin_cmd_tick, t);
    timer_mod(&t->publish_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL));
    if (!icount_catchup_enabled()) {
        timer_mod(&t->cmd_timer, qemu_clock_get_ms(QEMU_CLOCK_REALTIME));
    }
}

/*
 * The rings and counters are a log for viewers and are not migrated. The ring
 * heads keep counting from the values of this process.
 */
static int twin_pre_load(void *opaque)
{
    if (!icount_catchup_enabled()) {
        twin_run_commands(-1);
    }
    return 0;
}

static int twin_pre_save(void *opaque)
{
    Ad5mTwin *t = opaque;

    t->saved_stage = work.boot_stage;
    t->saved_mcus = configured_mcus;
    return 0;
}

static int twin_post_load(void *opaque, int version_id)
{
    Ad5mTwin *t = opaque;

    work.boot_stage = t->saved_stage;
    configured_mcus = t->saved_mcus;
    return 0;
}

static const VMStateDescription vmstate_ad5m_twin = {
    .name = TYPE_AD5M_TWIN,
    .version_id = 2,
    .minimum_version_id = 2,
    .pre_load = twin_pre_load,
    .pre_save = twin_pre_save,
    .post_load = twin_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_TIMER(publish_timer, Ad5mTwin),
        VMSTATE_UINT32(dram_decay, Ad5mTwin),
        VMSTATE_UINT32(saved_stage, Ad5mTwin),
        VMSTATE_UINT32(saved_mcus, Ad5mTwin),
        VMSTATE_END_OF_LIST()
    },
};

static const Property ad5m_twin_properties[] = {
    DEFINE_PROP_STRING("path", Ad5mTwin, path),
    /* Shorter only for a test that reads its clock from the region. */
    DEFINE_PROP_UINT32("period-ns", Ad5mTwin, period_ns, AD5M_TWIN_PERIOD_NS),
};

static void ad5m_twin_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);

    dc->realize = ad5m_twin_realize;
    dc->vmsd = &vmstate_ad5m_twin;
    dc->user_creatable = false; /* created by ad5m_twin_init() */
    device_class_set_props(dc, ad5m_twin_properties);
}

static const TypeInfo ad5m_twin_info = {
    .name = TYPE_AD5M_TWIN,
    .parent = TYPE_DEVICE,
    .instance_size = sizeof(Ad5mTwin),
    .class_init = ad5m_twin_class_init,
};

static void ad5m_twin_register_types(void)
{
    type_register_static(&ad5m_twin_info);
}

type_init(ad5m_twin_register_types)

void ad5m_twin_init(const char *path, Error **errp)
{
    DeviceState *dev;

    if (twin_dev) {
        return;
    }
    dev = qdev_new(TYPE_AD5M_TWIN);
    if (path && path[0]) {
        qdev_prop_set_string(dev, "path", path);
    }
    qdev_realize_and_unref(dev, NULL, errp);
}
