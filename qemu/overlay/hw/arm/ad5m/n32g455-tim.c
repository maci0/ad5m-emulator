/*
 * N32G455 TIM1..8: up-counting time base with update interrupt, and PWM
 * outputs reported to the plant as duty and frequency.
 *
 * Input capture, slave mode, break input, down and centre-aligned counting
 * only latch. Preloaded registers take effect at once.
 *
 * Users: ff_tim4_init() in ff_loadcell_tvoc.c (100 kHz tick on TIM4) and
 * gpio_pwm_setup() in ff_spi_i2c_pwm.c. Layout: TIM_Module in the SDK.
 *
 * burst-us=N (default 0, off) saves host time: a timer that only makes update
 * interrupts wakes the CPU once in N us and then delivers the interrupts of
 * that time one after the other. Cost: an interrupt comes up to N us late, and
 * the handler runs back to back, which holds up the main loop and handlers of
 * lower priority. The step timer of Klipper is one of them: the stock firmware
 * gives TIM4 priority 0 and SysTick 0x20. So the burst makes way for SysTick.
 * The counter register stays exact. With the stock
 * firmware the 100 kHz tick only drives ff_swtimer_check(): every 200 ms the
 * mainboard polls the air sensor and sends a pending load cell tare, every
 * 100 ms the eboard may turn its LED off. These come up to N us late.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/bitops.h"
#include "qemu/host-utils.h"
#include "qemu/module.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-clock.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"
#include "target/arm/cpu.h"
#include "n32g455.h"

REG32(CTRL1, 0x00)
    FIELD(CTRL1, CNTEN, 0, 1)
    FIELD(CTRL1, UPDIS, 1, 1)
    FIELD(CTRL1, UPRS, 2, 1)
    FIELD(CTRL1, ONEPM, 3, 1)
REG32(CTRL2, 0x04)
    FIELD(CTRL2, ETRSEL, 8, 1)
REG32(SMCTRL, 0x08)
REG32(DINTEN, 0x0c)
REG32(STS, 0x10)
    FIELD(STS, UDITF, 0, 1)
REG32(EVTGEN, 0x14)
    FIELD(EVTGEN, UDGN, 0, 1)
REG32(CCMOD1, 0x18)
REG32(CCMOD2, 0x1c)
REG32(CCEN, 0x20)
REG32(CNT, 0x24)
REG32(PSC, 0x28)
REG32(AR, 0x2c)
REG32(REPCNT, 0x30)
REG32(CCDAT1, 0x34)
REG32(BKDT, 0x44)
    FIELD(BKDT, MOEN, 15, 1)
REG32(LAST, 0x68)

static bool n32_tim_running(N32TimState *s)
{
    /* The counter is blocked while AR is zero. */
    return FIELD_EX32(s->regs[R_CTRL1], CTRL1, CNTEN) && s->regs[R_AR];
}

static bool n32_tim_is_advanced(N32TimState *s)
{
    return s->index == 1 || s->index == 8;
}

/* Bus clocks between update events. */
static uint64_t n32_tim_period(N32TimState *s)
{
    uint64_t period = (uint64_t)(s->regs[R_PSC] + 1) * (s->regs[R_AR] + 1);

    if (n32_tim_is_advanced(s)) {
        period *= (s->regs[R_REPCNT] & 0xff) + 1;
    }
    return period;
}

static uint64_t n32_tim_elapsed(N32TimState *s)
{
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);

    return muldiv64(now - s->start_ns, clock_get_hz(s->clk),
                    NANOSECONDS_PER_SECOND);
}

static void n32_tim_update_irq(N32TimState *s)
{
    qemu_set_irq(s->irq, (s->regs[R_STS] & s->regs[R_DINTEN] & 0x5f) != 0);
}

/*
 * Update events delivered together, 1 = each on its own. Only for a timer whose
 * update interrupt is its only effect: no compare channel, trigger output,
 * slave mode or DMA request, nor a one-shot. ETRSEL only names the source of
 * the external trigger, which SMCTRL has to enable. TIM_InitTimeBase() copies
 * it from a field that ff_tim4_init() leaves unset: 1 on the eboard.
 */
static uint64_t n32_tim_burst(N32TimState *s)
{
    if (!s->burst_us || s->regs[R_DINTEN] != R_STS_UDITF_MASK ||
        s->regs[R_CCEN] || s->regs[R_CCMOD1] || s->regs[R_CCMOD2] ||
        (s->regs[R_CTRL2] & ~R_CTRL2_ETRSEL_MASK) || s->regs[R_SMCTRL] ||
        FIELD_EX32(s->regs[R_CTRL1], CTRL1, ONEPM)) {
        return 1;
    }
    return MAX(muldiv64(s->burst_us, clock_get_hz(s->clk), 1000000) /
               n32_tim_period(s), 1);
}

static int64_t n32_tim_period_ns(N32TimState *s)
{
    return muldiv64_round_up(n32_tim_period(s), NANOSECONDS_PER_SECOND,
                             clock_get_hz(s->clk));
}

/* SysTick is due within a period, pending or active. */
static bool n32_tim_make_way(N32TimState *s)
{
    const VecInfo *v = &s->nvic->vectors[ARMV7M_EXCP_SYSTICK];

    return v->pending || v->active ||
           (s->core->counting && s->core->expire_ns -
            qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) < n32_tim_period_ns(s));
}

int64_t n32_tim_burst_end(N32TimState *s)
{
    const VecInfo *systick = &s->nvic->vectors[ARMV7M_EXCP_SYSTICK];
    int64_t end = s->next_ns;

    /* The caller may not read the clock: @end has the rest of make_way(). */
    if (!end || !s->owed || !(s->regs[R_STS] & R_STS_UDITF_MASK) ||
        s->regs[R_DINTEN] != R_STS_UDITF_MASK || systick->pending ||
        systick->active) {
        return INT64_MIN;
    }
    if (s->core->counting) {
        end = MIN(end, s->core->expire_ns - n32_tim_period_ns(s));
    }
    return end;
}

/* As the handler clears the flag of the last one that is owed. */
void n32_tim_burst_done(N32TimState *s)
{
    s->owed = 0;
    s->regs[R_STS] &= ~R_STS_UDITF_MASK;
    n32_tim_update_irq(s);
}

static void n32_tim_flag_owed(N32TimState *s)
{
    if (s->owed && !(s->regs[R_STS] & R_STS_UDITF_MASK)) {
        s->owed--;
        s->regs[R_STS] |= R_STS_UDITF_MASK;
    }
}

/*
 * Latch update events that have passed. Several missed ones raise the flag
 * once, as when a real handler is late. In a burst each one raises it, up to
 * two bursts: a handler blocked for longer loses events on the board, too.
 * Each register access comes here, so next_ns spares it the divisions. It holds
 * until start_ns, updates, the period or the clock change.
 */
static void n32_tim_sync(N32TimState *s)
{
    uint64_t n, burst;

    if (s->next_ns && qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) < s->next_ns) {
        return;
    }
    if (!n32_tim_running(s) || !clock_get_hz(s->clk)) {
        return;
    }
    n = n32_tim_elapsed(s) / n32_tim_period(s);
    s->next_ns = s->start_ns +
        muldiv64_round_up((MAX(n, s->updates) + 1) * n32_tim_period(s),
                          NANOSECONDS_PER_SECOND, clock_get_hz(s->clk));
    if (n <= s->updates) {
        return;
    }
    if (!FIELD_EX32(s->regs[R_CTRL1], CTRL1, UPDIS)) {
        burst = n32_tim_burst(s);
        if (burst > 1) {
            s->owed = MIN(s->owed + n - s->updates, 2 * burst);
        } else {
            s->regs[R_STS] |= R_STS_UDITF_MASK;
        }
    }
    s->updates = n;
    if (FIELD_EX32(s->regs[R_CTRL1], CTRL1, ONEPM)) {
        s->regs[R_CTRL1] &= ~R_CTRL1_CNTEN_MASK;
        s->stopped_cnt = 0;
        s->next_ns = 0;
    }
}

/* The host timer runs only when an update has to interrupt. */
static void n32_tim_rearm(N32TimState *s)
{
    uint32_t hz = clock_get_hz(s->clk);
    int64_t next;

    if (!n32_tim_running(s) || !hz ||
        !FIELD_EX32(s->regs[R_DINTEN], STS, UDITF)) {
        timer_del(s->timer);
        return;
    }
    next = s->start_ns + muldiv64_round_up((s->updates + n32_tim_burst(s)) *
                                           n32_tim_period(s),
                                           NANOSECONDS_PER_SECOND, hz);
    if (s->owed && n32_tim_make_way(s)) {
        /* Singly, with gaps as on the board, but twice as often. */
        next = MIN(next, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
                         n32_tim_period_ns(s) / 2);
    }
    timer_mod(s->timer, next);
}

static void n32_tim_expire(void *opaque)
{
    N32TimState *s = opaque;

    n32_tim_sync(s);
    n32_tim_flag_owed(s);
    n32_tim_rearm(s);
    n32_tim_update_irq(s);
}

static uint32_t n32_tim_count(N32TimState *s)
{
    if (!n32_tim_running(s)) {
        return s->stopped_cnt;
    }
    return n32_tim_elapsed(s) / (s->regs[R_PSC] + 1) % (s->regs[R_AR] + 1);
}

/* Continue from a counter value with the current prescaler and clock. */
static void n32_tim_set_count(N32TimState *s, uint32_t cnt)
{
    uint32_t hz = clock_get_hz(s->clk);

    s->stopped_cnt = cnt;
    s->updates = 0;
    s->next_ns = 0;
    s->start_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    if (hz) {
        /* Rounded up: the count that is read back is rounded down. */
        s->start_ns -= muldiv64_round_up((uint64_t)cnt *
                                         (s->regs[R_PSC] + 1),
                                         NANOSECONDS_PER_SECOND, hz);
    }
}

/*
 * Pin of a channel after remapping: pwm_regs[] in ff_spi_i2c_pwm.c, the
 * AFIO_RMP_CFG_TIMx_RMP fields in the SDK. TIM8 remapping (RMP_CFG4) is not
 * modelled. -1 = no output pin.
 */
static int n32_tim_pin(N32TimState *s, int ch)
{
#define A(n) N32_PIN(N32_PORT_A, n)
#define B(n) N32_PIN(N32_PORT_B, n)
#define C(n) N32_PIN(N32_PORT_C, n)
#define D(n) N32_PIN(N32_PORT_D, n)
#define E(n) N32_PIN(N32_PORT_E, n)
    static const int8_t tim1[4][4] = {
        { A(8), A(9), A(10), A(11) }, { A(8), A(9), A(10), A(11) },
        { -1, -1, -1, -1 }, { E(9), E(11), E(13), E(14) },
    };
    static const int8_t tim2[4][4] = {
        { A(0), A(1), A(2), A(3) }, { A(15), B(3), A(2), A(3) },
        { A(0), A(1), B(10), B(11) }, { A(15), B(3), B(10), B(11) },
    };
    static const int8_t tim3[4][4] = {
        { A(6), A(7), B(0), B(1) }, { A(6), A(7), B(0), B(1) },
        { B(4), B(5), B(0), B(1) }, { C(6), C(7), C(8), C(9) },
    };
    static const int8_t tim4[2][4] = {
        { B(6), B(7), B(8), B(9) }, { D(12), D(13), D(14), D(15) },
    };
#undef A
#undef B
#undef C
#undef D
#undef E
    uint32_t rmp = n32_gpio_remap(s->gpio);

    switch (s->index) {
    case 1:
        return tim1[extract32(rmp, 6, 2)][ch];
    case 2:
        return tim2[extract32(rmp, 8, 2)][ch];
    case 3:
        return tim3[extract32(rmp, 10, 2)][ch];
    case 4:
        return tim4[extract32(rmp, 12, 1)][ch];
    case 5:
        return N32_PIN(N32_PORT_A, ch);
    case 8:
        return N32_PIN(N32_PORT_C, 6 + ch);
    default:
        return -1;
    }
}

static void n32_tim_report(N32TimState *s, int ch, int pin, double duty,
                           double hz)
{
    int old = s->pwm_pin[ch];

    if (old == pin && s->pwm_duty[ch] == duty && s->pwm_hz[ch] == hz) {
        return;
    }
    s->pwm_pin[ch] = pin;
    s->pwm_duty[ch] = duty;
    s->pwm_hz[ch] = hz;
    if (!s->pwm->fn) {
        return;
    }
    if (old >= 0 && old != pin) {
        s->pwm->fn(s->pwm->opaque, old, 0.0, 0.0);
    }
    if (pin >= 0) {
        s->pwm->fn(s->pwm->opaque, pin, duty, hz);
    }
}

/* Pin that channel ch drives now with its duty and frequency, or -1. */
static int n32_tim_pwm(N32TimState *s, int ch, double *duty, double *hz)
{
    bool on = n32_tim_running(s) &&
              (!n32_tim_is_advanced(s) ||
               FIELD_EX32(s->regs[R_BKDT], BKDT, MOEN));
    double top = s->regs[R_AR] + 1.0;
    uint32_t mode = extract32(s->regs[R_CCMOD1 + ch / 2], (ch % 2) * 8, 8);
    uint32_t ccen = extract32(s->regs[R_CCEN], ch * 4, 2);
    int pin = n32_tim_pin(s, ch);

    *duty = *hz = 0;
    /* Output compare in PWM mode 1 or 2, pin handed to the timer. */
    if (!on || !(ccen & 1) || (mode & 3) || extract32(mode, 4, 3) < 6 ||
        pin < 0 || !n32_gpio_is_af_out(s->gpio, pin)) {
        return -1;
    }
    *duty = MIN(s->regs[R_CCDAT1 + ch] / top, 1.0);
    if (extract32(mode, 4, 1) ^ (ccen >> 1)) {
        *duty = 1.0 - *duty;
    }
    *hz = clock_get_hz(s->clk) / (s->regs[R_PSC] + 1.0) / top;
    return pin;
}

void n32_tim_refresh_pwm(N32TimState *s)
{
    double duty, hz;

    for (int ch = 0; ch < 4; ch++) {
        int pin = n32_tim_pwm(s, ch, &duty, &hz);

        n32_tim_report(s, ch, pin, duty, hz);
    }
}

void n32_tim_loaded(N32TimState *s)
{
    for (int ch = 0; ch < 4; ch++) {
        s->pwm_pin[ch] = n32_tim_pwm(s, ch, &s->pwm_duty[ch], &s->pwm_hz[ch]);
    }
}

static uint64_t n32_tim_read(void *opaque, hwaddr addr, unsigned size)
{
    N32TimState *s = opaque;

    if (addr > A_LAST) {
        return 0;
    }
    if (addr == A_CNT) {
        return n32_tim_count(s);
    }
    n32_tim_sync(s);
    return s->regs[addr / 4];
}

static void n32_tim_write(void *opaque, hwaddr addr, uint64_t val64,
                          unsigned size)
{
    N32TimState *s = opaque;
    uint32_t val = val64;
    uint32_t cnt;
    bool was_running;

    if (addr > A_LAST) {
        return;
    }
    n32_tim_sync(s);

    switch (addr) {
    case A_STS:
        s->regs[R_STS] &= val;
        if (s->owed) {
            if (n32_tim_make_way(s)) {
                n32_tim_rearm(s);
            } else {
                n32_tim_flag_owed(s);
            }
        }
        n32_tim_update_irq(s);
        return;
    case A_DINTEN:
        s->regs[R_DINTEN] = val;
        if (!FIELD_EX32(val, STS, UDITF)) {
            s->owed = 0;                /* the flag stands for all of them */
        }
        break;
    case A_EVTGEN:
        if (FIELD_EX32(val, EVTGEN, UDGN)) {
            n32_tim_set_count(s, 0);
            if (!(s->regs[R_CTRL1] &
                  (R_CTRL1_UPDIS_MASK | R_CTRL1_UPRS_MASK))) {
                s->regs[R_STS] |= R_STS_UDITF_MASK;
            }
        }
        break;
    case A_CNT:
        n32_tim_set_count(s, val & 0xffff);
        break;
    case A_CTRL1:
    case A_PSC:
    case A_AR:
    case A_REPCNT:
        if (s->regs[addr / 4] == val) {
            return;
        }
        cnt = n32_tim_count(s);
        was_running = n32_tim_running(s);
        s->regs[addr / 4] = addr == A_CTRL1 ? val : val & 0xffff;
        s->next_ns = 0;
        if (addr != A_CTRL1 || was_running != n32_tim_running(s)) {
            n32_tim_set_count(s, cnt);
        }
        n32_tim_refresh_pwm(s);
        break;
    default:
        s->regs[addr / 4] = val;
        n32_tim_refresh_pwm(s);
        if (!s->burst_us) {
            return;
        }
    }
    n32_tim_rearm(s);
    n32_tim_update_irq(s);
}

static const MemoryRegionOps n32_tim_ops = {
    .read = n32_tim_read,
    .write = n32_tim_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static void n32_tim_clk_update(void *opaque, ClockEvent event)
{
    N32TimState *s = opaque;

    if (event == ClockPreUpdate) {
        n32_tim_sync(s);
        s->stopped_cnt = n32_tim_count(s);
    } else {
        n32_tim_set_count(s, s->stopped_cnt);
        n32_tim_rearm(s);
        n32_tim_refresh_pwm(s);
    }
}

static void n32_tim_reset(DeviceState *dev)
{
    N32TimState *s = N32_TIM(dev);

    memset(s->regs, 0, sizeof(s->regs));
    s->regs[R_AR] = 0xffff;
    s->start_ns = 0;
    s->updates = 0;
    s->next_ns = 0;
    s->stopped_cnt = 0;
    s->owed = 0;
    timer_del(s->timer);
    n32_tim_update_irq(s);
    n32_tim_refresh_pwm(s);
}

static void n32_tim_init(Object *obj)
{
    N32TimState *s = N32_TIM(obj);
    int i;

    memory_region_init_io(&s->iomem, obj, &n32_tim_ops, s, TYPE_N32_TIM,
                          0x400);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq);
    s->clk = qdev_init_clock_in(DEVICE(obj), "clk", n32_tim_clk_update, s,
                                ClockPreUpdate | ClockUpdate);
    s->timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, n32_tim_expire, s);
    for (i = 0; i < 4; i++) {
        s->pwm_pin[i] = -1;
    }
}

static void n32_tim_finalize(Object *obj)
{
    timer_free(N32_TIM(obj)->timer);
}

static int n32_tim_post_load(void *opaque, int version_id)
{
    N32_TIM(opaque)->next_ns = 0;
    return 0;
}

static const VMStateDescription n32_tim_vmstate = {
    .name = TYPE_N32_TIM,
    .version_id = 2,
    .minimum_version_id = 2,
    .post_load = n32_tim_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_CLOCK(clk, N32TimState),
        VMSTATE_TIMER_PTR(timer, N32TimState),
        VMSTATE_UINT32_ARRAY(regs, N32TimState, 27),
        VMSTATE_INT64(start_ns, N32TimState),
        VMSTATE_UINT64(updates, N32TimState),
        VMSTATE_UINT32(stopped_cnt, N32TimState),
        VMSTATE_UINT32(owed, N32TimState),
        VMSTATE_END_OF_LIST()
    }
};

static const Property n32_tim_properties[] = {
    DEFINE_PROP_UINT32("burst-us", N32TimState, burst_us, 0),
};

static void n32_tim_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &n32_tim_vmstate;
    device_class_set_props(dc, n32_tim_properties);
    device_class_set_legacy_reset(dc, n32_tim_reset);
}

static const TypeInfo n32_tim_info = {
    .name = TYPE_N32_TIM,
    .parent = TYPE_SYS_BUS_DEVICE,
    .instance_size = sizeof(N32TimState),
    .instance_init = n32_tim_init,
    .instance_finalize = n32_tim_finalize,
    .class_init = n32_tim_class_init,
};

static void n32_tim_register(void)
{
    type_register_static(&n32_tim_info);
}

type_init(n32_tim_register)
