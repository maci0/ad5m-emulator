/*
 * N32G455 GPIO ports A..G, AFIO and EXTI.
 *
 * Lines (see hw/ad5m/n32_pins.h):
 *   pin-out  ODR bit of a general purpose output, otherwise 0. An open-drain
 *            output reports 1 when it releases the line.
 *   pin-oe   1 for every output mode, including alternate functions. It rises
 *            after pin-out holds the new level and falls before pin-out drops.
 *   pin-in   external level. A pin that was never driven, or was last driven
 *            with a negative level, follows its pull resistor.
 *
 * Step pulses go through n32_gpio_set_odr(); keep it free of allocation and
 * of work for pins that did not change.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/bitops.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "hw/core/irq.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"
#include "n32g455.h"

/* GPIO_Module in regs.h */
REG32(PL_CFG, 0x00)
REG32(PH_CFG, 0x04)
REG32(PID, 0x08)
REG32(POD, 0x0c)
REG32(PBSC, 0x10)
REG32(PBC, 0x14)
REG32(PLOCK_CFG, 0x18)

/* AFIO_Module in regs.h, AFIO_FullModule in n32g45x_gpio.c */
REG32(AFIO_RMP_CFG, 0x04)
REG32(AFIO_EXTI_CFG1, 0x08)
REG32(AFIO_EXTI_CFG4, 0x14)
REG32(AFIO_LAST, 0x28)

/* EXTI_Module in regs.h */
REG32(EXTI_IMASK, 0x00)
REG32(EXTI_EMASK, 0x04)
REG32(EXTI_RT_CFG, 0x08)
REG32(EXTI_FT_CFG, 0x0c)
REG32(EXTI_SWIE, 0x10)
REG32(EXTI_PEND, 0x14)

#define CFG_RESET 0x44444444

static void n32_exti_update_irq(N32GpioState *s)
{
    uint32_t active = s->exti_pend & s->exti_imask;
    int i;

    for (i = 0; i < 5; i++) {
        qemu_set_irq(s->exti_irq[i], extract32(active, i, 1));
    }
    qemu_set_irq(s->exti_irq[5], (active & 0x03e0) != 0);
    qemu_set_irq(s->exti_irq[6], (active & 0xfc00) != 0);
}

static void n32_exti_update_watch(N32GpioState *s)
{
    uint32_t lines = (s->exti_imask | s->exti_emask) &
                     (s->exti_rt | s->exti_ft);
    int i;

    memset(s->exti_watch, 0, sizeof(s->exti_watch));
    for (i = 0; i < 16; i++) {
        uint32_t port = extract32(s->afio[R_AFIO_EXTI_CFG1 + i / 4],
                                  (i % 4) * 4, 4);

        if ((lines & BIT(i)) && port < N32_NUM_PORTS) {
            s->exti_watch[port] |= BIT(i);
        }
    }
}

/* Recompute the input data register of a port and latch EXTI edges. */
static void n32_gpio_update_level(N32GpioState *s, int p)
{
    uint16_t ext = (s->ext[p] & s->ext_driven[p]) |
                   (s->odr[p] & s->pull[p] & ~s->ext_driven[p]);
    uint16_t released = s->ext[p] | ~s->ext_driven[p];
    uint16_t out = s->odr[p] & (~s->open_drain[p] | released);
    uint16_t level = ((out & s->gp_out[p]) | (ext & ~s->gp_out[p])) &
                     ~s->analog[p];
    uint16_t diff = level ^ s->level[p];
    uint16_t edges;

    s->level[p] = level;
    diff &= s->exti_watch[p];
    if (likely(!diff)) {
        return;
    }
    edges = (diff & level & s->exti_rt) | (diff & ~level & s->exti_ft);
    if (edges) {
        s->exti_pend |= edges;
        n32_exti_update_irq(s);
    }
}

static void n32_gpio_raise(qemu_irq *lines, uint16_t *last, uint16_t now)
{
    uint16_t diff = now ^ *last;

    /* A handler may come back through pin-in, so store before raising. */
    *last = now;
    while (diff) {
        int i = ctz32(diff);

        diff &= diff - 1;
        qemu_set_irq(lines[i], (now >> i) & 1);
    }
}

static void n32_gpio_set_odr(N32GpioState *s, int p, uint16_t odr)
{
    if (odr == s->odr[p]) {
        return;
    }
    s->odr[p] = odr;
    n32_gpio_update_level(s, p);
    n32_gpio_raise(&s->pin_out[p * 16], &s->out_line[p], odr & s->gp_out[p]);
}

/*
 * Four configuration bits per pin, mode in bits 0..1 and function in 2..3,
 * as gpio_peripheral() in ff_system.c writes them:
 *   mode 0:  0 analog, 1 floating input, 2 input with pull (ODR = direction)
 *   mode !0: 0 push-pull, 1 open drain, 2 AF push-pull, 3 AF open drain
 */
static void n32_gpio_decode(N32GpioState *s, int p)
{
    uint16_t gp = 0, af = 0, od = 0, pull = 0, analog = 0;
    uint16_t old_af = s->af_out[p];
    uint16_t oe;
    int i;

    for (i = 0; i < 16; i++) {
        uint32_t c = extract32(s->cfg[p][i / 8], (i % 8) * 4, 4);
        uint32_t fn = c >> 2;

        if (c & 3) {
            gp |= (fn < 2) << i;
            af |= (fn >= 2) << i;
            od |= (fn & 1) << i;
        } else {
            analog |= (fn == 0) << i;
            pull |= (fn == 2) << i;
        }
    }
    s->gp_out[p] = gp;
    s->af_out[p] = af;
    s->open_drain[p] = od;
    s->pull[p] = pull;
    s->analog[p] = analog;
    oe = gp | af;

    n32_gpio_update_level(s, p);
    n32_gpio_raise(&s->pin_oe[p * 16], &s->oe_line[p], s->oe_line[p] & oe);
    n32_gpio_raise(&s->pin_out[p * 16], &s->out_line[p],
                   s->odr[p] & s->gp_out[p]);
    n32_gpio_raise(&s->pin_oe[p * 16], &s->oe_line[p], oe);

    if (af != old_af && s->af_changed) {
        s->af_changed(s->af_opaque);
    }
}

static void n32_gpio_pin_in(void *opaque, int n, int level)
{
    N32GpioState *s = opaque;
    int p = n / 16;
    uint16_t bit = BIT(n % 16);

    if (level < 0) {
        s->ext_driven[p] &= ~bit;
    } else {
        s->ext_driven[p] |= bit;
        s->ext[p] = level ? s->ext[p] | bit : s->ext[p] & ~bit;
    }
    n32_gpio_update_level(s, p);
}

bool n32_gpio_is_af_out(N32GpioState *s, int pin)
{
    return s->af_out[pin / 16] & BIT(pin % 16);
}

uint32_t n32_gpio_remap(N32GpioState *s)
{
    return s->afio[R_AFIO_RMP_CFG];
}

static int n32_gpio_port(N32GpioState *s, MemoryRegion *mr)
{
    return mr - s->port_mem;
}

static uint64_t n32_gpio_read(void *opaque, hwaddr addr, unsigned size)
{
    MemoryRegion *mr = opaque;
    N32GpioState *s = N32_GPIO(memory_region_owner(mr));
    int p = n32_gpio_port(s, mr);

    switch (addr) {
    case A_PL_CFG:
    case A_PH_CFG:
        return s->cfg[p][addr / 4];
    case A_PID:
        return s->level[p];
    case A_POD:
        return s->odr[p];
    case A_PLOCK_CFG:
        return s->lock[p];
    default:
        return 0;
    }
}

static void n32_gpio_write(void *opaque, hwaddr addr, uint64_t val64,
                           unsigned size)
{
    MemoryRegion *mr = opaque;
    N32GpioState *s = N32_GPIO(memory_region_owner(mr));
    int p = n32_gpio_port(s, mr);
    uint32_t val = val64;

    switch (addr) {
    case A_POD:
        n32_gpio_set_odr(s, p, val);
        break;
    case A_PBSC:
        /* Set wins over reset. */
        n32_gpio_set_odr(s, p, (s->odr[p] & ~(val >> 16)) | (val & 0xffff));
        break;
    case A_PBC:
        n32_gpio_set_odr(s, p, s->odr[p] & ~val);
        break;
    case A_PL_CFG:
    case A_PH_CFG:
        if (s->cfg[p][addr / 4] != val) {
            s->cfg[p][addr / 4] = val;
            n32_gpio_decode(s, p);
        }
        break;
    case A_PLOCK_CFG:
        /* Latched only; the lock sequence is not enforced. */
        s->lock[p] = val;
        break;
    default:
        qemu_log_mask(LOG_UNIMP, "n32-gpio: write 0x%x\n", (int)addr);
        break;
    }
}

static const MemoryRegionOps n32_gpio_ops = {
    .read = n32_gpio_read,
    .write = n32_gpio_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static uint64_t n32_afio_read(void *opaque, hwaddr addr, unsigned size)
{
    N32GpioState *s = opaque;

    return addr <= A_AFIO_LAST ? s->afio[addr / 4] : 0;
}

static void n32_afio_write(void *opaque, hwaddr addr, uint64_t val,
                           unsigned size)
{
    N32GpioState *s = opaque;

    if (addr > A_AFIO_LAST) {
        return;
    }
    if (addr == A_AFIO_RMP_CFG) {
        val &= ~0x07000000ULL;      /* SWJ_CFG is write only */
    }
    s->afio[addr / 4] = val;
    if (addr == A_AFIO_RMP_CFG) {
        if (s->af_changed) {
            s->af_changed(s->af_opaque);
        }
    } else if (addr >= A_AFIO_EXTI_CFG1 && addr <= A_AFIO_EXTI_CFG4) {
        n32_exti_update_watch(s);
    }
}

static const MemoryRegionOps n32_afio_ops = {
    .read = n32_afio_read,
    .write = n32_afio_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static uint64_t n32_exti_read(void *opaque, hwaddr addr, unsigned size)
{
    N32GpioState *s = opaque;

    switch (addr) {
    case A_EXTI_IMASK:
        return s->exti_imask;
    case A_EXTI_EMASK:
        return s->exti_emask;
    case A_EXTI_RT_CFG:
        return s->exti_rt;
    case A_EXTI_FT_CFG:
        return s->exti_ft;
    case A_EXTI_PEND:
        return s->exti_pend;
    default:
        return 0;
    }
}

static void n32_exti_write(void *opaque, hwaddr addr, uint64_t val,
                           unsigned size)
{
    N32GpioState *s = opaque;

    switch (addr) {
    case A_EXTI_IMASK:
        s->exti_imask = val;
        break;
    case A_EXTI_EMASK:
        s->exti_emask = val;
        break;
    case A_EXTI_RT_CFG:
        s->exti_rt = val;
        break;
    case A_EXTI_FT_CFG:
        s->exti_ft = val;
        break;
    case A_EXTI_SWIE:
        s->exti_pend |= val & s->exti_imask;
        break;
    case A_EXTI_PEND:
        s->exti_pend &= ~val;
        break;
    default:
        return;
    }
    n32_exti_update_watch(s);
    n32_exti_update_irq(s);
}

static const MemoryRegionOps n32_exti_ops = {
    .read = n32_exti_read,
    .write = n32_exti_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static void n32_gpio_reset_port(N32GpioState *s, int p)
{
    s->cfg[p][0] = CFG_RESET;
    s->cfg[p][1] = CFG_RESET;
    s->lock[p] = 0;
    /* Outputs turn into inputs before ODR clears: no false edge. */
    n32_gpio_decode(s, p);
    n32_gpio_set_odr(s, p, 0);
}

static void n32_afio_reset(N32GpioState *s)
{
    memset(s->afio, 0, sizeof(s->afio));
    n32_exti_update_watch(s);
    if (s->af_changed) {
        s->af_changed(s->af_opaque);
    }
}

static void n32_exti_reset(N32GpioState *s)
{
    s->exti_imask = 0;
    s->exti_emask = 0;
    s->exti_rt = 0;
    s->exti_ft = 0;
    s->exti_pend = 0;
    n32_exti_update_watch(s);
    n32_exti_update_irq(s);
}

/* APB2PRST bit = (base - 0x40010000) / 0x400, get_rcc_info() in ff_system.c */
void n32_gpio_periph_reset(N32GpioState *s, uint32_t bits)
{
    int p;

    if (bits & BIT(0)) {
        n32_afio_reset(s);
    }
    if (bits & BIT(1)) {
        n32_exti_reset(s);
    }
    for (p = 0; p < N32_NUM_PORTS; p++) {
        if (bits & BIT(p + 2)) {
            n32_gpio_reset_port(s, p);
        }
    }
}

static void n32_gpio_reset(DeviceState *dev)
{
    /* External levels stay: the board outside the chip is not reset. */
    n32_gpio_periph_reset(N32_GPIO(dev), 0x1ff);
}

static void n32_gpio_init(Object *obj)
{
    N32GpioState *s = N32_GPIO(obj);
    SysBusDevice *sbd = SYS_BUS_DEVICE(obj);
    DeviceState *dev = DEVICE(obj);
    int i;

    for (i = 0; i < N32_NUM_PORTS; i++) {
        g_autofree char *name = g_strdup_printf("n32g455-gpio%c", 'a' + i);

        memory_region_init_io(&s->port_mem[i], obj, &n32_gpio_ops,
                              &s->port_mem[i], name, 0x400);
        sysbus_init_mmio(sbd, &s->port_mem[i]);
    }
    memory_region_init_io(&s->afio_mem, obj, &n32_afio_ops, s,
                          "n32g455-afio", 0x400);
    sysbus_init_mmio(sbd, &s->afio_mem);
    memory_region_init_io(&s->exti_mem, obj, &n32_exti_ops, s,
                          "n32g455-exti", 0x400);
    sysbus_init_mmio(sbd, &s->exti_mem);
    for (i = 0; i < ARRAY_SIZE(s->exti_irq); i++) {
        sysbus_init_irq(sbd, &s->exti_irq[i]);
    }

    qdev_init_gpio_out_named(dev, s->pin_out, "pin-out", N32_NUM_PINS);
    qdev_init_gpio_out_named(dev, s->pin_oe, "pin-oe", N32_NUM_PINS);
    qdev_init_gpio_in_named(dev, n32_gpio_pin_in, "pin-in", N32_NUM_PINS);
}

static const VMStateDescription n32_gpio_vmstate = {
    .name = TYPE_N32_GPIO,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_2DARRAY(cfg, N32GpioState, N32_NUM_PORTS, 2),
        VMSTATE_UINT32_ARRAY(lock, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(odr, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(ext, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(ext_driven, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(gp_out, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(af_out, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(open_drain, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(pull, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(analog, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(exti_watch, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(out_line, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(oe_line, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT16_ARRAY(level, N32GpioState, N32_NUM_PORTS),
        VMSTATE_UINT32_ARRAY(afio, N32GpioState, 11),
        VMSTATE_UINT32(exti_imask, N32GpioState),
        VMSTATE_UINT32(exti_emask, N32GpioState),
        VMSTATE_UINT32(exti_rt, N32GpioState),
        VMSTATE_UINT32(exti_ft, N32GpioState),
        VMSTATE_UINT32(exti_pend, N32GpioState),
        VMSTATE_END_OF_LIST()
    }
};

static void n32_gpio_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &n32_gpio_vmstate;
    device_class_set_legacy_reset(dc, n32_gpio_reset);
}

static const TypeInfo n32_gpio_info = {
    .name = TYPE_N32_GPIO,
    .parent = TYPE_SYS_BUS_DEVICE,
    .instance_size = sizeof(N32GpioState),
    .instance_init = n32_gpio_init,
    .class_init = n32_gpio_class_init,
};

static void n32_gpio_register(void)
{
    type_register_static(&n32_gpio_info);
}

type_init(n32_gpio_register)
