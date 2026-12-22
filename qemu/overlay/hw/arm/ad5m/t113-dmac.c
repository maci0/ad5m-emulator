/*
 * Allwinner T113-S3 DMA controller, 16 channels.
 *
 * Transfers run in a bottom half, so a channel never touches a peripheral
 * from inside that peripheral's own register access. The memory side is
 * always ready. The peripheral side moves one burst per request:
 *
 *   named GPIO inputs "drq-src" and "drq-dst", 64 each, indexed by DRQ
 *   number. Level: high while the peripheral can give ("drq-src") or take
 *   ("drq-dst") one burst. A channel on an unconnected request stays busy.
 *
 * Layout: BSP drivers/dma/sun6i-dma.c, H6-style configuration word.
 *
 * property dma-memory; sysbus MMIO 0, IRQ 0.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/log.h"
#include "qemu/main-loop.h"
#include "qemu/module.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-properties.h"
#include "migration/vmstate.h"
#include "system/dma.h"
#include "hw/ad5m/twin.h"
#include "t113.h"

#define DMAC_SIZE       0x1000
#define DMAC_CHANNELS   16
#define R_IRQ_EN        0x00
#define R_IRQ_STAT      0x10
#define R_STAT          0x30
#define CH_BASE         0x100
#define CH_STRIDE       0x40
#define CH_ENABLE       0x00
#define CH_PAUSE        0x04
#define CH_LLI          0x08
#define CH_CFG          0x0c
#define CH_SRC          0x10
#define CH_DST          0x14
#define CH_CNT          0x18
#define CH_PARA         0x1c
#define CH_END          (CH_BASE + DMAC_CHANNELS * CH_STRIDE)

#define DRQ_SDRAM       1
#define LLI_LAST        0xfffff800
#define DRQ_COUNT       64
/* Work per bottom half run; a cyclic chain then yields to the CPUs. */
#define RUN_BYTES       (256 * 1024)
#define RUN_DESCRIPTORS 256

#define IRQ_HALF        1
#define IRQ_PKG         2
#define IRQ_QUEUE       4

OBJECT_DECLARE_SIMPLE_TYPE(T113DmacState, T113_DMAC)

struct T113DmacState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    MemoryRegion *dma_mr;
    AddressSpace dma_as;
    qemu_irq irq;
    QEMUBH *bh;
    uint32_t regs[DMAC_SIZE / 4];
    uint32_t loaded;            /* channels in the middle of a descriptor */
    uint32_t next[DMAC_CHANNELS];
    uint64_t drq_src;
    uint64_t drq_dst;
};

#define DREG(s, off) ((s)->regs[(off) / 4])

static void dmac_update_irq(T113DmacState *s)
{
    qemu_set_irq(s->irq, (DREG(s, R_IRQ_EN) & DREG(s, R_IRQ_STAT)) ||
                         (DREG(s, R_IRQ_EN + 4) & DREG(s, R_IRQ_STAT + 4)));
}

static void dmac_raise(T113DmacState *s, int ch, uint32_t bits)
{
    DREG(s, R_IRQ_STAT + ch / 8 * 4) |= bits << (ch % 8 * 4);
}

static bool dmac_copy(T113DmacState *s, uint32_t src, uint32_t dst,
                      uint32_t len)
{
    uint8_t buf[4096];

    while (len) {
        uint32_t n = MIN(len, sizeof(buf));

        if (dma_memory_read(&s->dma_as, src, buf, n,
                            MEMTXATTRS_UNSPECIFIED) ||
            dma_memory_write(&s->dma_as, dst, buf, n,
                             MEMTXATTRS_UNSPECIFIED)) {
            return false;
        }
        src += n;
        dst += n;
        len -= n;
    }
    return true;
}

/* One side of the configuration word; half is bits 15:0 or 31:16. */
static unsigned cfg_width(uint32_t half)
{
    return 1u << extract32(half, 9, 2);
}

static unsigned cfg_burst(uint32_t half)
{
    static const uint8_t burst[] = { 1, 4, 8, 16 };

    return burst[extract32(half, 6, 2)] * cfg_width(half);
}

static bool dmac_load(T113DmacState *s, int ch)
{
    unsigned base = CH_BASE + ch * CH_STRIDE;
    uint32_t d[6];
    int w;

    if (dma_memory_read(&s->dma_as, s->next[ch] & ~3u, d, sizeof(d),
                        MEMTXATTRS_UNSPECIFIED)) {
        return false;
    }
    ad5m_twin_dram_touch(s->next[ch] & ~3u, sizeof(d));
    for (w = 0; w < ARRAY_SIZE(d); w++) {
        le32_to_cpus(&d[w]);
    }
    DREG(s, base + CH_CFG) = d[0];
    DREG(s, base + CH_SRC) = d[1];
    DREG(s, base + CH_DST) = d[2];
    DREG(s, base + CH_CNT) = d[3] & 0x1ffffff;
    DREG(s, base + CH_PARA) = d[4];
    s->next[ch] = d[5];
    s->loaded |= 1u << ch;
    return true;
}

static void dmac_stop(T113DmacState *s, int ch)
{
    DREG(s, CH_BASE + ch * CH_STRIDE + CH_ENABLE) = 0;
    DREG(s, R_STAT) &= ~(1u << ch);
    s->loaded &= ~(1u << ch);
}

/* Moves the next piece. Returns false when a request line is low. */
static bool dmac_move(T113DmacState *s, int ch, uint32_t *moved, bool *error)
{
    unsigned base = CH_BASE + ch * CH_STRIDE;
    uint32_t cfg = DREG(s, base + CH_CFG);
    uint32_t src_half = extract32(cfg, 0, 16);
    uint32_t dst_half = extract32(cfg, 16, 16);
    unsigned src_drq = extract32(src_half, 0, 6);
    unsigned dst_drq = extract32(dst_half, 0, 6);
    bool src_io = extract32(src_half, 8, 1);
    bool dst_io = extract32(dst_half, 8, 1);
    uint32_t src = DREG(s, base + CH_SRC), dst = DREG(s, base + CH_DST);
    uint32_t n = MIN(DREG(s, base + CH_CNT), RUN_BYTES);
    unsigned unit, done;

    *moved = 0;
    if ((src_drq != DRQ_SDRAM && !extract64(s->drq_src, src_drq, 1)) ||
        (dst_drq != DRQ_SDRAM && !extract64(s->drq_dst, dst_drq, 1))) {
        return false;
    }
    if (src_drq != DRQ_SDRAM) {
        n = MIN(n, cfg_burst(src_half));
    }
    if (dst_drq != DRQ_SDRAM) {
        n = MIN(n, cfg_burst(dst_half));
    }
    /* A fixed address is a data port: access it at its programmed width. */
    unit = n;
    if (src_io || dst_io) {
        unit = MIN(src_io ? cfg_width(src_half) : 8,
                   dst_io ? cfg_width(dst_half) : 8);
    }
    for (done = 0; done < n; done += unit) {
        unit = MIN(unit, n - done);
        if (!dmac_copy(s, DREG(s, base + CH_SRC), DREG(s, base + CH_DST),
                       unit)) {
            *error = true;
            return false;
        }
        DREG(s, base + CH_SRC) += src_io ? 0 : unit;
        DREG(s, base + CH_DST) += dst_io ? 0 : unit;
        DREG(s, base + CH_CNT) -= unit;
    }
    ad5m_twin_dram_touch(src, src_io ? unit : n);
    ad5m_twin_dram_touch(dst, dst_io ? unit : n);
    *moved = n;
    return true;
}

/* Returns true when the channel could go on but used up its share. */
static bool dmac_run(T113DmacState *s, int ch)
{
    unsigned base = CH_BASE + ch * CH_STRIDE;
    uint32_t bytes = 0, moved;
    int descriptors = 0;
    bool error = false;

    while (DREG(s, R_STAT) & (1u << ch)) {
        if (DREG(s, base + CH_PAUSE)) {
            return false;
        }
        if (bytes >= RUN_BYTES || descriptors >= RUN_DESCRIPTORS) {
            return true;
        }
        if (!(s->loaded & (1u << ch))) {
            if (s->next[ch] == LLI_LAST) {
                dmac_raise(s, ch, IRQ_QUEUE);
                dmac_stop(s, ch);
                return false;
            }
            descriptors++;
            error = !dmac_load(s, ch);
        } else if (DREG(s, base + CH_CNT)) {
            if (!dmac_move(s, ch, &moved, &error) && !error) {
                return false;
            }
            bytes += moved;
        } else {
            s->loaded &= ~(1u << ch);
            dmac_raise(s, ch, IRQ_HALF | IRQ_PKG);
        }
        if (error) {
            qemu_log_mask(LOG_GUEST_ERROR,
                          "t113-dmac: channel %d: bus error\n", ch);
            dmac_stop(s, ch);
            return false;
        }
    }
    return false;
}

static void dmac_bh(void *opaque)
{
    T113DmacState *s = opaque;
    bool again = false;
    int ch;

    for (ch = 0; ch < DMAC_CHANNELS; ch++) {
        again |= dmac_run(s, ch);
    }
    dmac_update_irq(s);
    if (again) {
        qemu_bh_schedule(s->bh);
    }
}

static void dmac_set_drq_src(void *opaque, int n, int level)
{
    T113DmacState *s = opaque;

    s->drq_src = deposit64(s->drq_src, n, 1, !!level);
    if (level && DREG(s, R_STAT)) {
        qemu_bh_schedule(s->bh);
    }
}

static void dmac_set_drq_dst(void *opaque, int n, int level)
{
    T113DmacState *s = opaque;

    s->drq_dst = deposit64(s->drq_dst, n, 1, !!level);
    if (level && DREG(s, R_STAT)) {
        qemu_bh_schedule(s->bh);
    }
}

static uint64_t dmac_read(void *opaque, hwaddr offset, unsigned size)
{
    return DREG((T113DmacState *)opaque, offset);
}

static void dmac_channel_write(T113DmacState *s, int ch, unsigned reg)
{
    unsigned base = CH_BASE + ch * CH_STRIDE;

    if (reg == CH_ENABLE && !(DREG(s, base + CH_ENABLE) & 1)) {
        dmac_stop(s, ch);
    } else if (reg == CH_ENABLE) {
        s->next[ch] = DREG(s, base + CH_LLI);
        s->loaded &= ~(1u << ch);
        DREG(s, R_STAT) |= 1u << ch;
        qemu_bh_schedule(s->bh);
    } else if (reg == CH_PAUSE && !DREG(s, base + CH_PAUSE)) {
        qemu_bh_schedule(s->bh);
    }
}

static void dmac_write(void *opaque, hwaddr offset, uint64_t value,
                       unsigned size)
{
    T113DmacState *s = opaque;

    switch (offset) {
    case R_IRQ_STAT:
    case R_IRQ_STAT + 4:
        DREG(s, offset) &= ~value;
        break;
    case R_STAT:
        break;
    default:
        DREG(s, offset) = value;
        if (offset >= CH_BASE && offset < CH_END) {
            dmac_channel_write(s, (offset - CH_BASE) / CH_STRIDE,
                               (offset - CH_BASE) % CH_STRIDE);
        }
    }
    dmac_update_irq(s);
}

static const MemoryRegionOps dmac_ops = {
    .read = dmac_read,
    .write = dmac_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

static void dmac_reset_enter(Object *obj, ResetType type)
{
    T113DmacState *s = T113_DMAC(obj);

    qemu_bh_cancel(s->bh);
    memset(s->regs, 0, sizeof(s->regs));
    memset(s->next, 0, sizeof(s->next));
    s->loaded = 0;
}

static void dmac_realize(DeviceState *dev, Error **errp)
{
    T113DmacState *s = T113_DMAC(dev);

    if (!s->dma_mr) {
        error_setg(errp, "t113-dmac: \"dma-memory\" is not set");
        return;
    }
    address_space_init(&s->dma_as, s->dma_mr, "t113-dmac-dma");
}

static void dmac_finalize(Object *obj)
{
    qemu_bh_delete(T113_DMAC(obj)->bh);
}

/* A pending bottom half is not part of the stream: schedule it again. */
static int dmac_post_load(void *opaque, int version_id)
{
    qemu_bh_schedule(((T113DmacState *)opaque)->bh);
    return 0;
}

static void dmac_init(Object *obj)
{
    T113DmacState *s = T113_DMAC(obj);

    memory_region_init_io(&s->iomem, obj, &dmac_ops, s, TYPE_T113_DMAC,
                          DMAC_SIZE);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq);
    qdev_init_gpio_in_named(DEVICE(obj), dmac_set_drq_src, "drq-src",
                            DRQ_COUNT);
    qdev_init_gpio_in_named(DEVICE(obj), dmac_set_drq_dst, "drq-dst",
                            DRQ_COUNT);
    s->bh = qemu_bh_new_guarded(dmac_bh, s,
                                &DEVICE(obj)->mem_reentrancy_guard);
}

static const VMStateDescription vmstate_dmac = {
    .name = TYPE_T113_DMAC,
    .version_id = 1,
    .minimum_version_id = 1,
    .post_load = dmac_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, T113DmacState, DMAC_SIZE / 4),
        VMSTATE_UINT32(loaded, T113DmacState),
        VMSTATE_UINT32_ARRAY(next, T113DmacState, DMAC_CHANNELS),
        VMSTATE_UINT64(drq_src, T113DmacState),
        VMSTATE_UINT64(drq_dst, T113DmacState),
        VMSTATE_END_OF_LIST()
    }
};

static const Property dmac_properties[] = {
    DEFINE_PROP_LINK("dma-memory", T113DmacState, dma_mr, TYPE_MEMORY_REGION,
                     MemoryRegion *),
};

static void dmac_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);

    dc->realize = dmac_realize;
    dc->vmsd = &vmstate_dmac;
    device_class_set_props(dc, dmac_properties);
    RESETTABLE_CLASS(oc)->phases.enter = dmac_reset_enter;
}

static const TypeInfo t113_dmac_types[] = {
    {
        .name = TYPE_T113_DMAC,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113DmacState),
        .instance_init = dmac_init,
        .instance_finalize = dmac_finalize,
        .class_init = dmac_class_init,
    },
};

DEFINE_TYPES(t113_dmac_types)
