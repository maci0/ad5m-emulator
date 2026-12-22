/*
 * ADXL345 accelerometer on the toolhead, SPI mode 3, bit-banged by
 * spi_software.c. Registers follow Klipper extras/adxl345.py, sensor_adxl345.c
 * and the Analog Devices datasheet rev. G.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include <math.h>
#include "plant.h"

enum {
    DEVID = 0x00, BW_RATE = 0x2c, POWER_CTL = 0x2d, INT_SOURCE = 0x30,
    DATA_FORMAT = 0x31, DATAX0 = 0x32, DATAZ1 = 0x37, FIFO_CTL = 0x38,
    FIFO_STATUS = 0x39,
};

#define G_MM_S2     9806.65
#define NOISE_G     0.0045      /* about 1.1 LSB rms, datasheet table 1 */

void adxl345_init(Adxl345 *a)
{
    memset(a, 0, sizeof(*a));
    a->reg[DEVID] = 0xe5;
    a->reg[BW_RATE] = 0x0a;
    a->noise = 0x5eed1234;
    a->cs = a->sclk = true;
    a->miso = true;
    a->g[2] = 1;
}

bool adxl345_measuring(const Adxl345 *a)
{
    return a->reg[POWER_CTL] & 0x08;
}

/* Sum of four uniform values: close to normal, variance 1/3. */
static double noise(Adxl345 *a)
{
    double sum = 0;

    for (int i = 0; i < 4; i++) {
        a->noise ^= a->noise << 13;
        a->noise ^= a->noise >> 17;
        a->noise ^= a->noise << 5;
        sum += a->noise / 4294967296.0 - 0.5;
    }
    return sum * 1.7320508;
}

static int16_t to_raw(const Adxl345 *a, double g)
{
    unsigned range = a->reg[DATA_FORMAT] & 3;
    bool full = a->reg[DATA_FORMAT] & 0x08;
    double lsb = full ? 256 : 256 >> range;
    int limit = full ? 512 << range : 512;

    return MIN(MAX(lrint(g * lsb), -limit), limit - 1);
}

void adxl345_tick(Adxl345 *a, const PlantMotion *p)
{
    unsigned rate = a->reg[BW_RATE] & 0xf;
    int16_t s[3];

    a->g[0] = p->rx.acc / G_MM_S2;
    a->g[1] = p->ry.acc / G_MM_S2;
    a->g[2] = 1;
    /* Rate code 15 is 3200 Hz, each step down halves it. */
    if (!adxl345_measuring(a) || ++a->divider < 1u << (15 - rate)) {
        return;
    }
    a->divider = 0;
    for (int i = 0; i < 3; i++) {
        s[i] = to_raw(a, a->g[i] + NOISE_G * noise(a));
    }
    if (!(a->reg[FIFO_CTL] & 0xc0)) {   /* bypass */
        memcpy(a->fifo[0], s, sizeof(s));
        a->head = 0;
        a->count = 1;
        return;
    }
    if (a->count == 32) {
        if ((a->reg[FIFO_CTL] & 0xc0) == 0x40) {
            return;                     /* FIFO mode stops when full */
        }
        a->head = (a->head + 1) % 33;   /* stream mode drops the oldest */
        a->count--;
    }
    memcpy(a->fifo[(a->head + a->count) % 33], s, sizeof(s));
    a->count++;
}

static uint8_t reg_read(Adxl345 *a, uint8_t r)
{
    if (r == DATAX0 && a->count) {
        /* The first data byte takes a sample; the others belong to it. */
        memcpy(a->out, a->fifo[a->head], sizeof(a->out));
        a->head = (a->head + 1) % 33;
        a->count--;
    }
    if (r >= DATAX0 && r <= DATAZ1) {
        uint16_t v = a->out[(r - DATAX0) / 2];

        return (r - DATAX0) & 1 ? v >> 8 : v;
    }
    switch (r) {
    case FIFO_STATUS:
        return a->count;
    case INT_SOURCE:
        return a->count ? 0x80 : 0;
    default:
        return a->reg[r];
    }
}

static void reg_write(Adxl345 *a, uint8_t r, uint8_t v)
{
    if (r < 0x1d || r == INT_SOURCE || (r >= DATAX0 && r <= DATAZ1) ||
        r == FIFO_STATUS) {
        return;
    }
    if (r == POWER_CTL && !adxl345_measuring(a)) {
        a->divider = 0;
    }
    if (r == FIFO_CTL && !(v & 0xc0)) {
        a->count = 0;                   /* bypass clears the FIFO */
    }
    a->reg[r] = v;
}

void adxl345_cs(Adxl345 *a, bool level)
{
    a->cs = level;
    a->bits = 0;
    a->have_cmd = false;
    a->miso = true;                     /* released, pulled up */
}

/* Data changes on the falling edge and is sampled on the rising edge. */
void adxl345_sclk(Adxl345 *a, bool level)
{
    bool edge = level != a->sclk;

    a->sclk = level;
    if (a->cs || !edge) {
        return;
    }
    if (!level) {
        if (a->bits == 0 && a->have_cmd && a->read) {
            a->shift_out = reg_read(a, a->addr);
        }
        a->miso = a->have_cmd && a->read ? a->shift_out >> 7 : false;
        a->shift_out <<= 1;
        return;
    }
    a->shift_in = (a->shift_in << 1) | a->mosi;
    if (++a->bits < 8) {
        return;
    }
    a->bits = 0;
    if (!a->have_cmd) {
        a->have_cmd = true;
        a->read = a->shift_in & 0x80;
        a->multi = a->shift_in & 0x40;
        a->addr = a->shift_in & 0x3f;
        return;
    }
    if (!a->read) {
        reg_write(a, a->addr, a->shift_in);
    }
    if (a->multi) {
        a->addr = (a->addr + 1) & 0x3f;
    }
}
