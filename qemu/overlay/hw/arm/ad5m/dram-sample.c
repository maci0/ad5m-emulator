/*
 * DRAM blocks in use by the Cortex-A7 cores, for the DRAM traffic of the twin.
 *
 * At each publication the program counter and the stack pointer of each core are
 * looked up in its page tables. That is a sample: a hook on every load and
 * store would slow the guest down. The controllers have memory of their own and
 * are left out.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "exec/icount.h"
#include "hw/ad5m/twin.h"
#include "hw/core/cpu.h"
#include "system/cpus.h"
#include "target/arm/cpu.h"

static void dram_sample(Notifier *n, void *data)
{
    static const int sampled[] = { 13, 15 };    /* SP, PC */
    CPUState *cs;

    /*
     * With icount the one vCPU thread runs the timers between blocks, so the
     * registers are complete and no core runs. Elsewhere either every core is
     * halted or its registers may change meanwhile.
     */
    if (!icount_enabled() || !qemu_in_vcpu_thread()) {
        return;
    }
    CPU_FOREACH(cs) {
        CPUARMState *env = cpu_env(cs);

        if (cs->halted || arm_feature(env, ARM_FEATURE_M)) {
            continue;
        }
        for (int i = 0; i < ARRAY_SIZE(sampled); i++) {
            TranslateForDebugResult r;

            if (cpu_translate_for_debug(cs, env->regs[sampled[i]], &r)) {
                ad5m_twin_dram_touch(r.physaddr, 1);
            }
        }
    }
}

void ad5m_dram_sample_init(void)
{
    static Notifier sampler = { .notify = dram_sample };

    if (!sampler.node.le_prev) {
        ad5m_twin_add_refresh_notifier(&sampler);
    }
}
