/*
 * How hot do the heaters get at full power until verify_heater ends it?
 *
 * The constants of the heat model are estimates, so draw them from their
 * plausible ranges. sweep_runaway.py keeps the sets that fit what is known
 * about a real unit; one source is the stock PID. Kp:Ki:Kd have the ratios of Klipper's autotune
 * (extras/pid_calibrate.py calc_pid), so period and swing of the measured
 * relay oscillation follow from them:
 *   hotend  Tu 20.70 s, 19.4 C peak to peak
 *   bed     Tu 13.20 s, 11.9 C peak to peak
 *
 * usage: sweep_runaway hotend|bed SEED SAMPLES
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include <math.h>
#include <string.h>
#include "plant.h"

static struct {
    double w, tcr, block, nozzle, link, brk, air, rad, tau;
    double bed_w, bed_h, bed_p, bed_link, bed_air, bed_tau, bed_mix, tune;
} k;

#undef P_HOTEND_W
#define P_HOTEND_W          k.w
#undef P_HOTEND_TCR
#define P_HOTEND_TCR        k.tcr
#undef P_BLOCK_C
#define P_BLOCK_C           k.block
#undef P_NOZZLE_C
#define P_NOZZLE_C          k.nozzle
#undef P_BLOCK_NOZZLE
#define P_BLOCK_NOZZLE      k.link
#undef P_BLOCK_BREAK
#define P_BLOCK_BREAK       k.brk
#undef P_BLOCK_AIR
#define P_BLOCK_AIR         k.air
#undef P_BLOCK_RAD
#define P_BLOCK_RAD         k.rad
#undef P_HOT_SENSOR_TAU
#define P_HOT_SENSOR_TAU    k.tau
#undef P_BED_W
#define P_BED_W             k.bed_w
#undef P_BED_HEATER_C
#define P_BED_HEATER_C      k.bed_h
#undef P_BED_PLATE_C
#define P_BED_PLATE_C       k.bed_p
#undef P_BED_LINK
#define P_BED_LINK          k.bed_link
#undef P_BED_AIR
#define P_BED_AIR           k.bed_air
#undef P_BED_SENSOR_MIX
#define P_BED_SENSOR_MIX    k.bed_mix
#undef P_BED_SENSOR_TAU
#define P_BED_SENSOR_TAU    k.bed_tau
#include "plant-thermal.c"

static uint64_t rng;

static double pick(double lo, double hi)
{
    rng = rng * 6364136223846793005ull + 1442695040888963407ull;
    return lo + (hi - lo) * (rng >> 11) * 0x1p-53;
}

static bool bed;

static double part(const PlantThermal *t)
{
    return bed ? t->bed_plate : t->block;
}

static double run(PlantThermal *t, bool on, double seconds)
{
    double peak = part(t);

    for (int i = 0; i < lrint(seconds * 100); i++) {
        plant_switch_set(bed ? &t->bed : &t->hot, on,
                         t->next_tick - THERMAL_TICK_NS);
        plant_thermal_tick(t);
        peak = MAX(peak, part(t));
    }
    return peak;
}

/* Klipper's relay test: samples every 0.3 s, output 0.3 s later. */
static bool relay(PlantThermal *t, double target, double *tu, double *swing)
{
    double last_t[2] = { 0 }, ext = -1e9, prev = 0, at = 0;
    double *seen = bed ? &t->bed_sensor : &t->hot_sensor;
    bool heating = true, out = true;
    int peaks = 0;

    for (int i = 0; i < 1500; i++) {
        bool next = heating;

        run(t, out, 0.3);
        out = heating;
        if (heating ? *seen >= target : *seen <= target - 5) {
            next = !heating;
        }
        if (next != heating) {
            if (++peaks == 10) {
                *tu = at - last_t[peaks % 2];
                *swing = fabs(ext - prev);
                return true;
            }
            last_t[peaks % 2] = at;
            prev = ext;
            ext = next ? 1e9 : -1e9;
            heating = next;
        }
        if (heating ? *seen < ext : *seen > ext) {
            ext = *seen;
            at = i * 0.3;
        }
    }
    return false;
}

int main(int argc, char **argv)
{
    int samples = atoi(argv[3]);

    bed = !strcmp(argv[1], "bed");
    rng = strtoull(argv[2], NULL, 10) * 0x9e3779b97f4a7c15ull;
    while (samples--) {
        const double target = bed ? 60 : 220;
        double tu, swing, total, up = 0, before, heating, hold, end;
        PlantThermal t, u;

        k.w = pick(35, 80);
        k.tcr = pick(0, 1) < 0.5 ? pick(0, 0.0004) : pick(0.0004, 0.004);
        k.block = pick(1.5, 20);
        k.nozzle = pick(0.5, 5);
        k.link = pick(0.5, 4);
        k.brk = pick(0.01, 0.08);
        k.air = pick(0.01, 0.08);
        k.rad = pick(1e-4, 2.5e-3);
        k.tau = pick(0.3, 10);
        k.bed_mix = pick(0, 1);
        k.tune = bed ? pick(50, 100) : pick(200, 280);
        k.bed_w = pick(120, 320);
        k.bed_h = pick(20, 400);
        k.bed_p = pick(250, 900);
        k.bed_link = pick(3, 90);
        k.bed_air = pick(0.6, 2.4);
        k.bed_tau = pick(0.3, 8);

        plant_thermal_init(&t, 0);
        t.fan_break = 1;
        for (total = 0; part(&t) < target && total < 400; total += 0.5) {
            run(&t, true, 0.5);
            up += part(&t) < (bed ? 60 : 200) ? 0.5 : 0;
        }
        if (total >= 400) {
            continue;       /* cannot hold a print temperature */
        }
        if (!relay(&t, k.tune, &tu, &swing)) {
            tu = swing = 0;
        }
        plant_thermal_init(&t, 0);
        t.fan_break = 1;
        before = run(&t, true, 202);
        plant_thermal_init(&t, 0);
        t.fan_break = 1;
        while (part(&t) < target - 15) {
            run(&t, true, 0.1);
        }
        u = t;
        heating = run(&u, true, 200);
        while (part(&t) < target) {
            run(&t, true, 0.1);
        }
        hold = run(&t, true, 4);
        end = run(&t, true, 1500);
        printf("%.1f,%.1f,%.1f,%.1f,%.1f,%.1f,%.1f,%.5f,%.4f,%.1f,%.1f\n",
               tu, swing, up, before,
               heating, hold, end, bed ? 0 : k.tcr, bed ? 0 : k.rad * 1e3,
               bed ? k.bed_w : k.w, bed ? k.bed_h + k.bed_p : k.block);
    }
    return 0;
}
