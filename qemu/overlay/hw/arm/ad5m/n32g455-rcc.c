/*
 * N32G455 reset and clock control.
 *
 * Oscillators and the PLL are ready as soon as they are enabled. Clock
 * gating is latched, not enforced. Bit meanings: SystemInit() in ff_system.c
 * and RCC_GetClocksFreqValue() in n32g45x_rcc.c.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "hw/core/qdev-clock.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"
#include "n32g455.h"

#define HSI_HZ 8000000

REG32(CTRL, 0x00)
    FIELD(CTRL, HSIEN, 0, 1)
    FIELD(CTRL, HSIRD, 1, 1)
    FIELD(CTRL, HSEEN, 16, 1)
    FIELD(CTRL, HSERD, 17, 1)
    FIELD(CTRL, PLLEN, 24, 1)
    FIELD(CTRL, PLLRD, 25, 1)
REG32(CFG, 0x04)
    FIELD(CFG, SCLKSW, 0, 2)
    FIELD(CFG, SCLKSTS, 2, 2)
    FIELD(CFG, AHBPRES, 4, 4)
    FIELD(CFG, APB1PRES, 8, 3)
    FIELD(CFG, APB2PRES, 11, 3)
    FIELD(CFG, PLLSRC, 16, 1)
    FIELD(CFG, PLLHSEPRES, 17, 1)
    FIELD(CFG, PLLMULFCT, 18, 4)
    FIELD(CFG, PLLMULFCT4, 27, 1)
REG32(CLKINT, 0x08)
REG32(APB2PRST, 0x0c)
REG32(APB1PRST, 0x10)
REG32(AHBPCLKEN, 0x14)
REG32(APB2PCLKEN, 0x18)
REG32(APB1PCLKEN, 0x1c)
REG32(BDCTRL, 0x20)
REG32(CTRLSTS, 0x24)
    FIELD(CTRLSTS, LSIEN, 0, 1)
    FIELD(CTRLSTS, LSIRD, 1, 1)
    FIELD(CTRLSTS, RMRSTF, 24, 1)
REG32(AHBPRST, 0x28)
REG32(CFG2, 0x2c)
REG32(CFG3, 0x30)

/* s_ApbAhbPresTable in n32g45x_rcc.c: right shift per field value. */
static const uint8_t pres_shift[16] = {
    0, 0, 0, 0, 1, 2, 3, 4, 1, 2, 3, 4, 6, 7, 8, 9
};

static uint32_t n32_rcc_pll_hz(N32RccState *s)
{
    uint32_t cfg = s->regs[R_CFG];
    uint32_t mul = FIELD_EX32(cfg, CFG, PLLMULFCT);
    uint32_t src;

    /* 0..15 give x2..x16 (15 repeats 16), 16..31 give x17..x32. */
    if (FIELD_EX32(cfg, CFG, PLLMULFCT4)) {
        mul += 17;
    } else {
        mul = MIN(mul + 2, 16);
    }
    if (!FIELD_EX32(cfg, CFG, PLLSRC)) {
        src = HSI_HZ / 2;
    } else {
        src = s->hse_hz >> FIELD_EX32(cfg, CFG, PLLHSEPRES);
    }
    return src * mul;
}

static void n32_rcc_update_clocks(N32RccState *s)
{
    uint32_t cfg = s->regs[R_CFG];
    uint32_t shift1 = pres_shift[FIELD_EX32(cfg, CFG, APB1PRES)];
    uint32_t shift2 = pres_shift[FIELD_EX32(cfg, CFG, APB2PRES)];
    uint32_t hz;

    switch (FIELD_EX32(cfg, CFG, SCLKSW)) {
    case 1:
        hz = s->hse_hz;
        break;
    case 2:
        hz = n32_rcc_pll_hz(s);
        break;
    default:
        hz = HSI_HZ;
        break;
    }
    hz >>= pres_shift[FIELD_EX32(cfg, CFG, AHBPRES)];

    clock_update_hz(s->hclk, hz);
    clock_update_hz(s->pclk1, hz >> shift1);
    clock_update_hz(s->pclk2, hz >> shift2);
    /* Timers run at twice the bus clock when the bus is divided. */
    clock_update_hz(s->timclk1, hz >> (shift1 ? shift1 - 1 : 0));
    clock_update_hz(s->timclk2, hz >> (shift2 ? shift2 - 1 : 0));
}

uint32_t n32_rcc_adc_hz(N32RccState *s)
{
    /* s_AdcHclkPresTable in n32g45x_rcc.c; the PLL source is not modelled. */
    static const uint8_t div[16] = {
        1, 2, 4, 6, 8, 10, 12, 16, 32, 32, 32, 32, 32, 32, 32, 32
    };

    return clock_get_hz(s->hclk) / div[s->regs[R_CFG2] & 0xf];
}

static uint64_t n32_rcc_read(void *opaque, hwaddr addr, unsigned size)
{
    N32RccState *s = opaque;

    if (addr > A_CFG3) {
        qemu_log_mask(LOG_GUEST_ERROR, "n32-rcc: bad read 0x%x\n", (int)addr);
        return 0;
    }
    return s->regs[addr / 4];
}

static void n32_rcc_write(void *opaque, hwaddr addr, uint64_t val64,
                          unsigned size)
{
    N32RccState *s = opaque;
    uint32_t val = val64;
    uint32_t old;

    if (addr > A_CFG3) {
        qemu_log_mask(LOG_GUEST_ERROR, "n32-rcc: bad write 0x%x\n", (int)addr);
        return;
    }
    old = s->regs[addr / 4];

    switch (addr) {
    case A_CTRL:
        val = FIELD_DP32(val, CTRL, HSIRD, FIELD_EX32(val, CTRL, HSIEN));
        val = FIELD_DP32(val, CTRL, HSERD, FIELD_EX32(val, CTRL, HSEEN));
        val = FIELD_DP32(val, CTRL, PLLRD, FIELD_EX32(val, CTRL, PLLEN));
        s->regs[R_CTRL] = val;
        break;
    case A_CFG:
        val = FIELD_DP32(val, CFG, SCLKSTS, FIELD_EX32(val, CFG, SCLKSW));
        s->regs[R_CFG] = val;
        n32_rcc_update_clocks(s);
        break;
    case A_CLKINT:
        /* Bits 16..23 clear the ready flags, which are never raised. */
        s->regs[R_CLKINT] = val & 0x1f00;
        break;
    case A_APB2PRST:
    case A_APB1PRST:
        s->regs[addr / 4] = val;
        if ((val & ~old) && s->periph_reset) {
            s->periph_reset(s->periph_reset_opaque,
                            addr == A_APB1PRST ? 1 : 2, val & ~old);
        }
        break;
    case A_CTRLSTS:
        old = FIELD_EX32(val, CTRLSTS, RMRSTF) ? 0 : old & 0xff000000;
        val = FIELD_DP32(0, CTRLSTS, LSIEN, FIELD_EX32(val, CTRLSTS, LSIEN));
        val = FIELD_DP32(val, CTRLSTS, LSIRD, FIELD_EX32(val, CTRLSTS, LSIEN));
        s->regs[R_CTRLSTS] = old | val;
        break;
    default:
        s->regs[addr / 4] = val;
        break;
    }
}

static const MemoryRegionOps n32_rcc_ops = {
    .read = n32_rcc_read,
    .write = n32_rcc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static void n32_rcc_reset(DeviceState *dev)
{
    N32RccState *s = N32_RCC(dev);

    memset(s->regs, 0, sizeof(s->regs));
    s->regs[R_CTRL] = 0x83;
    s->regs[R_AHBPCLKEN] = 0x14;
    s->regs[R_CTRLSTS] = s->reset_flags;
    s->reset_flags = 0x0c000000;    /* power-on and pin reset */
    n32_rcc_update_clocks(s);
}

static void n32_rcc_init(Object *obj)
{
    N32RccState *s = N32_RCC(obj);
    DeviceState *dev = DEVICE(obj);

    memory_region_init_io(&s->iomem, obj, &n32_rcc_ops, s, TYPE_N32_RCC,
                          0x400);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    s->hclk = qdev_init_clock_out(dev, "hclk");
    s->pclk1 = qdev_init_clock_out(dev, "pclk1");
    s->pclk2 = qdev_init_clock_out(dev, "pclk2");
    s->timclk1 = qdev_init_clock_out(dev, "timclk1");
    s->timclk2 = qdev_init_clock_out(dev, "timclk2");
    s->reset_flags = 0x0c000000;
}

static const VMStateDescription n32_rcc_vmstate = {
    .name = TYPE_N32_RCC,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, N32RccState, 13),
        VMSTATE_UINT32(reset_flags, N32RccState),
        VMSTATE_CLOCK(hclk, N32RccState),
        VMSTATE_CLOCK(pclk1, N32RccState),
        VMSTATE_CLOCK(pclk2, N32RccState),
        VMSTATE_CLOCK(timclk1, N32RccState),
        VMSTATE_CLOCK(timclk2, N32RccState),
        VMSTATE_END_OF_LIST()
    }
};

/* Board crystal: 12 MHz, see RCC_GetClocksFreqValue(). */
static const Property n32_rcc_properties[] = {
    DEFINE_PROP_UINT32("hse-hz", N32RccState, hse_hz, 12000000),
};

static void n32_rcc_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &n32_rcc_vmstate;
    device_class_set_legacy_reset(dc, n32_rcc_reset);
    device_class_set_props(dc, n32_rcc_properties);
}

static const TypeInfo n32_rcc_info = {
    .name = TYPE_N32_RCC,
    .parent = TYPE_SYS_BUS_DEVICE,
    .instance_size = sizeof(N32RccState),
    .instance_init = n32_rcc_init,
    .class_init = n32_rcc_class_init,
};

static void n32_rcc_register(void)
{
    type_register_static(&n32_rcc_info);
}

type_init(n32_rcc_register)
