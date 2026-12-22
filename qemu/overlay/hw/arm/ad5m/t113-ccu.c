/*
 * Allwinner T113-S3 clock control unit (CCU).
 *
 * Registers latch and PLLs report lock. No QEMU clock is derived from them:
 * the devices run at the rates the stock firmware selects.
 *
 * Register layout: BSP kernel drivers/clk/sunxi-ng/ccu-sun8iw20.c.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/module.h"
#include "t113.h"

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

static void ccu_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    c->size = 0x1000;
    c->rules = ccu_rules;
    c->num_rules = ARRAY_SIZE(ccu_rules);
    c->pre_read = ccu_pre_read;
}

static const TypeInfo t113_ccu_types[] = {
    {
        .name = TYPE_T113_CCU,
        .parent = TYPE_T113_REGS,
        .class_init = ccu_class_init,
    },
};

DEFINE_TYPES(t113_ccu_types)
