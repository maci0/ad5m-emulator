/*
 * Nationstech N32G455 (Cortex-M4F, 144 MHz) as used on the AD5M boards.
 *
 * Private header of the n32g455-*.c files. The plant includes only
 * hw/ad5m/n32_pins.h. Register layouts come from
 * ad5m-decomp/lab/mcu-rebrew/src/mcu/n32g45x_regs.h ("regs.h" in comments)
 * and the pinned N32G45x-SDK (6e6de862), CMSIS/device/n32g45x.h ("SDK").
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_ARM_AD5M_N32G455_H
#define HW_ARM_AD5M_N32G455_H

#include "qemu/fifo8.h"
#include "qemu/host-utils.h"
#include "qemu/timer.h"
#include "qemu/units.h"
#include "hw/core/clock.h"
#include "hw/core/sysbus.h"
#include "hw/arm/armv7m.h"
#include "hw/ssi/ssi.h"
#include "chardev/char-fe.h"
#include "hw/ad5m/n32_pins.h"

static inline uint64_t n32_ns_to_ticks(uint64_t ns, uint32_t hz)
{
    switch (hz) {
    case 144000000:
        if (ns <= UINT64_MAX / 18) {
            return (ns * 18) / 125;
        }
        break;
    case 72000000:
        if (ns <= UINT64_MAX / 9) {
            return (ns * 9) / 125;
        }
        break;
    case 36000000:
        if (ns <= UINT64_MAX / 9) {
            return (ns * 9) / 250;
        }
        break;
    case 24000000:
        if (ns <= UINT64_MAX / 3) {
            return (ns * 3) / 125;
        }
        break;
    default:
        break;
    }
    return muldiv64(ns, hz, NANOSECONDS_PER_SECOND);
}

static inline uint64_t n32_ticks_to_ns(uint64_t ticks, uint32_t hz)
{
    switch (hz) {
    case 144000000:
        if (ticks <= UINT64_MAX / 125) {
            return (ticks * 125) / 18;
        }
        break;
    case 72000000:
        if (ticks <= UINT64_MAX / 125) {
            return (ticks * 125) / 9;
        }
        break;
    case 36000000:
        if (ticks <= UINT64_MAX / 250) {
            return (ticks * 250) / 9;
        }
        break;
    case 24000000:
        if (ticks <= UINT64_MAX / 125) {
            return (ticks * 125) / 3;
        }
        break;
    case 40000:
        if (ticks <= UINT64_MAX / 25000) {
            return ticks * 25000;
        }
        break;
    default:
        break;
    }
    return muldiv64(ticks, NANOSECONDS_PER_SECOND, hz);
}

static inline uint64_t n32_ticks_to_ns_up(uint64_t ticks, uint32_t hz)
{
    switch (hz) {
    case 144000000:
        if (ticks <= (UINT64_MAX - 17) / 125) {
            return (ticks * 125 + 17) / 18;
        }
        break;
    case 72000000:
        if (ticks <= (UINT64_MAX - 8) / 125) {
            return (ticks * 125 + 8) / 9;
        }
        break;
    case 36000000:
        if (ticks <= (UINT64_MAX - 8) / 250) {
            return (ticks * 250 + 8) / 9;
        }
        break;
    case 24000000:
        if (ticks <= (UINT64_MAX - 2) / 125) {
            return (ticks * 125 + 2) / 3;
        }
        break;
    default:
        break;
    }
    return muldiv64_round_up(ticks, NANOSECONDS_PER_SECOND, hz);
}

static inline uint64_t n32_us_to_ticks(uint64_t us, uint32_t hz)
{
    switch (hz) {
    case 144000000:
        if (us <= UINT64_MAX / 144) {
            return us * 144;
        }
        break;
    case 72000000:
        if (us <= UINT64_MAX / 72) {
            return us * 72;
        }
        break;
    case 36000000:
        if (us <= UINT64_MAX / 36) {
            return us * 36;
        }
        break;
    case 24000000:
        if (us <= UINT64_MAX / 24) {
            return us * 24;
        }
        break;
    default:
        break;
    }
    return muldiv64(us, hz, 1000000);
}

#define N32_FLASH_BASE      0x08000000
#define N32_FLASH_SIZE      (512 * KiB)
#define N32_SRAM_BASE       0x20000000
#define N32_SRAM_SIZE       (144 * KiB)
#define N32_NUM_IRQ         85
#define N32_NUM_PORTS       7
#define N32_NUM_USARTS      7
#define N32_NUM_TIMS        8
#define N32_NUM_ADCS        4
#define N32_NUM_DMAS        2
#define N32_NUM_SPIS        3
#define N32_DMA_CHANNELS    8

typedef enum N32ResetCause {
    N32_RESET_SOFTWARE,
    N32_RESET_IWDG,
    N32_RESET_PIN,
} N32ResetCause;

/* ---- RCC ---- */
#define TYPE_N32_RCC "n32g455-rcc"
OBJECT_DECLARE_SIMPLE_TYPE(N32RccState, N32_RCC)

/* bus 1 = APB1PRST, 2 = APB2PRST; bits that went from 0 to 1. */
typedef void (*N32PeriphReset)(void *opaque, int bus, uint32_t bits);

struct N32RccState {
    SysBusDevice parent_obj;
    MemoryRegion iomem;
    uint32_t regs[13];
    uint32_t reset_flags;       /* CTRLSTS cause of the next reset */
    uint32_t hse_hz;
    Clock *hclk;
    Clock *pclk1;
    Clock *pclk2;
    Clock *timclk1;
    Clock *timclk2;
    N32PeriphReset periph_reset;
    void *periph_reset_opaque;
};

uint32_t n32_rcc_adc_hz(N32RccState *s);

/* ---- GPIO, AFIO, EXTI ---- */
#define TYPE_N32_GPIO "n32g455-gpio"
OBJECT_DECLARE_SIMPLE_TYPE(N32GpioState, N32_GPIO)

struct N32GpioState {
    SysBusDevice parent_obj;
    MemoryRegion port_mem[N32_NUM_PORTS];
    MemoryRegion afio_mem;
    MemoryRegion exti_mem;

    uint32_t cfg[N32_NUM_PORTS][2];
    uint32_t lock[N32_NUM_PORTS];
    uint16_t odr[N32_NUM_PORTS];
    uint16_t ext[N32_NUM_PORTS];        /* external levels */
    uint16_t ext_driven[N32_NUM_PORTS]; /* pins something outside drives */

    /* Derived from cfg by n32_gpio_decode(). */
    uint16_t gp_out[N32_NUM_PORTS];     /* general purpose output */
    uint16_t af_out[N32_NUM_PORTS];     /* alternate function output */
    uint16_t open_drain[N32_NUM_PORTS];
    uint16_t pull[N32_NUM_PORTS];       /* input with pull resistor */
    uint16_t analog[N32_NUM_PORTS];
    uint16_t exti_watch[N32_NUM_PORTS]; /* pins routed to a live EXTI line */

    /* Last values raised on the output lines. */
    uint16_t out_line[N32_NUM_PORTS];
    uint16_t oe_line[N32_NUM_PORTS];
    uint16_t level[N32_NUM_PORTS];      /* input data register */

    uint32_t afio[11];
    uint32_t exti_imask;
    uint32_t exti_emask;
    uint32_t exti_rt;
    uint32_t exti_ft;
    uint32_t exti_pend;

    qemu_irq pin_out[N32_NUM_PINS];
    qemu_irq pin_oe[N32_NUM_PINS];
    qemu_irq exti_irq[7];               /* 0..4, 9_5, 15_10 */

    void (*af_changed)(void *opaque);
    void *af_opaque;
};

bool n32_gpio_is_af_out(N32GpioState *s, int pin);
uint32_t n32_gpio_remap(N32GpioState *s);
void n32_gpio_periph_reset(N32GpioState *s, uint32_t apb2_bits);

/* ---- DMA ---- */
#define TYPE_N32_DMA "n32g455-dma"
OBJECT_DECLARE_SIMPLE_TYPE(N32DmaState, N32_DMA)

typedef struct N32DmaChannel {
    uint32_t cfg;
    uint32_t txnum;             /* remaining transfers */
    uint32_t paddr;
    uint32_t maddr;
    uint32_t chsel;
    uint32_t reload;            /* TXNUM latched when the channel starts */
    uint32_t cur;               /* current memory address */
    qemu_irq irq;
} N32DmaChannel;

struct N32DmaState {
    SysBusDevice parent_obj;
    MemoryRegion iomem;
    AddressSpace *as;
    uint32_t intsts;
    uint32_t chmapen;
    N32DmaChannel ch[N32_DMA_CHANNELS];
    /* Called when a channel is enabled, so waiting transmitters can pull. */
    void (*kick)(void *opaque);
    void *kick_opaque;
};

bool n32_dma_from_mem(N32DmaState *s, uint32_t paddr, uint32_t *val);
bool n32_dma_to_mem(N32DmaState *s, uint32_t paddr, uint32_t val);

/* ---- boot ROM ---- */
#define TYPE_N32_ROM "n32g455-rom"
OBJECT_DECLARE_SIMPLE_TYPE(N32RomState, N32_ROM)

#define N32_ROM_BUF 512

/* ---- USART ---- */
#define TYPE_N32_USART "n32g455-usart"
OBJECT_DECLARE_SIMPLE_TYPE(N32UsartState, N32_USART)

struct N32UsartState {
    SysBusDevice parent_obj;
    MemoryRegion iomem;
    CharFrontend chr;
    Clock *clk;
    qemu_irq irq;
    QEMUTimer *tx_timer;
    QEMUTimer *rx_timer;
    uint32_t base;              /* for DMA request matching */
    N32DmaState *dma[N32_NUM_DMAS];
    bool lossless;              /* wait for a far end that does not read */
    uint64_t corrupt_in;        /* test hook: damage the n-th next RX byte */
    N32RomState *rom;           /* takes the bytes while it is active */

    uint32_t sts;
    uint32_t sts_seen;          /* flags a STS read has shown */
    uint32_t brcf;
    uint32_t ctrl1;
    uint32_t ctrl2;
    uint32_t ctrl3;
    uint32_t gtp;
    uint32_t rdr;
    uint32_t tdr;
    uint32_t tx_shift;
    bool tx_busy;
    bool rx_active;             /* rx_timer runs for a byte on the wire */
    uint32_t rx_burst;          /* bytes since the line was idle */
    bool rx_held;               /* byte complete, RDR still full */
    Fifo8 rx_wire;              /* bytes sent by the far end */
};

void n32_usart_dma_kick(N32UsartState *s);

struct N32RomState {
    SysBusDevice parent_obj;
    QEMUTimer *timer;
    N32UsartState *usart;
    MemoryRegion *flash;
    /* Called after the reply to the reset command. */
    void (*reset)(void *opaque);
    void *reset_opaque;

    bool active;
    bool reset_after;
    uint32_t in_len;
    uint32_t out_len;
    uint8_t in[N32_ROM_BUF];
    uint8_t out[64];
};

void n32_rom_receive(N32RomState *s, const uint8_t *buf, int size);
void n32_rom_run(N32RomState *s, bool on);

/* ---- ADC ---- */
#define TYPE_N32_ADC "n32g455-adc"
OBJECT_DECLARE_SIMPLE_TYPE(N32AdcState, N32_ADC)

typedef struct N32AnalogPin {
    N32AnalogSource fn;
    void *opaque;
} N32AnalogPin;

struct N32AdcState {
    SysBusDevice parent_obj;
    MemoryRegion iomem;
    QEMUTimer *timer;
    uint32_t index;             /* 0..3 for ADC1..4 */
    N32RccState *rcc;
    const N32AnalogPin *pins;   /* [N32_NUM_PINS], owned by the SoC */
    uint32_t regs[24];
    uint32_t chan;              /* channel being converted */
    bool busy;
    int64_t cal_end;
};

/* ---- TIM ---- */
#define TYPE_N32_TIM "n32g455-tim"
OBJECT_DECLARE_SIMPLE_TYPE(N32TimState, N32_TIM)

typedef struct N32CoreTimState N32CoreTimState;

typedef struct N32PwmLine {
    N32PwmSink fn;
    void *opaque;
} N32PwmLine;

struct N32TimState {
    SysBusDevice parent_obj;
    MemoryRegion iomem;
    Clock *clk;
    qemu_irq irq;
    QEMUTimer *timer;
    uint32_t index;             /* 1..8 */
    N32GpioState *gpio;
    const N32PwmLine *pwm;
    const N32CoreTimState *core;    /* a burst makes way for SysTick */
    const NVICState *nvic;
    uint32_t regs[27];
    int64_t start_ns;           /* counter was zero at this time */
    uint64_t updates;           /* update events seen since start_ns */
    int64_t next_ns;            /* of the next update event, 0 = unknown */
    uint32_t burst_us;
    uint32_t owed;              /* update events not yet flagged */
    uint32_t stopped_cnt;

    int pwm_pin[4];             /* pin last reported, -1 = none */
    double pwm_duty[4];
    double pwm_hz[4];
};

void n32_tim_refresh_pwm(N32TimState *s);
/*
 * After a load of all devices of the SoC: take over the PWM outputs without a
 * report, the sink loads its own copy.
 */
void n32_tim_loaded(N32TimState *s);
/*
 * Virtual time before which each clear of the update flag only takes the next
 * event of the burst: no new event comes, SysTick is neither due nor pending.
 * INT64_MIN if that is not known.
 */
int64_t n32_tim_burst_end(N32TimState *s);
void n32_tim_burst_done(N32TimState *s);

/* ---- SysTick and DWT ---- */
#define TYPE_N32_CORETIM "n32g455-coretim"
OBJECT_DECLARE_SIMPLE_TYPE(N32CoreTimState, N32_CORETIM)

struct N32CoreTimState {
    SysBusDevice parent_obj;
    MemoryRegion systick_mem;
    MemoryRegion dwt_mem;
    Clock *clk;
    qemu_irq irq;
    QEMUTimer *timer;
    uint32_t hz;

    uint32_t csr;
    uint32_t rvr;
    uint32_t cvr;               /* value while the counter is halted */
    bool counting;
    int64_t expire_ns;

    uint32_t dwt_ctrl;
    uint32_t cyc_base;
    int64_t cyc_ns;
};

/* ---- Flash controller and array ---- */
#define TYPE_N32_FLASH "n32g455-flash"
OBJECT_DECLARE_SIMPLE_TYPE(N32FlashState, N32_FLASH)

struct N32FlashState {
    SysBusDevice parent_obj;
    MemoryRegion iomem;
    MemoryRegion array;
    uint32_t ac;
    uint32_t sts;
    uint32_t ctrl;
    uint32_t add;
    uint32_t key_step;
    /*
     * The array was written since the last relock. Not saved: a load does the
     * search of relocked() itself, and the end of a write drops no translated
     * code.
     */
    bool changed;
    void (*relocked)(void *opaque);
    void *relocked_opaque;
};

/* ---- PWR and backup registers ---- */
#define TYPE_N32_BKP "n32g455-bkp"
OBJECT_DECLARE_SIMPLE_TYPE(N32BkpState, N32_BKP)

struct N32BkpState {
    SysBusDevice parent_obj;
    MemoryRegion bkp_mem;
    MemoryRegion pwr_mem;
    uint32_t bkp[256];
    uint32_t pwr[4];
    bool keep;                  /* next reset is warm */
};

/* ---- Independent watchdog ---- */
#define TYPE_N32_IWDG "n32g455-iwdg"
OBJECT_DECLARE_SIMPLE_TYPE(N32IwdgState, N32_IWDG)

struct N32IwdgState {
    SysBusDevice parent_obj;
    MemoryRegion iomem;
    QEMUTimer *timer;
    qemu_irq reset_out;
    uint32_t prediv;
    uint32_t relv;
    bool unlocked;
    bool running;
    int64_t deadline;
};

/* ---- SPI ---- */
#define TYPE_N32_SPI "n32g455-spi"
OBJECT_DECLARE_SIMPLE_TYPE(N32SpiState, N32_SPI)

struct N32SpiState {
    SysBusDevice parent_obj;
    MemoryRegion iomem;
    SSIBus *bus;
    uint32_t regs[9];
    uint32_t rx;
    bool rx_full;
};

/*
 * ---- SoC ----
 *
 * Properties: serial0..serial6 (USART1..3, UART4..7; serial0 is the host
 * link), bootloader and app (raw binary or Intel HEX file names), app-base
 * (load address of a raw app), sram-size, hse-hz.
 * The SoC maps nothing into the system address space.
 */
#define TYPE_N32G455_SOC "n32g455-soc"
OBJECT_DECLARE_TYPE(N32G455State, N32G455Class, N32G455_SOC)

struct N32G455Class {
    SysBusDeviceClass parent_class;
    ResettablePhases parent_phases;
    ResettableChildForeach parent_child_foreach;
};

/* The tick handler of the image, see n32g455-tick.c. */
typedef struct N32TickSkip {
    uint32_t count[3];
    uint32_t limit[3];
    uint32_t flag;
    struct {
        uint32_t at, len;       /* place in the flash */
        uint8_t bytes[88];
    } code[4];                  /* what was found, to compare */
    uint64_t skipped;           /* runs charged but not executed */
} N32TickSkip;

/* Entries of ARMCPU::board_hooks */
enum { N32_HOOK_TICK };

struct N32G455State {
    SysBusDevice parent_obj;
    BusState bus;               /* child sysbus so machine reset can skip it */
    ARMv7MState armv7m;
    MemoryRegion container;
    MemoryRegion flash_alias;
    MemoryRegion sram;
    AddressSpace as;

    N32RccState rcc;
    N32GpioState gpio;
    N32DmaState dma[N32_NUM_DMAS];
    N32UsartState usart[N32_NUM_USARTS];
    N32AdcState adc[N32_NUM_ADCS];
    N32TimState tim[N32_NUM_TIMS];
    N32CoreTimState coretim;
    N32FlashState flash;
    N32BkpState bkp;
    N32IwdgState iwdg;
    N32SpiState spi[N32_NUM_SPIS];
    N32RomState rom;

    N32AnalogPin analog[N32_NUM_PINS];
    N32PwmLine pwm;
    N32ResetCause reset_cause;
    bool reset_pending;
    bool skip_reset;            /* set by machine reset during T113 watchdog */
    bool boot0;                 /* level of the pin */
    bool boot_rom;              /* its level at the last reset */
    bool nrst_low;              /* NRST is currently held low */
    uint32_t nrst_edges;        /* NRST rising edges that reset this chip */
    int64_t reset_time_ns;      /* virtual time of last chip/cold reset */

    char *bootloader;
    char *app;
    uint32_t app_base;
    uint32_t sram_size;
    bool idle_skip;
    bool tick_skip;
    N32TickSkip tick;
};

void n32_tick_find(N32G455State *s);

#endif
