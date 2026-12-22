/*
 * Allwinner T113-S3 system blocks: SYS_CTRL, SID, R_CCU, RTC, hwspinlock.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/cutils.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "hw/core/irq.h"
#include "migration/vmstate.h"
#include "system/rtc.h"
#include "system/system.h"
#include "t113.h"

/*
 * SID. Layout: BSP drivers/soc/sunxi/sunxi-sid.c and
 * drivers/nvmem/sunxi_sid.c. The fuses are synthetic: no value below comes
 * from a real chip.
 */
#define SID_PRCTL       0x040
#define SID_PRKEY       0x050
#define SID_RDKEY       0x060
#define SID_EFUSE       0x200
#define SID_EFUSE_SIZE  0x100

static const T113RegRule sid_rules[] = {
    { .offset = SID_PRCTL, .clear = 0x3 },
    { .offset = SID_EFUSE + 0x00, .reset = 0x93406000, .ro = ~0u },
    { .offset = SID_EFUSE + 0x04, .reset = 0x00000001, .ro = ~0u },
    { .offset = SID_EFUSE + 0x08, .reset = 0x00000002, .ro = ~0u },
    { .offset = SID_EFUSE + 0x0c, .reset = 0x00000003, .ro = ~0u },
};

static void sid_post_write(T113RegsState *s, hwaddr offset, uint32_t old,
                           uint32_t written)
{
    /* Bit 1 starts a read of the fuse word at bits 24:16. */
    if (offset == SID_PRCTL && (written & 2)) {
        uint32_t addr = extract32(written, 16, 9) & ~3u;

        T113_REG(s, SID_RDKEY) = addr < SID_EFUSE_SIZE ?
                                 T113_REG(s, SID_EFUSE + addr) : 0;
    }
}

static void sid_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    c->size = 0x1000;
    c->rules = sid_rules;
    c->num_rules = ARRAY_SIZE(sid_rules);
    c->post_write = sid_post_write;
}

/* SYS_CTRL: +0x24 bits 2:0 are the chip revision, 0 here. */
static const T113RegRule sysctrl_rules[] = {
    { .offset = 0x024, .ro = ~0u },
};

static void sysctrl_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    c->size = 0x1000;
    c->rules = sysctrl_rules;
    c->num_rules = ARRAY_SIZE(sysctrl_rules);
}

/* R_CCU: gates and resets latch (BSP ccu-sun8iw20-r.c). No PLLs. */
static void r_ccu_class_init(ObjectClass *oc, const void *data)
{
    T113_REGS_CLASS(oc)->size = 0x1000;
}

/*
 * hwspinlock, BSP drivers/hwspinlock/sunxi_hwspinlock.c: reading lock n at
 * 0x100 + 4n returns 0 and takes it, or returns 1 if it is taken. Writing 0
 * frees it. +0x10 is the bitmap of taken locks.
 */
#define HWSPINLOCK_LOCKS 32

static void hwspinlock_pre_read(T113RegsState *s, hwaddr offset)
{
    unsigned n = (offset - 0x100) / 4;

    if (offset >= 0x100 && n < HWSPINLOCK_LOCKS) {
        T113_REG(s, offset) = extract32(T113_REG(s, 0x010), n, 1);
        T113_REG(s, 0x010) |= 1u << n;
    }
}

static void hwspinlock_post_write(T113RegsState *s, hwaddr offset,
                                  uint32_t old, uint32_t written)
{
    unsigned n = (offset - 0x100) / 4;

    if (offset >= 0x100 && n < HWSPINLOCK_LOCKS && !(written & 1)) {
        T113_REG(s, 0x010) &= ~(1u << n);
    }
}

/* SYS_STATUS bits 29:28 = 1: 32 locks. */
static const T113RegRule hwspinlock_rules[] = {
    { .offset = 0x000, .reset = 0x10000000, .ro = ~0u },
    { .offset = 0x010, .ro = ~0u },
};

static void hwspinlock_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    c->size = 0x1000;
    c->rules = hwspinlock_rules;
    c->num_rules = ARRAY_SIZE(hwspinlock_rules);
    c->pre_read = hwspinlock_pre_read;
    c->post_write = hwspinlock_post_write;
}

/*
 * RTC. Layout: BSP drivers/rtc/rtc-sunxi.c and
 * drivers/clk/sunxi-ng/ccu-sun8iw20-rtc.c. Time follows -rtc.
 */
#define RTC_LOSC_CTRL   0x00
#define RTC_LOSC_STATUS 0x04
#define RTC_DAY         0x10    /* 1 = 1970-01-01 */
#define RTC_HMS         0x14
#define RTC_ALARM_DAY   0x20
#define RTC_ALARM_HMS   0x24
#define RTC_ALARM_EN    0x28
#define RTC_ALARM_IRQ_EN 0x2c
#define RTC_ALARM_IRQ_STA 0x30
#define SECS_PER_DAY    86400

OBJECT_DECLARE_SIMPLE_TYPE(T113RtcState, T113_RTC)

struct T113RtcState {
    T113RegsState parent_obj;

    int64_t offset;     /* guest time minus the -rtc time, seconds */
    QEMUTimer alarm;
};

static const T113RegRule rtc_rules[] = {
    /* Key field in the top half reads 0; bits 7 and 8 are "access busy". */
    { .offset = RTC_LOSC_CTRL, .reset = 0x4011,
      .clear = 0xffff0180 },
    { .offset = RTC_LOSC_STATUS, .reset = 0x1, .ro = 0x1 },
    { .offset = RTC_ALARM_IRQ_STA, .w1c = 0x1 },
    { .offset = 0x160, .reset = 0x083f10f7 },   /* XO_CTRL */
};

static int64_t rtc_now(T113RtcState *r)
{
    struct tm tm;

    qemu_get_timedate(&tm, r->offset);
    return mktimegm(&tm);
}

static int64_t rtc_from_regs(uint32_t day, uint32_t hms)
{
    return ((int64_t)extract32(day, 0, 16) - 1) * SECS_PER_DAY +
           extract32(hms, 16, 5) * 3600 + extract32(hms, 8, 6) * 60 +
           extract32(hms, 0, 6);
}

static void rtc_update_irq(T113RegsState *s)
{
    qemu_set_irq(s->irq, T113_REG(s, RTC_ALARM_IRQ_STA) &
                         T113_REG(s, RTC_ALARM_IRQ_EN) & 1);
}

static void rtc_rearm(T113RtcState *r)
{
    T113RegsState *s = T113_REGS(r);
    int64_t at = rtc_from_regs(T113_REG(s, RTC_ALARM_DAY),
                               T113_REG(s, RTC_ALARM_HMS));
    int64_t wait = at - rtc_now(r);

    if ((T113_REG(s, RTC_ALARM_EN) & 1) && wait >= 0) {
        timer_mod(&r->alarm, qemu_clock_get_ms(rtc_clock) + wait * 1000);
    } else {
        timer_del(&r->alarm);
    }
}

static void rtc_alarm(void *opaque)
{
    T113RegsState *s = opaque;

    T113_REG(s, RTC_ALARM_IRQ_STA) |= 1;
    rtc_update_irq(s);
}

static void rtc_pre_read(T113RegsState *s, hwaddr offset)
{
    int64_t now;

    if (offset != RTC_DAY && offset != RTC_HMS) {
        return;
    }
    now = rtc_now(T113_RTC(s));
    if (offset == RTC_DAY) {
        T113_REG(s, RTC_DAY) = now / SECS_PER_DAY + 1;
    } else {
        now %= SECS_PER_DAY;
        T113_REG(s, RTC_HMS) = (now / 3600) << 16 |
                               (now / 60 % 60) << 8 | now % 60;
    }
}

static void rtc_post_write(T113RegsState *s, hwaddr offset, uint32_t old,
                           uint32_t written)
{
    T113RtcState *r = T113_RTC(s);
    int64_t now;

    switch (offset) {
    case RTC_DAY:
    case RTC_HMS:
        now = rtc_now(r);
        if (offset == RTC_DAY) {
            r->offset += ((int64_t)extract32(written, 0, 16) - 1) *
                         SECS_PER_DAY - (now - now % SECS_PER_DAY);
        } else {
            r->offset += rtc_from_regs(1, written) - now % SECS_PER_DAY;
        }
        rtc_rearm(r);
        break;
    case RTC_ALARM_DAY:
    case RTC_ALARM_HMS:
    case RTC_ALARM_EN:
        rtc_rearm(r);
        break;
    case RTC_ALARM_IRQ_EN:
    case RTC_ALARM_IRQ_STA:
        rtc_update_irq(s);
        break;
    }
}

static void rtc_init(Object *obj)
{
    T113RtcState *r = T113_RTC(obj);

    timer_init_ms(&r->alarm, rtc_clock, rtc_alarm, r);
}

static void rtc_finalize(Object *obj)
{
    timer_del(&T113_RTC(obj)->alarm);
}

static const VMStateDescription vmstate_rtc = {
    .name = TYPE_T113_RTC,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_STRUCT(parent_obj, T113RtcState, 1, vmstate_t113_regs,
                       T113RegsState),
        VMSTATE_INT64(offset, T113RtcState),
        VMSTATE_TIMER(alarm, T113RtcState),
        VMSTATE_END_OF_LIST()
    }
};

static void rtc_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    DEVICE_CLASS(oc)->vmsd = &vmstate_rtc;
    c->size = 0x400;
    c->rules = rtc_rules;
    c->num_rules = ARRAY_SIZE(rtc_rules);
    c->pre_read = rtc_pre_read;
    c->post_write = rtc_post_write;
}

static const TypeInfo t113_sysctl_types[] = {
    {
        .name = TYPE_T113_SID,
        .parent = TYPE_T113_REGS,
        .class_init = sid_class_init,
    }, {
        .name = TYPE_T113_SYSCTRL,
        .parent = TYPE_T113_REGS,
        .class_init = sysctrl_class_init,
    }, {
        .name = TYPE_T113_R_CCU,
        .parent = TYPE_T113_REGS,
        .class_init = r_ccu_class_init,
    }, {
        .name = TYPE_T113_HWSPINLOCK,
        .parent = TYPE_T113_REGS,
        .class_init = hwspinlock_class_init,
    }, {
        .name = TYPE_T113_RTC,
        .parent = TYPE_T113_REGS,
        .instance_size = sizeof(T113RtcState),
        .instance_init = rtc_init,
        .instance_finalize = rtc_finalize,
        .class_init = rtc_class_init,
    },
};

DEFINE_TYPES(t113_sysctl_types)
