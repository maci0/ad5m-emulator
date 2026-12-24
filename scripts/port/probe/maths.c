/*
 * Runs the plant models with this system's compiler and maths library and
 * prints one line per result. Equal lines on two systems: equal results.
 * Usage: maths [FILE]    FILE gets each temperature where the converter's
 *                        reading changes, as hexadecimal doubles
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include <inttypes.h>
#include <math.h>
#include "plant.h"

#define FNV 14695981039346656037ull

static uint64_t hash(uint64_t h, const void *p, size_t n)
{
    for (const uint8_t *b = p; n--; b++) {
        h = (h ^ *b) * 1099511628211ull;
    }
    return h;
}

/* As n32_adc_done() turns it into a reading. */
static uint32_t reading(double celsius)
{
    return plant_thermistor_ratio(celsius, false, false) * 4095.0 + 0.5;
}

/* The highest double below which the reading is above v. */
static double edge(uint32_t v)
{
    double lo = -300, hi = 3000;

    for (;;) {
        double mid = lo + (hi - lo) / 2;

        if (mid <= lo || mid >= hi) {
            return hi;
        }
        if (reading(mid) > v) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
}

static void thermistor(FILE *out)
{
    uint64_t exact = FNV, read = FNV, edges = FNV, x = 88172645463325252ull;

    for (int i = 0; i < 20000000; i++) {
        double c, r;
        uint32_t v;

        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        c = (x >> 11) * 0x1p-53 * 700 - 50;
        r = plant_thermistor_ratio(c, false, false);
        v = r * 4095.0 + 0.5;
        exact = hash(exact, &r, sizeof(r));
        read = hash(read, &v, sizeof(v));
    }
    for (uint32_t v = reading(3000); v < reading(-300); v++) {
        double e = edge(v);

        edges = hash(edges, &e, sizeof(e));
        if (out) {
            fprintf(out, "%" PRIu32 " %a\n", v, e);
        }
    }
    printf("thermistor exact    %016" PRIx64 "\n", exact);
    printf("thermistor readings %016" PRIx64 "\n", read);
    printf("thermistor edges    %016" PRIx64 "\n", edges);
}

static void microsteps(void)
{
    uint64_t h = FNV;
    PlantMotor m = { 0 };
    Tmc2209 t;

    tmc2209_init(&t, 0);
    for (t.mscnt = 0; t.mscnt < 1024; t.mscnt++) {
        tmc2209_live(&t, &m, false, 0.01, 0);
        h = hash(h, &t.reg[0x6b], 4);
    }
    printf("driver currents     %016" PRIx64 "\n", h);
}

/* The whole struct counts: padding stays zero, so a hash compares layout too. */
static void motion(void)
{
    static PlantMotion p;
    static Adxl345 a;
    PlantMotionOps ops = { 0 };
    uint64_t h = FNV, ah = FNV, x = 1;
    int64_t now = 0;

    memset(&p, 0, sizeof(p));
    plant_motion_init(&p, 0);
    adxl345_init(&a);
    for (int i = 0; i < NUM_MOTORS; i++) {
        p.m[i].current_run = p.m[i].current_hold = 0.9;
        plant_motion_enable(&p, i, true, true);
    }
    for (int i = 0; i < 400000; i++) {
        int k;

        x = x * 6364136223846793005ull + 1442695040888963407ull;
        k = (x >> 60) & 3;
        now += 20000 + (x >> 50);
        plant_motion_advance(&p, now, &ops);
        plant_motion_dir(&p, k, (i / 5000 + k) & 1);
        plant_motion_step(&p, k, i & 1, now);
        adxl345_tick(&a, &p);
        if (i % 1000 == 0) {
            h = hash(h, &p, sizeof(p));
            ah = hash(ah, a.g, sizeof(a.g));
        }
    }
    printf("motion              %016" PRIx64 "\n", h);
    printf("acceleration        %016" PRIx64 "\n", ah);
}

static void heat(void)
{
    static PlantThermal t;
    static PlantSensors s;
    uint64_t h = FNV;

    plant_thermal_init(&t, 0);
    plant_sensors_init(&s, 0);
    for (int i = 0; i < 200000; i++) {
        int64_t now = t.next_tick;

        plant_switch_set(&t.hot, reading(t.hot_sensor) > 260, now - 3000000);
        plant_switch_set(&t.bed, t.bed_sensor < 60, now - 7000000);
        t.fan_part = (i / 1000 % 8) / 7.0;
        t.filament += 0.05;
        plant_thermal_tick(&t);
        plant_sensors_tick(&s, now, i & 4096, 0);
        if (i % 100 == 0) {
            h = hash(h, &t, sizeof(t));
            h = hash(h, &s, sizeof(s));
        }
    }
    printf("heat and sensors    %016" PRIx64 "\n", h);
}

int main(int argc, char **argv)
{
    FILE *out = argc > 1 ? fopen(argv[1], "wb") : NULL;

    printf("sizes %zu %zu %zu %zu %zu\n", sizeof(PlantMotion),
           sizeof(PlantThermal), sizeof(PlantSensors), sizeof(Adxl345),
           sizeof(Tmc2209));
    microsteps();
    motion();
    heat();
    thermistor(out);
    return out && fclose(out);
}
