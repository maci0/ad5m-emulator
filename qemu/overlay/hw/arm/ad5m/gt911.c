/*
 * Goodix GT911 capacitive touch controller.
 *
 * Models what drivers/input/touchscreen/gt9xxnew/gt9xx.c in the BSP kernel
 * uses: reset with address select on INT, product ID, configuration block,
 * coordinate registers with the ready/acknowledge handshake, sleep command.
 * One contact is reported, from the QEMU input layer.
 *
 * GPIO inputs: 0 = RESET, 1 = INT as driven by the host (optional; it reads
 * high when unconnected, which selects address 0x14). GPIO output 0 = INT.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "hw/ad5m/t113_display.h"
#include "hw/core/irq.h"
#include "hw/i2c/i2c.h"
#include "migration/vmstate.h"
#include "ui/input.h"

#define GT911_REG_BASE    0x8000
#define GT911_REG_LEN     0x200

#define GT911_COMMAND     0x8040
#define GT911_CONFIG      0x8047
#define GT911_X_MAX       0x8048
#define GT911_Y_MAX       0x804a
#define GT911_TOUCH_MAX   0x804c
#define GT911_SWITCH1     0x804d  /* bits 1:0 INT trigger, 1 = falling */
#define GT911_REFRESH     0x8056  /* bits 3:0, period = 5 + n ms */
#define GT911_CHECKSUM    0x80ff
#define GT911_FRESH       0x8100
#define GT911_PRODUCT_ID  0x8140
#define GT911_FW_VERSION  0x8144
#define GT911_X_RES       0x8146
#define GT911_Y_RES       0x8148
#define GT911_STATUS      0x814e
#define GT911_POINT0      0x814f

#define GT911_FW_FLAG     0x41e4  /* 0xbe when the firmware is intact */

#define GT911_CMD_SLEEP   5

#define GT911_INT_PULSE_NS 1000000

#define GT911_QUEUE_LEN   16

typedef struct Gt911Touch {
    uint16_t x;
    uint16_t y;
    bool down;
} Gt911Touch;

OBJECT_DECLARE_SIMPLE_TYPE(Gt911State, GT911)

struct Gt911State {
    I2CSlave parent_obj;

    qemu_irq irq;
    QEMUTimer *scan_timer;
    QEMUTimer *pulse_timer;
    QemuInputHandlerState *input;

    uint8_t regs[GT911_REG_LEN];
    uint16_t ptr;
    uint8_t ptr_bytes;
    bool reset_n;
    bool int_in;
    bool sleeping;

    /* Host pointer, updated between input syncs */
    uint16_t pend_x;
    uint16_t pend_y;
    bool pend_down;

    /* Changes not yet shown to the driver, oldest first */
    Gt911Touch queue[GT911_QUEUE_LEN];
    uint32_t queue_len;
    Gt911Touch now;
};

static uint8_t *gt911_reg(Gt911State *s, uint16_t addr)
{
    return &s->regs[addr - GT911_REG_BASE];
}

static unsigned gt911_trigger(Gt911State *s)
{
    return *gt911_reg(s, GT911_SWITCH1) & 3;
}

/* INT idles at the inactive level of the configured trigger. */
static void gt911_drive_int(Gt911State *s, bool active)
{
    bool active_low = gt911_trigger(s) == 1 || gt911_trigger(s) == 2;

    qemu_set_irq(s->irq, active != active_low);
}

static uint8_t gt911_config_checksum(Gt911State *s)
{
    uint8_t sum = 0;
    unsigned a;

    for (a = GT911_CONFIG; a < GT911_CHECKSUM; a++) {
        sum += *gt911_reg(s, a);
    }
    return -sum;
}

static void gt911_load_defaults(Gt911State *s)
{
    memset(s->regs, 0, sizeof(s->regs));
    memcpy(gt911_reg(s, GT911_PRODUCT_ID), "911", 4);
    stw_le_p(gt911_reg(s, GT911_FW_VERSION), 0x1060);
    stw_le_p(gt911_reg(s, GT911_X_RES), AD5M_FB_WIDTH);
    stw_le_p(gt911_reg(s, GT911_Y_RES), AD5M_FB_HEIGHT);

    /*
     * The panel's real configuration is not known. These are the fields the
     * driver reads: resolution from ctp_screen_max_x/y in the stock DTS and
     * the falling edge that CTP_IRQ_MODE asks for.
     */
    *gt911_reg(s, GT911_CONFIG) = 0x41;
    stw_le_p(gt911_reg(s, GT911_X_MAX), AD5M_FB_WIDTH);
    stw_le_p(gt911_reg(s, GT911_Y_MAX), AD5M_FB_HEIGHT);
    *gt911_reg(s, GT911_TOUCH_MAX) = 5;
    *gt911_reg(s, GT911_SWITCH1) = 1;
    *gt911_reg(s, GT911_REFRESH) = 5;
    *gt911_reg(s, GT911_CHECKSUM) = gt911_config_checksum(s);
}

/* ---- Scanning ---- */

static bool gt911_running(Gt911State *s)
{
    return s->reset_n && !s->sleeping;
}

static void gt911_schedule_scan(Gt911State *s)
{
    if (gt911_running(s) && !timer_pending(s->scan_timer)) {
        unsigned ms = 5 + (*gt911_reg(s, GT911_REFRESH) & 0xf);

        timer_mod(s->scan_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
                  ms * SCALE_MS);
    }
}

static void gt911_scan(void *opaque)
{
    Gt911State *s = opaque;
    uint8_t *status = gt911_reg(s, GT911_STATUS);

    if (!gt911_running(s)) {
        return;
    }
    /* The buffer is refilled only after the host wrote 0 to the status. */
    if (!*status) {
        if (!s->queue_len && !s->now.down) {
            return; /* nothing touches the panel: stop scanning */
        }
        if (s->queue_len) {
            s->now = s->queue[0];
            s->queue_len--;
            memmove(&s->queue[0], &s->queue[1],
                    s->queue_len * sizeof(s->queue[0]));
        }
        if (s->now.down) {
            uint8_t *p = gt911_reg(s, GT911_POINT0);

            p[0] = 0; /* track ID */
            stw_le_p(p + 1, s->now.x);
            stw_le_p(p + 3, s->now.y);
            stw_le_p(p + 5, 0x20); /* contact size */
            p[7] = 0;
        }
        *status = 0x80 | s->now.down;
    }
    gt911_drive_int(s, true);
    timer_mod(s->pulse_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
              GT911_INT_PULSE_NS);
    gt911_schedule_scan(s);
}

static void gt911_pulse_end(void *opaque)
{
    gt911_drive_int(opaque, false);
}

static void gt911_touch(Gt911State *s, uint16_t x, uint16_t y, bool down)
{
    Gt911Touch *tail = s->queue_len ? &s->queue[s->queue_len - 1] : &s->now;

    if (!gt911_running(s) || (!down && !tail->down) ||
        (down && tail->down && tail->x == x && tail->y == y)) {
        return;
    }
    /* Moves merge; a press or release is never lost while there is room. */
    if (s->queue_len && tail->down && down) {
        tail->x = x;
        tail->y = y;
    } else if (s->queue_len < GT911_QUEUE_LEN) {
        s->queue[s->queue_len++] = (Gt911Touch) { x, y, down };
    } else {
        *tail = (Gt911Touch) { x, y, down };
    }
    gt911_schedule_scan(s);
}

static void gt911_input_event(DeviceState *dev, QemuConsole *src,
                              QemuInputEvent *evt)
{
    Gt911State *s = GT911(dev);

    switch (evt->type) {
    case INPUT_EVENT_KIND_ABS:
        if (evt->abs.axis == INPUT_AXIS_X) {
            s->pend_x = qemu_input_scale_axis(evt->abs.value,
                                              INPUT_EVENT_ABS_MIN,
                                              INPUT_EVENT_ABS_MAX,
                                              0, AD5M_FB_WIDTH - 1);
        } else if (evt->abs.axis == INPUT_AXIS_Y) {
            s->pend_y = qemu_input_scale_axis(evt->abs.value,
                                              INPUT_EVENT_ABS_MIN,
                                              INPUT_EVENT_ABS_MAX,
                                              0, AD5M_FB_HEIGHT - 1);
        }
        break;
    case INPUT_EVENT_KIND_BTN:
        if (evt->btn.button == INPUT_BUTTON_LEFT ||
            evt->btn.button == INPUT_BUTTON_TOUCH) {
            s->pend_down = evt->btn.down;
        }
        break;
    default:
        break;
    }
}

static void gt911_input_sync(DeviceState *dev)
{
    Gt911State *s = GT911(dev);

    gt911_touch(s, s->pend_x, s->pend_y, s->pend_down);
}

static const QemuInputHandler gt911_input_handler = {
    .name = "GT911 touch panel",
    .mask = INPUT_EVENT_MASK_BTN | INPUT_EVENT_MASK_ABS,
    .event = gt911_input_event,
    .sync = gt911_input_sync,
};

/* ---- Pins ---- */

static void gt911_stop(Gt911State *s)
{
    timer_del(s->scan_timer);
    timer_del(s->pulse_timer);
    s->queue_len = 0;
    s->now.down = false;
}

static void gt911_set_reset_n(Gt911State *s, bool level)
{
    if (level && !s->reset_n) {
        /* INT at the rising edge selects the address: 0x14 high, 0x5d low. */
        i2c_slave_set_address(I2C_SLAVE(s), s->int_in ? 0x14 : 0x5d);
        gt911_load_defaults(s);
        s->sleeping = false;
        s->ptr_bytes = 0;
        gt911_drive_int(s, false);
    } else if (!level && s->reset_n) {
        gt911_stop(s);
    }
    s->reset_n = level;
}

static void gt911_set_int_in(Gt911State *s, bool level)
{
    /* A high level on INT leaves sleep mode. */
    if (level && !s->int_in) {
        s->sleeping = false;
    }
    s->int_in = level;
}

static void gt911_set_pin(void *opaque, int n, int level)
{
    if (n == 0) {
        gt911_set_reset_n(opaque, level);
    } else {
        gt911_set_int_in(opaque, level);
    }
}

/* ---- I2C ---- */

static int gt911_event(I2CSlave *i2c, enum i2c_event event)
{
    Gt911State *s = GT911(i2c);

    if (event == I2C_START_SEND) {
        s->ptr_bytes = 0;
    }
    /* Neither the held-in-reset nor the sleeping chip acknowledges. */
    return (event == I2C_START_SEND || event == I2C_START_RECV) &&
           !gt911_running(s);
}

static uint8_t gt911_recv(I2CSlave *i2c)
{
    Gt911State *s = GT911(i2c);
    uint16_t addr = s->ptr++;

    if (addr >= GT911_REG_BASE && addr < GT911_REG_BASE + GT911_REG_LEN) {
        return *gt911_reg(s, addr);
    }
    return addr == GT911_FW_FLAG ? 0xbe : 0;
}

static int gt911_send(I2CSlave *i2c, uint8_t data)
{
    Gt911State *s = GT911(i2c);
    uint16_t addr;

    if (s->ptr_bytes < 2) {
        s->ptr = (s->ptr << 8) | data;
        s->ptr_bytes++;
        return 0;
    }
    addr = s->ptr++;
    if (addr < GT911_REG_BASE || addr >= GT911_REG_BASE + GT911_REG_LEN ||
        (addr >= GT911_PRODUCT_ID && addr < GT911_STATUS - 3)) {
        qemu_log_mask(LOG_GUEST_ERROR, "gt911: write to 0x%04x\n", addr);
        return 0;
    }
    *gt911_reg(s, addr) = data;
    switch (addr) {
    case GT911_COMMAND:
        if (data == GT911_CMD_SLEEP) {
            s->sleeping = true;
            gt911_stop(s);
        }
        break;
    case GT911_FRESH:
        if (data == 1) {
            if (*gt911_reg(s, GT911_CHECKSUM) != gt911_config_checksum(s)) {
                qemu_log_mask(LOG_GUEST_ERROR, "gt911: config checksum\n");
            }
            *gt911_reg(s, GT911_FRESH) = 0;
            gt911_drive_int(s, false);
        }
        break;
    case GT911_STATUS:
        gt911_schedule_scan(s);
        break;
    default:
        break;
    }
    return 0;
}

static void gt911_reset(DeviceState *dev)
{
    Gt911State *s = GT911(dev);

    gt911_stop(s);
    gt911_load_defaults(s);
    i2c_slave_set_address(I2C_SLAVE(s), 0x14);
    /* RESET has a pull-up on the panel board; the driver pulses it. */
    s->reset_n = true;
    s->int_in = true;
    s->sleeping = false;
    s->ptr = 0;
    s->ptr_bytes = 0;
    s->pend_down = false;
    gt911_drive_int(s, false);
}

static void gt911_realize(DeviceState *dev, Error **errp)
{
    Gt911State *s = GT911(dev);

    s->input = qemu_input_handler_register(dev, &gt911_input_handler);
    qemu_input_handler_activate(s->input);
}

static void gt911_unrealize(DeviceState *dev)
{
    Gt911State *s = GT911(dev);

    qemu_input_handler_unregister(s->input);
}

static void gt911_init(Object *obj)
{
    Gt911State *s = GT911(obj);
    DeviceState *dev = DEVICE(obj);

    qdev_init_gpio_out(dev, &s->irq, 1);
    qdev_init_gpio_in(dev, gt911_set_pin, 2);
    s->scan_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, gt911_scan, s);
    s->pulse_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, gt911_pulse_end, s);
}

static void gt911_finalize(Object *obj)
{
    Gt911State *s = GT911(obj);

    timer_free(s->scan_timer);
    timer_free(s->pulse_timer);
}

static bool gt911_queue_len_valid(void *opaque, int version_id)
{
    Gt911State *s = opaque;

    return s->queue_len <= GT911_QUEUE_LEN;
}

static const VMStateDescription vmstate_gt911_touch = {
    .name = "gt911/touch",
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT16(x, Gt911Touch),
        VMSTATE_UINT16(y, Gt911Touch),
        VMSTATE_BOOL(down, Gt911Touch),
        VMSTATE_END_OF_LIST()
    },
};

static const VMStateDescription vmstate_gt911 = {
    .name = TYPE_GT911,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_I2C_SLAVE(parent_obj, Gt911State),
        VMSTATE_TIMER_PTR(scan_timer, Gt911State),
        VMSTATE_TIMER_PTR(pulse_timer, Gt911State),
        VMSTATE_UINT8_ARRAY(regs, Gt911State, GT911_REG_LEN),
        VMSTATE_UINT16(ptr, Gt911State),
        VMSTATE_UINT8(ptr_bytes, Gt911State),
        VMSTATE_BOOL(reset_n, Gt911State),
        VMSTATE_BOOL(int_in, Gt911State),
        VMSTATE_BOOL(sleeping, Gt911State),
        VMSTATE_UINT16(pend_x, Gt911State),
        VMSTATE_UINT16(pend_y, Gt911State),
        VMSTATE_BOOL(pend_down, Gt911State),
        VMSTATE_STRUCT_ARRAY(queue, Gt911State, GT911_QUEUE_LEN, 1,
                             vmstate_gt911_touch, Gt911Touch),
        VMSTATE_UINT32(queue_len, Gt911State),
        VMSTATE_VALIDATE("queue_len in range", gt911_queue_len_valid),
        VMSTATE_STRUCT(now, Gt911State, 1, vmstate_gt911_touch, Gt911Touch),
        VMSTATE_END_OF_LIST()
    },
};

static void gt911_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);
    I2CSlaveClass *k = I2C_SLAVE_CLASS(klass);

    dc->realize = gt911_realize;
    dc->unrealize = gt911_unrealize;
    dc->vmsd = &vmstate_gt911;
    device_class_set_legacy_reset(dc, gt911_reset);
    k->event = gt911_event;
    k->recv = gt911_recv;
    k->send = gt911_send;
}

static const TypeInfo gt911_types[] = {
    {
        .name = TYPE_GT911,
        .parent = TYPE_I2C_SLAVE,
        .instance_size = sizeof(Gt911State),
        .instance_init = gt911_init,
        .instance_finalize = gt911_finalize,
        .class_init = gt911_class_init,
    },
};
DEFINE_TYPES(gt911_types)
