/*
 * Standalone fake twin region writer for testing bridge, recorder, and UI
 * before the full QEMU machine is ready.
 *
 * Usage: ./fake-twin --twin PATH [--hz 60] [--duration-s 0]
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#include "twin_state.h"

static volatile sig_atomic_t g_stop = 0;

static void on_sig(int sig)
{
    (void)sig;
    g_stop = 1;
}

static uint32_t align_up(uint32_t v, uint32_t align)
{
    return (v + align - 1u) & ~(align - 1u);
}

int main(int argc, char **argv)
{
    const char *path = NULL;
    int hz = 60;
    double duration_s = 0.0;
    uint32_t features = AD5M_FEATURE_RESTART | AD5M_FEATURE_HARDWARE;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--twin") == 0 && i + 1 < argc) {
            path = argv[++i];
        } else if (strcmp(argv[i], "--hz") == 0 && i + 1 < argc) {
            hz = atoi(argv[++i]);
        } else if (strcmp(argv[i], "--duration-s") == 0 && i + 1 < argc) {
            duration_s = atof(argv[++i]);
        } else if (strcmp(argv[i], "--features") == 0 && i + 1 < argc) {
            features = (uint32_t)atoi(argv[++i]);
        }
    }
    if (!path) {
        fprintf(stderr, "usage: fake-twin --twin PATH [--hz 60] [--duration-s 0] [--features 5]\n");
        return 2;
    }
    if (hz < 1) {
        hz = 1;
    }

    signal(SIGINT, on_sig);
    signal(SIGTERM, on_sig);

    int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
    if (fd < 0) {
        perror("open");
        return 1;
    }
    if (ftruncate(fd, AD5M_TWIN_REGION_SIZE) != 0) {
        perror("ftruncate");
        close(fd);
        return 1;
    }

    /* The file is new, so all of it reads as zero. */
    uint8_t *base = mmap(NULL, AD5M_TWIN_REGION_SIZE,
                         PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (base == MAP_FAILED) {
        perror("mmap");
        close(fd);
        return 1;
    }

    uint32_t off = align_up(sizeof(Ad5mTwinHeader), 64);
    uint32_t off_state = off;
    off += align_up(sizeof(Ad5mTwinState), 64);
    uint32_t off_mmio_count = off;
    off += align_up(sizeof(Ad5mMmioCount) * AD5M_MMIO_REGIONS, 64);
    uint32_t off_mmio_desc = off;
    off += align_up(sizeof(Ad5mMmioDesc) * AD5M_MMIO_REGIONS, 64);
    uint32_t off_dram_heat = off;
    off += align_up(AD5M_DRAM_PAGES, 64);
    uint32_t off_dep_ring = off;
    off += align_up(sizeof(Ad5mDepRecord) * AD5M_DEP_RING_LEN, 64);
    uint32_t off_uart_ring = off;
    off += align_up(sizeof(Ad5mUartRecord) * AD5M_UART_RING_LEN, 64);
    uint32_t off_mmio_ring = off;
    off += align_up(sizeof(Ad5mMmioRecord) * AD5M_MMIO_RING_LEN, 64);
    uint32_t off_cmd_ring = off;
    off += align_up(sizeof(Ad5mCmdRecord) * AD5M_CMD_RING_LEN, 64);
    uint32_t off_fb = off;

    if (off_fb + (uint32_t)(AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4) > AD5M_TWIN_REGION_SIZE) {
        fprintf(stderr, "layout overflow: %u\n", off_fb);
        return 1;
    }

    Ad5mTwinHeader *hdr = (Ad5mTwinHeader *)base;
    hdr->abi = AD5M_TWIN_ABI;
    hdr->region_size = AD5M_TWIN_REGION_SIZE;
    hdr->off_state = off_state;
    hdr->off_mmio_count = off_mmio_count;
    hdr->off_mmio_desc = off_mmio_desc;
    hdr->off_dram_heat = off_dram_heat;
    hdr->off_dep_ring = off_dep_ring;
    hdr->off_uart_ring = off_uart_ring;
    hdr->off_mmio_ring = off_mmio_ring;
    hdr->off_cmd_ring = off_cmd_ring;
    hdr->off_fb = off_fb;
    /* Last, as twin.c does. */
    __atomic_store_n(&hdr->magic, AD5M_TWIN_MAGIC, __ATOMIC_RELEASE);

    Ad5mMmioDesc *desc = (Ad5mMmioDesc *)(base + off_mmio_desc);
    strncpy(desc[0].name, "PIO", sizeof(desc[0].name) - 1);
    desc[0].base = 0x02000000u;
    desc[0].size = 0x400u;
    desc[0].core = 0;
    desc[0].flags = 0;
    strncpy(desc[1].name, "UART3", sizeof(desc[1].name) - 1);
    desc[1].base = 0x02500c00u;
    desc[1].size = 0x400u;
    desc[1].core = 0;
    desc[1].flags = 0;

    Ad5mTwinState *st = (Ad5mTwinState *)(base + off_state);
    Ad5mMmioCount *mc = (Ad5mMmioCount *)(base + off_mmio_count);
    uint8_t *heat = base + off_dram_heat;
    Ad5mDepRecord *dep_ring = (Ad5mDepRecord *)(base + off_dep_ring);
    Ad5mUartRecord *uart_ring = (Ad5mUartRecord *)(base + off_uart_ring);
    Ad5mMmioRecord *mmio_ring = (Ad5mMmioRecord *)(base + off_mmio_ring);
    Ad5mCmdRecord *cmd_ring = (Ad5mCmdRecord *)(base + off_cmd_ring);
    uint32_t *fb = (uint32_t *)(base + off_fb);

    uint32_t dep_head = 0;
    uint32_t uart_head = 0;
    uint32_t mmio_head = 0;
    uint32_t cmd_tail = 0;
    uint32_t fb_seq = 0;
    uint64_t tick = 0;
    uint64_t period_ns = 1000000000ull / (uint64_t)hz;

    while (!g_stop) {
        double t = (double)tick / (double)hz;
        if (duration_s > 0.0 && t >= duration_s) {
            break;
        }

        double angle = t * 1.2;
        double x = 20.0 * cos(angle);
        double y = 20.0 * sin(angle);
        double z = 0.2 + 0.2 * floor(t / 5.0);

        /* Process commands from consumer */
        uint32_t cmd_head = __atomic_load_n(&st->cmd_head, __ATOMIC_ACQUIRE);
        uint32_t faults = st->faults;
        uint32_t inputs = st->inputs;
        float ambient = st->temp_ambient > 0.0f ? st->temp_ambient : 22.0f;
        while (cmd_tail != cmd_head) {
            Ad5mCmdRecord *c = &cmd_ring[cmd_tail & (AD5M_CMD_RING_LEN - 1)];
            if (c->op == AD5M_CMD_FAULT) {
                if (c->arg1) {
                    faults |= c->arg0;
                } else {
                    faults &= ~c->arg0;
                }
            } else if (c->op == AD5M_CMD_INPUT) {
                if (c->arg1) {
                    inputs |= c->arg0;
                } else {
                    inputs &= ~c->arg0;
                }
            } else if (c->op == AD5M_CMD_AMBIENT) {
                ambient = c->farg0;
            }
            cmd_tail++;
        }

        /* Emit one deposition record per tick */
        Ad5mDepRecord *dr = &dep_ring[dep_head & (AD5M_DEP_RING_LEN - 1)];
        dr->x = (float)x;
        dr->y = (float)y;
        dr->z = (float)z;
        dr->e_mm = 0.05f;
        dr->dt_s = 1.0f / (float)hz;
        dr->temp_c = 210.0f;
        dr->vtime_ms = (uint32_t)(t * 1000.0);
        dr->flags = AD5M_DEP_EXTRUDE;
        dr->fan = 32768;
        dep_head++;

        /* Emit one UART byte occasionally */
        if ((tick % 10) == 0) {
            Ad5mUartRecord *ur = &uart_ring[uart_head & (AD5M_UART_RING_LEN - 1)];
            ur->vtime_us = (uint32_t)(t * 1e6);
            ur->port = 3;
            ur->dir = 0;
            ur->byte = (uint8_t)('A' + (tick / 10) % 26);
            ur->pad = 0;
            uart_head++;
        }

        /* Emit one MMIO record occasionally */
        if ((tick % 15) == 0) {
            Ad5mMmioRecord *mr = &mmio_ring[mmio_head & (AD5M_MMIO_RING_LEN - 1)];
            mr->vtime_us = (uint32_t)(t * 1e6);
            mr->addr = 0x02000040u;
            mr->value = (uint32_t)tick;
            mr->core = 0;
            mr->is_write = 1;
            mr->size = 4;
            mr->region = 0;
            mmio_head++;
            mc[0].writes++;
        }

        /* Update a small band of the framebuffer every 6 ticks */
        if ((tick % 6) == 0) {
            uint32_t row = (uint32_t)((tick / 6) % AD5M_FB_HEIGHT);
            uint32_t color = 0x002266ccu ^ (uint32_t)(tick * 0x010101u);
            for (uint32_t col = 0; col < 160; col++) {
                fb[row * AD5M_FB_WIDTH + col] = color;
            }
            fb_seq++;
        }

        heat[tick % AD5M_DRAM_PAGES] = (uint8_t)(tick & 0xffu);

        /* Seqlock write */
        uint32_t seq = st->seq + 1u;
        __atomic_store_n(&st->seq, seq, __ATOMIC_RELEASE);
        st->boot_stage = AD5M_STAGE_KLIPPER;
        st->vtime_ns = tick * period_ns;
        st->insns_total = tick * 100000ull;
        st->motor_steps[0] = (int64_t)(x * 80.0);
        st->motor_steps[1] = (int64_t)(y * 80.0);
        st->motor_steps[2] = (int64_t)(z * 400.0);
        st->motor_steps[3] = (int64_t)(tick * 4);
        st->motor_enabled = 0x0fu;
        st->pos_x = x;
        st->pos_y = y;
        st->pos_z = z;
        st->filament_mm = (double)tick * 0.05;
        st->temp_hotend = 210.0f;
        st->temp_bed = 60.0f;
        st->temp_chamber = 32.0f;
        st->temp_ambient = ambient;
        st->duty_hotend = 0.42f;
        st->duty_bed = 0.25f;
        st->power_w = 115.0f;
        st->fan_part = 0.5f;
        st->fan_heatbreak = 1.0f;
        /* No field stays zero, so a test can tell a lost field from a copy. */
        for (int m = 0; m < 4; m++) {
            st->motor_step_hz[m] = (float)(1000 * (m + 1)) + (float)tick;
            st->motor_current_a[m] = 0.5f + 0.1f * (float)m;
        }
        st->motor_stalled = 0x02u;
        st->fan_chamber = 0.4f;
        st->fan_internal = 0.3f;
        st->fan_external = 0.2f;
        st->fan_pcb = 0.1f;
        st->servo_deg = 10.0f;
        st->weight_g = 142.5f + (float)t;
        st->tvoc_ppm = 12.0f;
        st->accel_g[0] = (float)cos(angle);
        st->accel_g[1] = (float)sin(angle);
        st->accel_g[2] = 1.0f;
        st->buzzer_hz = 440.0f;
        st->dep_dropped = 3u;
        st->led_chamber = 1.0f;
        st->lcd_backlight = 0.8f;
        st->inputs = inputs;
        st->faults = faults;
        st->fb_seq = fb_seq;
        st->dep_head = dep_head;
        st->uart_head = uart_head;
        st->mmio_head = mmio_head;
        st->cmd_tail = cmd_tail;
        st->features = features;
        /* Half a second at each speed, so that the values change. */
        st->cpu_khz = tick / 30 % 2 ? 1392000u : 1008000u;
        st->emmc_khz = tick / 30 % 2 ? 100000u : 25000u;
        st->emmc_mode = tick / 30 % 2 ? AD5M_EMMC_HS200 : AD5M_EMMC_HS52;
        st->temp_soc = 45.0f + (float)(tick % 200) * 0.1f;
        __atomic_store_n(&st->seq, seq + 1u, __ATOMIC_RELEASE);

        tick++;
        struct timespec ts;
        ts.tv_sec = (time_t)(period_ns / 1000000000ull);
        ts.tv_nsec = (long)(period_ns % 1000000000ull);
        nanosleep(&ts, NULL);
    }

    munmap(base, AD5M_TWIN_REGION_SIZE);
    close(fd);
    return 0;
}
