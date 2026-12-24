/*
 * TMC2209 stepper driver: single-wire UART slave and register file.
 *
 * The master is Klipper's tmcuart.c: 40 kbaud, 8N1, bit-banged on one pin.
 * Register addresses and fields follow Klipper extras/tmc2208.py and
 * tmc2209.py; reset values follow the TMC2209 datasheet rev. 1.09.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include <math.h>
#include "plant.h"

enum {
    GCONF = 0x00, GSTAT = 0x01, IFCNT = 0x02, SLAVECONF = 0x03,
    OTP_READ = 0x05, IOIN = 0x06, FACTORY_CONF = 0x07, IHOLD_IRUN = 0x10,
    TPOWERDOWN = 0x11, TSTEP = 0x12, TPWMTHRS = 0x13, TCOOLTHRS = 0x14,
    VACTUAL = 0x22, SGTHRS = 0x40, SG_RESULT = 0x41, COOLCONF = 0x42,
    MSCNT = 0x6a, MSCURACT = 0x6b, CHOPCONF = 0x6c, DRV_STATUS = 0x6f,
    PWMCONF = 0x70, PWM_SCALE = 0x71, PWM_AUTO = 0x72,
};

#define NOMINAL_BIT_NS  25000   /* 40 kbaud, Klipper TMC_BAUD_RATE */
#define TX_IDLE         80
#define TMC_VERSION     0x21000000u

void tmc2209_init(Tmc2209 *t, uint8_t addr)
{
    memset(t, 0, sizeof(*t));
    t->addr = addr;
    t->reg[GCONF] = 0x00000101;
    t->reg[GSTAT] = 0x1;                /* reset since last cleared */
    t->reg[IHOLD_IRUN] = 0x00001f10;
    t->reg[TPOWERDOWN] = 20;
    t->reg[CHOPCONF] = 0x10000053;
    t->reg[PWMCONF] = 0xc10d0024;
    t->reg[SLAVECONF] = 0;
    t->reg[TSTEP] = 0xfffff;
    t->bit_ns = NOMINAL_BIT_NS;
    t->line = true;
    t->drive = true;
    t->tx_pos = TX_IDLE;
}

uint8_t tmc2209_crc(const uint8_t *data, unsigned len)
{
    uint8_t crc = 0;

    for (unsigned i = 0; i < len; i++) {
        uint8_t b = data[i];

        for (int bit = 0; bit < 8; bit++, b >>= 1) {
            crc = (crc << 1) ^ ((((crc >> 7) ^ b) & 1) ? 0x07 : 0);
        }
    }
    return crc;
}

int tmc2209_microstep_units(const Tmc2209 *t)
{
    unsigned mres;

    if (!(t->reg[GCONF] & (1u << 7))) {
        return USTEP / 8;       /* MS1 = MS2 = 0 selects 1/8; estimated */
    }
    mres = (t->reg[CHOPCONF] >> 24) & 0xf;
    return mres > 8 ? USTEP : 1 << mres;
}

double tmc2209_current(const Tmc2209 *t, bool standstill)
{
    double vfs = t->reg[CHOPCONF] & (1u << 17) ? 0.18 : 0.32;
    unsigned cs = (t->reg[IHOLD_IRUN] >> (standstill ? 0 : 8)) & 0x1f;

    if (!(t->reg[CHOPCONF] & 0xf)) {
        return 0;               /* TOFF = 0 turns the bridges off */
    }
    return (cs + 1) / 32.0 * vfs / (P_SENSE_OHM + P_SENSE_EXTRA_OHM) / M_SQRT2;
}

/*
 * The internal sine table, 248 * sin - 1. Real drivers read 3, 6 and 12 at
 * MSCNT 2, 4 and 8, with 247 in the other phase: DUMP_TMC in issue 1916 of
 * Klipper and in topic 15395 of its forum. The negative half is taken to
 * mirror the positive one.
 */
static int microstep_current(double wave)
{
    int v = lrint(248 * fabs(wave) - 1);

    return wave < 0 ? -v : v;
}

void tmc2209_live(Tmc2209 *t, const PlantMotor *m, bool dir_pin,
                  double unit_mm, int64_t now)
{
    bool still = now - m->last_step_ns > 90000000; /* 2^20 clocks, 12 MHz */
    unsigned cs = (t->reg[IHOLD_IRUN] >> (still ? 0 : 8)) & 0x1f;
    double units_s = fabs(m->vel) / unit_mm;    /* 1/256 steps per second */
    double phase = (t->mscnt + 0.5) * 2 * M_PI / ELEC_CYCLE;
    int cur_a = microstep_current(sin(phase));
    int cur_b = microstep_current(cos(phase));

    t->reg[IOIN] = TMC_VERSION | (m->pin_en ? 0 : 1) | (1u << 6) |
                   (m->step ? 1u << 7 : 0) | (dir_pin ? 1u << 9 : 0);
    t->reg[MSCNT] = t->mscnt;
    /* cur_a is the low field: Klipper, tmc2208.py. */
    t->reg[MSCURACT] = (cur_a & 0x1ff) | ((uint32_t)(cur_b & 0x1ff) << 16);
    /* TSTEP counts 12 MHz clocks per 1/256 step. */
    t->reg[TSTEP] = still ? 0xfffff :
                    (uint32_t)MIN(1048575.0, 12e6 / MAX(units_s, 1));
    t->reg[SG_RESULT] = still ? 0 : m->stalled ? 0 : 180; /* estimated */
    t->reg[DRV_STATUS] = (still ? 1u << 31 : 0) | (cs << 16) |
                         (t->reg[GCONF] & 4 ? 0 : 1u << 30);
    t->reg[PWM_SCALE] = 0x20;   /* estimated */
    t->reg[PWM_AUTO] = 0x000e0024;
}

static bool readable(uint8_t reg)
{
    switch (reg) {
    case GCONF: case GSTAT: case IFCNT: case OTP_READ: case IOIN:
    case FACTORY_CONF: case TSTEP: case SG_RESULT: case MSCNT: case MSCURACT:
    case CHOPCONF: case DRV_STATUS: case PWMCONF: case PWM_SCALE:
    case PWM_AUTO:
        return true;
    default:
        return false;
    }
}

static bool writable(uint8_t reg)
{
    switch (reg) {
    case GCONF: case SLAVECONF: case FACTORY_CONF: case IHOLD_IRUN:
    case TPOWERDOWN: case TPWMTHRS: case TCOOLTHRS: case VACTUAL:
    case SGTHRS: case COOLCONF: case CHOPCONF: case PWMCONF:
        return true;
    default:
        return false;
    }
}

static void frame_reset(Tmc2209 *t)
{
    t->receiving = false;
    t->rx_len = t->rx_bits = t->rx_edges = 0;
    t->rx_shift = 0;
    t->deadline = 0;
}

static void frame_done(Tmc2209 *t, int64_t now)
{
    bool write = t->rx[2] & 0x80;
    uint8_t reg = t->rx[2] & 0x7f;
    unsigned len = write ? 8 : 4;
    uint32_t val;

    frame_reset(t);
    if (tmc2209_crc(t->rx, len - 1) != t->rx[len - 1]) {
        t->crc_errors++;
        return;
    }
    if (t->rx[1] != t->addr) {
        return;
    }
    if (write) {
        val = ((uint32_t)t->rx[3] << 24) | (t->rx[4] << 16) |
              (t->rx[5] << 8) | t->rx[6];
        t->reg[IFCNT] = ++t->ifcnt;
        if (reg == GSTAT) {
            t->reg[GSTAT] &= ~val;
        } else if (writable(reg)) {
            t->reg[reg] = val;
        }
        return;
    }
    val = readable(reg) ? t->reg[reg] : 0;
    t->tx[0] = 0x05;
    t->tx[1] = 0xff;
    t->tx[2] = reg;
    t->tx[3] = val >> 24;
    t->tx[4] = val >> 16;
    t->tx[5] = val >> 8;
    t->tx[6] = val;
    t->tx[7] = tmc2209_crc(t->tx, 7);
    t->tx_pos = 0;
    /*
     * SLAVECONF.SENDDELAY counts pairs of byte times. tmcuart.c samples at
     * whole bit times after it releases the line, so half a bit more puts its
     * samples in the middle of our bits.
     */
    t->tx_start = now + t->bit_ns / 2 + t->bit_ns * 8 *
                  (((t->reg[SLAVECONF] >> 8) & 0xe) + 1);
    t->deadline = t->tx_start;
}

/* Append n equal bits. Returns true when the frame is complete. */
static bool rx_push(Tmc2209 *t, bool level, int n)
{
    while (n-- > 0) {
        if (t->rx_bits == 0 && level) {
            continue;           /* idle or a long stop bit */
        }
        t->rx_shift |= (uint16_t)level << t->rx_bits;
        if (++t->rx_bits < 10) {
            continue;
        }
        if (!level) {           /* framing error */
            frame_reset(t);
            return false;
        }
        t->rx[t->rx_len++] = t->rx_shift >> 1;
        t->rx_bits = 0;
        t->rx_shift = 0;
        if (t->rx_len == 1 && (t->rx[0] & 0x0f) != 0x05) {
            frame_reset(t);
            return false;
        }
        if (t->rx_len >= 4 && t->rx_len == (t->rx[2] & 0x80 ? 8 : 4)) {
            return true;
        }
    }
    return false;
}

static void rx_edge(Tmc2209 *t, bool level, int64_t now)
{
    if (!t->receiving) {
        if (!level) {
            frame_reset(t);
            t->receiving = true;
            t->frame_start = t->edge = now;
            t->rx_edges = 1;
            t->bit_ns = NOMINAL_BIT_NS;
            t->deadline = now + 12 * t->bit_ns;
        }
        return;
    }
    /* The sync nibble 1010 gives five bit times over the first six edges. */
    if (++t->rx_edges <= 6) {
        t->bit_ns = MAX((now - t->frame_start) / (t->rx_edges - 1), 1000);
    }
    if (rx_push(t, !level, (now - t->edge + t->bit_ns / 2) / t->bit_ns)) {
        frame_done(t, now);
        return;
    }
    t->edge = now;
    if (t->receiving) {
        /* Later edges average out jitter, unless the master paused. */
        int bits = t->rx_len * 10 + t->rx_bits;

        if (bits > 5) {
            int64_t est = (now - t->frame_start) / bits;

            if (est > t->bit_ns * 97 / 100 && est < t->bit_ns * 103 / 100) {
                t->bit_ns = est;
            }
        }
        t->deadline = now + 10 * t->bit_ns;
    }
}

void tmc2209_pin(Tmc2209 *t, bool level, bool oe, int64_t now)
{
    bool line = oe ? level : true;      /* pulled up when released */

    if (t->tx_pos < TX_IDLE && oe && !t->oe) {
        t->tx_pos = TX_IDLE;            /* the master talks over us */
        t->drive = true;
        t->deadline = 0;
    }
    if (line != t->line && t->tx_pos == TX_IDLE) {
        rx_edge(t, line, now);
    }
    t->line = line;
    if (t->oe && !oe && t->receiving) {
        /* The master stopped driving: what is missing is ones. */
        if (rx_push(t, true, 10)) {
            frame_done(t, now);
        }
    }
    t->oe = oe;
}

void tmc2209_timer(Tmc2209 *t, int64_t now)
{
    unsigned byte, bit;

    if (!t->deadline || now < t->deadline) {
        return;
    }
    if (t->tx_pos == TX_IDLE) {
        /* Ten bit times without an edge: the frame ended in ones. */
        if (t->receiving && t->line && rx_push(t, true, 10)) {
            frame_done(t, now);
        } else {
            frame_reset(t);
        }
        return;
    }
    while (t->tx_pos < TX_IDLE &&
           now >= t->tx_start + t->tx_pos * t->bit_ns) {
        byte = t->tx_pos / 10;
        bit = t->tx_pos % 10;
        t->drive = bit == 0 ? false : bit == 9 ? true :
                   (t->tx[byte] >> (bit - 1)) & 1;
        t->tx_pos++;
    }
    t->deadline = t->tx_pos < TX_IDLE ?
                  t->tx_start + t->tx_pos * t->bit_ns : 0;
}
