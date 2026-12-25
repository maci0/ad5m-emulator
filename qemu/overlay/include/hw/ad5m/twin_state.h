/*
 * AD5M twin region: the only interface between the emulated printer and
 * anything that draws, records or controls it.
 *
 * Native: a file mapped MAP_SHARED (-machine ad5m,twin=PATH).
 * WASM:   a static buffer in the module heap; ad5m_twin_region() returns it.
 *
 * All integers are little-endian. Offsets in the header are relative to the
 * region base. web/src/twin/layout.gen.ts is generated from this file by
 * scripts/gen-twin-layout.ts; keep one field per line and no nested structs.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_AD5M_TWIN_STATE_H
#define HW_AD5M_TWIN_STATE_H

#include <stdint.h>

#define AD5M_TWIN_MAGIC        0x4d354441u /* "AD5M" */
#define AD5M_TWIN_ABI          1u
#define AD5M_TWIN_REGION_SIZE  (8u * 1024 * 1024)

#define AD5M_FB_WIDTH          800
#define AD5M_FB_HEIGHT         480

#define AD5M_DEP_RING_LEN      65536u /* records, power of two */
#define AD5M_UART_RING_LEN     65536u
#define AD5M_MMIO_RING_LEN     16384u
#define AD5M_CMD_RING_LEN      256u
#define AD5M_MMIO_REGIONS      256u
#define AD5M_DRAM_PAGES        4096u  /* 128 MiB in 32 KiB buckets */
#define AD5M_DRAM_PAGE_SIZE    32768u

/*
 * DRAM traffic, uint8_t[AD5M_DRAM_PAGES] at off_dram_heat: recent transfers per
 * block of 32 KiB. A count stops at 255 and halves every 500 ms of virtual
 * time, so a steady rate of n per second settles between n / 2 and n.
 *
 * Exact, one count per block and transfer:
 *   SMHC, EMAC  each descriptor and its data
 *   DMAC        each descriptor, and each piece of data the model moves at once
 *   USB hosts   each piece of data moved, at most a page of 4 KiB
 *   display     each visible layer, once per frame. The hardware reads the whole
 *               layer for every frame; the model skips rows that did not change.
 * Sampled, not a count of accesses:
 *   Cortex-A7   at each publication, the blocks of the program counter and of
 *               the stack pointer of each core that is not halted. Only with
 *               icount. Loads and stores elsewhere do not show.
 * Not covered: descriptors that the USB hosts poll, table walks of the IOMMU,
 * and G2D, video and audio, which have no working model.
 */

/* Written once at machine init. */
typedef struct Ad5mTwinHeader {
    uint32_t magic;
    uint32_t abi;
    uint32_t region_size;
    uint32_t off_state;
    uint32_t off_mmio_count;   /* Ad5mMmioCount[AD5M_MMIO_REGIONS] */
    uint32_t off_mmio_desc;    /* Ad5mMmioDesc[AD5M_MMIO_REGIONS] */
    uint32_t off_dram_heat;    /* uint8_t[AD5M_DRAM_PAGES], see above */
    uint32_t off_dep_ring;     /* Ad5mDepRecord[AD5M_DEP_RING_LEN] */
    uint32_t off_uart_ring;    /* Ad5mUartRecord[AD5M_UART_RING_LEN] */
    uint32_t off_mmio_ring;    /* Ad5mMmioRecord[AD5M_MMIO_RING_LEN] */
    uint32_t off_cmd_ring;     /* Ad5mCmdRecord[AD5M_CMD_RING_LEN] */
    uint32_t off_fb;           /* uint32_t xRGB[480][800], scanout copy */
} Ad5mTwinHeader;

/*
 * Published every AD5M_TWIN_PERIOD_NS of virtual time under a seqlock:
 * seq is odd while the producer writes. Ring heads are free-running uint32
 * counters, published with release ordering after the record is written.
 */
#define AD5M_TWIN_PERIOD_NS    5000000

typedef struct Ad5mTwinState {
    uint32_t seq;
    uint32_t boot_stage;       /* Ad5mBootStage */
    uint64_t vtime_ns;
    uint64_t insns_total;      /* 0 unless icount is on */

    /* Motors: 0 = A (stepper_x), 1 = B (stepper_y), 2 = Z, 3 = E */
    int64_t  motor_steps[4];
    float    motor_step_hz[4];
    float    motor_current_a[4];
    uint32_t motor_enabled;    /* bitmask */
    uint32_t motor_stalled;    /* bitmask, physical step loss */

    /* Physical toolhead position in Klipper coordinates, mm. */
    double   pos_x;
    double   pos_y;
    double   pos_z;
    double   filament_mm;

    /* Celsius, physical values, not what the ADC reports. */
    float    temp_hotend;
    float    temp_bed;
    float    temp_chamber;
    float    temp_ambient;
    float    duty_hotend;      /* 0..1, low-passed over 100 ms */
    float    duty_bed;
    float    power_w;

    float    fan_part;         /* 0..1 duty */
    float    fan_heatbreak;
    float    fan_chamber;
    float    fan_internal;
    float    fan_external;
    float    fan_pcb;
    float    led_chamber;
    float    lcd_backlight;

    float    servo_deg;
    float    weight_g;
    float    tvoc_ppm;
    float    accel_g[3];
    float    buzzer_hz;

    uint32_t inputs;           /* Ad5mInput bitmask, logical (1 = active) */
    uint32_t faults;           /* Ad5mFault bitmask */

    uint32_t fb_seq;           /* increments per scanout copy */
    uint32_t dep_head;
    uint32_t dep_dropped;
    uint32_t uart_head;
    uint32_t mmio_head;
    uint32_t cmd_head;         /* written by the consumer side */
    uint32_t cmd_tail;         /* written by QEMU */
    uint32_t features;         /* Ad5mFeature bitmask, constant; 0 before */

    /* Valid with AD5M_FEATURE_HARDWARE. From the registers, not the settings. */
    uint32_t cpu_khz;          /* clock of the two Cortex-A7 */
    uint32_t emmc_khz;         /* clock on the bus of the eMMC, 0 = off */
    uint32_t emmc_mode;        /* Ad5mEmmcMode, what the chip was switched to */
    float    temp_soc;         /* Celsius, what the thermal sensor measures */
} Ad5mTwinState;

typedef enum Ad5mEmmcMode {
    AD5M_EMMC_LEGACY = 0,
    AD5M_EMMC_HS52 = 1,
    AD5M_EMMC_DDR52 = 2,       /* two transfers per clock */
    AD5M_EMMC_HS200 = 3,
} Ad5mEmmcMode;

/* What a page cannot see otherwise. The first release has none of them. */
typedef enum Ad5mFeature {
    /*
     * AD5M_CMD_RESET works, and the machine survives the restart that ends a
     * firmware update.
     */
    AD5M_FEATURE_RESTART = 1 << 0,
    /*
     * A printer that switches itself off stays, with AD5M_IN_SWITCHED_OFF, and
     * AD5M_IN_POWER_BTN switches it on again. Before, the emulator ended.
     */
    AD5M_FEATURE_POWER = 1 << 1,
    /* The state goes on after features: cpu_khz to temp_soc. */
    AD5M_FEATURE_HARDWARE = 1 << 2,
} Ad5mFeature;

typedef enum Ad5mBootStage {
    AD5M_STAGE_OFF = 0,
    AD5M_STAGE_BROM = 1,
    AD5M_STAGE_BOOT0 = 2,
    AD5M_STAGE_UBOOT = 3,
    AD5M_STAGE_KERNEL = 4,
    AD5M_STAGE_USERSPACE = 5,
    AD5M_STAGE_UI = 6,         /* first DE frame flipped by userspace */
    AD5M_STAGE_KLIPPER = 7,    /* both MCUs answered finalize_config */
} Ad5mBootStage;

typedef enum Ad5mInput {
    AD5M_IN_ENDSTOP_X = 1 << 0,
    AD5M_IN_ENDSTOP_Y = 1 << 1,
    AD5M_IN_ENDSTOP_Z = 1 << 2,
    AD5M_IN_PROBE = 1 << 3,
    AD5M_IN_FILAMENT = 1 << 4,
    AD5M_IN_DOOR_CLOSED = 1 << 5,
    AD5M_IN_LID_CLOSED = 1 << 6,
    AD5M_IN_POWER_BTN = 1 << 7,
    AD5M_IN_USB_STICK = 1 << 8,
    AD5M_IN_SWITCHED_OFF = 1 << 9, /* state only: PC14 has cut the supply */
} Ad5mInput;

typedef enum Ad5mFault {
    AD5M_FAULT_THERM_HOTEND_OPEN = 1 << 0,
    AD5M_FAULT_THERM_HOTEND_SHORT = 1 << 1,
    AD5M_FAULT_THERM_BED_OPEN = 1 << 2,
    AD5M_FAULT_HEATER_HOTEND_DEAD = 1 << 3,
    AD5M_FAULT_HEATER_HOTEND_STUCK_ON = 1 << 4,
    AD5M_FAULT_HEATER_BED_DEAD = 1 << 5,
    AD5M_FAULT_NOZZLE_CLOG = 1 << 6,
    AD5M_FAULT_BED_DETACH = 1 << 7,    /* print comes loose */
    AD5M_FAULT_AXIS_BLOCKED = 1 << 8,  /* causes step loss */
    AD5M_FAULT_FAN_HEATBREAK_DEAD = 1 << 9,
    AD5M_FAULT_EBOARD_UART_CUT = 1 << 10,
    AD5M_FAULT_THERM_HOTEND_LOOSE = 1 << 11, /* wired, hangs in the air */
    AD5M_FAULT_THERM_BED_LOOSE = 1 << 12,
} Ad5mFault;

typedef struct Ad5mMmioCount {
    uint32_t reads;
    uint32_t writes;
} Ad5mMmioCount;

typedef struct Ad5mMmioDesc {
    char     name[24];         /* NUL-terminated; empty = end of table */
    uint32_t base;
    uint32_t size;
    uint32_t core;             /* 0 = T113, 1 = mainboard, 2 = eboard */
    uint32_t flags;            /* bit 0: stub (registers latch only) */
} Ad5mMmioDesc;

/*
 * One coalesced move of the nozzle, ending at x/y/z. A record closes on a
 * change of direction, extrusion state or bed contact, or after 10 ms.
 */
typedef struct Ad5mDepRecord {
    float    x;
    float    y;
    float    z;
    float    e_mm;             /* filament pushed, negative = retract */
    float    dt_s;
    float    temp_c;
    uint32_t vtime_ms;
    uint16_t flags;            /* Ad5mDepFlag */
    uint16_t fan;              /* part fan, 0..65535 */
} Ad5mDepRecord;

typedef enum Ad5mDepFlag {
    AD5M_DEP_EXTRUDE = 1 << 0,
    AD5M_DEP_DISCONTINUITY = 1 << 1, /* do not join to the previous point */
    AD5M_DEP_CLOGGED = 1 << 2,
} Ad5mDepFlag;

typedef struct Ad5mUartRecord {
    uint32_t vtime_us;         /* wraps */
    uint8_t  port;             /* T113 UART index: 1, 3 or 5 */
    uint8_t  dir;              /* 0 = T113 to peer, 1 = peer to T113 */
    uint8_t  byte;
    uint8_t  pad;
} Ad5mUartRecord;

typedef struct Ad5mMmioRecord {
    uint32_t vtime_us;
    uint32_t addr;
    uint32_t value;
    uint8_t  core;
    uint8_t  is_write;
    uint8_t  size;
    uint8_t  region;           /* index into the descriptor table */
} Ad5mMmioRecord;

typedef struct Ad5mCmdRecord {
    uint32_t op;               /* Ad5mCmdOp */
    uint32_t arg0;
    uint32_t arg1;
    uint32_t arg2;
    float    farg0;
    float    farg1;
    /*
     * Virtual time before which this command and those after it wait, 0 = at
     * once. With -icount catchup=on QEMU stores the time it took the command.
     */
    uint64_t at_ns;
} Ad5mCmdRecord;

typedef enum Ad5mCmdOp {
    AD5M_CMD_NOP = 0,
    AD5M_CMD_TOUCH = 1,        /* arg0 = x, arg1 = y, arg2 = down */
    AD5M_CMD_FAULT = 2,        /* arg0 = Ad5mFault bit, arg1 = on */
    AD5M_CMD_INPUT = 3,        /* arg0 = Ad5mInput bit, arg1 = active */
    AD5M_CMD_AMBIENT = 4,      /* farg0 = Celsius */
    AD5M_CMD_BED_TILT = 5,     /* farg0 = mm across X, farg1 = across Y */
    AD5M_CMD_MMIO_TRACE = 6,   /* arg0 = core mask, 0 = off */
    AD5M_CMD_RESET = 7,        /* mains switch off and on, starts the printer */
} Ad5mCmdOp;

/* Implemented in hw/arm/ad5m/twin.c. Safe to call from the BQL only. */
void *ad5m_twin_region(void);
Ad5mTwinState *ad5m_twin_state(void);
void ad5m_twin_uart(uint8_t port, uint8_t dir, uint8_t byte);
void ad5m_twin_set_stage(Ad5mBootStage stage);

#endif
