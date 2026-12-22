/*
 * Allwinner T113-S3 (sun8iw20) PWM controller.
 *
 * Register layout from the BSP driver, drivers/pwm/pwm-sunxi-group.{c,h},
 * sunxi_pwm_v200_data. Outputs are reported as duty and frequency, not as
 * edges. Capture, dead zone, pulse mode and channel groups only latch.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/module.h"
#include "hw/ad5m/t113_display.h"
#include "hw/core/irq.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"

#define PWM_CHANNELS 8
#define PWM_BACKLIGHT 7 /* lcd_pwm_ch in the stock DTS */

REG32(PIER, 0x00)
REG32(PISR, 0x04)
REG32(CIER, 0x10)
REG32(CISR, 0x14)
REG32(PCCR01, 0x20)
    FIELD(PCCR01, DIV_M, 0, 4)
    FIELD(PCCR01, CLK_SRC, 7, 2)
REG32(PCGR, 0x40)
REG32(PER, 0x80)
REG32(PCR0, 0x100)
    FIELD(PCR0, PRESCAL_K, 0, 8)
    FIELD(PCR0, ACT_STA, 8, 1)
REG32(PPR0, 0x104)
    FIELD(PPR0, ACTIVE, 0, 16)
    FIELD(PPR0, ENTIRE, 16, 16)
#define PWM_CH_STRIDE 0x20

OBJECT_DECLARE_SIMPLE_TYPE(T113PwmState, T113_PWM)

struct T113PwmState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    qemu_irq irq;
    uint32_t regs[0x400 / 4];
};

/*
 * Fraction of time the pin is high, 0 when the channel or its clock is off.
 * ACT_STA is the level during the active cycles.
 *
 * The backlight follows the high time. The stock DTS sets lcd_pwm_pol = 1
 * (active low) and firmwareExe always writes brightness 0 at startup
 * (LcdDisplay::setLcdDisplayLevel(0) in the MainWindow constructor), which
 * holds the pin high. That the panel is lit by a high pin is inferred from
 * this; the board wiring has not been checked.
 */
static double t113_pwm_output(T113PwmState *s, unsigned ch, double *hz)
{
    uint32_t pccr = s->regs[R_PCCR01 + ch / 2];
    uint32_t pcr = s->regs[R_PCR0 + ch * PWM_CH_STRIDE / 4];
    uint32_t ppr = s->regs[R_PPR0 + ch * PWM_CH_STRIDE / 4];
    uint32_t entire = FIELD_EX32(ppr, PPR0, ENTIRE) + 1;
    uint32_t active = FIELD_EX32(ppr, PPR0, ACTIVE);
    double clk = FIELD_EX32(pccr, PCCR01, CLK_SRC) ? 100e6 : 24e6;

    *hz = 0;
    if (!(s->regs[R_PER] & s->regs[R_PCGR] & (1u << ch))) {
        return 0;
    }
    clk /= 1u << MIN(FIELD_EX32(pccr, PCCR01, DIV_M), 8);
    clk /= FIELD_EX32(pcr, PCR0, PRESCAL_K) + 1;
    *hz = clk / entire;
    active = MIN(active, entire);
    if (!FIELD_EX32(pcr, PCR0, ACT_STA)) {
        active = entire - active;
    }
    return (double)active / entire;
}

static void t113_pwm_publish(T113PwmState *s)
{
    Ad5mTwinState *twin = ad5m_twin_state();
    double hz, duty, buzzer = 0;
    unsigned ch;

    if (!twin) {
        return;
    }
    twin->lcd_backlight = t113_pwm_output(s, PWM_BACKLIGHT, &hz);
    /* Which channel drives the buzzer is not known: report any that toggles. */
    for (ch = 0; ch < PWM_BACKLIGHT; ch++) {
        duty = t113_pwm_output(s, ch, &hz);
        if (duty > 0 && duty < 1) {
            buzzer = hz;
        }
    }
    twin->buzzer_hz = buzzer;
}

static uint64_t t113_pwm_read(void *opaque, hwaddr offset, unsigned size)
{
    T113PwmState *s = opaque;

    return s->regs[offset / 4];
}

static void t113_pwm_write(void *opaque, hwaddr offset, uint64_t value,
                           unsigned size)
{
    T113PwmState *s = opaque;

    switch (offset) {
    case A_PISR:
    case A_CISR:
        s->regs[offset / 4] &= ~value;
        return;
    default:
        s->regs[offset / 4] = value;
        break;
    }
    t113_pwm_publish(s);
}

static const MemoryRegionOps t113_pwm_ops = {
    .read = t113_pwm_read,
    .write = t113_pwm_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid.min_access_size = 4,
    .valid.max_access_size = 4,
};

static void t113_pwm_reset(DeviceState *dev)
{
    T113PwmState *s = T113_PWM(dev);

    memset(s->regs, 0, sizeof(s->regs));
    t113_pwm_publish(s);
}

static void t113_pwm_init(Object *obj)
{
    T113PwmState *s = T113_PWM(obj);

    memory_region_init_io(&s->iomem, obj, &t113_pwm_ops, s, TYPE_T113_PWM,
                          sizeof(s->regs));
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq);
}

static int t113_pwm_post_load(void *opaque, int version_id)
{
    t113_pwm_publish(opaque);
    return 0;
}

static const VMStateDescription vmstate_t113_pwm = {
    .name = TYPE_T113_PWM,
    .version_id = 1,
    .minimum_version_id = 1,
    .post_load = t113_pwm_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, T113PwmState, 0x400 / 4),
        VMSTATE_END_OF_LIST()
    },
};

static void t113_pwm_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &vmstate_t113_pwm;
    device_class_set_legacy_reset(dc, t113_pwm_reset);
}

static const TypeInfo t113_pwm_types[] = {
    {
        .name = TYPE_T113_PWM,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113PwmState),
        .instance_init = t113_pwm_init,
        .class_init = t113_pwm_class_init,
    },
};
DEFINE_TYPES(t113_pwm_types)
