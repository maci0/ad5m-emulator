/*
 * Allwinner T113-S3 clock control unit (CCU).
 *
 * Registers latch and PLLs report lock. Two clocks act:
 *   CPUX    how fast the Cortex-A7 cores run, with -icount. At 1008 MHz, the
 *           clock that U-Boot sets, an instruction takes what the shift option
 *           says; at another clock it takes 1008 MHz / clock of that.
 *   SMHC0-2 the module clock of the eMMC and SD controllers, which ask for it
 * The other devices run at the rates the stock firmware selects.
 *
 * Register layout: BSP kernel drivers/clk/sunxi-ng/ccu-sun8iw20.c.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/error-report.h"
#include "qemu/module.h"
#include "exec/icount.h"
#include "hw/core/cpu.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/registerfields.h"
#include "target/arm/cpu.h"
#include "t113.h"

OBJECT_DECLARE_SIMPLE_TYPE(T113CcuState, T113_CCU)

struct T113CcuState {
    T113RegsState parent_obj;

    bool cpu_speed;             /* machine option, fixed at init */
    bool saved_cpu_speed;       /* loaded from vmstate subsection */
};

REG32(PLL_CPUX, 0x000)
    FIELD(PLL_CPUX, N, 8, 8)
REG32(PLL_PERIPH0, 0x020)
    FIELD(PLL_PERIPH0, M1, 1, 1)
    FIELD(PLL_PERIPH0, N, 8, 8)
    FIELD(PLL_PERIPH0, P0, 16, 3)
    FIELD(PLL_PERIPH0, P1, 20, 3)
REG32(CPU_AXI, 0x500)
    FIELD(CPU_AXI, P, 16, 2)
    FIELD(CPU_AXI, MUX, 24, 3)
REG32(SMHC0, 0x830)
    FIELD(SMHC0, M, 0, 4)
    FIELD(SMHC0, N, 8, 2)
    FIELD(SMHC0, MUX, 24, 3)
    FIELD(SMHC0, GATE, 31, 1)

#define HOSC_KHZ        (T113_HOSC_HZ / 1000)
#define IOSC_KHZ        16000
#define STOCK_CPU_KHZ   1008000
#define PLL_ENABLE      (1u << 31)
#define PLL_LOCK_ENABLE (1u << 29)
#define PLL_LOCK        (1u << 28)

/*
 * Reset values are what boot0 and U-Boot leave behind, since a direct boot
 * skips both: CPU 1008 MHz, PERIPH0 1200 MHz (2X), AHB 200 MHz, APB0
 * 100 MHz, APB1 24 MHz. They are derived from the driver's divider layout,
 * not read from a printer. All PLLs have bit 31 set: the kernel only switches
 * the output gate, bit 27, and still expects lock.
 */
static const T113RegRule ccu_rules[] = {
    { .offset = 0x000, .reset = 0xf8002900, .ro = PLL_LOCK },   /* CPUX */
    { .offset = 0x010, .reset = 0xf8004100, .ro = PLL_LOCK },   /* DDR0 */
    { .offset = 0x020, .reset = 0xf8216300, .ro = PLL_LOCK },   /* PERIPH0 */
    { .offset = 0x040, .reset = 0xc8006203, .ro = PLL_LOCK },   /* VIDEO0 */
    { .offset = 0x048, .reset = 0xc8006203, .ro = PLL_LOCK },   /* VIDEO1 */
    { .offset = 0x058, .reset = 0xc8002301, .ro = PLL_LOCK },   /* VE */
    { .offset = 0x078, .reset = 0xc8142a01, .ro = PLL_LOCK },   /* AUDIO0 */
    { .offset = 0x080, .reset = 0xc8841a00, .ro = PLL_LOCK },   /* AUDIO1 */
    { .offset = 0x500, .reset = 0x03000301 },                   /* CPU AXI */
    { .offset = 0x510, .reset = 0x03000002 },                   /* PSI AHB */
    { .offset = 0x520, .reset = 0x03000102 },                   /* APB0 */
    /* The driver warns about a zero AXI divider of the unused RISC-V. */
    { .offset = 0xd00, .reset = 0x00000100 },
};

static void ccu_pre_read(T113RegsState *s, hwaddr offset)
{
    uint32_t pll;

    if (offset > 0x080) {
        return;
    }
    pll = T113_REG(s, offset) & ~PLL_LOCK;
    if ((pll & PLL_ENABLE) && (pll & PLL_LOCK_ENABLE)) {
        pll |= PLL_LOCK;
    }
    T113_REG(s, offset) = pll;
}

/* pll-periph0-2x, and with p1 pll-periph0-800m */
static uint32_t ccu_periph0_khz(T113RegsState *s, bool p1)
{
    uint32_t pll = T113_REG(s, A_PLL_PERIPH0);
    uint32_t p = p1 ? FIELD_EX32(pll, PLL_PERIPH0, P1) :
                      FIELD_EX32(pll, PLL_PERIPH0, P0);

    return HOSC_KHZ * (FIELD_EX32(pll, PLL_PERIPH0, N) + 1) /
           (FIELD_EX32(pll, PLL_PERIPH0, M1) + 1) / (p + 1);
}

/* cpux_parents and pll_cpux_div_table */
uint32_t t113_ccu_cpu_khz(T113RegsState *s)
{
    uint32_t axi = T113_REG(s, A_CPU_AXI);

    switch (FIELD_EX32(axi, CPU_AXI, MUX)) {
    case 0:
        return HOSC_KHZ;
    case 1:
        return 32;
    case 2:
        return IOSC_KHZ;
    case 4:
        return ccu_periph0_khz(s, false) / 2;
    case 5:
        return ccu_periph0_khz(s, false);
    case 6:
        return ccu_periph0_khz(s, true);
    default:
        return (HOSC_KHZ *
                (FIELD_EX32(T113_REG(s, A_PLL_CPUX), PLL_CPUX, N) + 1)) >>
               MIN(FIELD_EX32(axi, CPU_AXI, P), 2);
    }
}

/* mmc0_mmc1_parents and mmc2_parents; the audio PLL is not used for it. */
uint32_t t113_ccu_smhc_khz(T113RegsState *s, unsigned n)
{
    uint32_t reg = T113_REG(s, A_SMHC0 + 4 * n);
    uint32_t khz;

    if (!FIELD_EX32(reg, SMHC0, GATE)) {
        return 0;
    }
    switch (FIELD_EX32(reg, SMHC0, MUX)) {
    case 0:
        khz = HOSC_KHZ;
        break;
    case 1:
        khz = ccu_periph0_khz(s, false) / 2;
        break;
    case 2:
        khz = ccu_periph0_khz(s, false);
        break;
    default:
        khz = ccu_periph0_khz(s, true);
        break;
    }
    return (khz >> FIELD_EX32(reg, SMHC0, N)) /
           (FIELD_EX32(reg, SMHC0, M) + 1);
}

static void ccu_apply_cpu_clock(T113CcuState *s)
{
    uint32_t khz = t113_ccu_cpu_khz(T113_REGS(s));
    CPUState *cs;

    CPU_FOREACH(cs) {
        if (!arm_feature(cpu_env(cs), ARM_FEATURE_M)) {
            if (s->cpu_speed) {
                icount_set_cpu_rates(cs, 2 * STOCK_CPU_KHZ, STOCK_CPU_KHZ, khz);
            } else {
                icount_set_cpu_rate(cs, STOCK_CPU_KHZ, khz);
            }
        }
    }
}

static void ccu_post_write(T113RegsState *s, hwaddr offset, uint32_t old,
                           uint32_t written)
{
    if (offset == A_PLL_CPUX || offset == A_CPU_AXI ||
        offset == A_PLL_PERIPH0) {
        ccu_apply_cpu_clock(T113_CCU(s));
    }
}

static void ccu_reset_hold(Object *obj, ResetType type)
{
    ccu_apply_cpu_clock(T113_CCU(obj));
}

/*
 * Hardware power-on defaults (T113-S3 User Manual 3.2.5): PLLs disabled,
 * CPU/AHB/APB0 on 24 MHz HOSC. Called by t113-brom.c in a full boot when
 * boot0/loader programs the PLLs itself. Direct -kernel boot and older
 * emulator loaders keep the post-boot defaults above.
 */
void t113_ccu_set_hw_reset(DeviceState *dev)
{
    static const struct {
        uint32_t offset;
        uint32_t value;
    } hw[] = {
        { 0x000, 0x00001000 },  /* PLL_CPUX off */
        { 0x010, 0x00001000 },  /* PLL_DDR0 off */
        { 0x020, 0x00006300 },  /* PLL_PERIPH0 off */
        { 0x040, 0x00006203 },  /* PLL_VIDEO0 off */
        { 0x048, 0x00006203 },  /* PLL_VIDEO1 off */
        { 0x058, 0x00002301 },  /* PLL_VE off */
        { 0x078, 0x00142a01 },  /* PLL_AUDIO0 off */
        { 0x080, 0x00841a00 },  /* PLL_AUDIO1 off */
        { 0x500, 0x00000001 },  /* CPU_AXI: HOSC 24 MHz */
        { 0x510, 0x00000000 },  /* PSI_AHB: HOSC 24 MHz */
        { 0x520, 0x00000000 },  /* APB0: HOSC 24 MHz */
    };
    T113RegsState *s = T113_REGS(dev);
    unsigned i;

    for (i = 0; i < ARRAY_SIZE(hw); i++) {
        T113_REG(s, hw[i].offset) = hw[i].value;
    }
    ccu_apply_cpu_clock(T113_CCU(dev));
}

static int ccu_pre_save(void *opaque)
{
    T113CcuState *s = opaque;

    s->saved_cpu_speed = s->cpu_speed;
    return 0;
}

static int ccu_pre_load(void *opaque)
{
    T113CcuState *s = opaque;

    s->saved_cpu_speed = false;
    return 0;
}

static bool ccu_cpu_speed_needed(void *opaque)
{
    return T113_CCU(opaque)->cpu_speed;
}

static const VMStateDescription vmstate_ccu_cpu_speed = {
    .name = "t113-regs/cpu-speed",
    .version_id = 1,
    .minimum_version_id = 1,
    .needed = ccu_cpu_speed_needed,
    .fields = (const VMStateField[]) {
        VMSTATE_BOOL(saved_cpu_speed, T113CcuState),
        VMSTATE_END_OF_LIST()
    }
};

static int ccu_post_load(void *opaque, int version_id)
{
    T113CcuState *s = opaque;

    if (s->saved_cpu_speed != s->cpu_speed) {
        error_report("ad5m: cpu-speed mismatch (saved %s, running %s)",
                     s->saved_cpu_speed ? "on" : "off",
                     s->cpu_speed ? "on" : "off");
        return -EINVAL;
    }
    ccu_apply_cpu_clock(s);
    return 0;
}

/* The fields of vmstate_t113_regs */
static const VMStateDescription vmstate_ccu = {
    .name = TYPE_T113_REGS,
    .version_id = 1,
    .minimum_version_id = 1,
    .pre_save = ccu_pre_save,
    .pre_load = ccu_pre_load,
    .post_load = ccu_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_VARRAY_UINT32(parent_obj.regs, T113CcuState,
                              parent_obj.num_regs, 0, vmstate_info_uint32,
                              uint32_t),
        VMSTATE_END_OF_LIST()
    },
    .subsections = (const VMStateDescription * const []) {
        &vmstate_ccu_cpu_speed,
        NULL
    }
};

static const Property ccu_properties[] = {
    DEFINE_PROP_BOOL("cpu-speed", T113CcuState, cpu_speed, false),
};

static void ccu_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    c->size = 0x1000;
    c->rules = ccu_rules;
    c->num_rules = ARRAY_SIZE(ccu_rules);
    c->pre_read = ccu_pre_read;
    c->post_write = ccu_post_write;
    DEVICE_CLASS(oc)->vmsd = &vmstate_ccu;
    device_class_set_props(DEVICE_CLASS(oc), ccu_properties);
    RESETTABLE_CLASS(oc)->phases.hold = ccu_reset_hold;
}

static const TypeInfo t113_ccu_types[] = {
    {
        .name = TYPE_T113_CCU,
        .parent = TYPE_T113_REGS,
        .instance_size = sizeof(T113CcuState),
        .class_init = ccu_class_init,
    },
};

DEFINE_TYPES(t113_ccu_types)
