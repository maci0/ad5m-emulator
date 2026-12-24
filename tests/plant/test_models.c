/*
 * Host tests of the plant models, built from the same files as QEMU.
 * Usage: test_models [case]
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include <math.h>
#include "plant.h"

#define CHECK(cond, ...) do { \
    if (!(cond)) { \
        printf("FAIL %s:%d: %s: ", __FILE__, __LINE__, #cond); \
        printf(__VA_ARGS__); \
        printf("\n"); \
        exit(1); \
    } \
} while (0)
#define NEAR(a, b, tol) CHECK(fabs((double)(a) - (b)) <= (tol), \
                              "%g, expected %g", (double)(a), (double)(b))
#define MS 1000000LL
#define SEC 1000000000LL

/* Thermistor */

static void test_thermistor(void)
{
    NEAR(plant_thermistor_ohm(25), 100000, 1);
    NEAR(plant_thermistor_ohm(150), 1770, 0.1);
    NEAR(plant_thermistor_ohm(250), 230, 0.1);
    NEAR(plant_thermistor_ratio(25, false, false), 100000 / 104700.0, 1e-6);
    NEAR(plant_thermistor_ratio(200, true, false), 1, 0);
    NEAR(plant_thermistor_ratio(200, false, true), 0, 0);
    for (int c = -20; c < 330; c++) {
        CHECK(plant_thermistor_ratio(c, 0, 0) >
              plant_thermistor_ratio(c + 1, 0, 0), "at %d", c);
    }
}

/* TMC2209, driven the way tmcuart.c does it */

typedef struct Wire {
    Tmc2209 t;
    int64_t now;
    bool level, oe;
    unsigned rnd;
} Wire;

static void wire_until(Wire *w, int64_t t)
{
    while (w->t.deadline && w->t.deadline <= t) {
        tmc2209_timer(&w->t, w->t.deadline);
    }
    w->now = t;
}

static int64_t jitter(Wire *w)
{
    w->rnd = w->rnd * 1103515245 + 12345;
    return (w->rnd >> 16) % 2000;       /* interrupt latency up to 2 us */
}

static void wire_set(Wire *w, bool level, bool oe)
{
    w->level = level;
    w->oe = oe;
    tmc2209_pin(&w->t, level, oe, w->now);
}

static bool wire_xfer(Wire *w, uint8_t addr, uint8_t reg, bool write,
                      uint32_t *val, bool corrupt)
{
    uint8_t m[8] = { 0xf5, addr, reg | (write ? 0x80 : 0) }, rx[10] = { 0 };
    int len = write ? 8 : 4, bit = 25000, i, k;
    int64_t t0 = w->now + 200000;

    if (write) {
        m[3] = *val >> 24; m[4] = *val >> 16; m[5] = *val >> 8; m[6] = *val;
    }
    m[len - 1] = tmc2209_crc(m, len - 1) ^ (corrupt ? 0x10 : 0);
    if (!w->oe) {
        wire_set(w, true, true);
    }
    for (i = 0; i < len * 10; i++) {
        int b = i % 10;
        bool l = b == 0 ? 0 : b == 9 ? 1 : (m[i / 10] >> (b - 1)) & 1;

        if (l != w->level) {
            wire_until(w, t0 + i * bit + jitter(w));
            wire_set(w, l, true);
        }
    }
    t0 += len * 10 * bit;
    wire_until(w, t0 + jitter(w));
    if (write) {
        wire_set(w, true, true);
        w->now += 300000;
        wire_until(w, w->now);
        return true;
    }
    wire_set(w, true, false);
    t0 += 4 * bit;
    for (k = 0; ; k++, t0 += bit) {
        wire_until(w, t0 + jitter(w));
        if (!w->t.drive) {
            break;
        }
        if (k == 64) {
            wire_set(w, true, true);
            return false;
        }
    }
    for (i = 0; i < 80; i++, t0 += bit) {
        wire_until(w, t0 + jitter(w));
        rx[i / 8] |= w->t.drive << (i % 8);
    }
    wire_set(w, true, true);
    for (i = 0; i < 8; i++) {
        int pos = i * 10;
#define RXBIT(n) ((rx[(n) / 8] >> ((n) % 8)) & 1)
        CHECK(!RXBIT(pos) && RXBIT(pos + 9), "framing of byte %d", i);
        m[i] = 0;
        for (k = 0; k < 8; k++) {
            m[i] |= RXBIT(pos + 1 + k) << k;
        }
    }
    CHECK(m[0] == 0x05 && m[1] == 0xff && m[2] == reg &&
          m[7] == tmc2209_crc(m, 7), "bad reply");
    *val = ((uint32_t)m[3] << 24) | (m[4] << 16) | (m[5] << 8) | m[6];
    return true;
}

static void test_tmc(void)
{
    Wire w = { .level = true, .rnd = 1 };
    PlantMotor motor = { .pin_en = true };
    uint32_t v;

    tmc2209_init(&w.t, 0);
    tmc2209_pin(&w.t, true, true, 0);
    CHECK(wire_xfer(&w, 0, 0x01, false, &v, false) && v == 1, "GSTAT %x", v);
    v = 1;
    wire_xfer(&w, 0, 0x01, true, &v, false);
    CHECK(wire_xfer(&w, 0, 0x01, false, &v, false) && v == 0, "GSTAT %x", v);
    /* Register values that end in long runs of ones and of zeros. */
    static const uint32_t pat[] = {
        0x14010053, 0xffffffff, 0, 0x000000ff, 0xaa55aa55, 0x10000053,
    };
    for (unsigned i = 0; i < 200; i++) {
        uint32_t want = i < 6 ? pat[i] : i * 2654435761u;

        v = want;
        wire_xfer(&w, 0, 0x6c, true, &v, false);
        CHECK(wire_xfer(&w, 0, 0x6c, false, &v, false) && v == want,
              "wrote %08x read %08x", want, v);
    }
    CHECK(wire_xfer(&w, 0, 0x02, false, &v, false) && v == 201, "IFCNT %u", v);
    v = 0;
    wire_xfer(&w, 0, 0x6c, true, &v, true);
    CHECK(w.t.crc_errors == 1, "CRC error not seen");
    CHECK(wire_xfer(&w, 0, 0x02, false, &v, false) && v == 201, "IFCNT %u", v);
    CHECK(!wire_xfer(&w, 3, 0x02, false, &v, false), "wrong address answered");
    /* Klipper sends irun 24, vsense 1 for 0.9 A and 0.10 ohm. */
    w.t.reg[0x6c] = 0x14020053;
    w.t.reg[0x00] = 0x000001c0;
    w.t.reg[0x10] = (27 << 8) | 13;
    NEAR(tmc2209_current(&w.t, false), 0.928, 0.01);
    CHECK(tmc2209_microstep_units(&w.t) == 16, "microsteps");
    tmc2209_live(&w.t, &motor, motor.dir, 0.001, SEC);
    CHECK(w.t.reg[0x06] >> 24 == 0x21, "version");
    /* 25600 steps of 1/256 per second, a quarter turn into the sine. */
    motor.vel = 25.6;
    motor.last_step_ns = SEC;
    w.t.mscnt = 256;
    tmc2209_live(&w.t, &motor, motor.dir, 0.001, SEC);
    CHECK(w.t.reg[0x12] == 468, "TSTEP %u", w.t.reg[0x12]);
    CHECK((w.t.reg[0x6b] & 0x1ff) == 247, "MSCURACT %x", w.t.reg[0x6b]);
    /* Read from real drivers, sources at microstep_current(). */
    w.t.mscnt = 8;
    tmc2209_live(&w.t, &motor, motor.dir, 0.001, SEC);
    CHECK(w.t.reg[0x6b] == (247 << 16 | 12), "MSCURACT %x", w.t.reg[0x6b]);
    w.t.mscnt = 4;
    tmc2209_live(&w.t, &motor, motor.dir, 0.001, SEC);
    CHECK((w.t.reg[0x6b] & 0x1ff) == 6, "MSCURACT %x", w.t.reg[0x6b]);
    w.t.mscnt = 2;
    tmc2209_live(&w.t, &motor, motor.dir, 0.001, SEC);
    CHECK(w.t.reg[0x6b] == (247 << 16 | 3), "MSCURACT %x", w.t.reg[0x6b]);
    motor.vel = 0;
    tmc2209_live(&w.t, &motor, motor.dir, 0.001, SEC);
    CHECK(w.t.reg[0x12] == 0xfffff, "TSTEP %u", w.t.reg[0x12]);
}

/* Motion */

typedef struct Path {
    PlantMotion p;
    Ad5mDepRecord rec[4096];
    int n;
    int64_t t;
    double tx, ty, tz, te;      /* commanded */
    int64_t poll;
} Path;

static void on_deposit(void *opaque, const Ad5mDepRecord *r)
{
    Path *h = opaque;

    CHECK(h->n < 4096, "too many records");
    h->rec[h->n++] = *r;
}

static PlantMotionOps path_ops(Path *h)
{
    return (PlantMotionOps) { .deposit = on_deposit, .opaque = h };
}

static Path *path_new(double amps)
{
    Path *h = calloc(1, sizeof(*h));

    h->t = 5 * SEC;
    plant_motion_init(&h->p, h->t);
    h->p.flow_ok = true;
    h->p.nozzle_c = 220;
    for (int i = 0; i < NUM_MOTORS; i++) {
        h->p.m[i].inc = 16;
        h->p.m[i].dedge = true;
        h->p.m[i].current_run = h->p.m[i].current_hold = amps;
        h->p.m[i].current_a = amps;
        plant_motion_enable(&h->p, i, true, true);
    }
    h->tx = h->p.x; h->ty = h->p.y; h->tz = h->p.z;
    return h;
}

/* Trapezoid from rest to rest, stepped like Klipper would. */
static void path_move(Path *h, double x, double y, double z, double e,
                      double vmax, double accel)
{
    const double unit[4] = { 16 * 40 / UNITS_PER_TURN, 16 * 40 / UNITS_PER_TURN,
                             16 * 8 / UNITS_PER_TURN, 16 * 4.7 / UNITS_PER_TURN };
    double d[3] = { x - h->tx, y - h->ty, z - h->tz };
    double len = sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
    double dist = len > 0 ? len : fabs(e);
    double v = MIN(vmax, sqrt(dist * accel)), ta = v / accel;
    double total = dist / v + ta;
    double axis[4] = { d[0] + d[1], d[0] - d[1], d[2], e };
    int64_t done[4] = { 0 };
    PlantMotionOps ops = path_ops(h);
    int64_t dt = 2000;

    for (int64_t t = 0; t <= (int64_t)(total * 1e9) + dt; t += dt) {
        double s = t * 1e-9, f;

        s = MIN(s, total);
        f = s < ta ? accel * s * s / 2 :
            s < total - ta ? v * (s - ta / 2) :
            dist - accel * (total - s) * (total - s) / 2;
        f /= dist;
        if (h->poll && t % h->poll == 0) {
            plant_motion_advance(&h->p, h->t + t, &ops);
        }
        for (int i = 0; i < 4; i++) {
            int64_t want = llrint(axis[i] * f / unit[i]);

            while (done[i] != want) {
                plant_motion_advance(&h->p, h->t + t, &ops);
                plant_motion_dir(&h->p, i, want > done[i]);
                plant_motion_step(&h->p, i, !h->p.m[i].step, h->t + t);
                done[i] += want > done[i] ? 1 : -1;
            }
        }
    }
    h->t += (int64_t)(total * 1e9) + dt;
    h->tx = x; h->ty = y; h->tz = z; h->te += e;
}

static void path_wait(Path *h, int64_t ns)
{
    PlantMotionOps ops = path_ops(h);

    h->t += ns;
    plant_motion_advance(&h->p, h->t, &ops);
}

static void test_motion(void)
{
    Path *h = path_new(0.9);

    NEAR(h->p.x, P_POWERON_X, 1e-9);
    /* The fastest move the stock config allows. */
    path_move(h, 100, 100, 83.2, 0, 600, 20000);
    path_move(h, -100, -60, 83.2, 0, 600, 20000);
    path_move(h, 100, -60, 83.2, 0, 600, 20000);
    path_move(h, 0, 0, 5, 0, 25, 500);
    path_wait(h, SEC);
    CHECK(h->p.stall_latch == 0, "lost steps: %x", h->p.stall_latch);
    NEAR(h->p.x, 0, 0.02);
    NEAR(h->p.y, 0, 0.02);
    NEAR(h->p.z, 5, 0.01);
    /* A disabled motor stays put and re-locks within two full steps. */
    plant_motion_enable(&h->p, MOT_Z, false, true);
    path_move(h, 0, 0, 6, 0, 10, 500);
    NEAR(h->p.z, 5, 0.01);
    plant_motion_enable(&h->p, MOT_Z, true, true);
    NEAR(h->p.z, 5, 0.0801);
    free(h);

    /* Too little current: X loses steps and ends elsewhere. */
    h = path_new(0.12);
    path_move(h, 100, 21.6, 83.2, 0, 600, 20000);
    path_wait(h, SEC);
    CHECK(h->p.stall_latch & 3, "no stall at 0.12 A");
    CHECK(fabs(h->p.x - 100) > 1, "position still right: %g", h->p.x);
    free(h);
}

static void test_limits(void)
{
    Path *h = path_new(0.9);
    double before;

    /* 15 mm into the frame: slips, never leaves the machine. */
    path_move(h, 128, 0, 83.2, 0, 50, 2000);
    path_wait(h, SEC);
    CHECK(h->p.stall_latch & 3, "no slip at the frame");
    CHECK(h->p.x <= P_XY_MAX + 0.01 && h->p.x > P_XY_MAX - 1.0,
          "x = %g", h->p.x);
    free(h);

    h = path_new(0.9);
    plant_motion_block(&h->p, true);
    before = h->p.x;
    path_move(h, 0, h->ty, 83.2, 0, 100, 2000);
    NEAR(h->p.x, before, 0.5);
    CHECK(h->p.stall_latch & 3, "no step loss when jammed");
    free(h);

    /* Pressing the nozzle on the bed loads the cell. */
    h = path_new(0.9);
    path_move(h, 0, 0, 1, 0, 25, 500);
    NEAR(h->p.load_g, 0, 0);
    path_move(h, 0, 0, -0.25, 0, 5, 500);
    NEAR(h->p.load_g, 200, 5);
    free(h);
}

static void test_polling(void)
{
    Path *a = path_new(0.9), *b = path_new(0.9);

    b->poll = 34000;
    for (int i = 0; i < 2; i++) {
        Path *h = i ? b : a;

        path_move(h, 50, 40, 83.2, 3, 300, 10000);
        path_move(h, -20, 10, 80, -1, 200, 3000);
        path_wait(h, 5 * SEC);
        path_move(h, 0, 0, 80, 2, 200, 3000);
        path_wait(h, 20 * MS);
    }
    for (unsigned i = 0; i < sizeof(a->p) / 8; i++) {
        CHECK(((uint64_t *)&a->p)[i] == ((uint64_t *)&b->p)[i],
              "state depends on polling at offset %u", i * 8);
    }
    CHECK(a->n == b->n && !memcmp(a->rec, b->rec, sizeof(a->rec)),
          "records depend on polling");
    free(a);
    free(b);
}

static double line_distance(double px, double py, double ax, double ay,
                            double bx, double by)
{
    double dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    double s = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;

    s = MIN(MAX(s, 0), 1);
    return hypot(px - ax - s * dx, py - ay - s * dy);
}

static void test_deposit(void)
{
    static const double pt[][2] = {
        { -10, -10 }, { 10, -10 }, { 10, 10 }, { 7, 10.5 }, { -10, 10 },
        { -10, -10 },
    };
    Path *h = path_new(0.9);
    double e = 0, worst = 0, dt = 0, reach[6];
    int first, extrude = 0;

    path_move(h, -10, -10, 0.2, 0, 25, 500);
    path_wait(h, 100 * MS);
    first = h->n;
    CHECK(h->rec[0].flags & AD5M_DEP_DISCONTINUITY, "first record is joined");
    int64_t start = h->t;
    for (int i = 1; i < 6; i++) {
        path_move(h, pt[i][0], pt[i][1], 0.2, 0.7, 50, 2000);
    }
    path_wait(h, 50 * MS);
    path_move(h, h->tx, h->ty, 0.2, -1.2, 40, 2000);
    path_wait(h, 50 * MS);
    for (int c = 0; c < 6; c++) {
        reach[c] = 1e9;
    }
    for (int i = first; i < h->n; i++) {
        double best = 1e9;

        for (int s = 0; s < 5; s++) {
            best = MIN(best, line_distance(h->rec[i].x, h->rec[i].y, pt[s][0],
                                           pt[s][1], pt[s + 1][0],
                                           pt[s + 1][1]));
        }
        for (int c = 0; c < 6; c++) {
            reach[c] = MIN(reach[c], hypot(h->rec[i].x - pt[c][0],
                                           h->rec[i].y - pt[c][1]));
        }
        worst = MAX(worst, best);
        e += h->rec[i].e_mm;
        dt += h->rec[i].dt_s;
        extrude += h->rec[i].flags & AD5M_DEP_EXTRUDE;
        CHECK(h->rec[i].dt_s <= 0.0101, "record of %g s", h->rec[i].dt_s);
    }
    printf("deposit: %d records, off path %.4f mm, corners", h->n - first,
           worst);
    for (int c = 1; c < 6; c++) {
        printf(" %.4f", reach[c]);
        CHECK(reach[c] < 0.03, "corner %d missed by %g", c, reach[c]);
    }
    printf("\n");
    CHECK(worst < 0.03, "off path by %g", worst);
    NEAR(e, 5 * 0.7 - 1.2, 0.01);
    CHECK(dt < (h->t - start) * 1e-9 + 0.01, "time adds up to %g", dt);
    CHECK(extrude > 50, "%d extruding records", extrude);

    /* A pause between two moves is in no record. */
    path_wait(h, 5 * SEC);
    first = h->n;
    path_move(h, h->tx + 5, h->ty, 0.2, 0.2, 50, 2000);
    path_wait(h, 50 * MS);
    CHECK(h->n > first, "no record after the pause");
    for (int i = first; i < h->n; i++) {
        CHECK(h->rec[i].dt_s <= 0.0101, "record of %g s after a pause",
              h->rec[i].dt_s);
    }

    /* Clogged: the motor turns, no filament moves. */
    h->p.clogged = true;
    double f = h->p.filament;
    path_move(h, 0, 0, 0.2, 3, 50, 2000);
    path_wait(h, 50 * MS);
    NEAR(h->p.filament, f, 0);
    CHECK(h->p.stall_latch & (1 << MOT_E), "no grinding");
    CHECK(h->rec[h->n - 3].flags & AD5M_DEP_CLOGGED, "clog not flagged");
    free(h);
}

/* Heat with Klipper's PID (extras/heaters.py) and check (verify_heater.py) */

typedef struct Pid {
    double kp, ki, kd, integ, deriv, temp, time;
} Pid;

static double pid_run(Pid *p, double now, double temp, double target)
{
    double dt = now - p->time, d = temp - p->temp, err = target - temp;
    double deriv = dt >= 1 ? d / dt : (p->deriv * (1 - dt) + d) / 1;
    double integ = MIN(MAX(p->integ + err * dt, 0), 255 / p->ki);
    double co = (p->kp * err + p->ki * integ - p->kd * deriv) / 255;
    double out = MIN(MAX(co, 0), 1);

    p->temp = temp;
    p->time = now;
    p->deriv = deriv;
    if (co == out) {
        p->integ = integ;
    }
    return out;
}

/* What the ADC and Klipper make of a temperature: 12 bits, 8 samples. */
static double measured(double c)
{
    double r = floor(plant_thermistor_ratio(c, 0, 0) * 4095 * 8 + 0.5) / 32760;
    double lo = -50, hi = 400;

    for (int i = 0; i < 50; i++) {
        double mid = (lo + hi) / 2;

        if (plant_thermistor_ratio(mid, 0, 0) > r) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    return lo;
}

static void heat(const char *name, bool bed, double target, Pid pid,
                 double limit_lo, double limit_hi)
{
    PlantThermal t;
    PlantSwitch *sw;
    double duty = 0, reach = 0, peak = 0, lo = 1e9, hi = 0, goal = 0, goal_t = 0;
    int64_t now = 0, rise = 0;

    plant_thermal_init(&t, 0);
    t.fan_break = 1;
    sw = bed ? &t.bed : &t.hot;
    pid.temp = 25;
    for (int64_t tick = 0; now < 900 * SEC; tick++) {
        double c = bed ? t.bed_sensor : t.hot_sensor;

        now = tick * 10 * MS;
        if (tick % 10 == 0) {               /* 100 ms soft PWM */
            plant_switch_set(sw, duty > 0, now);
            rise = now;
        }
        if (sw->on && now >= rise + (int64_t)(duty * 100 * MS)) {
            plant_switch_set(sw, false, now);
        }
        if (tick % 30 == 0) {
            duty = pid_run(&pid, now * 1e-9, measured(c), target);
        }
        while (t.next_tick <= now) {
            plant_thermal_tick(&t);
        }
        c = bed ? t.bed_sensor : t.hot_sensor;
        if (!reach && c >= target - 1) {
            reach = now * 1e-9;
        }
        peak = MAX(peak, c);
        if (now > 600 * SEC) {
            lo = MIN(lo, c);
            hi = MAX(hi, c);
        }
        /* cfg: heating_gain 10 within check_gain_time 200 s. */
        if (!reach && c >= goal) {
            goal = c + 10;
            goal_t = now * 1e-9 + 200;
        }
        CHECK(reach || now * 1e-9 < goal_t, "%s: verify_heater trips", name);
    }
    printf("%s: within 1 C of %g after %.0f s, peak %.1f, steady %.2f..%.2f, "
           "duty %.2f\n", name, target, reach, peak, lo, hi, duty);
    CHECK(reach > limit_lo && reach < limit_hi, "%s: %g s", name, reach);
    CHECK(peak < target + 6, "%s: overshoot to %g", name, peak);
    CHECK(hi - lo < 1.0 && fabs(hi + lo - 2 * target) < 1.0,
          "%s: not steady", name);
}

static void test_heat(void)
{
    static const Pid hotend = { .kp = 20.109, .ki = 1.943, .kd = 52.031 };
    static const Pid saved = { .kp = 38.331, .ki = 6.084, .kd = 60.372 };
    static const Pid bed = { .kp = 32.79, .ki = 4.970, .kd = 54.118 };

    heat("hotend", false, 220, hotend, 60, 90);
    heat("hotend, SAVE_CONFIG sample", false, 220, saved, 50, 90);
    heat("bed", true, 60, bed, 90, 300);
}

/* Load cell board, air sensor, probe */

/* UART5_IRQHandler in ff_uart_dma.c. */
static unsigned mcu_parse(const char *buf, unsigned len, bool *h1)
{
    unsigned vals[4] = { 0 }, val = 0, idx = 0, in_num = 0;
    char b[50] = { 0 };

    memcpy(b, buf, len);
    *h1 = b[8] == 'H' && b[9] == '1';
    if (b[8] == 'H' && b[9] == '7') {
        for (unsigned i = 11; i < len; i++) {
            if (b[i] >= '0' && b[i] <= '9') {
                val = in_num ? val * 10 + b[i] - '0' : b[i] - '0';
                in_num = 1;
            } else if (in_num) {
                vals[idx] = val;
                idx = MIN(idx + 1, 3);
                in_num = 0;
            }
        }
    }
    return vals[1];
}

static unsigned ask(PlantSensors *s, const char *cmd, double load, bool *h1)
{
    bool ready = false;

    for (int i = 0; i < 10; i++) {
        ready = plant_loadcell_rx(s, i < (int)strlen(cmd) ? cmd[i] : 0, load);
    }
    CHECK(ready, "no reply to %s", cmd);
    CHECK(s->cell_tx.len < 50, "reply too long for the DMA buffer");
    return mcu_parse(s->cell_tx.buf, s->cell_tx.len, h1);
}

static void test_sensors(void)
{
    PlantSensors s;
    uint8_t sum = 0;
    char burst[50];
    unsigned len;
    bool h1;

    plant_sensors_init(&s, 0);
    CHECK(ask(&s, "H7 ", 123.4, &h1) == 123 && !h1, "weight");
    ask(&s, "H1 ", 123.4, &h1);
    CHECK(h1, "tare not confirmed");
    CHECK(ask(&s, "H7  S500 ", 123.4, &h1) == 0, "weight after tare");
    /* Two answers without a pause are one burst: the firmware misses H1. */
    ask(&s, "H7 ", 123.4, &h1);
    len = s.cell_tx.len;
    memcpy(burst, s.cell_tx.buf, len);
    ask(&s, "H1 ", 123.4, &h1);
    memcpy(burst + len, s.cell_tx.buf, s.cell_tx.len);
    mcu_parse(burst, len + s.cell_tx.len, &h1);
    CHECK(!h1, "an H1 behind an H7 in one burst was seen");
    CHECK(ask(&s, "H7 ", 623.4, &h1) == 500, "weight after tare");
    CHECK(!plant_probe_update(&s, 123.4 + 190), "early trip");
    CHECK(plant_probe_update(&s, 123.4 + 201), "no trip");
    CHECK(plant_probe_update(&s, 123.4 + 170), "no hysteresis");
    CHECK(!plant_probe_update(&s, 123.4), "stuck");
    ask(&s, "H3 S300 ", 0, &h1);
    CHECK(!plant_probe_update(&s, 123.4 + 250), "trip weight ignored");

    plant_air_frame(&s);
    for (int i = 1; i < 8; i++) {
        sum += s.air_tx.buf[i];
    }
    CHECK((uint8_t)-sum == (uint8_t)s.air_tx.buf[8], "air checksum");

    plant_servo_pin(&s, true, 100);
    plant_servo_pin(&s, false, 100 + 2055556);
    for (int i = 0; i < 100; i++) {
        plant_sensors_tick(&s, (i + 1) * 10 * MS, false, 0);
    }
    NEAR(s.servo_deg, 140, 0.1);

    /* A pin owned by a timer: only the timer's duty counts. */
    s.hw_duty[FAN_CHAMBER] = 0.5;
    for (int i = 0; i < 1000; i++) {
        plant_sensors_tick(&s, (i + 1001) * 10 * MS, false, 0);
    }
    NEAR(s.load[FAN_CHAMBER].duty, 0.5, 0.005);
}

/* Accelerometer */

static uint8_t spi(Adxl345 *a, uint8_t out)
{
    uint8_t in = 0;

    for (int i = 0; i < 8; i++, out <<= 1) {
        adxl345_sclk(a, false);
        a->mosi = out >> 7;
        adxl345_sclk(a, true);
        in = (in << 1) | a->miso;
    }
    return in;
}

static uint8_t adxl_reg(Adxl345 *a, uint8_t reg, int val)
{
    uint8_t v;

    adxl345_cs(a, false);
    spi(a, val < 0 ? reg | 0x80 : reg);
    v = spi(a, val < 0 ? 0 : val);
    adxl345_cs(a, true);
    return v;
}

static void on_tick(void *opaque, const PlantMotion *p, int64_t t)
{
    adxl345_tick(opaque, p);
}

/* RMS of X acceleration while the X target shakes at hz with 1 m/s2. */
static double shake(double hz)
{
    PlantMotion p;
    Adxl345 a;
    PlantMotionOps ops = { .tick = on_tick, .opaque = &a };
    double sum = 0, amp = 1000 / pow(2 * M_PI * hz, 2);
    int n = 0, checked = 0;

    adxl345_init(&a);
    CHECK(adxl_reg(&a, 0x00, -1) == 0xe5, "device id");
    adxl_reg(&a, 0x31, 0x0b);
    adxl_reg(&a, 0x2c, 0x0d);
    adxl_reg(&a, 0x38, 0x80);
    CHECK(adxl_reg(&a, 0x2c, -1) == 0x0d, "register write");
    plant_motion_init(&p, 0);
    p.keep_ticking = true;
    for (int i = 0; i < 2; i++) {
        p.m[i].inc = 16;
        p.m[i].dedge = true;
        p.m[i].current_run = p.m[i].current_hold = 0.9;
        p.m[i].current_a = 0.9;
        plant_motion_enable(&p, i, true, true);
    }
    double x0 = p.x;
    adxl_reg(&a, 0x2d, 0x08);
    int64_t pos = 0;
    for (int64_t t = 0; t < 2 * SEC; t += 20000) {
        int64_t want = llrint(amp * sin(2 * M_PI * hz * t * 1e-9) * 80);

        while (pos != want) {
            plant_motion_advance(&p, t, &ops);
            for (int i = 0; i < 2; i++) {
                plant_motion_dir(&p, i, want > pos);
                plant_motion_step(&p, i, !p.m[i].step, t);
            }
            pos += want > pos ? 1 : -1;
        }
        if (t % (10 * MS) == 0) {
            plant_motion_advance(&p, t, &ops);
            for (int left = 1; left > 0; ) {
                uint8_t m[9];
                int16_t x, z;

                adxl345_cs(&a, false);
                spi(&a, 0xf2);
                for (int i = 1; i < 9; i++) {
                    m[i] = spi(&a, 0);
                }
                adxl345_cs(&a, true);
                CHECK(m[7] == 0x80, "FIFO_CTL %x", m[7]);
                x = m[1] | m[2] << 8;
                z = m[5] | m[6] << 8;
                left = m[8] & 0x7f;
                CHECK(left < 32, "overflow");
                if (t > SEC) {
                    sum += x * x / 65536.0;
                    n++;
                    checked += abs(z - 256) < 12;
                }
            }
        }
    }
    NEAR(p.x, x0, 5);
    NEAR(n, 800, 110);
    CHECK(checked > n * 0.95, "gravity: %d of %d", checked, n);
    return sqrt(sum / n);
}

static void test_adxl(void)
{
    double best = 0, at = 0;

    for (double hz = 30; hz <= 65; hz += 2.5) {
        double r = shake(hz);

        if (r > best) {
            best = r;
            at = hz;
        }
    }
    printf("adxl: X peaks near %.1f Hz, %.2f g rms for 0.10 g peak\n", at,
           best);
    CHECK(fabs(at - P_RES_X_HZ) <= 2.5, "peak at %g", at);
}

int main(int argc, char **argv)
{
    static const struct { const char *name; void (*fn)(void); } all[] = {
        { "thermistor", test_thermistor }, { "tmc", test_tmc },
        { "motion", test_motion }, { "limits", test_limits },
        { "polling", test_polling }, { "deposit", test_deposit },
        { "heat", test_heat }, { "sensors", test_sensors },
        { "adxl", test_adxl },
    };
    int ran = 0;

    for (unsigned i = 0; i < sizeof(all) / sizeof(all[0]); i++) {
        if (argc < 2 || !strcmp(argv[1], all[i].name)) {
            all[i].fn();
            printf("ok %s\n", all[i].name);
            ran++;
        }
    }
    return ran ? 0 : 2;
}
