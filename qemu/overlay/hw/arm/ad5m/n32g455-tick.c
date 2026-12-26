/*
 * The 100 kHz tick of TIM4 in both stock images, ff_tim4_init() in
 * ff_loadcell_tvoc.c. With burst-us its interrupts come one after the other,
 * and the handler does the same each time: it takes the update flag and adds 1
 * to two or three counters. At the first one of a burst this charges the insns
 * of all of them up to the last, bx lr, and writes what they would have left
 * behind. The handler uses no register that it did not set, but for r3, which it
 * puts on the stack.
 *
 * The result is the same to the bit, virtual time included. That holds because
 *  - the CPU executes the code below and nothing else: it is in the handler,
 *    no other exception could preempt it or come between two of them, no timer
 *    is due;
 *  - none of the counters gets to its limit, where the handler does more;
 *  - the timer has a burst to deliver and no new update event comes.
 * If that is not sure for all ticks of the burst, it is done for as many as it
 * is sure for, and the handler runs.
 *
 * The handler is looked for after a reset, a load and the end of a flash write.
 * That finds its place, no more: each time before anything is charged, the
 * vector of TIM4 has to point to it, and every byte of the four functions, with
 * their literals, has to be what was found. So it does not matter who changes
 * the code or when: the guest, the ROM loader or a debugger.
 *
 *  tick:  push {r3, lr}; ldr r0, =TIM4; movs r1, #1; bl status; cbnz r0, 1f
 *         pop {r3, pc}
 *  1:     movs r1, #1; ldr r0, =TIM4; bl clear
 *         if (++*count[0] > limit[0]) ... (r2, r1, r3)
 *         pop {r3, lr}; b.w count
 *  count: if (*flag && ++*count[1] > limit[1]) ...
 *         if (++*count[2] > limit[2]) *count[2] = 0; bx lr
 *
 * status and clear are the functions for interrupt flags of the SDK.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/bitops.h"
#include "qemu/bswap.h"
#include "qemu/main-loop.h"
#include "qemu/units.h"
#include "accel/tcg/cpu-mmu-index.h"
#include "accel/tcg/probe.h"
#include "exec/icount.h"
#include "target/arm/cpu.h"
#include "n32g455.h"
#include "twin-skip.h"

#define TICK_TIM 3                  /* TIM4 */
#define TICK_IRQ 30
#define TICK_BASE 0x40000800
#define TICK_INSNS 45
#define TICK_INSNS_FLAG 8           /* more with *flag set */
#define TICK_RETURN 42              /* bx lr in count */

/* A wide branch in the code, whose target is compared by itself. */
#define BRANCH 0xf000, 0xd000

static const uint16_t tick_code[] = {
    0xb508, 0x4812, 0x2101, BRANCH, 0xb900, 0xbd08, 0x2101, 0x480e, BRANCH,
    0x4a0e, 0x490e, 0x6813, 0x3301, 0x428b, 0xd804, 0x6013, 0xe8bd, 0x4008,
    BRANCH
};
static const uint16_t status_code[] = {
    0x6903, 0x8982, 0xea13, 0x0001, 0xb292, 0xd003, 0x420a, 0xbf14, 0x2001,
    0x2000, 0x4770
};
static const uint16_t clear_code[] = {
    0x6903, 0xea23, 0x0101, 0x6101, 0x4770
};
static const uint16_t count_code[] = {
    0x4b0a, 0x781b, 0xb13b, 0x4a0a, 0x490a, 0x6813, 0x3301, 0x428b, 0xbf88,
    0x4b09, 0x6013, 0x4b09, 0x4909, 0x681a, 0x3201, 0x601a, 0x681a, 0x428a,
    0xbf84, 0x2200, 0x601a, 0x4770
};

static uint32_t branch_target(const uint8_t *flash, uint32_t at)
{
    uint32_t a = lduw_le_p(flash + at), b = lduw_le_p(flash + at + 2);
    uint32_t s = extract32(a, 10, 1);
    uint32_t i1 = !(extract32(b, 13, 1) ^ s);
    uint32_t i2 = !(extract32(b, 11, 1) ^ s);

    return at + 4 + sextract32(s << 24 | i1 << 23 | i2 << 22 |
                               extract32(a, 0, 10) << 12 |
                               extract32(b, 0, 11) << 1, 0, 25);
}

static bool same_code(const uint8_t *flash, uint32_t at, const uint16_t *code,
                      int len)
{
    if (at > N32_FLASH_SIZE - 256) {
        return false;
    }
    for (int i = 0; i < len; i++) {
        uint32_t op = lduw_le_p(flash + at + i * 2);

        if (code[i] == 0xf000 && code[i + 1] == 0xd000) {
            /* bl has bit 14 set, b.w has not: the last one here. */
            uint32_t low = lduw_le_p(flash + at + ++i * 2);

            if ((op & 0xf800) != 0xf000 ||
                (low & 0xd000) != (i == len - 1 ? 0x9000 : 0xd000)) {
                return false;
            }
        } else if (op != code[i]) {
            return false;
        }
    }
    return true;
}

static bool in_sram(N32G455State *s, uint32_t addr, uint32_t size)
{
    return addr >= N32_SRAM_BASE && !(addr & (size - 1)) &&
           addr - N32_SRAM_BASE <= s->sram_size - size;
}

static void keep_code(N32TickSkip *t, const uint8_t *flash, int i, uint32_t at,
                      uint32_t len)
{
    assert(len <= sizeof(t->code[i].bytes));
    t->code[i].at = at;
    t->code[i].len = len;
    memcpy(t->code[i].bytes, flash + at, len);
}

/* The CPU is in the exception of the timer, at the hook. */
static bool code_is_kept(N32G455State *s, const uint8_t *flash)
{
    CPUARMState *env = &s->armv7m.cpu->env;
    uint32_t vector = env->v7m.vecbase[M_REG_NS] - N32_FLASH_BASE +
                      4 * (NVIC_INTERNAL_VECTORS + TICK_IRQ);

    if (vector > N32_FLASH_SIZE - 4 ||
        ldl_le_p(flash + vector) !=
        ((N32_FLASH_BASE + s->tick.code[0].at) | 1)) {
        return false;
    }
    for (int i = 0; i < ARRAY_SIZE(s->tick.code); i++) {
        if (memcmp(s->tick.code[i].bytes, flash + s->tick.code[i].at,
                   s->tick.code[i].len)) {
            return false;
        }
    }
    return true;
}

static bool find_tick_at(N32G455State *s, const uint8_t *flash, uint32_t at)
{
    N32TickSkip *t = &s->tick;
    uint32_t count, status, clear;

    if ((at & 3) || !same_code(flash, at, tick_code, ARRAY_SIZE(tick_code))) {
        return false;
    }
    status = branch_target(flash, at + 6);
    clear = branch_target(flash, at + 18);
    if (!same_code(flash, status, status_code, ARRAY_SIZE(status_code)) ||
        !same_code(flash, clear, clear_code, ARRAY_SIZE(clear_code))) {
        return false;
    }
    count = branch_target(flash, at + 40);
    if ((count & 3) ||
        !same_code(flash, count, count_code, ARRAY_SIZE(count_code)) ||
        ldl_le_p(flash + at + 76) != TICK_BASE) {
        return false;
    }
    t->count[0] = ldl_le_p(flash + at + 80);
    t->limit[0] = ldl_le_p(flash + at + 84);
    t->flag = ldl_le_p(flash + count + 44);
    t->count[1] = ldl_le_p(flash + count + 48);
    t->limit[1] = ldl_le_p(flash + count + 52);
    t->count[2] = ldl_le_p(flash + count + 60);
    t->limit[2] = ldl_le_p(flash + count + 64);
    /* Two of them with their literals. */
    keep_code(t, flash, 0, at, 88);
    keep_code(t, flash, 1, status, sizeof(status_code));
    keep_code(t, flash, 2, clear, sizeof(clear_code));
    keep_code(t, flash, 3, count, 68);
    return in_sram(s, t->flag, 1) && in_sram(s, t->count[0], 4) &&
           in_sram(s, t->count[1], 4) && in_sram(s, t->count[2], 4);
}

static uint32_t sram_l(N32G455State *s, uint32_t addr)
{
    uint8_t *sram = memory_region_get_ram_ptr(&s->sram);

    return ldl_le_p(sram + addr - N32_SRAM_BASE);
}

/*
 * As a store of the CPU: at once if its TLB says that the page is plain memory.
 * Else, with translated code in the page or after a save, the long way.
 */
static void set_sram_l(N32G455State *s, uint32_t addr, uint32_t val)
{
    CPUState *cs = CPU(s->armv7m.cpu);
    void *host = (addr & 3) ? NULL :
                 tlb_vaddr_to_host(&s->armv7m.cpu->env, addr, MMU_DATA_STORE,
                                   cpu_mmu_index(cs, false));

    if (host) {
        stl_le_p(host, val);
    } else {
        address_space_stl_le(&s->as, addr, val, MEMTXATTRS_UNSPECIFIED, NULL);
    }
}

/*
 * At the first insn of the handler, nothing of it executed yet. True: the CPU
 * goes on at the last one. The hook is not called under a debugger.
 */
static bool n32_tick_skip(void *opaque)
{
    N32G455State *s = opaque;
    N32TickSkip *t = &s->tick;
    N32TimState *tim = &s->tim[TICK_TIM];
    NVICState *nvic = &s->armv7m.nvic;
    CPUARMState *env = &s->armv7m.cpu->env;
    CPUState *cs = CPU(s->armv7m.cpu);
    const uint8_t *sram = memory_region_get_ram_ptr(&s->sram);
    const uint8_t *flash = memory_region_get_ram_ptr(&s->flash.array);
    uint32_t val[3], sp = env->regs[13], insns = TICK_INSNS, res;
    int64_t n, room = INT64_MAX;
    bool flag, all;

    if (!tim->owed || env->v7m.exception != NVIC_INTERNAL_VECTORS + TICK_IRQ) {
        return false;
    }
    BQL_LOCK_GUARD();

    if (env->regs[14] < 0xffffffe0 || env->v7m.mpu_ctrl[M_REG_NS] ||
        !in_sram(s, sp, 4) || !in_sram(s, sp - 8, 4)) {
        return false;
    }
    /*
     * With SEVONPEND each tick that becomes pending ends the slice of the CPU.
     * With the others the next tick may not come. The stock firmware gives TIM4
     * priority 0, so only a fault handler between the entry of this exception
     * and its first insn could set them. Not covered: a firmware with TIM4 at a
     * lower priority that changes this or PRIGROUP in a handler above it.
     */
    if ((env->v7m.scr[M_REG_NS] & R_V7M_SCR_SEVONPEND_MASK) ||
        env->v7m.primask[M_REG_NS] || env->v7m.faultmask[M_REG_NS] ||
        env->v7m.basepri[M_REG_NS] ||
        !nvic->vectors[NVIC_INTERNAL_VECTORS + TICK_IRQ].enabled) {
        return false;
    }
    /* What else is pending comes after the burst. */
    if (nvic->vectpending && nvic->vectpending_prio <=
        nvic->vectors[NVIC_INTERNAL_VECTORS + TICK_IRQ].prio) {
        return false;
    }
    val[0] = sram_l(s, t->count[0]);
    val[1] = sram_l(s, t->count[1]);
    val[2] = sram_l(s, t->count[2]);
    flag = sram[t->flag - N32_SRAM_BASE];
    if (flag) {
        insns += TICK_INSNS_FLAG;
    }
    for (int i = 0; i < 3; i++) {
        if (i == 1 && !flag) {
            continue;
        }
        if (val[i] >= t->limit[i]) {
            return false;
        }
        room = MIN(room, t->limit[i] - val[i]);
    }
    /* All that the timer owes and the one that it has flagged, or fewer. */
    n = icount_charge_limit(cs, n32_tim_burst_end(tim));
    all = tim->owed < room && n >= (tim->owed + 1LL) * insns - 1;
    n = all ? tim->owed + 1LL : MIN(MIN(n / insns, tim->owed), room);
    /* The handler reads STS, DINTEN and STS and writes STS. */
    if (n <= 0 || !code_is_kept(s, flash) ||
        !ad5m_twin_skip(&tim->iomem, 3 * n, n)) {
        return false;
    }

    if (all) {
        n32_tim_burst_done(tim);
    } else {
        tim->owed -= n;
    }
    set_sram_l(s, t->count[0], val[0] + n);
    if (flag) {
        set_sram_l(s, t->count[1], val[1] + n);
    }
    val[2] += n;
    set_sram_l(s, t->count[2], val[2]);
    /* What the tick before the last of them left in r3. */
    set_sram_l(s, sp - 8, n > 1 ? t->count[2] : env->regs[3]);
    set_sram_l(s, sp - 4, env->regs[14]);
    env->regs[0] = TICK_BASE;
    env->regs[1] = t->limit[2];
    env->regs[2] = val[2];
    env->regs[3] = t->count[2];

    /* cmp r2, r1 */
    res = val[2] - t->limit[2];
    env->NF = env->ZF = res;
    env->CF = val[2] >= t->limit[2];
    env->VF = (val[2] ^ t->limit[2]) & (val[2] ^ res);

    /* The last insn, bx lr, runs: it leaves the exception. */
    icount_charge(cs, n * insns - all);
    t->skipped += n;
    if (all) {
        env->regs[15] = N32_FLASH_BASE + t->code[3].at + TICK_RETURN;
    }
    return all;
}

/*
 * The code may have changed: look for the handler again. A translation made
 * before may lack the hook, and the handler runs, or still have it, and
 * code_is_kept() decides.
 */
void n32_tick_find(N32G455State *s)
{
    const uint8_t *flash = memory_region_get_ram_ptr(&s->flash.array);
    uint32_t pc = 0;

    for (uint32_t at = 0; s->tick_skip && at < N32_FLASH_SIZE - 256; at += 4) {
        if (lduw_le_p(flash + at) == tick_code[0] &&
            find_tick_at(s, flash, at)) {
            pc = N32_FLASH_BASE + at;
            break;
        }
    }
    arm_set_board_hook(s->armv7m.cpu, N32_HOOK_TICK, pc, n32_tick_skip, s);
}
