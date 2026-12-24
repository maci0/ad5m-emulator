/*
 * AD5M plant: the printer attached to the pins of both N32G455 boards, and the
 * ad5m-boards machine, which has the boards and the plant but no T113.
 *
 * Pins: ad5m-decomp docs/reverse-engineering/
 * ad5m-pro-klipper-hardware-config.md, and printer.cfg / printer.base.cfg of
 * OTA 3.1.3. "!" in the config means the MCU drives or reads the pin inverted;
 * the table below has the level on the wire.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include <math.h>
#include "qemu/error-report.h"
#include "qemu/fifo8.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "qapi/error.h"
#include "qapi/qapi-builtin-types.h"
#include "qapi/visitor.h"
#include "chardev/char-fe.h"
#include "hw/core/boards.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-properties-system.h"
#include "hw/core/sysbus.h"
#include "migration/vmstate.h"
#include "system/runstate.h"
#include "system/system.h"
#include "hw/ad5m/n32_pins.h"
#include "hw/ad5m/plant.h"
#include "hw/ad5m/twin.h"
#include "n32g455.h"
#include "plant.h"

OBJECT_DECLARE_SIMPLE_TYPE(Ad5mPlant, AD5M_PLANT)

enum { MAIN, EBOARD, NUM_BOARDS };

/* In-process serial endpoint */

#define TYPE_CHARDEV_AD5M_PEER "chardev-ad5m-peer"
OBJECT_DECLARE_SIMPLE_TYPE(Ad5mPeer, CHARDEV_AD5M_PEER)

typedef void (*Ad5mPeerRx)(void *opaque, const uint8_t *buf, int len);

struct Ad5mPeer {
    Chardev parent_obj;

    Ad5mPeerRx rx;              /* the UART model sent bytes */
    void *opaque;
    Fifo8 fifo;                 /* bytes on their way to the UART model */
};

static void peer_flush(Chardev *chr)
{
    Ad5mPeer *p = CHARDEV_AD5M_PEER(chr);

    while (!fifo8_is_empty(&p->fifo)) {
        int room = qemu_chr_be_can_write(chr);
        uint8_t byte;

        if (room <= 0) {
            return;             /* resumes from chr_accept_input */
        }
        byte = fifo8_pop(&p->fifo);
        qemu_chr_be_write(chr, &byte, 1);
    }
}

static void peer_push(Ad5mPeer *p, const uint8_t *buf, int len)
{
    /* A real line would lose bytes that nobody reads, too. */
    len = MIN(len, fifo8_num_free(&p->fifo));
    if (len) {
        fifo8_push_all(&p->fifo, buf, len);
        peer_flush(CHARDEV(p));
    }
}

static int peer_write(Chardev *chr, const uint8_t *buf, int len)
{
    Ad5mPeer *p = CHARDEV_AD5M_PEER(chr);

    if (p->rx) {
        p->rx(p->opaque, buf, len);
    }
    return len;
}

static void peer_init(Object *obj)
{
    fifo8_create(&CHARDEV_AD5M_PEER(obj)->fifo, 4096);
}

static void peer_finalize(Object *obj)
{
    fifo8_destroy(&CHARDEV_AD5M_PEER(obj)->fifo);
}

static void peer_class_init(ObjectClass *oc, const void *data)
{
    ChardevClass *cc = CHARDEV_CLASS(oc);

    cc->internal = true;
    cc->chr_write = peer_write;
    cc->chr_accept_input = peer_flush;
}

static Ad5mPeer *peer_new(const char *name, Ad5mPeerRx rx, void *opaque)
{
    Chardev *chr = qemu_chardev_new(name, TYPE_CHARDEV_AD5M_PEER, NULL, NULL,
                                    &error_abort);
    Ad5mPeer *p = CHARDEV_AD5M_PEER(chr);

    p->rx = rx;
    p->opaque = opaque;
    return p;
}

/* Cable between a host UART and an MCU, seen by the twin */

typedef struct SerialCable {
    Ad5mPeer *host, *mcu;       /* host is NULL when fe is used */
    CharFrontend fe;
    int port;
} SerialCable;

static bool cable_carry(SerialCable *c, int dir, const uint8_t *buf, int len)
{
    if (c->port == 1 &&
        (ad5m_twin_state()->faults & AD5M_FAULT_EBOARD_UART_CUT)) {
        return false;
    }
    for (int i = 0; i < len; i++) {
        ad5m_twin_uart(c->port, dir, buf[i]);
    }
    return true;
}

static void cable_from_host(void *opaque, const uint8_t *buf, int len)
{
    SerialCable *c = opaque;

    if (cable_carry(c, 0, buf, len)) {
        peer_push(c->mcu, buf, len);
    }
}

static void cable_from_mcu(void *opaque, const uint8_t *buf, int len)
{
    SerialCable *c = opaque;

    if (!cable_carry(c, 1, buf, len)) {
        return;
    }
    if (c->host) {
        peer_push(c->host, buf, len);
    } else {
        qemu_chr_fe_write_all(&c->fe, buf, len);
    }
}

static int cable_can_receive(void *opaque)
{
    SerialCable *c = opaque;

    return fifo8_num_free(&c->mcu->fifo);
}

void ad5m_serial_cable(const char *name, int twin_port, Chardev **host,
                       Chardev **mcu)
{
    SerialCable *c = g_new0(SerialCable, 1); /* lives as long as the machine */
    g_autofree char *host_name = g_strdup_printf("%s-host", name);
    g_autofree char *mcu_name = g_strdup_printf("%s-mcu", name);

    c->port = twin_port;
    c->host = peer_new(host_name, cable_from_host, c);
    c->mcu = peer_new(mcu_name, cable_from_mcu, c);
    *host = CHARDEV(c->host);
    *mcu = CHARDEV(c->mcu);
}

/* The same cable, with a chardev from the command line at the host end. */
static Chardev *cable_to_backend(const char *name, int twin_port, Chardev *be)
{
    SerialCable *c = g_new0(SerialCable, 1);

    c->port = twin_port;
    c->mcu = peer_new(name, cable_from_mcu, c);
    qemu_chr_fe_init(&c->fe, be, &error_abort);
    qemu_chr_fe_set_handlers(&c->fe, cable_can_receive, cable_from_host, NULL,
                             NULL, c, NULL, true);
    return CHARDEV(c->mcu);
}

/* Pins */

typedef enum PinRole {
    PIN_NONE,
    PIN_STEP, PIN_DIR, PIN_ENABLE, PIN_TMC,     /* arg: motor */
    PIN_HOTEND, PIN_BED,
    PIN_LOAD,                                   /* arg: PlantSensors load */
    PIN_CHAMBER_FAN, PIN_CHAMBER_FAN_EN,
    PIN_SERVO, PIN_POWER,
    PIN_ADXL_CS, PIN_ADXL_SCLK, PIN_ADXL_MOSI,
} PinRole;

typedef struct PinDesc {
    uint8_t board, pin;
    uint8_t role, arg;
    bool idle;                  /* level while the MCU does not drive it */
} PinDesc;

#define P(b, port, n) b, N32_PIN(N32_PORT_##port, n)

static const PinDesc pin_table[] = {
    { P(MAIN, C, 1),    PIN_STEP, MOT_A },
    { P(MAIN, C, 0),    PIN_DIR, MOT_A },
    { P(MAIN, A, 1),    PIN_ENABLE, MOT_A, true },
    { P(MAIN, C, 2),    PIN_TMC, MOT_A, true },
    { P(MAIN, A, 3),    PIN_STEP, MOT_B },
    { P(MAIN, A, 2),    PIN_DIR, MOT_B },
    { P(MAIN, A, 6),    PIN_ENABLE, MOT_B, true },
    { P(MAIN, A, 4),    PIN_TMC, MOT_B, true },
    { P(MAIN, C, 4),    PIN_STEP, MOT_Z },
    { P(MAIN, A, 7),    PIN_DIR, MOT_Z },
    { P(MAIN, B, 1),    PIN_ENABLE, MOT_Z, true },
    { P(MAIN, C, 5),    PIN_TMC, MOT_Z, true },
    { P(EBOARD, B, 14), PIN_STEP, MOT_E },
    { P(EBOARD, B, 15), PIN_DIR, MOT_E },       /* "!": low pushes */
    { P(EBOARD, B, 12), PIN_ENABLE, MOT_E, true },
    { P(EBOARD, B, 10), PIN_TMC, MOT_E, true },
    { P(MAIN, B, 9),    PIN_BED },
    { P(EBOARD, A, 8),  PIN_HOTEND },
    { P(EBOARD, B, 5),  PIN_LOAD, FAN_PART },
    { P(EBOARD, B, 4),  PIN_LOAD, FAN_BREAK },
    { P(MAIN, B, 8),    PIN_LOAD, FAN_INTERNAL },
    { P(MAIN, B, 6),    PIN_LOAD, FAN_EXTERNAL },
    { P(MAIN, B, 7),    PIN_LOAD, FAN_PCB },
    { P(MAIN, A, 8),    PIN_LOAD, LED_CHAMBER },
    { P(MAIN, C, 6),    PIN_CHAMBER_FAN },
    { P(MAIN, C, 7),    PIN_CHAMBER_FAN_EN },
    { P(MAIN, C, 9),    PIN_SERVO },
    { P(MAIN, C, 14),   PIN_POWER, 0, true },
    { P(EBOARD, A, 4),  PIN_ADXL_CS, 0, true },
    { P(EBOARD, A, 5),  PIN_ADXL_SCLK, 0, true },
    { P(EBOARD, A, 7),  PIN_ADXL_MOSI },
};

/* What the plant drives. */
enum {
    IN_END_X, IN_END_Y, IN_END_Z, IN_PROBE, IN_FILAMENT, IN_BUTTON,
    IN_ADXL_MISO, IN_TMC, NUM_INPUTS = IN_TMC + NUM_MOTORS
};

static const struct {
    uint8_t board, pin;
} input_table[NUM_INPUTS] = {
    [IN_END_X]     = { P(EBOARD, A, 15) },      /* "!": low when closed */
    [IN_END_Y]     = { P(EBOARD, B, 11) },      /* "!" */
    [IN_END_Z]     = { P(MAIN, B, 15) },        /* high when closed */
    [IN_PROBE]     = { P(MAIN, B, 4) },         /* "!" */
    [IN_FILAMENT]  = { P(MAIN, B, 14) },        /* "!": low with filament */
    [IN_BUTTON]    = { P(MAIN, C, 15) },        /* "!" */
    [IN_ADXL_MISO] = { P(EBOARD, A, 6) },
    [IN_TMC + MOT_A] = { P(MAIN, C, 2) },
    [IN_TMC + MOT_B] = { P(MAIN, A, 4) },
    [IN_TMC + MOT_Z] = { P(MAIN, C, 5) },
    [IN_TMC + MOT_E] = { P(EBOARD, B, 10) },
};

#define PIN_THERM_BED       N32_PIN(N32_PORT_C, 3)      /* mainboard */
#define PIN_THERM_HOTEND    N32_PIN(N32_PORT_A, 0)      /* eboard */

#define STALL_SHOW_NS       200000000   /* keep a stall visible this long */
#define POWER_CUT_NS        100000000   /* PC14 low this long: off */

/* Plain data, saved as one block. */
typedef struct PlantCore {
    PlantMotion motion;
    PlantThermal thermal;
    PlantSensors sensors;
    Adxl345 adxl;
    Tmc2209 tmc[NUM_MOTORS];
    uint8_t out[NUM_BOARDS][N32_NUM_PINS];
    uint8_t oe[NUM_BOARDS][N32_NUM_PINS];
    int8_t in[NUM_INPUTS];
    int64_t stall_until[NUM_MOTORS];
    int64_t power_low_since;
    int64_t last_extrude;
    double last_filament;
    double chamber_hw;          /* timer duty of PC6, or -1 */
    double chamber_hz, servo_hz;
    bool chamber_en;
    bool crept;                 /* heat creep has jammed the heatbreak */
    bool ends[3];
    bool off;                   /* switched itself off through PC14 */
    uint32_t inputs;            /* switches set by commands */
    uint32_t faults;
} PlantCore;

typedef struct PlantBoard {
    Ad5mPlant *plant;
    int index;
} PlantBoard;

struct Ad5mPlant {
    SysBusDevice parent_obj;

    DeviceState *soc[NUM_BOARDS];
    PlantBoard board[NUM_BOARDS];
    PlantCore c;
    PinDesc role[NUM_BOARDS][N32_NUM_PINS];
    qemu_irq in[NUM_INPUTS];
    QEMUTimer tmc_timer[NUM_MOTORS];
    QEMUTimer air_timer;
    Ad5mPeer *loadcell, *air;
    PlantMotionOps ops;
    Notifier refresh, command;
    bool held;                  /* what the cores have been told of c.off */
    uint32_t parked;            /* cores that start powered off anyway */
};

static int64_t plant_now(void)
{
    return qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
}

static void plant_supply(Ad5mPlant *s, bool on);

static void plant_drive(Ad5mPlant *s, int input, bool level)
{
    if (s->c.in[input] != level) {
        s->c.in[input] = level;
        qemu_set_irq(s->in[input], level);
    }
}

/* Levels that follow from position, load and switches. */
static void plant_update_inputs(Ad5mPlant *s)
{
    PlantCore *c = &s->c;
    const PlantMotion *m = &c->motion;
    const double pos[3] = { m->x, m->y, m->z };
    const double trip[3] = { P_ENDSTOP_XY, P_ENDSTOP_XY, P_ENDSTOP_Z };
    uint32_t forced = c->sensors.forced;

    for (int i = 0; i < 3; i++) {
        /* Half a step of margin keeps the edge off the step grid. */
        c->ends[i] = pos[i] >= trip[i] - 1e-6 -
                     (c->ends[i] ? P_ENDSTOP_HYST : 0);
    }
    plant_drive(s, IN_END_X, !(c->ends[0] || (forced & AD5M_IN_ENDSTOP_X)));
    plant_drive(s, IN_END_Y, !(c->ends[1] || (forced & AD5M_IN_ENDSTOP_Y)));
    plant_drive(s, IN_END_Z, c->ends[2] || (forced & AD5M_IN_ENDSTOP_Z));
    plant_drive(s, IN_PROBE, !(plant_probe_update(&c->sensors, m->load_g) ||
                               (forced & AD5M_IN_PROBE)));
    plant_drive(s, IN_FILAMENT, !(c->inputs & AD5M_IN_FILAMENT));
    plant_drive(s, IN_BUTTON, !(c->inputs & AD5M_IN_POWER_BTN));
}

static void plant_deposit(void *opaque, const Ad5mDepRecord *rec)
{
    ad5m_twin_deposit(rec);
}

static void plant_motion_tick(void *opaque, const PlantMotion *m, int64_t t)
{
    Ad5mPlant *s = opaque;

    adxl345_tick(&s->c.adxl, m);
}

/* Hand values between the models. Runs once per heat step. */
static void plant_exchange(PlantCore *c, int64_t t)
{
    PlantMotion *m = &c->motion;
    PlantThermal *h = &c->thermal;
    PlantSensors *n = &c->sensors;
    double watts = 0;

    if (h->brk > P_CREEP_C) {
        c->crept = true;
    } else if (h->brk < P_CREEP_C - 15) {
        c->crept = false;
    }
    m->flow_ok = h->nozzle > P_MELT_C;
    m->clogged = (c->faults & AD5M_FAULT_NOZZLE_CLOG) || c->crept;
    m->detached = c->faults & AD5M_FAULT_BED_DETACH;
    m->have_filament = c->inputs & AD5M_IN_FILAMENT;
    m->nozzle_c = h->nozzle;
    m->fan = n->load[FAN_PART].duty;

    if (m->filament > c->last_filament) {
        c->last_extrude = t;
    }
    c->last_filament = m->filament;
    for (int i = 0; i < NUM_MOTORS; i++) {
        double a = m->m[i].current_a;

        watts += 2 * a * a * P_MOTOR_OHM;
        if (m->stall_latch & (1u << i)) {
            c->stall_until[i] = t + STALL_SHOW_NS;
        }
    }
    m->stall_latch = 0;

    n->hw_duty[FAN_CHAMBER] = c->chamber_hw < 0 ? -1 :
                              c->chamber_en ? c->chamber_hw : 0;
    h->fan_part = n->speed[FAN_PART];
    h->fan_break = n->speed[FAN_BREAK];
    h->fan_chamber = MAX(n->speed[FAN_CHAMBER], n->speed[FAN_EXTERNAL]);
    h->filament = m->filament;
    h->motor_w = watts;
    h->off = c->off;
    h->door_open = !(c->inputs & AD5M_IN_DOOR_CLOSED);
    h->lid_open = !(c->inputs & AD5M_IN_LID_CLOSED);
    h->faults = c->faults;
}

/* Bring every model to now. All of them move only on their own grids. */
static void plant_advance(Ad5mPlant *s, int64_t now)
{
    PlantCore *c = &s->c;

    while (unlikely(c->thermal.next_tick <= now)) {
        int64_t t = c->thermal.next_tick;

        plant_motion_advance(&c->motion, t, &s->ops);
        plant_exchange(c, t);
        plant_thermal_tick(&c->thermal);
        plant_sensors_tick(&c->sensors, t,
                           t - c->last_extrude < 5 * NANOSECONDS_PER_SECOND &&
                           c->last_extrude, c->faults);
        if (c->power_low_since && t - c->power_low_since > POWER_CUT_NS) {
            c->power_low_since = 0;
            plant_supply(s, false);
            qemu_system_reset_request(SHUTDOWN_CAUSE_GUEST_RESET);
        }
    }
    if (c->motion.next_tick <= now) {
        plant_motion_advance(&c->motion, now, &s->ops);
    }
}

static void plant_tmc_settings(Ad5mPlant *s, int i)
{
    PlantMotor *m = &s->c.motion.m[i];
    const Tmc2209 *t = &s->c.tmc[i];

    m->inc = tmc2209_microstep_units(t);
    m->dedge = t->reg[0x6c] & (1u << 29);
    m->current_run = tmc2209_current(t, false);
    m->current_hold = tmc2209_current(t, true);
    plant_motion_enable(&s->c.motion, i, m->pin_en, t->reg[0x6c] & 0xf);
}

/* After any call into the driver: timer, wire level and settings. */
static void plant_tmc_after(Ad5mPlant *s, int i, uint8_t ifcnt)
{
    Tmc2209 *t = &s->c.tmc[i];

    if (t->ifcnt != ifcnt) {
        plant_tmc_settings(s, i);
        plant_update_inputs(s);
    }
    if (t->deadline) {
        timer_mod(&s->tmc_timer[i], t->deadline);
    } else {
        timer_del(&s->tmc_timer[i]);
    }
    plant_drive(s, IN_TMC + i, t->drive);
}

static const double unit_mm[NUM_MOTORS] = {
    P_ROT_XY / UNITS_PER_TURN, P_ROT_XY / UNITS_PER_TURN,
    P_ROT_Z / UNITS_PER_TURN, P_ROT_E / UNITS_PER_TURN,
};

/*
 * The extruder is mounted the other way round: DIR low pushes filament.
 * Pin level to direction, or back.
 */
static bool plant_dir(int motor, bool level)
{
    return level != (motor == MOT_E);
}

static void plant_tmc_live(Ad5mPlant *s, int i)
{
    const PlantMotor *m = &s->c.motion.m[i];
    Tmc2209 *t = &s->c.tmc[i];

    /*
     * MSCNT counts down while DIR is high: Klipper mirrors it for a motor
     * whose direction is not inverted (tmc.py _handle_sync_mcu_pos). The chip
     * stands in the middle of a microstep: 8 after power on at 16 microsteps,
     * 4 at 32 and 2 at 64 (sources at microstep_current()).
     */
    t->mscnt = ((i == MOT_E ? m->elec : -m->elec) +
                tmc2209_microstep_units(t) / 2) & (ELEC_CYCLE - 1);
    tmc2209_live(t, m, plant_dir(i, m->dir), unit_mm[i], plant_now());
}

static void plant_tmc_timer(Ad5mPlant *s, int i)
{
    uint8_t ifcnt = s->c.tmc[i].ifcnt;
    int64_t now = plant_now();

    plant_advance(s, now);
    plant_tmc_live(s, i);
    tmc2209_timer(&s->c.tmc[i], now);
    plant_tmc_after(s, i, ifcnt);
}

static void plant_tmc_timer_a(void *opaque)
{
    plant_tmc_timer(opaque, MOT_A);
}

static void plant_tmc_timer_b(void *opaque)
{
    plant_tmc_timer(opaque, MOT_B);
}

static void plant_tmc_timer_z(void *opaque)
{
    plant_tmc_timer(opaque, MOT_Z);
}

static void plant_tmc_timer_e(void *opaque)
{
    plant_tmc_timer(opaque, MOT_E);
}

static void plant_pin(Ad5mPlant *s, int board, int n, bool level)
{
    const PinDesc *d = &s->role[board][n];
    PlantCore *c = &s->c;
    int64_t now = plant_now();
    int i = d->arg;

    plant_advance(s, now);
    switch (d->role) {
    case PIN_STEP:
        plant_motion_step(&c->motion, i, level, now);
        plant_update_inputs(s);
        break;
    case PIN_DIR:
        plant_motion_dir(&c->motion, i, plant_dir(i, level));
        break;
    case PIN_ENABLE:
        plant_motion_enable(&c->motion, i, !level, c->motion.m[i].drv_en);
        plant_update_inputs(s);
        break;
    case PIN_HOTEND:
        plant_switch_set(&c->thermal.hot, level, now);
        break;
    case PIN_BED:
        plant_switch_set(&c->thermal.bed, level, now);
        break;
    case PIN_LOAD:
        plant_switch_set(&c->sensors.load[i], level, now);
        break;
    case PIN_CHAMBER_FAN:
        c->chamber_hw = -1;
        plant_switch_set(&c->sensors.load[FAN_CHAMBER],
                         level && c->chamber_en, now);
        break;
    case PIN_CHAMBER_FAN_EN:
        c->chamber_en = level;
        break;
    case PIN_SERVO:
        plant_servo_pin(&c->sensors, level, now);
        break;
    case PIN_POWER:
        c->power_low_since = level || c->off ? 0 : MAX(now, 1);
        break;
    case PIN_ADXL_CS:
        adxl345_cs(&c->adxl, level);
        plant_drive(s, IN_ADXL_MISO, c->adxl.miso);
        break;
    case PIN_ADXL_SCLK:
        adxl345_sclk(&c->adxl, level);
        plant_drive(s, IN_ADXL_MISO, c->adxl.miso);
        c->motion.keep_ticking = adxl345_measuring(&c->adxl);
        break;
    case PIN_ADXL_MOSI:
        c->adxl.mosi = level;
        break;
    default:
        break;
    }
}

static void plant_pin_tmc(Ad5mPlant *s, int board, int n)
{
    int i = s->role[board][n].arg;
    uint8_t ifcnt = s->c.tmc[i].ifcnt;
    int64_t now = plant_now();

    plant_advance(s, now);
    plant_tmc_live(s, i);
    tmc2209_pin(&s->c.tmc[i], s->c.out[board][n], s->c.oe[board][n], now);
    plant_tmc_after(s, i, ifcnt);
}

static void plant_pin_out(void *opaque, int n, int level)
{
    PlantBoard *b = opaque;
    Ad5mPlant *s = b->plant;

    s->c.out[b->index][n] = !!level;
    if (s->role[b->index][n].role == PIN_TMC) {
        plant_pin_tmc(s, b->index, n);
    } else if (s->c.oe[b->index][n]) {
        plant_pin(s, b->index, n, level);
    }
}

static void plant_pin_oe(void *opaque, int n, int oe)
{
    PlantBoard *b = opaque;
    Ad5mPlant *s = b->plant;
    const PinDesc *d = &s->role[b->index][n];
    bool was = s->c.oe[b->index][n] ? s->c.out[b->index][n] : d->idle;
    bool is = oe ? s->c.out[b->index][n] : d->idle;

    s->c.oe[b->index][n] = !!oe;
    if (d->role == PIN_TMC) {
        plant_pin_tmc(s, b->index, n);
    } else if (was != is) {
        plant_pin(s, b->index, n, is);
    }
}

static void plant_pwm(void *opaque, int pin, double duty, double hz)
{
    PlantBoard *b = opaque;
    Ad5mPlant *s = b->plant;

    plant_advance(s, plant_now());
    switch (s->role[b->index][pin].role) {
    case PIN_CHAMBER_FAN:
        s->c.chamber_hw = hz > 0 ? duty : -1;
        break;
    case PIN_SERVO:
        if (hz > 0) {
            plant_servo_width(&s->c.sensors, duty / hz);
        }
        break;
    case PIN_LOAD:
        /* hz 0: the timer let go, the GPIO level counts again. */
        s->c.sensors.hw_duty[s->role[b->index][pin].arg] = hz > 0 ? duty : -1;
        break;
    default:
        break;
    }
}

static double plant_adc_hotend(void *opaque, int64_t vtime_ns)
{
    Ad5mPlant *s = opaque;

    plant_advance(s, plant_now());
    return plant_thermistor_ratio(s->c.thermal.hot_sensor,
        s->c.faults & AD5M_FAULT_THERM_HOTEND_OPEN,
        s->c.faults & AD5M_FAULT_THERM_HOTEND_SHORT);
}

static double plant_adc_bed(void *opaque, int64_t vtime_ns)
{
    Ad5mPlant *s = opaque;

    plant_advance(s, plant_now());
    return plant_thermistor_ratio(s->c.thermal.bed_sensor,
        s->c.faults & AD5M_FAULT_THERM_BED_OPEN, false);
}

/* Serial sensors */

static void plant_loadcell_request(void *opaque, const uint8_t *buf, int len)
{
    Ad5mPlant *s = opaque;
    PlantSensors *n = &s->c.sensors;

    plant_advance(s, plant_now());
    for (int i = 0; i < len; i++) {
        if (plant_loadcell_rx(n, buf[i], s->c.motion.load_g)) {
            peer_push(s->loadcell, (uint8_t *)n->cell_tx.buf, n->cell_tx.len);
            plant_update_inputs(s);     /* tare and trip weight move PB4 */
        }
    }
}

static void plant_air_tick(void *opaque)
{
    Ad5mPlant *s = opaque;
    int64_t now = plant_now();

    plant_advance(s, now);
    plant_air_frame(&s->c.sensors);
    peer_push(s->air, (uint8_t *)s->c.sensors.air_tx.buf,
              s->c.sensors.air_tx.len);
    timer_mod(&s->air_timer, now + NANOSECONDS_PER_SECOND);
}

/* Twin */

static void plant_refresh(Notifier *n, void *data)
{
    Ad5mPlant *s = container_of(n, Ad5mPlant, refresh);
    PlantCore *c = &s->c;
    const PlantMotion *m = &c->motion;
    const PlantThermal *h = &c->thermal;
    const PlantSensors *q = &c->sensors;
    Ad5mTwinState *t = data;
    int64_t now = plant_now();

    plant_advance(s, now);
    t->motor_enabled = t->motor_stalled = 0;
    for (int i = 0; i < NUM_MOTORS; i++) {
        t->motor_steps[i] = m->m[i].steps;
        t->motor_step_hz[i] = m->m[i].vel / (unit_mm[i] * m->m[i].inc);
        t->motor_current_a[i] = m->m[i].current_a;
        t->motor_enabled |= (uint32_t)m->m[i].enabled << i;
        t->motor_stalled |= (uint32_t)(c->stall_until[i] > now) << i;
    }
    t->pos_x = m->x;
    t->pos_y = m->y;
    t->pos_z = m->z;
    t->filament_mm = m->filament;

    t->temp_hotend = h->block;
    t->temp_bed = h->bed_plate;
    t->temp_chamber = h->chamber;
    t->temp_ambient = h->ambient;
    t->duty_hotend = h->hot.duty;
    t->duty_bed = h->bed.duty;
    t->power_w = h->power_w;

    t->fan_part = q->load[FAN_PART].duty;
    t->fan_heatbreak = q->load[FAN_BREAK].duty;
    t->fan_chamber = q->load[FAN_CHAMBER].duty;
    t->fan_internal = q->load[FAN_INTERNAL].duty;
    t->fan_external = q->load[FAN_EXTERNAL].duty;
    t->fan_pcb = q->load[FAN_PCB].duty;
    t->led_chamber = q->load[LED_CHAMBER].duty;
    for (int i = 0; i < NUM_LOADS; i++) {
        t->power_w += i == LED_CHAMBER ? 0 : q->load[i].duty * P_FAN_W;
    }

    t->servo_deg = q->servo_deg;
    t->weight_g = plant_weight(q, m->load_g);
    t->tvoc_ppm = q->tvoc_ppb / 1000;
    memcpy(t->accel_g, c->adxl.g, sizeof(t->accel_g));

    t->inputs = (t->inputs & AD5M_IN_USB_STICK) | c->inputs |
                (c->off ? AD5M_IN_SWITCHED_OFF : 0) |
                (c->in[IN_END_X] ? 0 : AD5M_IN_ENDSTOP_X) |
                (c->in[IN_END_Y] ? 0 : AD5M_IN_ENDSTOP_Y) |
                (c->in[IN_END_Z] ? AD5M_IN_ENDSTOP_Z : 0) |
                (c->in[IN_PROBE] ? 0 : AD5M_IN_PROBE);
    t->faults = c->faults;
}

static double clamp_arg(float v, double lo, double hi, double fallback)
{
    return isfinite(v) ? MIN(MAX(v, lo), hi) : fallback;
}

/*
 * What the mains switch adds to the reset of the machine: the motor drivers
 * and the accelerometer lose their registers, the load cell board a request
 * it has received in part.
 */
static void plant_power_cut(Ad5mPlant *s)
{
    PlantCore *c = &s->c;

    for (int i = 0; i < NUM_MOTORS; i++) {
        uint8_t ifcnt = c->tmc[i].ifcnt;

        tmc2209_init(&c->tmc[i], c->tmc[i].addr);
        plant_tmc_settings(s, i);
        plant_tmc_after(s, i, ifcnt);
    }
    adxl345_init(&c->adxl);
    c->sensors.cmd_len = 0;
    c->motion.keep_ticking = false;
    plant_drive(s, IN_ADXL_MISO, true);
}

/* The reset of a printer that is off leaves its cores halted. */
static void plant_hold_cores(Ad5mPlant *s)
{
    CPUState *cs;

    if (s->held == s->c.off) {
        return;
    }
    s->held = s->c.off;
    CPU_FOREACH(cs) {
        if (s->held) {
            s->parked = deposit32(s->parked, cs->cpu_index, 1,
                                  cs->start_powered_off);
            cs->start_powered_off = true;
        } else {
            cs->start_powered_off = extract32(s->parked, cs->cpu_index, 1);
        }
    }
}

/*
 * Supply of the electronics; the caller requests the reset that goes with it.
 * Time and the plant go on without it: the parts cool down.
 */
static void plant_supply(Ad5mPlant *s, bool on)
{
    uint32_t *inputs = &ad5m_twin_state()->inputs;

    s->c.off = !on;
    *inputs = on ? *inputs & ~AD5M_IN_SWITCHED_OFF
                 : *inputs | AD5M_IN_SWITCHED_OFF;
    plant_hold_cores(s);
    plant_power_cut(s);
}

static void plant_command(Notifier *n, void *data)
{
    const uint32_t switches = AD5M_IN_FILAMENT | AD5M_IN_DOOR_CLOSED |
                              AD5M_IN_LID_CLOSED | AD5M_IN_POWER_BTN;
    const uint32_t forcible = AD5M_IN_ENDSTOP_X | AD5M_IN_ENDSTOP_Y |
                              AD5M_IN_ENDSTOP_Z | AD5M_IN_PROBE;
    Ad5mPlant *s = container_of(n, Ad5mPlant, command);
    const Ad5mCmdRecord *cmd = data;
    PlantCore *c = &s->c;

    plant_advance(s, plant_now());
    switch (cmd->op) {
    case AD5M_CMD_FAULT:
        c->faults = cmd->arg1 ? c->faults | cmd->arg0 : c->faults & ~cmd->arg0;
        ad5m_twin_state()->faults = c->faults;
        plant_motion_block(&c->motion, c->faults & AD5M_FAULT_AXIS_BLOCKED);
        break;
    case AD5M_CMD_INPUT:
        if (c->off && cmd->arg1 &&
            (cmd->arg0 & ~c->inputs & AD5M_IN_POWER_BTN)) {
            plant_supply(s, true);
            qemu_system_reset_request(SHUTDOWN_CAUSE_HOST_UI);
        }
        /* Switches take the value; a sensor can only be held active. */
        if (cmd->arg1) {
            c->inputs |= cmd->arg0 & switches;
            c->sensors.forced |= cmd->arg0 & forcible;
        } else {
            c->inputs &= ~(cmd->arg0 & switches);
            c->sensors.forced &= ~(cmd->arg0 & forcible);
        }
        break;
    case AD5M_CMD_AMBIENT:
        c->thermal.ambient = clamp_arg(cmd->farg0, -20, 60,
                                       c->thermal.ambient);
        break;
    case AD5M_CMD_BED_TILT:
        c->motion.tilt_x = clamp_arg(cmd->farg0, -3, 3, c->motion.tilt_x);
        c->motion.tilt_y = clamp_arg(cmd->farg1, -3, 3, c->motion.tilt_y);
        plant_motion_update_load(&c->motion);
        break;
    case AD5M_CMD_RESET:
        plant_supply(s, true);
        break;
    default:
        break;
    }
    plant_update_inputs(s);
}

/* Device */

static void plant_realize(DeviceState *dev, Error **errp)
{
    Ad5mPlant *s = AD5M_PLANT(dev);
    static const char * const out_names[] = { "main-out", "eboard-out" };
    static const char * const oe_names[] = { "main-oe", "eboard-oe" };
    static QEMUTimerCB * const tmc_cb[NUM_MOTORS] = {
        plant_tmc_timer_a, plant_tmc_timer_b, plant_tmc_timer_z,
        plant_tmc_timer_e,
    };

    if (!s->soc[MAIN] || !s->soc[EBOARD]) {
        error_setg(errp, "ad5m-plant: links mainboard and eboard are not set");
        return;
    }
    for (int i = 0; i < ARRAY_SIZE(pin_table); i++) {
        const PinDesc *d = &pin_table[i];

        s->role[d->board][d->pin] = *d;
        if (d->role == PIN_DIR) {
            /* Only changes are reported, so start from the idle level. */
            plant_motion_dir(&s->c.motion, d->arg, plant_dir(d->arg, d->idle));
        }
    }
    for (int b = 0; b < NUM_BOARDS; b++) {
        s->board[b] = (PlantBoard) { .plant = s, .index = b };
        qdev_init_gpio_in_named_with_opaque(dev, plant_pin_out, &s->board[b],
                                            out_names[b], N32_NUM_PINS);
        qdev_init_gpio_in_named_with_opaque(dev, plant_pin_oe, &s->board[b],
                                            oe_names[b], N32_NUM_PINS);
        for (int n = 0; n < N32_NUM_PINS; n++) {
            if (s->role[b][n].role == PIN_NONE) {
                continue;
            }
            qdev_connect_gpio_out_named(s->soc[b], "pin-out", n,
                qdev_get_gpio_in_named(dev, out_names[b], n));
            qdev_connect_gpio_out_named(s->soc[b], "pin-oe", n,
                qdev_get_gpio_in_named(dev, oe_names[b], n));
        }
        n32g455_set_pwm_sink(s->soc[b], plant_pwm, &s->board[b]);
    }
    for (int i = 0; i < NUM_INPUTS; i++) {
        s->in[i] = qdev_get_gpio_in_named(s->soc[input_table[i].board],
                                          "pin-in", input_table[i].pin);
        s->c.in[i] = -1;
    }
    n32g455_set_analog_source(s->soc[MAIN], PIN_THERM_BED, plant_adc_bed, s);
    n32g455_set_analog_source(s->soc[EBOARD], PIN_THERM_HOTEND,
                              plant_adc_hotend, s);
    for (int i = 0; i < NUM_MOTORS; i++) {
        timer_init_ns(&s->tmc_timer[i], QEMU_CLOCK_VIRTUAL, tmc_cb[i], s);
        plant_tmc_settings(s, i);
        plant_drive(s, IN_TMC + i, true);
    }
    plant_drive(s, IN_ADXL_MISO, true);
    plant_update_inputs(s);
    timer_init_ns(&s->air_timer, QEMU_CLOCK_VIRTUAL, plant_air_tick, s);
    timer_mod(&s->air_timer, plant_now() + NANOSECONDS_PER_SECOND);

    s->refresh.notify = plant_refresh;
    ad5m_twin_add_refresh_notifier(&s->refresh);
    s->command.notify = plant_command;
    ad5m_twin_add_command_notifier(&s->command);
}

static void plant_instance_init(Object *obj)
{
    Ad5mPlant *s = AD5M_PLANT(obj);
    PlantCore *c = &s->c;
    int64_t now = plant_now();

    s->ops = (PlantMotionOps) {
        .deposit = plant_deposit, .tick = plant_motion_tick, .opaque = s,
    };
    plant_motion_init(&c->motion, now);
    plant_thermal_init(&c->thermal, now);
    plant_sensors_init(&c->sensors, now);
    adxl345_init(&c->adxl);
    for (int i = 0; i < NUM_MOTORS; i++) {
        tmc2209_init(&c->tmc[i], 0);
    }
    c->chamber_hw = -1;
    c->inputs = AD5M_IN_FILAMENT | AD5M_IN_DOOR_CLOSED | AD5M_IN_LID_CLOSED;
}

static int plant_post_load(void *opaque, int version_id)
{
    Ad5mPlant *s = opaque;

    ad5m_twin_state()->faults = s->c.faults;
    plant_hold_cores(s);
    return 0;
}

/*
 * There is no reset handler: a printer does not move or cool down because its
 * controllers restart. Pins fall back to their idle level through pin-oe.
 * AD5M_CMD_RESET cuts the power too, see plant_power_cut().
 */
static const VMStateDescription vmstate_plant = {
    .name = TYPE_AD5M_PLANT,
    .version_id = 2,
    .minimum_version_id = 2,
    .post_load = plant_post_load,
    .fields = (const VMStateField[]) {
        /* Host-endian block: loads only into the same build. */
        VMSTATE_BUFFER_UNSAFE(c, Ad5mPlant, 1, sizeof(PlantCore)),
        VMSTATE_TIMER_ARRAY(tmc_timer, Ad5mPlant, NUM_MOTORS),
        VMSTATE_TIMER(air_timer, Ad5mPlant),
        VMSTATE_END_OF_LIST()
    },
};

static const Property plant_properties[] = {
    DEFINE_PROP_LINK("mainboard", Ad5mPlant, soc[MAIN], TYPE_N32G455_SOC,
                     DeviceState *),
    DEFINE_PROP_LINK("eboard", Ad5mPlant, soc[EBOARD], TYPE_N32G455_SOC,
                     DeviceState *),
};

/*
 * Integers that can be set while running, with qom-set on /machine/plant:
 * hotend-sensor-loose, bed-sensor-loose: percent of the way from air to the
 *   part that a detached thermistor still sees, -1 when attached
 * hotend-power, hotend-mass, bed-power, bed-mass: heater power and heat
 *   capacity in percent of the constants in plant.h
 * room-temperature: degrees C; sets every part to it, as after a night
 */
typedef struct PlantTune {
    const char *name;
    size_t field;
    int32_t min, max;
    double scale;
} PlantTune;

#define TUNE(n, f, lo, hi, s) \
    { n, offsetof(PlantThermal, f), lo, hi, s }

static const PlantTune plant_tunes[] = {
    TUNE("hotend-sensor-loose", hot_loose, -1, 100, 100),
    TUNE("bed-sensor-loose", bed_loose, -1, 100, 100),
    TUNE("hotend-power", hot_power, 10, 1000, 100),
    TUNE("hotend-mass", hot_mass, 10, 1000, 100),
    TUNE("bed-power", bed_power, 10, 1000, 100),
    TUNE("bed-mass", bed_mass, 10, 1000, 100),
    TUNE("room-temperature", ambient, -20, 60, 1),
};

static double *plant_tuned(Object *obj, const PlantTune *tune)
{
    return (void *)((char *)&AD5M_PLANT(obj)->c.thermal + tune->field);
}

static void plant_tune_get(Object *obj, Visitor *v, const char *name,
                           void *opaque, Error **errp)
{
    const PlantTune *tune = opaque;
    double f = *plant_tuned(obj, tune);
    int32_t value = f < 0 && tune->min == -1 ? -1 : lrint(f * tune->scale);

    visit_type_int32(v, name, &value, errp);
}

static void plant_tune_set(Object *obj, Visitor *v, const char *name,
                           void *opaque, Error **errp)
{
    const PlantTune *tune = opaque;
    Ad5mPlant *s = AD5M_PLANT(obj);
    int32_t value;

    if (!visit_type_int32(v, name, &value, errp)) {
        return;
    }
    if (value < tune->min || value > tune->max) {
        error_setg(errp, "%s must be within %d and %d", name, tune->min,
                   tune->max);
        return;
    }
    plant_advance(s, plant_now());
    if (tune->field == offsetof(PlantThermal, ambient)) {
        plant_thermal_soak(&s->c.thermal, value);
    } else {
        *plant_tuned(obj, tune) = value < 0 ? -1 : value / tune->scale;
    }
}

static void plant_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);

    dc->desc = "Adventurer 5M Pro mechanics, heaters and sensors";
    dc->realize = plant_realize;
    dc->vmsd = &vmstate_plant;
    dc->user_creatable = false; /* ad5m_boards_create() wires it */
    device_class_set_props(dc, plant_properties);
    for (int i = 0; i < ARRAY_SIZE(plant_tunes); i++) {
        object_class_property_add(oc, plant_tunes[i].name, "int32",
                                  &int32_type_info, plant_tune_get,
                                  plant_tune_set, NULL,
                                  (void *)&plant_tunes[i]);
    }
}

/* Boards */

void ad5m_boards_create(Object *parent, const Ad5mBoardsConfig *cfg,
                        Error **errp)
{
    ERRP_GUARD();
    DeviceState *soc[NUM_BOARDS] = {
        qdev_new(TYPE_N32G455_SOC), qdev_new(TYPE_N32G455_SOC)
    };
    Ad5mPlant *s = AD5M_PLANT(qdev_new(TYPE_AD5M_PLANT));

    object_property_add_child(parent, "mainboard", OBJECT(soc[MAIN]));
    object_property_add_child(parent, "eboard", OBJECT(soc[EBOARD]));
    object_property_add_child(parent, "plant", OBJECT(s));

    s->loadcell = peer_new("ad5m-loadcell", plant_loadcell_request, s);
    s->air = peer_new("ad5m-air", NULL, NULL);

    qdev_prop_set_string(soc[MAIN], "app", cfg->main_app ?: "");
    qdev_prop_set_chr(soc[MAIN], "serial0", cfg->main_host);
    qdev_prop_set_chr(soc[MAIN], "serial3", CHARDEV(s->air));      /* UART4 */
    qdev_prop_set_chr(soc[MAIN], "serial4", CHARDEV(s->loadcell)); /* UART5 */
    qdev_prop_set_string(soc[EBOARD], "bootloader", cfg->eboard_boot ?: "");
    qdev_prop_set_string(soc[EBOARD], "app", cfg->eboard_app ?: "");
    qdev_prop_set_uint32(soc[EBOARD], "app-base", 0x08010000);
    qdev_prop_set_chr(soc[EBOARD], "serial0", cfg->eboard_host);

    for (int b = 0; b < NUM_BOARDS; b++) {
        if (!sysbus_realize_and_unref(SYS_BUS_DEVICE(soc[b]), errp)) {
            return;
        }
        ad5m_twin_watch_container(&N32G455_SOC(soc[b])->container,
                                  b == MAIN ? AD5M_CORE_MAIN
                                            : AD5M_CORE_EBOARD);
    }
    object_property_set_link(OBJECT(s), "mainboard", OBJECT(soc[MAIN]),
                             &error_abort);
    object_property_set_link(OBJECT(s), "eboard", OBJECT(soc[EBOARD]),
                             &error_abort);
    sysbus_realize_and_unref(SYS_BUS_DEVICE(s), errp);
}

/*
 * ad5m-boards: -serial for the mainboard host link, a second -serial for the
 * eboard. Images: -kernel (mainboard), eboard-app=, eboard-boot=.
 */
struct Ad5mBoards {
    MachineState parent_obj;

    char *twin;
    char *eboard;
    char *eboard_boot;
};

#define TYPE_AD5M_BOARDS MACHINE_TYPE_NAME("ad5m-boards")
OBJECT_DECLARE_SIMPLE_TYPE(Ad5mBoards, AD5M_BOARDS)

static void ad5m_boards_init(MachineState *machine)
{
    Ad5mBoards *b = AD5M_BOARDS(machine);
    Ad5mBoardsConfig cfg = {
        .main_app = machine->kernel_filename,
        .eboard_boot = b->eboard_boot,
        .eboard_app = b->eboard,
    };

    if (!machine->kernel_filename || !b->eboard) {
        error_report("ad5m-boards needs -kernel and eboard-app=");
        exit(1);
    }
    ad5m_twin_init(b->twin, &error_fatal);
    if (serial_hd(0)) {
        cfg.main_host = cable_to_backend("ad5m-main", 5, serial_hd(0));
    }
    if (serial_hd(1)) {
        cfg.eboard_host = cable_to_backend("ad5m-eboard", 1, serial_hd(1));
    }
    ad5m_boards_create(OBJECT(machine), &cfg, &error_fatal);
}

#define STRING_PROP(field) \
    static char *boards_get_##field(Object *obj, Error **errp) \
    { \
        return g_strdup(AD5M_BOARDS(obj)->field); \
    } \
    static void boards_set_##field(Object *obj, const char *v, Error **errp) \
    { \
        g_free(AD5M_BOARDS(obj)->field); \
        AD5M_BOARDS(obj)->field = g_strdup(v); \
    }

STRING_PROP(twin)
STRING_PROP(eboard)
STRING_PROP(eboard_boot)

static void ad5m_boards_class_init(ObjectClass *oc, const void *data)
{
    static const char * const cpu_types[] = {
        ARM_CPU_TYPE_NAME("cortex-m4"), NULL
    };
    MachineClass *mc = MACHINE_CLASS(oc);

    mc->desc = "Adventurer 5M Pro motion controllers and printer plant";
    mc->init = ad5m_boards_init;
    mc->valid_cpu_types = cpu_types;
    mc->min_cpus = mc->default_cpus = mc->max_cpus = 2;
    mc->no_parallel = 1;
    mc->no_floppy = 1;
    mc->no_cdrom = 1;
    object_class_property_add_str(oc, "twin", boards_get_twin,
                                  boards_set_twin);
    object_class_property_set_description(oc, "twin",
                                          "File backing the twin region");
    object_class_property_add_str(oc, "eboard-app", boards_get_eboard,
                                  boards_set_eboard);
    object_class_property_set_description(oc, "eboard-app",
                                          "Eboard application image");
    object_class_property_add_str(oc, "eboard-boot", boards_get_eboard_boot,
                                  boards_set_eboard_boot);
    object_class_property_set_description(oc, "eboard-boot",
                                          "Eboard bootloader image");
}

static const TypeInfo plant_types[] = {
    {
        .name = TYPE_CHARDEV_AD5M_PEER,
        .parent = TYPE_CHARDEV,
        .instance_size = sizeof(Ad5mPeer),
        .instance_init = peer_init,
        .instance_finalize = peer_finalize,
        .class_init = peer_class_init,
    }, {
        .name = TYPE_AD5M_PLANT,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(Ad5mPlant),
        .instance_init = plant_instance_init,
        .class_init = plant_class_init,
    }, {
        .name = TYPE_AD5M_BOARDS,
        .parent = TYPE_MACHINE,
        .instance_size = sizeof(Ad5mBoards),
        .class_init = ad5m_boards_class_init,
    },
};

DEFINE_TYPES(plant_types)
