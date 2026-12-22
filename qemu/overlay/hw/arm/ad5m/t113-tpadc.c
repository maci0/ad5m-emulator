/*
 * Allwinner T113-S3 (sun8iw20) touch panel ADC with a resistive panel.
 *
 * This is the touch screen of the AD5M: the stock UI reads /dev/input/event0
 * through tslib (env.cfg), which is the driver of this block, and the stock
 * pointercal holds 12-bit ADC ranges. Registers and handshake from the BSP
 * driver, drivers/input/touchscreen/sun4i-ts.c.
 *
 * Contacts come from the QEMU input layer. The auxiliary ADC channels and the
 * temperature sensor are not modelled; their registers latch.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/fifo32.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "hw/ad5m/t113_display.h"
#include "hw/core/irq.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"
#include "ui/input.h"

REG32(TP_CTRL1, 0x04)
    FIELD(TP_CTRL1, MODE_EN, 5, 1)
REG32(TP_INT_FIFOC, 0x10)
    FIELD(TP_INT_FIFOC, FLUSH, 4, 1)
    FIELD(TP_INT_FIFOC, TRIG, 8, 5)
REG32(TP_INT_FIFOS, 0x14)
    FIELD(TP_INT_FIFOS, RX_COUNT, 8, 6)
REG32(TP_DATA, 0x24)

/* Enables and pending flags have the same positions in FIFOC and FIFOS. */
#define TP_DOWN     (1u << 0)
#define TP_UP       (1u << 1)
#define TP_IDLE     (1u << 2)
#define TP_DATA_RDY (1u << 16)
#define TP_OVERRUN  (1u << 17)
#define TP_PENDING  (TP_DOWN | TP_UP | TP_DATA_RDY | TP_OVERRUN)

#define TP_FIFO_LEN 32

/*
 * Time between coordinate pairs. The hardware derives it from TP_CTRL0 and
 * the filter; this value is a guess in the range tslib expects.
 */
#define TP_SAMPLE_NS (10 * SCALE_MS)

/*
 * A contact lasts at least this many samples: the driver drops the first one
 * after a release, and a shorter tap from the host would be lost.
 */
#define TP_MIN_SAMPLES 4

OBJECT_DECLARE_SIMPLE_TYPE(T113TpadcState, T113_TPADC)

struct T113TpadcState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    qemu_irq irq;
    QEMUTimer *timer;
    QemuInputHandlerState *input;

    uint32_t regs[0x400 / 4];
    Fifo32 fifo;

    /* Host pointer; x, y in panel pixels */
    uint32_t x, y;
    bool host_down;
    bool tap;           /* pressed since the last sample */

    bool contact;       /* as seen by the ADC */
    uint32_t samples;   /* in this contact */
};

static void tpadc_update(T113TpadcState *s)
{
    qemu_set_irq(s->irq, (s->regs[R_TP_INT_FIFOS] & s->regs[R_TP_INT_FIFOC] &
                          TP_PENDING) != 0);
}

/*
 * A nominal panel: ADC 270 (left) to 3690 (right) and 3410 (top) to 630
 * (bottom), without skew. Inverse of what tslib computes with
 * tools/rootfs/overlay/opt/tslib-1.12/etc/pointercal:
 *   x = (A * X + C) / S,  y = (E * Y + F) / S
 * with X, Y the ADC values. A disk image with the calibration of a real
 * printer reads touches some pixels off.
 */
static void tpadc_raw(uint32_t x, uint32_t y, uint32_t *raw_x,
                      uint32_t *raw_y)
{
    const double A = 15311, C = -4133942;
    const double E = -11292, F = 38505700, S = 65536;

    *raw_x = MIN(MAX((S * x - C) / A + 0.5, 0), 4095);
    *raw_y = MIN(MAX((S * y - F) / E + 0.5, 0), 4095);
}

static void tpadc_sample(void *opaque)
{
    T113TpadcState *s = opaque;
    uint32_t *fifos = &s->regs[R_TP_INT_FIFOS];
    uint32_t raw_x, raw_y;

    if (!(s->regs[R_TP_CTRL1] & R_TP_CTRL1_MODE_EN_MASK)) {
        s->contact = false;
        return;
    }
    if (!s->contact) {
        if (!s->host_down && !s->tap) {
            return;
        }
        s->contact = true;
        s->samples = 0;
        *fifos |= TP_DOWN;
    } else if (!s->host_down && s->samples >= TP_MIN_SAMPLES) {
        s->contact = false;
        *fifos |= TP_UP;
        tpadc_update(s);
        if (s->tap) {
            timer_mod(s->timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
                      TP_SAMPLE_NS);
        }
        return;
    }
    s->tap = false;

    if (fifo32_num_free(&s->fifo) >= 2) {
        tpadc_raw(s->x, s->y, &raw_x, &raw_y);
        fifo32_push(&s->fifo, raw_x);
        fifo32_push(&s->fifo, raw_y);
        s->samples++;
    } else {
        *fifos |= TP_OVERRUN;
    }
    if (fifo32_num_used(&s->fifo) >
        FIELD_EX32(s->regs[R_TP_INT_FIFOC], TP_INT_FIFOC, TRIG)) {
        *fifos |= TP_DATA_RDY;
    }
    tpadc_update(s);
    timer_mod(s->timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + TP_SAMPLE_NS);
}

/* ---- Host input ---- */

static void tpadc_input_event(DeviceState *dev, QemuConsole *src,
                              QemuInputEvent *evt)
{
    T113TpadcState *s = T113_TPADC(dev);

    if (evt->type == INPUT_EVENT_KIND_ABS) {
        bool is_x = evt->abs.axis == INPUT_AXIS_X;
        int max = is_x ? AD5M_FB_WIDTH : AD5M_FB_HEIGHT;
        int v = qemu_input_scale_axis(evt->abs.value, INPUT_EVENT_ABS_MIN,
                                      INPUT_EVENT_ABS_MAX, 0, max);

        *(is_x ? &s->x : &s->y) = MIN(MAX(v, 0), max - 1);
    } else if (evt->type == INPUT_EVENT_KIND_BTN &&
               (evt->btn.button == INPUT_BUTTON_LEFT ||
                evt->btn.button == INPUT_BUTTON_TOUCH)) {
        s->tap |= evt->btn.down && !s->host_down;
        s->host_down = evt->btn.down;
    }
}

static void tpadc_input_sync(DeviceState *dev)
{
    T113TpadcState *s = T113_TPADC(dev);

    if ((s->host_down || s->tap) && !timer_pending(s->timer)) {
        timer_mod(s->timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
                  TP_SAMPLE_NS);
    }
}

static const QemuInputHandler tpadc_input_handler = {
    .name = "AD5M resistive touch panel",
    .mask = INPUT_EVENT_MASK_BTN | INPUT_EVENT_MASK_ABS,
    .event = tpadc_input_event,
    .sync = tpadc_input_sync,
};

/* ---- Registers ---- */

static uint64_t tpadc_read(void *opaque, hwaddr offset, unsigned size)
{
    T113TpadcState *s = opaque;

    switch (offset) {
    case A_TP_INT_FIFOS:
        return FIELD_DP32(s->regs[R_TP_INT_FIFOS] |
                          (s->contact ? 0 : TP_IDLE), TP_INT_FIFOS, RX_COUNT,
                          fifo32_num_used(&s->fifo));
    case A_TP_DATA:
        return fifo32_is_empty(&s->fifo) ? 0 : fifo32_pop(&s->fifo);
    default:
        return s->regs[offset / 4];
    }
}

static void tpadc_write(void *opaque, hwaddr offset, uint64_t value,
                        unsigned size)
{
    T113TpadcState *s = opaque;

    switch (offset) {
    case A_TP_INT_FIFOS:
        s->regs[R_TP_INT_FIFOS] &= ~(value & TP_PENDING);
        break;
    case A_TP_INT_FIFOC:
        if (value & R_TP_INT_FIFOC_FLUSH_MASK) {
            fifo32_reset(&s->fifo);
        }
        s->regs[R_TP_INT_FIFOC] = value & ~R_TP_INT_FIFOC_FLUSH_MASK;
        break;
    case A_TP_DATA:
        return;
    default:
        s->regs[offset / 4] = value;
        break;
    }
    tpadc_update(s);
}

static const MemoryRegionOps tpadc_ops = {
    .read = tpadc_read,
    .write = tpadc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid.min_access_size = 4,
    .valid.max_access_size = 4,
};

static void tpadc_reset(DeviceState *dev)
{
    T113TpadcState *s = T113_TPADC(dev);

    timer_del(s->timer);
    memset(s->regs, 0, sizeof(s->regs));
    fifo32_reset(&s->fifo);
    s->host_down = false;
    s->tap = false;
    s->contact = false;
    s->samples = 0;
    tpadc_update(s);
}

static void tpadc_realize(DeviceState *dev, Error **errp)
{
    T113TpadcState *s = T113_TPADC(dev);

    s->input = qemu_input_handler_register(dev, &tpadc_input_handler);
    qemu_input_handler_activate(s->input);
}

static void tpadc_init(Object *obj)
{
    T113TpadcState *s = T113_TPADC(obj);

    memory_region_init_io(&s->iomem, obj, &tpadc_ops, s, TYPE_T113_TPADC,
                          sizeof(s->regs));
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq);
    s->timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, tpadc_sample, s);
    fifo32_create(&s->fifo, TP_FIFO_LEN);
}

static void tpadc_finalize(Object *obj)
{
    T113TpadcState *s = T113_TPADC(obj);

    timer_free(s->timer);
    fifo32_destroy(&s->fifo);
}

static const VMStateDescription vmstate_tpadc = {
    .name = TYPE_T113_TPADC,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, T113TpadcState, 0x400 / 4),
        VMSTATE_FIFO32(fifo, T113TpadcState),
        VMSTATE_TIMER_PTR(timer, T113TpadcState),
        VMSTATE_UINT32(x, T113TpadcState),
        VMSTATE_UINT32(y, T113TpadcState),
        VMSTATE_BOOL(host_down, T113TpadcState),
        VMSTATE_BOOL(tap, T113TpadcState),
        VMSTATE_BOOL(contact, T113TpadcState),
        VMSTATE_UINT32(samples, T113TpadcState),
        VMSTATE_END_OF_LIST()
    },
};

static void tpadc_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->realize = tpadc_realize;
    dc->vmsd = &vmstate_tpadc;
    device_class_set_legacy_reset(dc, tpadc_reset);
}

static const TypeInfo tpadc_types[] = {
    {
        .name = TYPE_T113_TPADC,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113TpadcState),
        .instance_init = tpadc_init,
        .instance_finalize = tpadc_finalize,
        .class_init = tpadc_class_init,
    },
};
DEFINE_TYPES(tpadc_types)
