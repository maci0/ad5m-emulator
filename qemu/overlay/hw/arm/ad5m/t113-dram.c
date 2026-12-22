/*
 * Allwinner T113-S3 DRAM controller (MCTL COM, CTL and PHY registers).
 *
 * The DRAM itself is plain RAM and always works. This block gives the
 * training code of boot0 the status it polls: initialization finishes at
 * once and without errors. boot0 computes the size, 128 MiB, from the
 * geometry it wrote to MCTL_COM_WORK_MODE0, which latches.
 *
 * Not modelled: the address aliasing that a wrong geometry causes on real
 * chips. boot0 needs it only to find the geometry by itself. The parameters
 * in the stock boot0 header (dram_tpr13 bits 0, 1 and 14) switch that off.
 *
 * Registers and bits: what the boot0 source of ad5m-decomp reads,
 * tools/build/patches/stock-boot0-reconstruction.patch: mctl_channel_init.S,
 * mctl_hal.c and init_DRAM.S.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/module.h"
#include "t113.h"

/* COM registers at +0x0000, controller and PHY at +0x1000. */
#define MCTL_PIR        0x1000
#define MCTL_PWRCTL     0x1004
#define MCTL_PGSR0      0x1010
#define MCTL_STATR      0x1018

#define PIR_INIT            (1u << 0)
#define PWRCTL_SELFREF_EN   (1u << 0)
#define PGSR0_INIT_DONE     (1u << 0)   /* bits 27:20 are training errors */
#define STATR_NORMAL        1
#define STATR_SELF_REFRESH  3

static const T113RegRule dramc_rules[] = {
    { .offset = MCTL_PIR, .clear = PIR_INIT },
    { .offset = MCTL_PGSR0, .ro = ~0u },
    { .offset = MCTL_STATR, .ro = ~0u },
};

static void dramc_pre_read(T113RegsState *s, hwaddr offset)
{
    if (offset == MCTL_STATR && (T113_REG(s, MCTL_PGSR0) & PGSR0_INIT_DONE)) {
        T113_REG(s, MCTL_STATR) =
            (T113_REG(s, MCTL_PWRCTL) & PWRCTL_SELFREF_EN) ?
            STATR_SELF_REFRESH : STATR_NORMAL;
    }
}

static void dramc_post_write(T113RegsState *s, hwaddr offset, uint32_t old,
                             uint32_t written)
{
    if (offset == MCTL_PIR && (written & PIR_INIT)) {
        T113_REG(s, MCTL_PGSR0) = PGSR0_INIT_DONE;
    }
}

static void dramc_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    c->size = 0x2000;
    c->rules = dramc_rules;
    c->num_rules = ARRAY_SIZE(dramc_rules);
    c->pre_read = dramc_pre_read;
    c->post_write = dramc_post_write;
}

static const TypeInfo t113_dram_types[] = {
    {
        .name = TYPE_T113_DRAMC,
        .parent = TYPE_T113_REGS,
        .class_init = dramc_class_init,
    },
};

DEFINE_TYPES(t113_dram_types)
