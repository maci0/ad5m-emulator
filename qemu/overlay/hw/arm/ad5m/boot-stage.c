/*
 * Boot stages read from the application CPUs, for a console that prints
 * nothing (the stock command line has loglevel=4).
 *
 *   KERNEL      an A7 runs above PAGE_OFFSET with its MMU on. Only Linux maps
 *               code there (CONFIG_PAGE_OFFSET=0xC0000000 in the stock
 *               kernel configuration).
 *   USERSPACE   an A7 is in User mode below PAGE_OFFSET with its MMU on
 *
 * The state is sampled at each twin publication, so a stage can be late by a
 * few periods. t113-de.c sets the UI stage and twin.c the others.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "hw/ad5m/t113_display.h"
#include "hw/ad5m/twin.h"
#include "hw/core/cpu.h"
#include "target/arm/cpu.h"

#define PAGE_OFFSET 0xc0000000u

static void boot_stage_sample(Notifier *n, void *data)
{
    Ad5mBootStage stage = AD5M_STAGE_OFF;
    CPUState *cs;

    if (((Ad5mTwinState *)data)->boot_stage >= AD5M_STAGE_USERSPACE) {
        return;
    }
    CPU_FOREACH(cs) {
        CPUARMState *env = cpu_env(cs);

        if (arm_feature(env, ARM_FEATURE_M) ||
            !(env->cp15.sctlr_ns & SCTLR_M)) {
            continue;
        }
        if (env->regs[15] >= PAGE_OFFSET) {
            stage = MAX(stage, AD5M_STAGE_KERNEL);
        } else if ((env->uncached_cpsr & CPSR_M) == ARM_CPU_MODE_USR) {
            stage = AD5M_STAGE_USERSPACE;
        }
    }
    if (stage != AD5M_STAGE_OFF) {
        ad5m_twin_set_stage(stage);
    }
}

void ad5m_boot_stage_init(void)
{
    static Notifier sampler = { .notify = boot_stage_sample };

    if (!sampler.node.le_prev) {
        ad5m_twin_add_refresh_notifier(&sampler);
    }
}
