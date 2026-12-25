/*
 * Allwinner T113-S3: latching register blocks, UART, watchdog and the
 * low-speed analog and serial blocks.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/fifo8.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "chardev/char-fe.h"
#include "hw/ad5m/twin.h"
#include "hw/core/cpu.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-properties-system.h"
#include "migration/vmstate.h"
#include "system/watchdog.h"
#include "target/arm/cpu.h"
#include "t113.h"

/* Latching register block */

static const T113RegRule *regs_rule(T113RegsState *s, hwaddr offset)
{
    T113RegsClass *c = T113_REGS_GET_CLASS(s);
    unsigned i;

    for (i = 0; i < c->num_rules; i++) {
        if (c->rules[i].offset == offset) {
            return &c->rules[i];
        }
    }
    return NULL;
}

static uint64_t regs_read(void *opaque, hwaddr offset, unsigned size)
{
    T113RegsState *s = opaque;
    T113RegsClass *c = T113_REGS_GET_CLASS(s);
    unsigned shift = (offset & 3) * 8;

    offset &= ~3;
    if (c->pre_read) {
        c->pre_read(s, offset);
    }
    qemu_log_mask(LOG_UNIMP, "%s: read  +0x%03" HWADDR_PRIx " = 0x%08x\n",
                  s->name, offset, T113_REG(s, offset));
    return extract32(T113_REG(s, offset), shift, size * 8);
}

static void regs_write(void *opaque, hwaddr offset, uint64_t value,
                       unsigned size)
{
    T113RegsState *s = opaque;
    T113RegsClass *c = T113_REGS_GET_CLASS(s);
    unsigned shift = (offset & 3) * 8;
    const T113RegRule *r;
    uint32_t old, val;

    offset &= ~3;
    r = regs_rule(s, offset);
    old = T113_REG(s, offset);
    /* Flags that a 1 clears stay as they are in the bytes not written. */
    value = deposit32(r ? old & ~r->w1c : old, shift, size * 8, value);
    val = value;
    qemu_log_mask(LOG_UNIMP, "%s: write +0x%03" HWADDR_PRIx " = 0x%08x\n",
                  s->name, offset, val);
    if (r) {
        uint32_t keep = r->ro | r->w1c;

        val = (val & ~keep) | (old & keep);
        val &= ~(r->w1c & (uint32_t)value);
        val &= ~r->clear;
    }
    T113_REG(s, offset) = val;
    if (c->post_write) {
        c->post_write(s, offset, old, value);
    }
}

/* A byte or halfword access changes only its part of the word. */
static const MemoryRegionOps regs_ops = {
    .read = regs_read,
    .write = regs_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

static void regs_reset_enter(Object *obj, ResetType type)
{
    T113RegsState *s = T113_REGS(obj);
    T113RegsClass *c = T113_REGS_GET_CLASS(s);
    unsigned i;

    if (c->parent_phases.enter) {
        c->parent_phases.enter(obj, type);
    }
    memset(s->regs, 0, s->size);
    for (i = 0; i < c->num_rules; i++) {
        T113_REG(s, c->rules[i].offset) = c->rules[i].reset;
    }
}

static void regs_realize(DeviceState *dev, Error **errp)
{
    T113RegsState *s = T113_REGS(dev);
    T113RegsClass *c = T113_REGS_GET_CLASS(s);

    if (c->size) {
        s->size = c->size;
    }
    if (!s->size || s->size % 4) {
        error_setg(errp, "t113-regs: \"size\" must be a multiple of 4");
        return;
    }
    if (!s->name) {
        s->name = g_strdup(object_get_typename(OBJECT(dev)));
    }
    s->num_regs = s->size / 4;
    s->regs = g_new0(uint32_t, s->num_regs);
    memory_region_init_io(&s->iomem, OBJECT(dev), &regs_ops, s, s->name,
                          s->size);
    sysbus_init_mmio(SYS_BUS_DEVICE(dev), &s->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(dev), &s->irq);
    if (c->realized) {
        c->realized(s);
    }
}

static void regs_finalize(Object *obj)
{
    g_free(T113_REGS(obj)->regs);
}

const VMStateDescription vmstate_t113_regs = {
    .name = TYPE_T113_REGS,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_VARRAY_UINT32(regs, T113RegsState, num_regs, 0,
                              vmstate_info_uint32, uint32_t),
        VMSTATE_END_OF_LIST()
    }
};

static const Property regs_properties[] = {
    DEFINE_PROP_STRING("name", T113RegsState, name),
    DEFINE_PROP_UINT32("size", T113RegsState, size, 0),
};

static void regs_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);
    ResettableClass *rc = RESETTABLE_CLASS(oc);

    dc->realize = regs_realize;
    dc->vmsd = &vmstate_t113_regs;
    device_class_set_props(dc, regs_properties);
    resettable_class_set_parent_phases(rc, regs_reset_enter, NULL, NULL,
                                       &T113_REGS_CLASS(oc)->parent_phases);
}

/*
 * IOMMU stub: translation is never applied, so masters see physical
 * addresses. The invalidate commands complete at once, since the driver
 * polls them (BSP drivers/iommu/sunxi-iommu.[ch]).
 */
static const T113RegRule iommu_stub_rules[] = {
    { .offset = 0x080, .clear = ~0u },
    { .offset = 0x098, .clear = 0x1 },
    { .offset = 0x0a8, .clear = 0x1 },
};

static void iommu_stub_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    c->size = 0x1000;
    c->rules = iommu_stub_rules;
    c->num_rules = ARRAY_SIZE(iommu_stub_rules);
}

/*
 * SPI stub: resets and transfer starts self-clear as BSP
 * drivers/spi/spi-sunxi.[ch] expects. No data moves and no transfer
 * completes; a driver that starts one gets a timeout.
 */
static const T113RegRule spi_stub_rules[] = {
    { .offset = 0x004, .reset = 0x80, .clear = 1u << 31 },      /* GC */
    { .offset = 0x008, .reset = 0x87, .clear = 1u << 31 },      /* TC */
    { .offset = 0x014, .reset = 0x32, .ro = 0x77, .w1c = 0x3f00 },
    { .offset = 0x018, .reset = 0x400001, .clear = 0x80008000 },
    { .offset = 0x01c, .ro = ~0u },
};

static void spi_stub_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    c->size = 0x1000;
    c->rules = spi_stub_rules;
    c->num_rules = ARRAY_SIZE(spi_stub_rules);
}

/*
 * Thermal sensor. BSP drivers/thermal/sunxi_thermal-ng.c computes
 * T[mC] = (data - 2800) * -67 when the fuses hold no calibration.
 *
 * The sensor says 45 degrees, a guess at an idle SoC in the printer's case.
 * With "heat" the chip is warmer than the room by an idle part and by a part
 * that follows the clock and the share of time in which the two Cortex-A7
 * cores are not halted, sampled at each publication of the twin. The four
 * numbers are guesses at a chip without a heat sink: 45 degrees at the menu in
 * a room of 25, 60 with both cores busy at 1008 MHz. Leakage, the supply
 * voltage and the heat of the chamber are left out. Forge-X's tuned device
 * tree throttles at 70 degrees and switches off at 90; the stock one has no
 * thermal zone.
 */
#define THS_DATA        0x0c0

#define THS_FIXED_MC    45000
#define THS_IDLE_UK     19000000
#define THS_BUSY_UK     16000000    /* both cores at THS_BUSY_KHZ */
#define THS_BUSY_KHZ    1008000
#define THS_TAU_NS      25000000000LL

OBJECT_DECLARE_SIMPLE_TYPE(T113ThsState, T113_THS)

struct T113ThsState {
    T113RegsState parent_obj;

    T113RegsState *ccu;
    Notifier refresh;
    bool heat;
    int32_t ambient_mc;
    int32_t rise_uk;    /* above ambient */
};

static int32_t ths_millicelsius(T113ThsState *s)
{
    return s->heat ? s->ambient_mc + s->rise_uk / 1000 : THS_FIXED_MC;
}

static void ths_refresh(Notifier *n, void *data)
{
    T113ThsState *s = container_of(n, T113ThsState, refresh);
    Ad5mTwinState *t = data;
    int busy = 0;
    int64_t target;
    CPUState *cs;

    if (s->heat) {
        CPU_FOREACH(cs) {
            busy += !cs->halted && !arm_feature(cpu_env(cs), ARM_FEATURE_M);
        }
        target = THS_IDLE_UK + (int64_t)THS_BUSY_UK * busy / T113_NUM_CPUS *
                 t113_ccu_cpu_khz(s->ccu) / THS_BUSY_KHZ;
        s->rise_uk += (target - s->rise_uk) /
                      (THS_TAU_NS / AD5M_TWIN_PERIOD_NS);
        s->ambient_mc = t->temp_ambient * 1000;
    }
    t->temp_soc = ths_millicelsius(s) / 1000.0f;
}

static void ths_pre_read(T113RegsState *s, hwaddr offset)
{
    if (offset == THS_DATA) {
        T113_REG(s, offset) = 2800 - ths_millicelsius(T113_THS(s)) / 67;
    }
}

static void ths_realized(T113RegsState *s)
{
    T113ThsState *t = T113_THS(s);

    t->refresh.notify = ths_refresh;
    ad5m_twin_add_refresh_notifier(&t->refresh);
}

/* A machine saved without "heat" was at THS_FIXED_MC. */
static int ths_pre_load(void *opaque)
{
    T113ThsState *s = opaque;

    s->ambient_mc = 25000;
    s->rise_uk = THS_FIXED_MC * 1000 - s->ambient_mc * 1000;
    return 0;
}

static bool ths_heat_needed(void *opaque)
{
    return T113_THS(opaque)->heat;
}

static const VMStateDescription vmstate_ths_heat = {
    .name = "t113-regs/ths-heat",
    .version_id = 1,
    .minimum_version_id = 1,
    .needed = ths_heat_needed,
    .fields = (const VMStateField[]) {
        VMSTATE_INT32(ambient_mc, T113ThsState),
        VMSTATE_INT32(rise_uk, T113ThsState),
        VMSTATE_END_OF_LIST()
    }
};

/* Name and fields of vmstate_t113_regs, which this device had at first. */
static const VMStateDescription vmstate_ths = {
    .name = TYPE_T113_REGS,
    .version_id = 1,
    .minimum_version_id = 1,
    .pre_load = ths_pre_load,
    .fields = (const VMStateField[]) {
        VMSTATE_VARRAY_UINT32(parent_obj.regs, T113ThsState,
                              parent_obj.num_regs, 0, vmstate_info_uint32,
                              uint32_t),
        VMSTATE_END_OF_LIST()
    },
    .subsections = (const VMStateDescription * const []) {
        &vmstate_ths_heat,
        NULL
    }
};

static const Property ths_properties[] = {
    DEFINE_PROP_LINK("ccu", T113ThsState, ccu, TYPE_T113_REGS,
                     T113RegsState *),
    DEFINE_PROP_BOOL("heat", T113ThsState, heat, false),
};

static void ths_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    c->size = 0x400;
    c->pre_read = ths_pre_read;
    c->realized = ths_realized;
    DEVICE_CLASS(oc)->vmsd = &vmstate_ths;
    device_class_set_props(DEVICE_CLASS(oc), ths_properties);
}

/*
 * Watchdog, BSP drivers/watchdog/sunxi_wdt.c with the sun6i register set.
 * MMIO 0 covers 0x020500a0..0x020500bf.
 */
#define WDT_IRQ_EN      0x00
#define WDT_IRQ_STA     0x04
#define WDT_SRST        0x08    /* U-Boot arch-sunxi/watchdog.h, reset_cpu() */
#define WDT_CTRL        0x10
#define WDT_CFG         0x14
#define WDT_MODE        0x18
#define WDT_KEY         0x16aa
#define WDT_RELOAD      ((0xa57 << 1) | 1)

OBJECT_DECLARE_SIMPLE_TYPE(T113WdtState, T113_WDT)

struct T113WdtState {
    T113RegsState parent_obj;

    T113SocState *soc;
    QEMUTimer timer;
};

static const T113RegRule wdt_rules[] = {
    { .offset = WDT_IRQ_STA, .w1c = 0x1 },
    { .offset = WDT_SRST, .clear = ~0u },
    { .offset = WDT_CTRL, .clear = ~0u },
    { .offset = WDT_CFG, .reset = 0x1, .clear = 0xffff0000 },
    { .offset = WDT_MODE, .clear = 0xffff0000 },
};

static void wdt_restart(T113RegsState *s)
{
    static const uint16_t half_seconds[16] = {
        1, 2, 4, 6, 8, 10, 12, 16, 20, 24, 28, 32,
    };
    T113WdtState *w = T113_WDT(s);
    uint32_t mode = T113_REG(s, WDT_MODE);
    unsigned interval = half_seconds[extract32(mode, 4, 4)];

    if ((mode & 1) && interval) {
        timer_mod(&w->timer, qemu_clock_get_ms(QEMU_CLOCK_VIRTUAL) +
                             interval * 500);
    } else {
        timer_del(&w->timer);
    }
}

static void wdt_update_irq(T113RegsState *s)
{
    qemu_set_irq(s->irq, T113_REG(s, WDT_IRQ_EN) &
                         T113_REG(s, WDT_IRQ_STA) & 1);
}

static void wdt_trigger_reset(T113WdtState *w)
{
    if (get_watchdog_action() == WATCHDOG_ACTION_RESET && w->soc) {
        t113_soc_reset(w->soc);
    } else {
        watchdog_perform_action();
    }
}

static void wdt_expired(void *opaque)
{
    T113RegsState *s = opaque;

    /* CFG bits 1:0: 1 = reset the T113 SoC, 2 = interrupt only. */
    if ((T113_REG(s, WDT_CFG) & 3) == 1) {
        wdt_trigger_reset(T113_WDT(s));
    } else {
        T113_REG(s, WDT_IRQ_STA) |= 1;
        wdt_update_irq(s);
        wdt_restart(s);
    }
}

static void wdt_post_write(T113RegsState *s, hwaddr offset, uint32_t old,
                           uint32_t written)
{
    switch (offset) {
    case WDT_CFG:
    case WDT_MODE:
        if (written >> 16 != WDT_KEY) {
            T113_REG(s, offset) = old;
        } else if (offset == WDT_MODE) {
            wdt_restart(s);
        }
        break;
    case WDT_SRST:
        if (written >> 16 == WDT_KEY && (written & 1)) {
            wdt_trigger_reset(T113_WDT(s));
        }
        break;
    case WDT_CTRL:
        if ((written & 0x1fff) == WDT_RELOAD) {
            wdt_restart(s);
        }
        break;
    default:
        wdt_update_irq(s);
    }
}

static void wdt_reset_enter(Object *obj, ResetType type)
{
    regs_reset_enter(obj, type);
    timer_del(&T113_WDT(obj)->timer);
}

static void wdt_init(Object *obj)
{
    timer_init_ms(&T113_WDT(obj)->timer, QEMU_CLOCK_VIRTUAL, wdt_expired,
                  obj);
}

static const VMStateDescription vmstate_wdt = {
    .name = TYPE_T113_WDT,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_STRUCT(parent_obj, T113WdtState, 1, vmstate_t113_regs,
                       T113RegsState),
        VMSTATE_TIMER(timer, T113WdtState),
        VMSTATE_END_OF_LIST()
    }
};

static const Property wdt_properties[] = {
    DEFINE_PROP_LINK("soc", T113WdtState, soc, TYPE_T113_SOC,
                     T113SocState *),
};

static void wdt_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    DEVICE_CLASS(oc)->vmsd = &vmstate_wdt;
    device_class_set_props(DEVICE_CLASS(oc), wdt_properties);
    c->size = 0x20;
    c->rules = wdt_rules;
    c->num_rules = ARRAY_SIZE(wdt_rules);
    c->post_write = wdt_post_write;
    /* Calls regs_reset_enter itself; parent_phases belong to t113-regs. */
    RESETTABLE_CLASS(oc)->phases.enter = wdt_reset_enter;
}

/*
 * UART: 16550 register set at a stride of 4, 256-byte FIFOs, and the status
 * registers of the DesignWare core. BSP drivers/tty/serial/sunxi-uart.[ch].
 * The driver writes 128 bytes per THRE interrupt without checking the level,
 * so the FIFO depth is real and the line drains at the programmed rate in
 * virtual time. Received bytes are accepted as fast as the backend sends.
 *
 * properties: chardev; port (index for the twin's UART ring; 0 = not logged).
 */
#define UART_SIZE       0x400
#define UART_FIFO       256
#define UART_CLOCK_HZ   30000000    /* clock-frequency in the stock DT */
#define UART_TX_CHUNK   16

#define UART_IER        0x04
#define UART_IIR_FCR    0x08
#define UART_LCR        0x0c
#define UART_MCR        0x10
#define UART_LSR        0x14
#define UART_MSR        0x18
#define UART_USR        0x7c
#define UART_TFL        0x80
#define UART_RFL        0x84
#define UART_HALT       0xa4

#define IER_RX          0x01
#define IER_THRE        0x02
#define IER_LINE        0x04
#define IER_PTIME       0x80
#define LSR_DR          0x01
#define LSR_OE          0x02
#define LSR_BI          0x10
#define LSR_THRE        0x20
#define LSR_TEMT        0x40
#define LCR_DLAB        0x80
#define MCR_LOOP        0x10
#define MSR_CONNECTED   0xb0        /* CTS, DSR, DCD */

OBJECT_DECLARE_SIMPLE_TYPE(T113UartState, T113_UART)

struct T113UartState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    CharFrontend chr;
    qemu_irq irq;
    uint8_t port;
    bool line_rate;

    Fifo8 tx;
    Fifo8 rx;
    QEMUTimer tx_timer;
    QEMUTimer rx_timer;
    uint32_t regs[UART_SIZE / 4];
    uint32_t divisor;
    uint32_t dlh_ier;           /* IER while DLAB hides it */
    uint8_t fcr;
    uint8_t line_errors;        /* OE and BI until LSR is read */
    bool thre_pending;
    bool rx_timeout;
};

/* In twin.c of the plant; absent from builds without it. */
#pragma weak ad5m_twin_uart

static void uart_tap(T113UartState *u, uint8_t dir, uint8_t byte)
{
    if (ad5m_twin_uart && (u->port == 1 || u->port == 3 || u->port == 5)) {
        ad5m_twin_uart(u->port, dir, byte);
    }
}

static int64_t uart_char_ns(T113UartState *u)
{
    unsigned lcr = u->regs[UART_LCR / 4];
    unsigned bits = 2 + 5 + (lcr & 3) + !!(lcr & 4) + !!(lcr & 8);

    return (int64_t)bits * 16 * MAX(u->divisor, 1) *
           (NANOSECONDS_PER_SECOND / 1000) / (UART_CLOCK_HZ / 1000);
}

static unsigned uart_rx_trigger(T113UartState *u)
{
    static const uint16_t level[] = {
        1, UART_FIFO / 4, UART_FIFO / 2, UART_FIFO - 2,
    };

    return (u->fcr & 1) ? level[u->fcr >> 6] : 1;
}

/* PTIME: the THRE interrupt comes at the FCR threshold, not when empty. */
static bool uart_tx_low(T113UartState *u)
{
    static const uint16_t level[] = { 0, 2, UART_FIFO / 4, UART_FIFO / 2 };
    unsigned limit = (u->dlh_ier & IER_PTIME) ? level[u->fcr >> 4 & 3] : 0;

    return fifo8_num_used(&u->tx) <= limit;
}

static unsigned uart_iir(T113UartState *u)
{
    unsigned ier = u->dlh_ier;

    if ((ier & IER_LINE) && u->line_errors) {
        return 0x6;
    }
    if ((ier & IER_RX) && fifo8_num_used(&u->rx) >= uart_rx_trigger(u)) {
        return 0x4;
    }
    if ((ier & IER_RX) && u->rx_timeout) {
        return 0xc;
    }
    if ((ier & IER_THRE) && u->thre_pending) {
        return 0x2;
    }
    return 0x1;
}

static void uart_update_irq(T113UartState *u)
{
    qemu_set_irq(u->irq, uart_iir(u) != 1);
}

/* Below the trigger level, data raises an interrupt after 4 idle chars. */
static void uart_rx_changed(T113UartState *u)
{
    u->rx_timeout = false;
    if (fifo8_is_empty(&u->rx)) {
        timer_del(&u->rx_timer);
    } else {
        timer_mod(&u->rx_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
                                4 * uart_char_ns(u));
    }
    uart_update_irq(u);
}

static void uart_rx_timeout(void *opaque)
{
    T113UartState *u = opaque;

    u->rx_timeout = !fifo8_is_empty(&u->rx);
    uart_update_irq(u);
}

static void uart_rx_push(T113UartState *u, const uint8_t *buf, int size)
{
    int i;

    for (i = 0; i < size; i++) {
        if (fifo8_is_full(&u->rx)) {
            u->line_errors |= LSR_OE;
            break;
        }
        uart_tap(u, 1, buf[i]);
        fifo8_push(&u->rx, buf[i]);
    }
    uart_rx_changed(u);
}

/*
 * Bytes sent at a time. The controller boards at the end of a cable look at
 * the gaps between bytes, other backends do not.
 */
static unsigned uart_tx_chunk(T113UartState *u)
{
    return MIN(fifo8_num_used(&u->tx), u->line_rate ? 1 : UART_TX_CHUNK);
}

static void uart_tx_arm(T113UartState *u)
{
    unsigned n = uart_tx_chunk(u);

    if (n && !timer_pending(&u->tx_timer)) {
        timer_mod(&u->tx_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
                                n * uart_char_ns(u));
    }
}

static void uart_tx_tick(void *opaque)
{
    T113UartState *u = opaque;
    uint8_t buf[UART_TX_CHUNK];
    unsigned n = fifo8_peek_buf(&u->tx, buf, uart_tx_chunk(u));
    int sent = n, i;

    if (u->regs[UART_MCR / 4] & MCR_LOOP) {
        uart_rx_push(u, buf, n);
    } else if (qemu_chr_fe_backend_connected(&u->chr)) {
        /* A full backend stalls the line; the bytes stay in the FIFO. */
        sent = MAX(qemu_chr_fe_write(&u->chr, buf, n), 0);
    }
    for (i = 0; i < sent; i++) {
        uart_tap(u, 0, buf[i]);
    }
    fifo8_drop(&u->tx, sent);
    if (sent && uart_tx_low(u)) {
        u->thre_pending = true;
    }
    uart_tx_arm(u);
    uart_update_irq(u);
}

static uint64_t uart_read(void *opaque, hwaddr offset, unsigned size)
{
    T113UartState *u = opaque;
    bool dlab = u->regs[UART_LCR / 4] & LCR_DLAB;
    uint32_t val;

    switch (offset) {
    case 0x00:
        if (dlab) {
            return u->divisor & 0xff;
        }
        if (fifo8_is_empty(&u->rx)) {
            return 0;
        }
        val = fifo8_pop(&u->rx);
        uart_rx_changed(u);
        qemu_chr_fe_accept_input(&u->chr);
        return val;
    case UART_IER:
        return dlab ? u->divisor >> 8 : u->dlh_ier;
    case UART_IIR_FCR:
        val = uart_iir(u);
        if (val == 0x2) {
            u->thre_pending = false;
            uart_update_irq(u);
        }
        return val | ((u->fcr & 1) ? 0xc0 : 0);
    case UART_LSR:
        val = u->line_errors;
        val |= fifo8_is_empty(&u->rx) ? 0 : LSR_DR;
        val |= fifo8_is_empty(&u->tx) ? LSR_THRE | LSR_TEMT : 0;
        u->line_errors = 0;
        uart_update_irq(u);
        return val;
    case UART_MSR:
        return MSR_CONNECTED;
    case UART_USR:
        return (fifo8_is_empty(&u->tx) ? 0x4 : 0x1) |
               (fifo8_is_full(&u->tx) ? 0 : 0x2) |
               (fifo8_is_empty(&u->rx) ? 0 : 0x8) |
               (fifo8_is_full(&u->rx) ? 0x10 : 0);
    case UART_TFL:
        return fifo8_num_used(&u->tx);
    case UART_RFL:
        return fifo8_num_used(&u->rx);
    default:
        return u->regs[offset / 4];
    }
}

static void uart_write(void *opaque, hwaddr offset, uint64_t value,
                       unsigned size)
{
    T113UartState *u = opaque;
    bool dlab = u->regs[UART_LCR / 4] & LCR_DLAB;

    switch (offset) {
    case 0x00:
        if (dlab) {
            u->divisor = deposit32(u->divisor, 0, 8, value);
        } else if (!fifo8_is_full(&u->tx)) {
            fifo8_push(&u->tx, value);
            u->thre_pending = false;
            uart_tx_arm(u);
        }
        break;
    case UART_IER:
        if (dlab) {
            u->divisor = deposit32(u->divisor, 8, 8, value);
        } else {
            u->dlh_ier = value & 0xff;
            u->thre_pending = (value & IER_THRE) && uart_tx_low(u);
        }
        break;
    case UART_IIR_FCR:
        u->fcr = value & 0xf9;
        if (value & 0x2) {
            fifo8_reset(&u->rx);
            uart_rx_changed(u);
            qemu_chr_fe_accept_input(&u->chr);
        }
        if (value & 0x4) {
            /*
             * The byte on the line has left the FIFO for the shift register
             * and still goes out. IAPCommand depends on it: it writes one
             * byte and calls tcflush(), and sw_uart_flush_buffer() in
             * sunxi-uart.c resets the FIFO.
             */
            bool sending = timer_pending(&u->tx_timer);
            uint8_t byte = sending ? fifo8_pop(&u->tx) : 0;

            fifo8_reset(&u->tx);
            if (sending) {
                fifo8_push(&u->tx, byte);
            }
            u->thre_pending = true;
        }
        break;
    case UART_HALT:
        /* Bit 2 applies a divisor written while busy; it is already used. */
        u->regs[offset / 4] = value & ~0x4u;
        break;
    case UART_LSR:
    case UART_MSR:
    case UART_USR:
    case UART_TFL:
    case UART_RFL:
        break;
    default:
        u->regs[offset / 4] = value;
    }
    uart_update_irq(u);
}

static const MemoryRegionOps uart_ops = {
    .read = uart_read,
    .write = uart_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
    .impl = { .min_access_size = 4, .max_access_size = 4 },
};

/*
 * A peer that sends at line rate does not wait: what comes in while nobody
 * reads the port is lost, as on the wires. firmwareExe depends on it: it takes
 * whatever follows its 'A' for the answer of the eboard bootloader, so banners
 * kept from before it opened the port would hide the answer. Other backends
 * have no pace of their own and are held back until there is room.
 */
static int uart_can_receive(void *opaque)
{
    T113UartState *u = opaque;

    return u->line_rate ? UART_FIFO : fifo8_num_free(&u->rx);
}

static void uart_receive(void *opaque, const uint8_t *buf, int size)
{
    uart_rx_push(opaque, buf, size);
}

static void uart_event(void *opaque, QEMUChrEvent event)
{
    T113UartState *u = opaque;
    const uint8_t nul = 0;

    if (event == CHR_EVENT_BREAK) {
        u->line_errors |= LSR_BI;
        uart_rx_push(u, &nul, 1);
    }
}

static void uart_reset_enter(Object *obj, ResetType type)
{
    T113UartState *u = T113_UART(obj);

    memset(u->regs, 0, sizeof(u->regs));
    fifo8_reset(&u->tx);
    fifo8_reset(&u->rx);
    timer_del(&u->tx_timer);
    timer_del(&u->rx_timer);
    u->divisor = 1;
    u->dlh_ier = 0;
    u->fcr = 0;
    u->line_errors = 0;
    u->thre_pending = false;
    u->rx_timeout = false;
}

static void uart_realize(DeviceState *dev, Error **errp)
{
    T113UartState *u = T113_UART(dev);

    qemu_chr_fe_set_handlers(&u->chr, uart_can_receive, uart_receive,
                             uart_event, NULL, u, NULL, true);
}

static void uart_init(Object *obj)
{
    T113UartState *u = T113_UART(obj);

    fifo8_create(&u->tx, UART_FIFO);
    fifo8_create(&u->rx, UART_FIFO);
    timer_init_ns(&u->tx_timer, QEMU_CLOCK_VIRTUAL, uart_tx_tick, u);
    timer_init_ns(&u->rx_timer, QEMU_CLOCK_VIRTUAL, uart_rx_timeout, u);
    memory_region_init_io(&u->iomem, obj, &uart_ops, u, TYPE_T113_UART,
                          UART_SIZE);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &u->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &u->irq);
}

static void uart_finalize(Object *obj)
{
    T113UartState *u = T113_UART(obj);

    timer_del(&u->tx_timer);
    timer_del(&u->rx_timer);
    fifo8_destroy(&u->tx);
    fifo8_destroy(&u->rx);
}

static const VMStateDescription vmstate_uart = {
    .name = TYPE_T113_UART,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_FIFO8(tx, T113UartState),
        VMSTATE_FIFO8(rx, T113UartState),
        VMSTATE_TIMER(tx_timer, T113UartState),
        VMSTATE_TIMER(rx_timer, T113UartState),
        VMSTATE_UINT32_ARRAY(regs, T113UartState, UART_SIZE / 4),
        VMSTATE_UINT32(divisor, T113UartState),
        VMSTATE_UINT32(dlh_ier, T113UartState),
        VMSTATE_UINT8(fcr, T113UartState),
        VMSTATE_UINT8(line_errors, T113UartState),
        VMSTATE_BOOL(thre_pending, T113UartState),
        VMSTATE_BOOL(rx_timeout, T113UartState),
        VMSTATE_END_OF_LIST()
    }
};

static const Property uart_properties[] = {
    DEFINE_PROP_CHR("chardev", T113UartState, chr),
    DEFINE_PROP_UINT8("port", T113UartState, port, 0),
    DEFINE_PROP_BOOL("line-rate", T113UartState, line_rate, false),
};

static void uart_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);

    dc->realize = uart_realize;
    dc->vmsd = &vmstate_uart;
    device_class_set_props(dc, uart_properties);
    RESETTABLE_CLASS(oc)->phases.enter = uart_reset_enter;
}

static const TypeInfo t113_misc_types[] = {
    {
        .name = TYPE_T113_REGS,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113RegsState),
        .instance_finalize = regs_finalize,
        .class_size = sizeof(T113RegsClass),
        .class_init = regs_class_init,
    }, {
        .name = TYPE_T113_IOMMU_STUB,
        .parent = TYPE_T113_REGS,
        .class_init = iommu_stub_class_init,
    }, {
        .name = TYPE_T113_SPI_STUB,
        .parent = TYPE_T113_REGS,
        .class_init = spi_stub_class_init,
    }, {
        .name = TYPE_T113_THS,
        .parent = TYPE_T113_REGS,
        .instance_size = sizeof(T113ThsState),
        .class_init = ths_class_init,
    }, {
        .name = TYPE_T113_WDT,
        .parent = TYPE_T113_REGS,
        .instance_size = sizeof(T113WdtState),
        .instance_init = wdt_init,
        .class_init = wdt_class_init,
    }, {
        .name = TYPE_T113_UART,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113UartState),
        .instance_init = uart_init,
        .instance_finalize = uart_finalize,
        .class_init = uart_class_init,
    },
};

DEFINE_TYPES(t113_misc_types)
