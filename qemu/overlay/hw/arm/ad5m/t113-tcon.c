/*
 * Allwinner T113-S3 (sun8iw20) timing controllers and display top.
 *
 * TCON-LCD generates the panel timing from its programmed totals on virtual
 * time: vertical blank and line interrupts, the current line counter, and the
 * moment the DE fetches a frame. TCON-TV and the display top only latch.
 * Layout from the BSP driver, disp2/disp/de/lowlevel_v2x/de_lcd_type.h and
 * de_lcd.c (disp_al_lcd uses the same registers).
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "hw/ad5m/t113_display.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-clock.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"

REG32(GCTL, 0x00)
    FIELD(GCTL, EN, 31, 1)
REG32(GINT0, 0x04)
REG32(GINT1, 0x08)
    FIELD(GINT1, TCON0_LINE, 16, 12)
REG32(TCON0_CTL, 0x40)
    FIELD(TCON0_CTL, START_DELAY, 4, 5)
    FIELD(TCON0_CTL, EN, 31, 1)
REG32(DCLK, 0x44)
    FIELD(DCLK, DIV, 0, 7)
REG32(BASIC1, 0x4c)
    FIELD(BASIC1, HT, 16, 13)
REG32(BASIC2, 0x50)
    FIELD(BASIC2, VT2, 16, 13)
REG32(DEBUG, 0xfc)
    FIELD(DEBUG, TCON0_LINE, 16, 12)

/* GINT0: flags in the low half, enables 16 bits above them */
#define GINT_TCON0_LINE (1u << 13)
#define GINT_TCON0_VBLK (1u << 15)

/* lcd_dclk_freq in the stock DTS, used while no clock is connected */
#define DEFAULT_DCLK_HZ 33000000

enum { TCON_TOP, TCON_LCD, TCON_TV, TCON_BLOCKS };

OBJECT_DECLARE_SIMPLE_TYPE(T113TconState, T113_TCON)

typedef struct T113TconBlock {
    MemoryRegion iomem;
    uint32_t regs[0x1000 / 4];
} T113TconBlock;

struct T113TconState {
    SysBusDevice parent_obj;

    T113TconBlock block[TCON_BLOCKS];
    qemu_irq irq[2];    /* LCD, TV */
    T113DeState *de;
    Clock *clk;
    QEMUTimer *timer;
    bool running;
    int64_t frame_ns;   /* virtual time of line 0 of the current frame */
    uint32_t line;      /* line of the next timer event */

    /* Cached timing parameters (not migrated). */
    uint32_t total_lines;
    uint32_t fetch_line;
    uint32_t irq_line;
    int64_t line_ns;
    int64_t frame_len_ns;
    int64_t fetch_ns;
    int64_t irq_ns;
};

static uint32_t *tcon_lcd(T113TconState *s)
{
    return s->block[TCON_LCD].regs;
}

static void tcon_update_irq(T113TconState *s)
{
    int i;

    for (i = 0; i < 2; i++) {
        uint32_t v = s->block[TCON_LCD + i].regs[R_GINT0];

        qemu_set_irq(s->irq[i], (v & (v >> 16) & 0xffff) != 0);
    }
}

/* ---- Timing ---- */

static uint32_t tcon_total_lines(T113TconState *s)
{
    return FIELD_EX32(tcon_lcd(s)[R_BASIC2], BASIC2, VT2) / 2;
}

static int64_t tcon_lines_ns(T113TconState *s, uint32_t lines)
{
    uint64_t ht = FIELD_EX32(tcon_lcd(s)[R_BASIC1], BASIC1, HT) + 1;
    uint32_t div = FIELD_EX32(tcon_lcd(s)[R_DCLK], DCLK, DIV);
    uint64_t hz = clock_get_hz(s->clk) / MAX(div, 1);

    uint64_t ticks = ht * lines;

    if (!hz) {
        hz = DEFAULT_DCLK_HZ;
    }
    if (hz == 33000000 && ticks <= UINT64_MAX / 1000) {
        return (ticks * 1000) / 33;
    }
    if (hz == 24000000 && ticks <= UINT64_MAX / 125) {
        return (ticks * 125) / 3;
    }
    return muldiv64(ticks, NANOSECONDS_PER_SECOND, hz);
}

static uint32_t tcon_fetch_line(T113TconState *s)
{
    return FIELD_EX32(tcon_lcd(s)[R_TCON0_CTL], TCON0_CTL, START_DELAY);
}

static uint32_t tcon_irq_line(T113TconState *s)
{
    return FIELD_EX32(tcon_lcd(s)[R_GINT1], GINT1, TCON0_LINE);
}

static void tcon_cache_timing(T113TconState *s)
{
    s->total_lines = tcon_total_lines(s);
    s->fetch_line = tcon_fetch_line(s);
    s->irq_line = tcon_irq_line(s);
    s->line_ns = tcon_lines_ns(s, 1);
    s->frame_len_ns = tcon_lines_ns(s, s->total_lines);
    s->fetch_ns = tcon_lines_ns(s, s->fetch_line);
    s->irq_ns = tcon_lines_ns(s, s->irq_line);
}

static uint32_t tcon_current_line(T113TconState *s)
{
    int64_t line_ns, now;

    if (!s->running) {
        return 0;
    }
    line_ns = s->line_ns;
    now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) - s->frame_ns;
    return MIN(MAX(now, 0) / MAX(line_ns, 1), s->total_lines - 1);
}

/* First event after line "from" in this frame; the total means line 0. */
static uint32_t tcon_next_line(T113TconState *s, uint32_t from)
{
    uint32_t next = s->total_lines;

    if (s->fetch_line > from) {
        next = MIN(next, s->fetch_line);
    }
    if (s->irq_line > from) {
        next = MIN(next, s->irq_line);
    }
    return next;
}

static int64_t tcon_cached_ns(const T113TconState *s, uint32_t line)
{
    if (line == s->total_lines) {
        return s->frame_len_ns;
    }
    if (line == s->fetch_line) {
        return s->fetch_ns;
    }
    return s->irq_ns;
}

static void tcon_arm(T113TconState *s, uint32_t from)
{
    s->line = tcon_next_line(s, from);
    timer_mod(s->timer, s->frame_ns + tcon_cached_ns(s, s->line));
}

static void tcon_tick(void *opaque)
{
    T113TconState *s = opaque;
    uint32_t *r = tcon_lcd(s);

    if (s->line >= s->total_lines) {
        int64_t frame = s->frame_len_ns;
        int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);

        s->frame_ns += frame;
        /* The host stalled for whole frames: drop them. */
        if (now - s->frame_ns >= frame) {
            s->frame_ns = now;
        }
        s->line = 0;
        r[R_GINT0] |= GINT_TCON0_VBLK;
    }
    if (s->line == s->irq_line) {
        r[R_GINT0] |= GINT_TCON0_LINE;
    }
    if (s->line == s->fetch_line && s->de) {
        t113_de_frame_start(s->de);
    }
    tcon_update_irq(s);
    tcon_arm(s, s->line);
}

static void tcon_update_run(T113TconState *s)
{
    uint32_t *r = tcon_lcd(s);
    bool run;

    tcon_cache_timing(s);
    run = (r[R_GCTL] & R_GCTL_EN_MASK) &&
          (r[R_TCON0_CTL] & R_TCON0_CTL_EN_MASK) &&
          s->total_lines > 1;

    if (run == s->running) {
        if (run) {
            tcon_arm(s, tcon_current_line(s));
        }
        return;
    }
    s->running = run;
    if (run) {
        s->frame_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
        tcon_arm(s, 0);
    } else {
        timer_del(s->timer);
        if (s->de) {
            t113_de_blank(s->de);
        }
    }
}

/* ---- Registers ---- */

static T113TconState *tcon_of(T113TconBlock *b, int n)
{
    return container_of(b, T113TconState, block[n]);
}

/* The driver uses C bitfields, so accesses of any width arrive here. */
static uint32_t tcon_merge(uint32_t old, hwaddr offset, uint64_t value,
                           unsigned size)
{
    return deposit32(old, (offset & 3) * 8, size * 8, value);
}

static uint64_t tcon_latch_read(void *opaque, hwaddr offset, unsigned size)
{
    T113TconBlock *b = opaque;

    return extract32(b->regs[offset / 4], (offset & 3) * 8, size * 8);
}

static void tcon_top_write(void *opaque, hwaddr offset, uint64_t value,
                           unsigned size)
{
    T113TconBlock *b = opaque;

    b->regs[offset / 4] = tcon_merge(b->regs[offset / 4], offset, value, size);
}

/* Flags are cleared by writing 0; writing 1 keeps them. */
static void tcon_write_gint0(T113TconState *s, uint32_t *reg, uint32_t value)
{
    *reg = (value & 0xffff0000) | (*reg & value & 0xffff);
    tcon_update_irq(s);
}

static uint64_t tcon_lcd_read(void *opaque, hwaddr offset, unsigned size)
{
    T113TconBlock *b = opaque;
    T113TconState *s = tcon_of(b, TCON_LCD);

    if ((offset & ~3) == A_DEBUG) {
        b->regs[R_DEBUG] = FIELD_DP32(0, DEBUG, TCON0_LINE,
                                      tcon_current_line(s));
    }
    return tcon_latch_read(opaque, offset, size);
}

static void tcon_lcd_write(void *opaque, hwaddr offset, uint64_t value,
                           unsigned size)
{
    T113TconBlock *b = opaque;
    T113TconState *s = tcon_of(b, TCON_LCD);
    uint32_t *reg = &b->regs[offset / 4];
    uint32_t old = *reg;
    uint32_t v = tcon_merge(old, offset, value, size);

    switch (offset & ~3) {
    case A_GINT0:
        tcon_write_gint0(s, reg, v);
        break;
    case A_GCTL:
    case A_GINT1:
    case A_TCON0_CTL:
    case A_DCLK:
    case A_BASIC1:
    case A_BASIC2:
        *reg = v;
        if (v != old) {
            tcon_update_run(s);
        }
        break;
    default:
        *reg = v;
        break;
    }
}

static void tcon_tv_write(void *opaque, hwaddr offset, uint64_t value,
                          unsigned size)
{
    T113TconBlock *b = opaque;
    uint32_t *reg = &b->regs[offset / 4];
    uint32_t v = tcon_merge(*reg, offset, value, size);

    if ((offset & ~3) == A_GINT0) {
        tcon_write_gint0(tcon_of(b, TCON_TV), reg, v);
    } else {
        *reg = v;
    }
}

#define TCON_OPS(rd, wr) {                      \
    .read = rd,                                 \
    .write = wr,                                \
    .endianness = DEVICE_LITTLE_ENDIAN,         \
    .valid.min_access_size = 1,                 \
    .valid.max_access_size = 4,                 \
}

static const MemoryRegionOps tcon_ops[TCON_BLOCKS] = {
    [TCON_TOP] = TCON_OPS(tcon_latch_read, tcon_top_write),
    [TCON_LCD] = TCON_OPS(tcon_lcd_read, tcon_lcd_write),
    [TCON_TV] = TCON_OPS(tcon_latch_read, tcon_tv_write),
};

static void tcon_clock_update(void *opaque, ClockEvent event)
{
    T113TconState *s = opaque;

    tcon_cache_timing(s);
    if (s->running) {
        s->frame_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
        tcon_arm(s, 0);
    }
}

static void t113_tcon_reset(DeviceState *dev)
{
    T113TconState *s = T113_TCON(dev);
    int i;

    timer_del(s->timer);
    s->running = false;
    for (i = 0; i < TCON_BLOCKS; i++) {
        memset(s->block[i].regs, 0, sizeof(s->block[i].regs));
    }
    tcon_cache_timing(s);
    tcon_update_irq(s);
}

static void t113_tcon_init(Object *obj)
{
    static const char *const names[TCON_BLOCKS] = {
        "t113-tcon-top", "t113-tcon-lcd", "t113-tcon-tv",
    };
    T113TconState *s = T113_TCON(obj);
    SysBusDevice *sbd = SYS_BUS_DEVICE(obj);
    int i;

    for (i = 0; i < TCON_BLOCKS; i++) {
        memory_region_init_io(&s->block[i].iomem, obj, &tcon_ops[i],
                              &s->block[i], names[i], 0x1000);
        sysbus_init_mmio(sbd, &s->block[i].iomem);
    }
    sysbus_init_irq(sbd, &s->irq[0]);
    sysbus_init_irq(sbd, &s->irq[1]);
    s->clk = qdev_init_clock_in(DEVICE(obj), "clk-lcd", tcon_clock_update, s,
                                ClockUpdate);
    s->timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, tcon_tick, s);
}

static void t113_tcon_finalize(Object *obj)
{
    timer_free(T113_TCON(obj)->timer);
}

static const VMStateDescription vmstate_tcon_block = {
    .name = "t113-tcon/block",
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, T113TconBlock, 0x1000 / 4),
        VMSTATE_END_OF_LIST()
    },
};

static int t113_tcon_post_load(void *opaque, int version_id)
{
    tcon_cache_timing(opaque);
    return 0;
}

static const VMStateDescription vmstate_t113_tcon = {
    .name = TYPE_T113_TCON,
    .version_id = 1,
    .minimum_version_id = 1,
    .post_load = t113_tcon_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_STRUCT_ARRAY(block, T113TconState, TCON_BLOCKS, 1,
                             vmstate_tcon_block, T113TconBlock),
        VMSTATE_CLOCK(clk, T113TconState),
        VMSTATE_TIMER_PTR(timer, T113TconState),
        VMSTATE_BOOL(running, T113TconState),
        VMSTATE_INT64(frame_ns, T113TconState),
        VMSTATE_UINT32(line, T113TconState),
        VMSTATE_END_OF_LIST()
    },
};

static const Property t113_tcon_properties[] = {
    DEFINE_PROP_LINK("de", T113TconState, de, TYPE_T113_DE, T113DeState *),
};

static void t113_tcon_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &vmstate_t113_tcon;
    device_class_set_legacy_reset(dc, t113_tcon_reset);
    device_class_set_props(dc, t113_tcon_properties);
}

static const TypeInfo t113_tcon_types[] = {
    {
        .name = TYPE_T113_TCON,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113TconState),
        .instance_init = t113_tcon_init,
        .instance_finalize = t113_tcon_finalize,
        .class_init = t113_tcon_class_init,
    },
};
DEFINE_TYPES(t113_tcon_types)
