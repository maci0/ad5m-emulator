/*
 * Allwinner T113-S3 (sun8iw20p1): internals shared by the t113-*.c files.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_ARM_AD5M_T113_H
#define HW_ARM_AD5M_T113_H

#include "hw/core/sysbus.h"
#include "migration/vmstate.h"
#include "hw/intc/arm_gic.h"
#include "hw/sd/sd.h"
#include "hw/timer/allwinner-a10-pit.h"
#include "chardev/char-fe.h"
#include "target/arm/cpu-qom.h"
#include "hw/ad5m/twin_state.h"

#define T113_NUM_CPUS       2
#define T113_NUM_UARTS      6
#define T113_NUM_TWIS       4
#define T113_NUM_SMHCS      3
#define T113_NUM_SPI_IRQS   224
#define T113_DRAM_BASE      0x40000000
#define T113_HOSC_HZ        24000000

/*
 * Adds a mapped T113 region to the twin's MMIO table and counts its accesses.
 * stub is true when registers only latch and nothing behind them works.
 */
void t113_mmio_add(MemoryRegion *mr, const char *name, hwaddr base,
                   bool stub);

/*
 * TYPE_T113_REGS: a block of 32-bit registers that latch writes, refined by
 * a rule list. It is the base class of the clock, system and analog blocks
 * and, without rules, the stub for blocks nobody has modelled.
 *
 * sysbus MMIO 0: the registers. sysbus IRQ 0: driven by subclasses only.
 */
#define TYPE_T113_REGS "t113-regs"
OBJECT_DECLARE_TYPE(T113RegsState, T113RegsClass, T113_REGS)

typedef struct T113RegRule {
    uint32_t offset;
    uint32_t reset;
    uint32_t ro;        /* bits that software cannot change */
    uint32_t clear;     /* bits that read back as 0: self-clearing commands */
    uint32_t w1c;       /* write 1 to clear */
} T113RegRule;

struct T113RegsState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    qemu_irq irq;
    char *name;
    uint32_t size;      /* bytes, a multiple of 4 */
    uint32_t num_regs;
    uint32_t *regs;
};

struct T113RegsClass {
    SysBusDeviceClass parent_class;

    uint32_t size;      /* 0: use the "size" property */
    const T113RegRule *rules;
    unsigned num_rules;
    ResettablePhases parent_phases;

    /* Optional. */
    void (*realized)(T113RegsState *s);
    /* Optional. pre_read refreshes regs[]; post_write acts on them. */
    void (*pre_read)(T113RegsState *s, hwaddr offset);
    void (*post_write)(T113RegsState *s, hwaddr offset, uint32_t old,
                       uint32_t written);
};

/* For subclasses that add state of their own. */
extern const VMStateDescription vmstate_t113_regs;

#define T113_REG(s, off) ((s)->regs[(off) / 4])

/* Clocks that the CCU registers select, in kHz; n is 0 to 2. 0: gated */
uint32_t t113_ccu_cpu_khz(T113RegsState *ccu);
uint32_t t113_ccu_smhc_khz(T113RegsState *ccu, unsigned n);
/* Hardware power-on reset values (PLLs off, 24 MHz HOSC) for full boot. */
void t113_ccu_set_hw_reset(DeviceState *ccu);
/* The clock on the bus of an SMHC, in kHz; 0: none */
uint32_t t113_smhc_card_khz(DeviceState *smhc);

/* Pin numbers of the PIO "pin-out" and "pin-in" GPIO arrays. */
#define TYPE_T113_PIO       "t113-pio"
#define T113_PIO_BANKS      7   /* A..G; A is not bonded out */
#define T113_PIN(bank, n)   (((bank) - 'A') * 32 + (n))
void t113_pio_set_pull_up(DeviceState *pio, int pin);

#define TYPE_T113_CCU       "t113-ccu"
#define TYPE_T113_DMAC      "t113-dmac"
#define TYPE_T113_SYSCTRL   "t113-sysctrl"
#define TYPE_T113_SID       "t113-sid"
#define TYPE_T113_R_CCU     "t113-r-ccu"
#define TYPE_T113_RTC       "t113-rtc"
#define TYPE_T113_HWSPINLOCK "t113-hwspinlock"
#define TYPE_T113_SMHC      "t113-smhc"
#define TYPE_T113_UART      "t113-uart"
#define TYPE_T113_WDT       "t113-wdt"
#define TYPE_T113_IOMMU_STUB "t113-iommu-stub"
#define TYPE_T113_SPI_STUB  "t113-spi-stub"
#define TYPE_T113_THS       "t113-ths"
#define TYPE_T113_DRAMC     "t113-dramc"
#define TYPE_T113_BROM      "t113-brom"
#define TYPE_T113_CPUCFG    "t113-cpucfg"
#define TYPE_T113_R_WDT     "t113-r-wdt"
#define TYPE_T113_VE        "t113-ve"

#define TYPE_T113_SOC "t113-soc"
OBJECT_DECLARE_SIMPLE_TYPE(T113SocState, T113_SOC)

struct T113SocState {
    DeviceState parent_obj;

    ARMCPU *cpus[T113_NUM_CPUS];
    GICState gic;
    AwA10PITState timer;
    MemoryRegion sram_a1;
    MemoryRegion sram_c;
    MemoryRegion dsp_ram;

    DeviceState *ccu;
    DeviceState *pio;
    DeviceState *dmac;
    DeviceState *iommu;             /* NULL when not built */
    DeviceState *uart[T113_NUM_UARTS];
    Chardev *uart_chr[T113_NUM_UARTS]; /* set by the board before realize */
    bool secure;                /* GIC with security states, likewise */
    bool cpu_speed;             /* slow a lone A7 core to its real speed */
    uint32_t uart_cabled;       /* UARTs on a serial cable, likewise */
    DeviceState *twi[T113_NUM_TWIS]; /* NULL when not built */
    DeviceState *smhc[T113_NUM_SMHCS];
    bool wdt_reset;             /* next system reset is T113-only (watchdog) */
};

/*
 * Reset the T113-S3 SoC alone (watchdog / PSCI SYSTEM_RESET). Both N32G455
 * controller boards and the printer plant stay running as on real hardware.
 */
void t113_soc_reset(T113SocState *soc);

/*
 * Boot ROM and secure-only blocks, for a machine that starts from the eMMC
 * behind emmc. Call after the SoC is realized.
 */
void t113_secure_boot_create(T113SocState *soc, BlockBackend *emmc);

#endif
