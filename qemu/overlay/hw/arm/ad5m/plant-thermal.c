/*
 * AD5M plant: heater block, nozzle, heatbreak, bed and chamber.
 *
 * Lumped masses stepped every 10 ms of virtual time. Heater power is the exact
 * on time of the pin inside each step, so software PWM costs nothing extra.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include <math.h>
#include "plant.h"

#define DT  (THERMAL_TICK_NS * 1e-9)

/* Stefan-Boltzmann, W/K^4 for an effective area (emissivity included). */
static double radiated(double area, double part, double air)
{
    double a = part + 273.15, b = air + 273.15;

    return 5.670e-8 * area * (a * a * a * a - b * b * b * b);
}

void plant_switch_set(PlantSwitch *s, bool on, int64_t now)
{
    if (s->on && now > s->since) {
        s->on_ns += now - s->since;
    }
    s->on = on;
    s->since = MAX(now, s->since);
}

/* Close the interval of length len ending at end. Returns the on fraction. */
double plant_switch_take(PlantSwitch *s, int64_t end, int64_t len)
{
    double frac;

    plant_switch_set(s, s->on, end);
    frac = MIN((double)s->on_ns / len, 1);
    s->on_ns = 0;
    s->duty += (frac - s->duty) * (len * 1e-9) / P_DUTY_TAU;
    return frac;
}

void plant_thermal_soak(PlantThermal *t, double celsius)
{
    t->ambient = t->chamber = celsius;
    t->block = t->nozzle = t->brk = t->hot_sensor = celsius;
    t->bed_heater = t->bed_plate = t->bed_sensor = celsius;
}

void plant_thermal_init(PlantThermal *t, int64_t now)
{
    memset(t, 0, sizeof(*t));
    plant_thermal_soak(t, P_AMBIENT);
    t->hot_power = t->hot_mass = t->bed_power = t->bed_mass = 1;
    t->hot_loose = t->bed_loose = -1;
    t->hot.since = t->bed.since = now;
    t->next_tick = now - now % THERMAL_TICK_NS + THERMAL_TICK_NS;
}

static double looseness(const PlantThermal *t, double set, uint32_t bit)
{
    return set < 0 && (t->faults & bit) ? 0 : set;
}

static double sensor_step(double sensor, double part, double air, double loose,
                          double tau)
{
    double seen = loose < 0 ? part : air + loose * (part - air);

    return sensor + (seen - sensor) * DT / (loose < 0 ? tau : P_LOOSE_TAU);
}

void plant_thermal_tick(PlantThermal *t)
{
    double hot = plant_switch_take(&t->hot, t->next_tick, THERMAL_TICK_NS);
    double bed = plant_switch_take(&t->bed, t->next_tick, THERMAL_TICK_NS);
    double air = t->chamber;
    double bed_seen = t->bed_plate + P_BED_SENSOR_MIX *
                      (t->bed_heater - t->bed_plate);
    double bn = P_BLOCK_NOZZLE * (t->block - t->nozzle);
    double bb = P_BLOCK_BREAK * (t->block - t->brk);
    double hp = P_BED_LINK * (t->bed_heater - t->bed_plate);
    double bed_air = P_BED_AIR * (t->bed_plate - air) +
                     P_BED_UNDER_AIR * (t->bed_heater - air);
    double hot_air = P_BLOCK_AIR * (t->block - air) +
                     radiated(P_BLOCK_RAD, t->block, air);
    double noz_air = (P_NOZZLE_AIR + P_NOZZLE_PART_FAN * t->fan_part) *
                     (t->nozzle - air);
    double brk_air = (P_BREAK_AIR + P_BREAK_FAN * t->fan_break) *
                     (t->brk - air);
    double melt = MAX(t->filament - t->last_filament, 0) * P_FILAMENT_CP *
                  (t->nozzle - t->ambient);
    double loss = P_CHAMBER_LOSS + (t->door_open ? P_CHAMBER_DOOR : 0) +
                  (t->lid_open ? P_CHAMBER_LID : 0) +
                  P_CHAMBER_FAN * t->fan_chamber;

    t->last_filament = t->filament;
    if (t->faults & AD5M_FAULT_HEATER_HOTEND_STUCK_ON) {
        hot = 1;
    }
    if (t->faults & AD5M_FAULT_HEATER_HOTEND_DEAD) {
        hot = 0;
    }
    if (t->faults & AD5M_FAULT_HEATER_BED_DEAD) {
        bed = 0;
    }
    /* The element's resistance rises with temperature. */
    hot *= t->hot_power * P_HOTEND_W / (1 + P_HOTEND_TCR * (t->block - P_AMBIENT));
    bed *= t->bed_power * P_BED_W;
    t->block += (hot - bn - bb - hot_air) * DT /
                (P_BLOCK_C * t->hot_mass);
    t->nozzle += ((bn - noz_air) * DT - melt) /
                 (P_NOZZLE_C * t->hot_mass);
    t->brk += (bb - brk_air) * DT / P_BREAK_C;
    t->bed_heater += (bed - hp -
                      P_BED_UNDER_AIR * (t->bed_heater - air)) *
                     DT / (P_BED_HEATER_C * t->bed_mass);
    t->bed_plate += (hp - P_BED_AIR * (t->bed_plate - air)) *
                    DT / (P_BED_PLATE_C * t->bed_mass);
    t->chamber += (bed_air + hot_air + noz_air + brk_air + t->motor_w -
                   loss * (air - t->ambient)) * DT / P_CHAMBER_C;
    t->hot_sensor = sensor_step(t->hot_sensor, t->block, t->chamber,
                                looseness(t, t->hot_loose,
                                          AD5M_FAULT_THERM_HOTEND_LOOSE),
                                P_HOT_SENSOR_TAU);
    t->bed_sensor = sensor_step(t->bed_sensor, bed_seen, t->chamber,
                                looseness(t, t->bed_loose,
                                          AD5M_FAULT_THERM_BED_LOOSE),
                                P_BED_SENSOR_TAU);
    t->power_w += (hot + bed + (t->off ? 0 : P_ELECTRONICS_W) +
                   t->motor_w - t->power_w) * DT / P_DUTY_TAU;
    t->next_tick += THERMAL_TICK_NS;
}

/*
 * Steinhart-Hart through the three points of "Generic 3950" in Klipper
 * extras/temperature_sensors.cfg, solved as in extras/thermistor.py.
 */
double plant_thermistor_ohm(double celsius)
{
    static double c1, c2, c3;
    double inv_t, y, x;

    if (c3 == 0) {
        double i1 = 1 / (25 + 273.15), i2 = 1 / (150 + 273.15);
        double i3 = 1 / (250 + 273.15);
        double l1 = log(100000), l2 = log(1770), l3 = log(230);
        double i12 = i1 - i2, i13 = i1 - i3, l12 = l1 - l2, l13 = l1 - l3;
        double q12 = l1 * l1 * l1 - l2 * l2 * l2;
        double q13 = l1 * l1 * l1 - l3 * l3 * l3;

        c3 = (i12 - i13 * l12 / l13) / (q12 - q13 * l12 / l13);
        c2 = (i12 - c3 * q12) / l12;
        c1 = i1 - c2 * l1 - c3 * l1 * l1 * l1;
    }
    inv_t = 1 / (MAX(celsius, -200) + 273.15);
    y = (c1 - inv_t) / (2 * c3);
    x = sqrt(pow(c2 / (3 * c3), 3) + y * y);
    return exp(cbrt(x - y) - cbrt(x + y));
}

double plant_thermistor_ratio(double celsius, bool open, bool shorted)
{
    double r;

    if (shorted) {
        return 0;
    }
    if (open) {
        return 1;               /* only the pull-up is left */
    }
    r = plant_thermistor_ohm(celsius);
    return r / (r + P_PULLUP_OHM);
}
