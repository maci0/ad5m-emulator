/*
 * AD5M plant: fans, light, flap servo, load cell board and air sensor.
 *
 * What the stock mainboard firmware really does (ad5m-decomp
 * lab/mcu-rebrew/src/mcu: ff_uart_dma.c, ff_gpio_write.c, thermocouple.c,
 * buttons.c): the MAX31856 and MAX31865 of the config do not exist. A load
 * cell board answers on UART5 and an air sensor talks on UART4, both 9600 8N1,
 * and the firmware dresses their values up as the two SPI chips.
 *
 *   level_h1 = 1     sends "H1 ", tare. The reply sets the check_level flag.
 *   level_h2 = 1     sends "H2 S500 ". Taken as calibration with 500 g.
 *   level_h3 = 1     sends "H3 S200 ". Taken as the trip weight of PB4.
 *   every 200 ms     sends "H7 ", read the weight, once a reply has come in.
 *   level_clear = 1  clears the check_level flag inside the MCU.
 *
 * The firmware does not wait for an answer before the next request, and it reads
 * only the first reply of a burst. An H1 within about 20 ms after an H7 is
 * therefore lost. The stock UI repeats it, up to 20 times.
 *
 * Requests are always ten bytes, with leftovers after the text. The parser
 * needs "H7" or "H1" at offset 8 of a reply and takes the second number after
 * it as grams. The first eight bytes and the other two numbers are guesses.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include <math.h>
#include "plant.h"

#define DT              (THERMAL_TICK_NS * 1e-9)
#define LOADCELL_FRAME  10

void plant_sensors_init(PlantSensors *s, int64_t now)
{
    memset(s, 0, sizeof(*s));
    for (int i = 0; i < NUM_LOADS; i++) {
        s->hw_duty[i] = -1;
        s->load[i].since = now;
    }
    s->servo_target = s->servo_deg = 90;    /* cfg initial_angle */
    s->tvoc_ppb = P_TVOC_CLEAN_PPB;
    s->trip_g = P_PROBE_TRIP_G;
    s->next_air_ns = now + 1000000000;
}

void plant_sensors_tick(PlantSensors *s, int64_t end, bool printing,
                        uint32_t faults)
{
    double step = P_SERVO_DEG_S * DT;
    double air;

    for (int i = 0; i < NUM_LOADS; i++) {
        double want, duty = s->load[i].duty;

        plant_switch_take(&s->load[i], end, THERMAL_TICK_NS);
        if (s->hw_duty[i] >= 0) {
            /* The timer owns the pin, its GPIO level means nothing. */
            s->load[i].duty = duty + (s->hw_duty[i] - duty) *
                               DT / P_DUTY_TAU;
        }
        want = s->load[i].duty;
        if (i == FAN_BREAK && (faults & AD5M_FAULT_FAN_HEATBREAK_DEAD)) {
            want = 0;
        }
        s->speed[i] += (want - s->speed[i]) * DT / P_FAN_TAU;
    }
    s->servo_deg += MIN(MAX(s->servo_target - s->servo_deg, -step), step);
    air = P_TVOC_CLEAN_PPB + (printing ? P_TVOC_PRINT_PPB : 0) *
          (1 - 0.7 * MAX(s->speed[FAN_INTERNAL], s->speed[FAN_EXTERNAL]));
    s->tvoc_ppb += (air - s->tvoc_ppb) * DT / P_TVOC_TAU;
}

void plant_servo_width(PlantSensors *s, double seconds)
{
    if (seconds >= P_SERVO_MIN_S * 0.8 && seconds <= P_SERVO_MAX_S * 1.2) {
        s->servo_target = MIN(MAX((seconds - P_SERVO_MIN_S) /
                                  (P_SERVO_MAX_S - P_SERVO_MIN_S), 0), 1) * 180;
    }
}

void plant_servo_pin(PlantSensors *s, bool level, int64_t now)
{
    if (level) {
        s->servo_rise = now;
    } else if (s->servo_rise) {
        plant_servo_width(s, (now - s->servo_rise) * 1e-9);
        s->servo_rise = 0;
    }
}

double plant_weight(const PlantSensors *s, double load_g)
{
    return load_g - s->tare_g;
}

bool plant_probe_update(PlantSensors *s, double load_g)
{
    double w = plant_weight(s, load_g);

    if (w >= s->trip_g) {
        s->probe = true;
    } else if (w < MIN(P_PROBE_CLEAR_G, s->trip_g * 0.75)) {
        s->probe = false;
    }
    return s->probe;
}

bool plant_loadcell_rx(PlantSensors *s, uint8_t byte, double load_g)
{
    PlantSerialTx *tx = &s->cell_tx;
    unsigned grams = MIN(MAX(lrint(plant_weight(s, load_g)), 0), 65535);
    unsigned value;

    if (s->cmd_len == 0 && byte != 'H') {
        return false;           /* wait for the start of a request */
    }
    s->cmd[s->cmd_len++] = byte;
    if (s->cmd_len < LOADCELL_FRAME) {
        return false;
    }
    s->cmd_len = 0;
    switch (s->cmd[1]) {
    case '1':
        s->tare_g = load_g;
        snprintf(tx->buf, sizeof(tx->buf), "echo:ok H1 0\r\n");
        break;
    case '3':
        /* "H3 S200 " */
        value = 0;
        for (int i = 4; i < LOADCELL_FRAME && s->cmd[i] >= '0' &&
             s->cmd[i] <= '9'; i++) {
            value = value * 10 + s->cmd[i] - '0';
        }
        if (value) {
            s->trip_g = value;
        }
        /* fall through */
    case '2':
        snprintf(tx->buf, sizeof(tx->buf), "echo:ok H%c 0\r\n", s->cmd[1]);
        break;
    case '7':
        snprintf(tx->buf, sizeof(tx->buf), "echo:ok H7 %u %u %u\r\n",
                 (unsigned)MIN(lrint(load_g), 65535), grams,
                 (unsigned)lrint(s->trip_g));
        break;
    default:
        return false;
    }
    tx->len = strlen(tx->buf);
    tx->pos = 0;
    return true;
}

/*
 * One frame a second in the format uart4 checks: nine bytes, value in bytes 4
 * and 5, checksum -(sum of bytes 1 to 7). The rest follows Winsen electro-
 * chemical modules (0xff start, unit ppb, full scale), which use that format.
 */
void plant_air_frame(PlantSensors *s)
{
    unsigned v = MIN(MAX(lrint(s->tvoc_ppb), 0), 20470);
    uint8_t f[9] = { 0xff, 0x17, 0x04, 0x00, v >> 8, v, 0x13, 0x88 };

    for (int i = 1; i < 8; i++) {
        f[8] -= f[i];
    }
    memcpy(s->air_tx.buf, f, sizeof(f));
    s->air_tx.len = sizeof(f);
    s->air_tx.pos = 0;
}
