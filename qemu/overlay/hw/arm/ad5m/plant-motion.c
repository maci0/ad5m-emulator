/*
 * AD5M plant: steppers, CoreXY and Z mechanics, step loss, deposition.
 *
 * A step edge moves the electrical position of the driver at once and the
 * rotor with it. The rotor stays behind when it is blocked, when its driver is
 * off, or when the load exceeds the torque; it then re-locks a whole number of
 * electrical cycles (four full steps) away, as a real motor does. Filters,
 * torque and records run on a fixed 3200 Hz grid.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include <math.h>
#include "plant.h"

#define DT          (MOTION_TICK_NS * 1e-9)
#define TRACK_W     (2 * M_PI * 40)     /* rad/s, motion estimate bandwidth */
#define REST_NS     2000000000LL        /* everything has settled by then */
#define HOLD_NS     500000000LL         /* TPOWERDOWN = 20 at 12 MHz */
#define E_STOP_NS   5000000LL           /* no E step for this long: idle */
#define REC_MAX_NS  10000000LL
#define REC_MIN_NS  2000000LL
#define REC_TOL     0.02                /* mm off the line */
#define JAM_SLACK   0.05                /* mm */
#define PUSH_MAX    1.0                 /* mm squeezed before it grinds */

static const double unit_mm[NUM_MOTORS] = {
    P_ROT_XY / UNITS_PER_TURN, P_ROT_XY / UNITS_PER_TURN,
    P_ROT_Z / UNITS_PER_TURN, P_ROT_E / UNITS_PER_TURN,
};

/* Klipper chelper/kin_corexy.c: A = x + y, B = x - y. */
static void update_position(PlantMotion *p)
{
    double a = p->m[MOT_A].rotor * unit_mm[MOT_A];
    double b = p->m[MOT_B].rotor * unit_mm[MOT_B];

    p->x = p->org_x + (a + b) / 2;
    p->y = p->org_y + (a - b) / 2;
    p->z = p->org_z + p->m[MOT_Z].rotor * unit_mm[MOT_Z];
}

double plant_surface(const PlantMotion *p, double x, double y)
{
    double u = x / 110, v = y / 110;

    return p->tilt_x * u / 2 + p->tilt_y * v / 2 +
           P_WARP * (u * u + v * v) / 2;
}

void plant_motion_update_load(PlantMotion *p)
{
    double depth = p->z < 1 ? plant_surface(p, p->x, p->y) - p->z : 0;

    p->load_g = depth > 0 ? depth * P_LOAD_G_PER_MM : 0;
}

/* How far the position is outside what the mechanics allow, mm. */
static double violation(const PlantMotion *p)
{
    double v = 0;

    v = MAX(v, p->x - P_XY_MAX);
    v = MAX(v, P_XY_MIN - p->x);
    v = MAX(v, p->y - P_XY_MAX);
    v = MAX(v, P_XY_MIN - p->y);
    v = MAX(v, p->z - P_Z_MAX);
    if (p->z < 0) {
        v = MAX(v, plant_surface(p, p->x, p->y) - P_CRASH_MM - p->z);
    }
    if (p->blocked) {
        v = MAX(v, fabs(p->x - p->blocked_x) - JAM_SLACK);
    }
    return v;
}

static void follow(PlantMotion *p, int i)
{
    PlantMotor *m = &p->m[i];
    int64_t target = m->elec - m->slip;

    if (!m->stalled) {
        int64_t old = m->rotor;
        double before, after;

        if (i == MOT_E) {
            m->rotor = target;
            return;
        }
        before = violation(p);
        m->rotor = target;
        update_position(p);
        after = violation(p);
        if (after <= 0 || after <= before) {
            plant_motion_update_load(p);
            return;
        }
        m->rotor = old;
        update_position(p);
    }
    if (target - m->rotor > 2 * USTEP) {
        m->slip += ELEC_CYCLE;
    } else if (target - m->rotor < -2 * USTEP) {
        m->slip -= ELEC_CYCLE;
    } else {
        return;
    }
    p->stall_latch |= 1u << i;
    p->rec.fresh = true;
}

/* Lock the rotor to the nearest equivalent electrical position. */
static void relock(PlantMotion *p, int i)
{
    PlantMotor *m = &p->m[i];

    m->slip = llrint((double)(m->elec - m->rotor) / ELEC_CYCLE) * ELEC_CYCLE;
    m->stalled = false;
    m->obs_start_ns = 0;
    follow(p, i);
}

void plant_motion_init(PlantMotion *p, int64_t now)
{
    memset(p, 0, sizeof(*p));
    p->org_x = P_POWERON_X;
    p->org_y = P_POWERON_Y;
    p->org_z = P_POWERON_Z;
    p->tilt_x = P_TILT_X;
    p->tilt_y = P_TILT_Y;
    p->have_filament = true;
    for (int i = 0; i < NUM_MOTORS; i++) {
        p->m[i].inc = USTEP / 8;
        p->m[i].last_step_ns = p->last_edge = now - REST_NS;
    }
    p->rx.hz = P_RES_X_HZ;
    p->ry.hz = P_RES_Y_HZ;
    p->next_tick = now - now % MOTION_TICK_NS + MOTION_TICK_NS;
    update_position(p);
    p->rx.pos = p->rx.in = p->x;
    p->ry.pos = p->ry.in = p->y;
    p->rec.fresh = true;
    p->rec.p0[0] = p->rec.last[0] = p->x;
    p->rec.p0[1] = p->rec.last[1] = p->y;
    p->rec.p0[2] = p->rec.last[2] = p->z;
    p->rec.t0 = p->rec.last_t = now;
}

void plant_motion_step(PlantMotion *p, int i, bool level, int64_t now)
{
    PlantMotor *m = &p->m[i];
    bool edge = level != m->step;

    m->step = level;
    if (!edge || !(level || m->dedge)) {
        return;
    }
    m->elec += m->dir ? m->inc : -m->inc;
    m->steps += m->dir ? 1 : -1;
    m->last_step_ns = p->last_edge = now;
    if (m->enabled) {
        follow(p, i);
    }
}

void plant_motion_dir(PlantMotion *p, int i, bool positive)
{
    p->m[i].dir = positive;
}

void plant_motion_enable(PlantMotion *p, int i, bool pin, bool driver)
{
    PlantMotor *m = &p->m[i];
    bool on = pin && driver;

    m->pin_en = pin;
    m->drv_en = driver;
    if (on && !m->enabled) {
        m->enabled = true;
        relock(p, i);
    }
    m->enabled = on;
}

void plant_motion_block(PlantMotion *p, bool blocked)
{
    if (blocked && !p->blocked) {
        p->blocked_x = p->x;
    }
    p->blocked = blocked;
}

static void resonator_tick(PlantResonator *r, double in)
{
    double w = 2 * M_PI * r->hz;

    r->in_vel += ((in - r->in) / DT - r->in_vel) * 0.15;
    r->in = in;
    r->acc = w * w * (in - r->pos) + 2 * P_RES_ZETA * w * (r->in_vel - r->vel);
    r->vel += r->acc * DT;
    r->pos += r->vel * DT;
}

static void check_torque(PlantMotion *p, int i, double need, double have,
                         double pull_in, int64_t t)
{
    PlantMotor *m = &p->m[i];

    if (!m->enabled) {
        m->obs_start_ns = 0;
        return;
    }
    if (m->stalled) {
        p->stall_latch |= 1u << i;
        if (fabs(m->vel) < pull_in && need < have) {
            relock(p, i);
        }
        return;
    }
    if (need <= have) {
        m->obs_start_ns = 0;
    } else if (!m->obs_start_ns) {
        m->obs_start_ns = t;
    } else if (t - m->obs_start_ns >= P_STALL_MS * 1000000LL) {
        m->stalled = true;
        p->stall_latch |= 1u << i;
        p->rec.fresh = true;
    }
}

static double friction(double vel)
{
    return fabs(vel) < 1 ? 0 : copysign(P_FRICTION_XY, vel);
}

static void torque_tick(PlantMotion *p, int64_t t)
{
    const double r = P_ROT_XY / (2 * M_PI) * 1e-3;
    const double rz = P_ROT_Z / (2 * M_PI) * 1e-3;
    PlantMotor *a = &p->m[MOT_A], *b = &p->m[MOT_B], *z = &p->m[MOT_Z];
    double fx = P_MASS_X * (a->acc + b->acc) / 2 * 1e-3 +
                friction((a->vel + b->vel) / 2);
    double fy = P_MASS_Y * (a->acc - b->acc) / 2 * 1e-3 +
                friction((a->vel - b->vel) / 2);
    double need, have;

    for (int i = MOT_A; i <= MOT_B; i++) {
        PlantMotor *m = &p->m[i];
        double f = i == MOT_A ? (fx + fy) / 2 : (fx - fy) / 2;
        double v = m->vel / P_CORNER_SPEED_XY;

        need = fabs(f * r + P_ROTOR_INERTIA * m->acc * 1e-3 / r);
        have = P_HOLD_TORQUE_XY * m->current_a / sqrt(1 + v * v);
        check_torque(p, i, need, have, P_PULL_IN_XY, t);
    }
    /* Lead screw efficiency 0.4: estimated. */
    need = P_FORCE_Z * rz / 0.4 + fabs(P_ROTOR_INERTIA * z->acc * 1e-3 / rz);
    have = P_HOLD_TORQUE_Z * z->current_a /
           sqrt(1 + (z->vel / P_CORNER_SPEED_Z) * (z->vel / P_CORNER_SPEED_Z));
    check_torque(p, MOT_Z, need, have, P_PULL_IN_Z, t);
}

static void extruder_tick(PlantMotion *p)
{
    double de = (p->m[MOT_E].rotor - p->e_seen) * unit_mm[MOT_E];

    p->e_seen = p->m[MOT_E].rotor;
    if (de == 0 || !p->have_filament) {
        return;
    }
    if (p->flow_ok && !p->clogged) {
        p->filament += de;
        p->e_push = 0;
        return;
    }
    /* Nothing leaves the nozzle: squeeze, then grind. */
    p->e_push += de;
    if (p->e_push > PUSH_MAX) {
        p->e_push = PUSH_MAX;
        p->stall_latch |= 1u << MOT_E;
    } else if (p->e_push < 0) {
        p->filament += p->e_push;       /* pulled back out */
        p->e_push = 0;
    }
}

static void rec_close(PlantMotion *p, const double end[3], double e, int64_t t,
                      const PlantMotionOps *ops)
{
    PlantRecorder *r = &p->rec;
    Ad5mDepRecord d = {
        .x = end[0], .y = end[1], .z = end[2],
        .e_mm = e - r->e0,
        .dt_s = (t - r->t0) * 1e-9,
        .temp_c = p->nozzle_c,
        .vtime_ms = t / 1000000,
        .fan = lrintf(MIN(MAX(p->fan, 0), 1) * 65535),
    };

    if (r->state > 0 && d.e_mm > 0) {
        d.flags |= AD5M_DEP_EXTRUDE;
    }
    if (r->state > 0 && (p->clogged || !p->flow_ok)) {
        d.flags |= AD5M_DEP_CLOGGED;
    }
    if (r->fresh || p->detached) {
        d.flags |= AD5M_DEP_DISCONTINUITY;
        r->fresh = false;
    }
    if (ops && ops->deposit) {
        ops->deposit(ops->opaque, &d);
    }
    memcpy(r->p0, end, sizeof(r->p0));
    r->e0 = e;
    r->t0 = t;
    r->have_dir = false;
}

static void record_tick(PlantMotion *p, int64_t t, const PlantMotionOps *ops)
{
    PlantRecorder *r = &p->rec;
    double cur[3] = { p->x, p->y, p->z }, v[3], len2 = 0, prog = 0, perp2;
    int64_t rotor = p->m[MOT_E].rotor;
    bool contact = p->load_g > 0;
    int state = r->state;
    bool moved = memcmp(cur, r->last, sizeof(cur)) || rotor != r->last_rotor;

    if (rotor != r->last_rotor) {
        state = rotor > r->last_rotor ? 1 : -1;
        r->state_t = t;
    } else if (t - r->state_t > E_STOP_NS) {
        state = 0;
    }
    if (!moved && r->last_t == r->t0) {
        r->t0 = r->last_t = t;          /* nothing pending: wait */
        r->state = state;
        return;
    }
    if ((state != r->state && r->last_t - r->t0 >= REC_MIN_NS) ||
        (contact != r->contact && r->last_t > r->t0)) {
        rec_close(p, r->last, r->last_e, r->last_t, ops);
    }
    if (r->last_t == r->t0) {
        r->state = state;
        r->contact = contact;
    }
    for (int i = 0; i < 3; i++) {
        v[i] = cur[i] - r->p0[i];
        len2 += v[i] * v[i];
        prog += v[i] * r->dir[i];
    }
    if (r->have_dir) {
        perp2 = MAX(len2 - prog * prog, 0);
        if (perp2 > REC_TOL * REC_TOL || prog < r->best - REC_TOL) {
            rec_close(p, r->last, r->last_e, r->last_t, ops);
            r->state = state;
            len2 = 0;
            for (int i = 0; i < 3; i++) {
                v[i] = cur[i] - r->p0[i];
                len2 += v[i] * v[i];
            }
        } else {
            r->best = MAX(r->best, prog);
        }
    }
    /* A longer baseline gives a better direction. */
    if (len2 > 0.05 * 0.05 &&
        (!r->have_dir || len2 > 4 * r->dir_len * r->dir_len)) {
        double len = sqrt(len2);

        for (int i = 0; i < 3; i++) {
            r->dir[i] = v[i] / len;
        }
        r->dir_len = r->best = len;
        r->have_dir = true;
    }
    memcpy(r->last, cur, sizeof(cur));
    r->last_e = p->filament;
    r->last_rotor = rotor;
    r->last_t = t;
    if (t - r->t0 >= REC_MAX_NS) {
        if (len2 > 0 || r->last_e != r->e0 || r->state) {
            rec_close(p, cur, r->last_e, t, ops);
        } else {
            r->t0 = t;
        }
    }
}

void plant_motion_advance(PlantMotion *p, int64_t now,
                          const PlantMotionOps *ops)
{
    while (p->next_tick <= now) {
        int64_t t = p->next_tick;

        if (t - p->last_edge > REST_NS && !p->keep_ticking) {
            for (int i = 0; i < NUM_MOTORS; i++) {
                PlantMotor *m = &p->m[i];

                m->track = m->elec * unit_mm[i];
                m->vel = m->acc = 0;
                m->current_a = m->enabled ? m->current_hold : 0;
                if (m->stalled && m->enabled) {
                    relock(p, i);
                }
            }
            p->rx = (PlantResonator) { .hz = p->rx.hz, .pos = p->x, .in = p->x };
            p->ry = (PlantResonator) { .hz = p->ry.hz, .pos = p->y, .in = p->y };
            p->next_tick = now - now % MOTION_TICK_NS + MOTION_TICK_NS;
            /* The next record starts with the next move, not with the rest. */
            if (p->rec.last_t == p->rec.t0) {
                p->rec.t0 = p->rec.last_t = p->next_tick - MOTION_TICK_NS;
            }
            return;
        }
        for (int i = 0; i < NUM_MOTORS; i++) {
            PlantMotor *m = &p->m[i];
            double u = m->elec * unit_mm[i];

            m->acc = TRACK_W * TRACK_W * (u - m->track) - 2 * TRACK_W * m->vel;
            m->vel += m->acc * DT;
            m->track += m->vel * DT;
            m->current_a = !m->enabled ? 0 :
                t - m->last_step_ns > HOLD_NS ? m->current_hold :
                m->current_run;
        }
        torque_tick(p, t);
        extruder_tick(p);
        resonator_tick(&p->rx, p->x);
        resonator_tick(&p->ry, p->y);
        record_tick(p, t, ops);
        p->tick_count++;
        if (ops && ops->tick) {
            ops->tick(ops->opaque, p, t);
        }
        p->next_tick = t + MOTION_TICK_NS;
    }
}
