/*
 * AD5M printer plant: constants and the pure model functions.
 *
 * Everything except plant.c is free of QEMU calls, so tests/plant builds the
 * same files for the host. Time is virtual nanoseconds. Models advance on
 * fixed grids, so results do not depend on when they are polled.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_ARM_AD5M_PLANT_H
#define HW_ARM_AD5M_PLANT_H

#include "hw/ad5m/twin_state.h"

/*
 * Constants. "cfg" is the stock printer.cfg / printer.base.cfg from OTA
 * 3.1.3. "estimated" values were chosen for plausible behaviour, not measured.
 */

/* Mechanics */
#define P_FULL_STEPS        200         /* per turn; cfg, Klipper default */
#define P_ROT_XY            40.0        /* mm per turn; cfg */
#define P_ROT_Z             8.0         /* mm per turn; cfg */
#define P_ROT_E             4.7         /* mm filament per turn; cfg */
#define P_ENDSTOP_XY        110.0       /* mm, switch closes; cfg */
#define P_ENDSTOP_Z         220.0       /* mm, switch closes; cfg */
#define P_ENDSTOP_HYST      0.10        /* mm, reopens lower; estimated */
#define P_XY_MAX            113.0       /* mm, carriage hits frame; estimated */
#define P_XY_MIN            (-114.0)    /* mm; estimated */
#define P_Z_MAX             224.0       /* mm, bed hits floor; estimated */
#define P_POWERON_X         (-37.3)     /* mm; arbitrary, not home */
#define P_POWERON_Y         21.6        /* mm; arbitrary */
#define P_POWERON_Z         83.2        /* mm; arbitrary */
#define P_MASS_X            0.45        /* kg, toolhead; estimated */
#define P_MASS_Y            0.95        /* kg, toolhead and beam; estimated */
#define P_FRICTION_XY       2.5         /* N per axis; estimated */
#define P_HOLD_TORQUE_XY    0.42        /* N m at 1.0 A rms; estimated */
#define P_HOLD_TORQUE_Z     0.42        /* N m at 1.0 A rms; estimated */
#define P_ROTOR_INERTIA     5.4e-6      /* kg m2, NEMA 17; estimated */
#define P_CORNER_SPEED_XY   500.0       /* mm/s, torque at 71 %; estimated */
#define P_CORNER_SPEED_Z    60.0        /* mm/s; estimated */
#define P_FORCE_Z           18.0        /* N, bed weight on Z; estimated */
#define P_STALL_MS          3           /* overload time to lose sync; est. */
#define P_PULL_IN_XY        60.0        /* mm/s, resync speed; estimated */
#define P_PULL_IN_Z         8.0         /* mm/s; estimated */

/* Resonances. Frequencies: cfg [input_shaper]. */
#define P_RES_X_HZ          47.4
#define P_RES_Y_HZ          46.2
#define P_RES_ZETA          0.06        /* damping ratio; estimated */

/* TMC2209 */
#define P_SENSE_OHM         0.10        /* cfg */
#define P_SENSE_EXTRA_OHM   0.02        /* Klipper extras/tmc2130.py */
#define P_MOTOR_OHM         1.6         /* per phase; estimated */

/* Heat. Capacities J/K, conductances W/K, powers W. */
#define P_AMBIENT           25.0        /* C; estimated */
#define P_HOTEND_W          50.0        /* estimated */
#define P_BLOCK_C           11.0        /* estimated */
#define P_NOZZLE_C          3.0         /* estimated */
#define P_BLOCK_NOZZLE      1.6         /* estimated */
#define P_BLOCK_BREAK       0.028       /* estimated */
#define P_BLOCK_AIR         0.0352      /* estimated */
#define P_BLOCK_RAD         1.0e-3      /* m2 times emissivity; estimated */
#define P_HOTEND_TCR        0.0         /* 1/K, heater element */
#define P_NOZZLE_AIR        0.012       /* estimated */
#define P_NOZZLE_PART_FAN   0.030       /* extra at full fan; estimated */
#define P_BREAK_C           9.0         /* estimated */
#define P_BREAK_AIR         0.045       /* natural convection; estimated */
#define P_BREAK_FAN         0.60        /* extra at full fan; estimated */
#define P_HOT_SENSOR_TAU    1.2         /* s; estimated */
#define P_LOOSE_TAU         12.0        /* s, bead in still air; estimated */
#define P_FILAMENT_CP       5.4e-3      /* J per mm and K: 1.75 mm PLA */
#define P_BED_W             240.0       /* estimated */
#define P_BED_HEATER_C      260.0       /* estimated */
#define P_BED_PLATE_C       640.0       /* estimated */
#define P_BED_LINK          45.0        /* heater to plate; estimated */
#define P_BED_AIR           1.2         /* plate to chamber; estimated */
#define P_BED_UNDER_AIR     0.25        /* heater to chamber; estimated */
#define P_BED_SENSOR_MIX    0.0         /* 0 on the plate, 1 on the heater */
#define P_BED_SENSOR_TAU    1.5         /* s; estimated */
#define P_CHAMBER_C         2600.0      /* air, panels, frame; estimated */
#define P_CHAMBER_LOSS      2.2         /* closed; estimated */
#define P_CHAMBER_DOOR      5.0         /* extra, door open; estimated */
#define P_CHAMBER_LID       6.0         /* extra, lid open; estimated */
#define P_CHAMBER_FAN       4.0         /* extra, full exhaust; estimated */
#define P_ELECTRONICS_W     9.0         /* estimated */
#define P_FAN_W             2.4         /* each at full duty; estimated */
#define P_PULLUP_OHM        4700.0      /* cfg pullup_resistor and default */
#define P_MELT_C            165.0       /* PLA flows above this; estimated */
#define P_CREEP_C           75.0        /* heatbreak jams above; estimated */

/* Bed surface and load cell */
#define P_LOAD_G_PER_MM     800.0       /* 200 g at cfg probe z_offset 0.25 */
#define P_PROBE_TRIP_G      200.0       /* "H3 S200" in ff_gpio_write.c */
#define P_PROBE_CLEAR_G     150.0       /* estimated */
#define P_CRASH_MM          2.0         /* most the bed yields; estimated */
#define P_TILT_X            0.12        /* mm across 220 mm; estimated */
#define P_TILT_Y            (-0.08)     /* mm across 220 mm; estimated */
#define P_WARP              0.06        /* mm, dished centre; estimated */

/* Sensors and actuators */
#define P_FAN_TAU           0.7         /* s, spin-up; estimated */
#define P_DUTY_TAU          0.1         /* s; twin_state.h */
#define P_SERVO_DEG_S       350.0       /* slew; estimated */
#define P_SERVO_MIN_S       0.0005      /* cfg minimum_pulse_width */
#define P_SERVO_MAX_S       0.0025      /* cfg maximum_pulse_width */
#define P_TVOC_CLEAN_PPB    35.0        /* estimated */
#define P_TVOC_PRINT_PPB    420.0       /* added when printing; estimated */
#define P_TVOC_TAU          90.0        /* s; estimated */

/* Motion */

#define MOTION_TICK_NS      312500      /* 3200 Hz, highest ADXL345 rate */
#define USTEP               256         /* rotor units per full step */
#define ELEC_CYCLE          (4 * USTEP)
#define UNITS_PER_TURN      ((double)(P_FULL_STEPS * USTEP))

enum { MOT_A, MOT_B, MOT_Z, MOT_E, NUM_MOTORS };

typedef struct PlantMotor {
    int64_t elec;               /* driver position, 1/256 full steps */
    int64_t slip;               /* lost electrical cycles, in units */
    int64_t rotor;              /* physical position, same units */
    int64_t steps;              /* step edges counted, signed */
    int64_t last_step_ns;
    int64_t obs_start_ns;       /* overload began, or 0 */
    double vel, acc, track;     /* filtered electrical motion: mm */
    int32_t inc;                /* units per step, from CHOPCONF.mres */
    bool dedge;                 /* CHOPCONF.dedge */
    bool step, dir;             /* dir: 1 moves the axis positive */
    bool pin_en, drv_en, enabled;
    bool stalled;
    double current_run, current_hold; /* rms A, from the driver */
    double current_a;           /* flowing now */
} PlantMotor;

typedef struct PlantRecorder {
    double p0[3];               /* end of the last record */
    double last[3];             /* previous sample */
    double dir[3];
    double best;                /* furthest progress along dir */
    double dir_len;             /* baseline dir was taken from */
    double e0, last_e;
    int64_t last_rotor;         /* extruder */
    int64_t t0, last_t, state_t;
    int state;                  /* sign of extrusion */
    bool contact, have_dir, fresh, clogged;
} PlantRecorder;

typedef struct PlantResonator {
    double hz, pos, vel, acc;   /* mm, mm/s, mm/s2 */
    double in, in_vel;
} PlantResonator;

typedef struct PlantMotion {
    PlantMotor m[NUM_MOTORS];
    double x, y, z;             /* physical, Klipper coordinates, mm */
    double org_x, org_y, org_z; /* position of rotor zero */
    double filament;            /* mm that went into the hotend */
    int64_t e_seen;             /* extruder rotor already turned into flow */
    double e_push;              /* mm of filament squeezed against a clog */
    double tilt_x, tilt_y;
    double load_g;
    int64_t next_tick;
    int64_t last_edge;
    uint32_t tick_count;
    uint32_t stall_latch;       /* published, cleared by the reader */
    PlantResonator rx, ry;
    PlantRecorder rec;
    bool keep_ticking;          /* never skip ticks at rest */
    bool blocked;               /* X carriage is jammed */
    double blocked_x;
    /* Inputs from the other models, set by plant.c */
    bool flow_ok, clogged, detached, have_filament;
    float nozzle_c;
    float fan;
} PlantMotion;

typedef void (*PlantDepositFn)(void *opaque, const Ad5mDepRecord *rec);
typedef void (*PlantTickFn)(void *opaque, const PlantMotion *p, int64_t t);
typedef struct PlantMotionOps {
    PlantDepositFn deposit;
    PlantTickFn tick;           /* every MOTION_TICK_NS while not at rest */
    void *opaque;
} PlantMotionOps;

void plant_motion_init(PlantMotion *p, int64_t now);
/* Bring filters, stall detection and records up to now. */
void plant_motion_advance(PlantMotion *p, int64_t now,
                          const PlantMotionOps *ops);
/* Pin levels as seen by the driver, after advance(). */
void plant_motion_step(PlantMotion *p, int motor, bool level, int64_t now);
void plant_motion_dir(PlantMotion *p, int motor, bool positive);
void plant_motion_enable(PlantMotion *p, int motor, bool pin, bool driver);
void plant_motion_block(PlantMotion *p, bool blocked);
double plant_surface(const PlantMotion *p, double x, double y);
void plant_motion_update_load(PlantMotion *p);

/* TMC2209 */

typedef struct Tmc2209 {
    uint32_t reg[128];
    uint32_t mscnt;             /* 0..1023 */
    uint8_t ifcnt;
    uint8_t addr;               /* MS1/MS2 straps */
    /* receiver */
    uint8_t rx[10];
    uint8_t rx_len, rx_bits;
    uint16_t rx_shift;
    uint8_t rx_edges;
    bool line, oe, receiving;
    int64_t frame_start, edge, bit_ns;
    /* transmitter */
    uint8_t tx[8];
    uint8_t tx_pos;             /* bits sent, 80 = idle */
    int64_t tx_start;
    bool drive;                 /* level the chip puts on the wire */
    int64_t deadline;           /* next tmc2209_timer() call, or 0 */
    uint32_t crc_errors;
} Tmc2209;

void tmc2209_init(Tmc2209 *t, uint8_t addr);
uint8_t tmc2209_crc(const uint8_t *data, unsigned len);
/* A change of the MCU side of the wire. Check deadline and drive after. */
void tmc2209_pin(Tmc2209 *t, bool level, bool oe, int64_t now);
void tmc2209_timer(Tmc2209 *t, int64_t now);
int tmc2209_microstep_units(const Tmc2209 *t);
double tmc2209_current(const Tmc2209 *t, bool standstill);
/* Refresh the live registers before a reply is built. */
/* dir_pin: level of the pin; unit_mm: travel per 1/256 full step */
void tmc2209_live(Tmc2209 *t, const PlantMotor *m, bool dir_pin,
                  double unit_mm, int64_t now);

/* Heat */

#define THERMAL_TICK_NS     10000000

typedef struct PlantSwitch {    /* power switched by a pin */
    bool on;
    int64_t since, on_ns;       /* on time inside the current heat step */
    double duty;                /* low-passed */
} PlantSwitch;

typedef struct PlantThermal {
    PlantSwitch hot, bed;
    double block, nozzle, brk, hot_sensor;
    double bed_heater, bed_plate, bed_sensor;
    double chamber, ambient;
    double power_w;
    int64_t next_tick;
    /* inputs */
    double fan_part, fan_break, fan_chamber; /* airflow, 0..1 */
    double filament;            /* mm, running total */
    double last_filament;
    double motor_w;
    bool door_open, lid_open;
    bool off;                   /* nothing supplies the electronics */
    uint32_t faults;
    /*
     * A thermistor that came off but is still wired: it reads air plus this
     * fraction of the way to the part it should touch. Negative: attached,
     * unless the AD5M_FAULT_THERM_*_LOOSE bit says 0.
     */
    double hot_loose, bed_loose;
    /* Another unit: heater power and heat capacity against the constants. */
    double hot_power, hot_mass, bed_power, bed_mass;
} PlantThermal;

void plant_switch_set(PlantSwitch *s, bool on, int64_t now);
double plant_switch_take(PlantSwitch *s, int64_t end, int64_t len);
void plant_thermal_init(PlantThermal *t, int64_t now);
/* Everything has stood in a room of this temperature for hours. */
void plant_thermal_soak(PlantThermal *t, double celsius);
void plant_thermal_tick(PlantThermal *t);   /* one step ending at next_tick */
double plant_thermistor_ohm(double celsius);
/* Fraction of VREF at the ADC pin. */
double plant_thermistor_ratio(double celsius, bool open, bool shorted);

/* Fans, servo, air sensor and the load cell board */

enum {
    FAN_PART, FAN_BREAK, FAN_CHAMBER, FAN_INTERNAL, FAN_EXTERNAL, FAN_PCB,
    LED_CHAMBER, NUM_LOADS
};

typedef struct PlantSerialTx {
    char buf[48];
    uint8_t len, pos;
} PlantSerialTx;

typedef struct PlantSensors {
    PlantSwitch load[NUM_LOADS];
    double hw_duty[NUM_LOADS];  /* timer PWM, or -1 when pin-driven */
    double speed[NUM_LOADS];    /* airflow, 0..1 */
    int64_t servo_rise;
    double servo_target, servo_deg;
    double tvoc_ppb;
    double tare_g;
    double trip_g;
    bool probe;
    char cmd[10];
    uint8_t cmd_len;
    PlantSerialTx cell_tx, air_tx;
    int64_t next_air_ns;
    uint32_t forced;            /* Ad5mInput bits held by a command */
} PlantSensors;

void plant_sensors_init(PlantSensors *s, int64_t now);
void plant_sensors_tick(PlantSensors *s, int64_t end, bool printing,
                        uint32_t faults);
void plant_servo_pin(PlantSensors *s, bool level, int64_t now);
void plant_servo_width(PlantSensors *s, double seconds);
/* Compare the load with the trip point. Returns the probe state. */
bool plant_probe_update(PlantSensors *s, double load_g);
double plant_weight(const PlantSensors *s, double load_g);
/* One byte from the MCU to the load cell board. True if a reply is queued. */
bool plant_loadcell_rx(PlantSensors *s, uint8_t byte, double load_g);
void plant_air_frame(PlantSensors *s);

/* ADXL345 */

typedef struct Adxl345 {
    uint8_t reg[0x40];
    int16_t fifo[33][3];
    uint8_t head, count;
    int16_t out[3];
    uint32_t noise;             /* xorshift32 state */
    uint32_t divider;           /* motion ticks since the last sample */
    bool cs, sclk, mosi, miso;
    uint8_t shift_in, shift_out, bits, addr;
    bool have_cmd, read, multi;
    float g[3];
} Adxl345;

void adxl345_init(Adxl345 *a);
void adxl345_tick(Adxl345 *a, const PlantMotion *p);
void adxl345_cs(Adxl345 *a, bool level);
void adxl345_sclk(Adxl345 *a, bool level);
bool adxl345_measuring(const Adxl345 *a);

#endif
