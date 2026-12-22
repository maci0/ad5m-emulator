/*
 * N32G455 ADC1..4: single software-triggered conversions of the first regular
 * channel, which is what gpio_adc_sample() in ff_gpio_adc.c uses. Scan mode,
 * injected channels, the analog watchdog, DMA and interrupts only latch.
 *
 * Ready and calibration bits: ADC_GetFlagStatusNew() and
 * ADC_GetCalibrationStatus() in n32g45x_adc.c. Channel to pin map: the
 * ADCn_Channel_* names in the SDK, which agree with adc_pins[].
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/bitops.h"
#include "qemu/host-utils.h"
#include "qemu/module.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"
#include "n32g455.h"

REG32(STS, 0x00)
    FIELD(STS, ENDC, 1, 1)
    FIELD(STS, STR, 4, 1)
    FIELD(STS, ENDCA, 5, 1)
REG32(CTRL2, 0x08)
    FIELD(CTRL2, ON, 0, 1)
    FIELD(CTRL2, ENCAL, 2, 1)
    FIELD(CTRL2, ALIG, 11, 1)
    FIELD(CTRL2, EXTRSEL, 17, 3)
    FIELD(CTRL2, EXTRTRIG, 20, 1)
    FIELD(CTRL2, SWSTRRCH, 22, 1)
REG32(SAMPT1, 0x0c)
REG32(SAMPT2, 0x10)
REG32(RSEQ3, 0x34)
REG32(DAT, 0x4c)
REG32(CTRL3, 0x58)
    FIELD(CTRL3, RDY, 5, 1)
    FIELD(CTRL3, PDRDY, 6, 1)
REG32(SAMPT3, 0x5c)

#define EXTRSEL_SOFTWARE 7
#define NOPIN 0xff
#define P(port, pin) N32_PIN(N32_PORT_##port, pin)

static const uint8_t adc_pin[N32_NUM_ADCS][16] = {
    { NOPIN, P(A, 0), P(A, 1), P(A, 6), P(A, 3), P(F, 4), P(C, 0), P(C, 1),
      P(C, 2), P(C, 3), P(F, 2), P(A, 2), NOPIN, NOPIN, NOPIN, NOPIN },
    { NOPIN, P(A, 4), P(A, 5), P(B, 1), P(A, 7), P(C, 4), P(C, 0), P(C, 1),
      P(C, 2), P(C, 3), P(F, 2), P(A, 2), P(C, 5), P(B, 2), NOPIN, NOPIN },
    { NOPIN, P(B, 11), P(E, 9), P(E, 13), P(E, 12), P(B, 13), P(E, 8),
      P(D, 10), P(D, 11), P(D, 12), P(D, 13), P(D, 14), P(B, 0), P(E, 7),
      P(E, 10), P(E, 11) },
    { NOPIN, P(E, 14), P(E, 15), P(B, 12), P(B, 14), P(B, 15), P(E, 8),
      P(D, 10), P(D, 11), P(D, 12), P(D, 13), P(D, 14), P(D, 8), P(D, 9),
      NOPIN, NOPIN },
};

static int64_t n32_adc_conversion_ns(N32AdcState *s)
{
    /* ADC_SAMP_TIME_* in half cycles, plus 12.5 cycles to convert. */
    static const uint16_t sample[8] = { 3, 15, 27, 57, 83, 111, 143, 479 };
    uint32_t sel;

    if (s->chan == 18) {
        sel = s->regs[R_SAMPT3] & 7;
    } else if (s->chan > 9) {
        sel = extract32(s->regs[R_SAMPT1], MIN(3 * (s->chan - 10), 27), 3);
    } else {
        sel = extract32(s->regs[R_SAMPT2], 3 * s->chan, 3);
    }
    return muldiv64(sample[sel] + 25, NANOSECONDS_PER_SECOND,
                    MAX(2 * n32_rcc_adc_hz(s->rcc), 1));
}

static void n32_adc_start(N32AdcState *s)
{
    uint32_t ctrl2 = s->regs[R_CTRL2];

    if (!FIELD_EX32(ctrl2, CTRL2, ON) || !FIELD_EX32(ctrl2, CTRL2, EXTRTRIG) ||
        FIELD_EX32(ctrl2, CTRL2, EXTRSEL) != EXTRSEL_SOFTWARE) {
        return;
    }
    /*
     * Guess: a trigger is ignored while a finished result waits with STR
     * still set. gpio_adc_sample() triggers again just before it collects a
     * result; restarting there would leave a stale ENDC behind, and the next
     * sample of another channel would return this channel's value.
     */
    if (FIELD_EX32(s->regs[R_STS], STS, STR) &&
        FIELD_EX32(s->regs[R_STS], STS, ENDC)) {
        return;
    }
    s->chan = s->regs[R_RSEQ3] & 0x1f;
    s->busy = true;
    s->regs[R_STS] |= R_STS_STR_MASK;
    timer_mod(s->timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
                        n32_adc_conversion_ns(s));
}

static void n32_adc_done(void *opaque)
{
    N32AdcState *s = opaque;
    uint8_t pin = s->chan < 16 ? adc_pin[s->index][s->chan] : NOPIN;
    double frac = 0.0;
    uint32_t val;

    if (pin != NOPIN && s->pins[pin].fn) {
        frac = s->pins[pin].fn(s->pins[pin].opaque,
                               qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL));
    }
    /* The first test also catches NaN. */
    if (!(frac > 0.0)) {
        val = 0;
    } else if (frac >= 1.0) {
        val = 0xfff;
    } else {
        val = frac * 4095.0 + 0.5;
    }
    if (FIELD_EX32(s->regs[R_CTRL2], CTRL2, ALIG)) {
        val <<= 4;
    }
    s->regs[R_DAT] = val;
    s->regs[R_STS] |= R_STS_ENDC_MASK | R_STS_ENDCA_MASK;
    s->busy = false;
}

static uint64_t n32_adc_read(void *opaque, hwaddr addr, unsigned size)
{
    N32AdcState *s = opaque;
    uint32_t val;

    if (addr > A_SAMPT3) {
        return 0;
    }
    val = s->regs[addr / 4];
    switch (addr) {
    case A_CTRL2:
        if (qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) < s->cal_end) {
            val |= R_CTRL2_ENCAL_MASK;
        }
        break;
    case A_CTRL3:
        if (FIELD_EX32(s->regs[R_CTRL2], CTRL2, ON)) {
            val |= R_CTRL3_RDY_MASK;
        } else {
            val |= R_CTRL3_PDRDY_MASK;
        }
        break;
    case A_DAT:
        s->regs[R_STS] &= ~R_STS_ENDC_MASK;
        break;
    }
    return val;
}

static void n32_adc_write(void *opaque, hwaddr addr, uint64_t val64,
                          unsigned size)
{
    N32AdcState *s = opaque;
    uint32_t val = val64;

    if (addr > A_SAMPT3) {
        return;
    }
    switch (addr) {
    case A_STS:
        s->regs[R_STS] &= val;
        break;
    case A_DAT:
        break;
    case A_CTRL2:
        /* Start and calibrate bits clear themselves. */
        s->regs[R_CTRL2] = val & ~(R_CTRL2_SWSTRRCH_MASK | R_CTRL2_ENCAL_MASK);
        if (!FIELD_EX32(val, CTRL2, ON)) {
            timer_del(s->timer);
            s->busy = false;
            break;
        }
        if (FIELD_EX32(val, CTRL2, ENCAL)) {
            /* Length is a guess; the firmware only waits for the bit. */
            s->cal_end = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + 10 * SCALE_US;
        }
        if (FIELD_EX32(val, CTRL2, SWSTRRCH)) {
            n32_adc_start(s);
        }
        break;
    case A_CTRL3:
        s->regs[R_CTRL3] = val & ~(R_CTRL3_RDY_MASK | R_CTRL3_PDRDY_MASK);
        break;
    default:
        s->regs[addr / 4] = val;
        break;
    }
}

static const MemoryRegionOps n32_adc_ops = {
    .read = n32_adc_read,
    .write = n32_adc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static void n32_adc_reset(DeviceState *dev)
{
    N32AdcState *s = N32_ADC(dev);

    memset(s->regs, 0, sizeof(s->regs));
    s->busy = false;
    s->chan = 0;
    s->cal_end = 0;
    timer_del(s->timer);
}

static void n32_adc_init(Object *obj)
{
    N32AdcState *s = N32_ADC(obj);

    memory_region_init_io(&s->iomem, obj, &n32_adc_ops, s, TYPE_N32_ADC,
                          0x400);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    s->timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, n32_adc_done, s);
}

static void n32_adc_finalize(Object *obj)
{
    timer_free(N32_ADC(obj)->timer);
}

static const VMStateDescription n32_adc_vmstate = {
    .name = TYPE_N32_ADC,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_TIMER_PTR(timer, N32AdcState),
        VMSTATE_UINT32_ARRAY(regs, N32AdcState, 24),
        VMSTATE_UINT32(chan, N32AdcState),
        VMSTATE_BOOL(busy, N32AdcState),
        VMSTATE_INT64(cal_end, N32AdcState),
        VMSTATE_END_OF_LIST()
    }
};

static void n32_adc_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &n32_adc_vmstate;
    device_class_set_legacy_reset(dc, n32_adc_reset);
}

static const TypeInfo n32_adc_info = {
    .name = TYPE_N32_ADC,
    .parent = TYPE_SYS_BUS_DEVICE,
    .instance_size = sizeof(N32AdcState),
    .instance_init = n32_adc_init,
    .instance_finalize = n32_adc_finalize,
    .class_init = n32_adc_class_init,
};

static void n32_adc_register(void)
{
    type_register_static(&n32_adc_info);
}

type_init(n32_adc_register)
