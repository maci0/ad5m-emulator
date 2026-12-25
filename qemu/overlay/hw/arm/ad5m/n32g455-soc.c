/*
 * Nationstech N32G455 SoC, and the test machines ad5m-mainboard, ad5m-eboard
 * and ad5m-mcus that carry one or both boards.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/bitops.h"
#include "qemu/bswap.h"
#include "qemu/cutils.h"
#include "qemu/datadir.h"
#include "qemu/error-report.h"
#include "qemu/module.h"
#include "qemu/units.h"
#include "qapi/error.h"
#include "qapi/qapi-builtin-visit.h"
#include "hw/arm/boot.h"
#include "target/arm/cpu.h"
#include "hw/core/boards.h"
#include "hw/core/cpu.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-clock.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-properties-system.h"
#include "hw/misc/unimp.h"
#include "migration/vmstate.h"
#include "system/address-spaces.h"
#include "system/reset.h"
#include "system/system.h"
#include "n32g455.h"

/* Addresses and interrupt numbers: SDK, vectors.c. */
static const struct {
    uint32_t base;
    int irq;
} usart_map[N32_NUM_USARTS] = {
    { 0x40013800, 37 },     /* USART1, host link */
    { 0x40004400, 38 },     /* USART2 */
    { 0x40004800, 39 },     /* USART3 */
    { 0x40004c00, 52 },     /* UART4 */
    { 0x40005000, 53 },     /* UART5 */
    { 0x40015000, 74 },     /* UART6 */
    { 0x40015400, 75 },     /* UART7 */
}, tim_map[N32_NUM_TIMS] = {
    { 0x40012c00, 25 },
    { 0x40000000, 28 },
    { 0x40000400, 29 },
    { 0x40000800, 30 },
    { 0x40000c00, 50 },
    { 0x40001000, 54 },
    { 0x40001400, 55 },
    { 0x40013400, 44 },
};

static const uint32_t adc_base[N32_NUM_ADCS] = {
    0x40020800, 0x40020c00, 0x40021800, 0x40021c00
};
static const uint32_t spi_base[N32_NUM_SPIS] = {
    0x40013000, 0x40003800, 0x40003c00
};
static const uint32_t dma_base[N32_NUM_DMAS] = { 0x40020000, 0x40020400 };
static const uint8_t dma_irq[N32_NUM_DMAS][N32_DMA_CHANNELS] = {
    { 11, 12, 13, 14, 15, 16, 17, 76 },
    { 56, 57, 58, 59, 60, 68, 69, 77 },
};
static const uint8_t exti_irq[7] = { 6, 7, 8, 9, 10, 23, 40 };

void n32g455_set_analog_source(DeviceState *dev, int pin, N32AnalogSource fn,
                               void *opaque)
{
    N32G455State *s = N32G455_SOC(dev);

    assert(pin >= 0 && pin < N32_NUM_PINS);
    s->analog[pin].fn = fn;
    s->analog[pin].opaque = opaque;
}

void n32g455_set_pwm_sink(DeviceState *dev, N32PwmSink fn, void *opaque)
{
    N32G455State *s = N32G455_SOC(dev);

    s->pwm.fn = fn;
    s->pwm.opaque = opaque;
}

/* ---- reset of this chip only ---- */

static int n32g455_find_idle_loop(N32G455State *s);

/*
 * After a CPU reset: the core stays stopped until the next reset while the ROM
 * loader runs, or if the vector table is erased. The board locks up in the
 * second case; QEMU would abort.
 */
static void n32g455_start_core(void *opaque)
{
    N32G455State *s = opaque;
    const uint8_t *flash = memory_region_get_ram_ptr(&s->flash.array);

    if (s->rom.active || ldq_le_p(flash) == UINT64_MAX) {
        s->armv7m.cpu->power_state = PSCI_OFF;
        s->armv7m.cpu->env.halt_reason = HALT_PSCI;
        CPU(s->armv7m.cpu)->halted = 1;
    }
}

static void n32g455_cpu_reset(void *opaque)
{
    N32G455State *s = opaque;

    if (s->skip_reset) {
        return;
    }
    cpu_reset(CPU(s->armv7m.cpu));
    n32g455_start_core(s);
}

static void n32g455_reset_work(CPUState *cs, run_on_cpu_data data)
{
    N32G455State *s = data.host_ptr;
    int i;

    /* CTRLSTS: pin reset flag plus software or watchdog. */
    s->rcc.reset_flags = s->reset_cause == N32_RESET_IWDG ? 0x24000000 :
                         s->reset_cause == N32_RESET_PIN ? 0x04000000
                                                         : 0x14000000;
    s->bkp.keep = true;

    for (i = 0; i < N32_NUM_TIMS; i++) {
        device_cold_reset(DEVICE(&s->tim[i]));
    }
    for (i = 0; i < N32_NUM_USARTS; i++) {
        device_cold_reset(DEVICE(&s->usart[i]));
    }
    for (i = 0; i < N32_NUM_DMAS; i++) {
        device_cold_reset(DEVICE(&s->dma[i]));
    }
    for (i = 0; i < N32_NUM_ADCS; i++) {
        device_cold_reset(DEVICE(&s->adc[i]));
    }
    for (i = 0; i < N32_NUM_SPIS; i++) {
        device_cold_reset(DEVICE(&s->spi[i]));
    }
    device_cold_reset(DEVICE(&s->gpio));
    device_cold_reset(DEVICE(&s->iwdg));
    device_cold_reset(DEVICE(&s->bkp));
    device_cold_reset(DEVICE(&s->flash));
    device_cold_reset(DEVICE(&s->coretim));
    device_cold_reset(DEVICE(&s->rcc));
    device_cold_reset(DEVICE(&s->armv7m.nvic));
    s->reset_pending = false;
    s->reset_time_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    cpu_reset(cs);
    n32_rom_run(&s->rom, s->boot_rom);
    n32g455_start_core(s);
    if (s->idle_skip) {
        n32g455_find_idle_loop(s);
    }
    n32_tick_find(s);
}

static void n32g455_reset_chip(N32G455State *s, N32ResetCause cause)
{
    s->reset_cause = cause;
    /* Sampled now: the pin may change before the deferred work runs. */
    s->boot_rom = s->boot0;
    if (s->reset_pending) {
        return;
    }
    s->reset_pending = true;
    async_run_on_cpu(CPU(s->armv7m.cpu), n32g455_reset_work,
                     RUN_ON_CPU_HOST_PTR(s));
}

/* Line 0: AIRCR.SYSRESETREQ, line 1: watchdog. */
static void n32g455_reset_request(void *opaque, int n, int level)
{
    if (level) {
        n32g455_reset_chip(opaque, n ? N32_RESET_IWDG : N32_RESET_SOFTWARE);
    }
}

/* The ROM executed its reset command. */
static void n32g455_rom_reset(void *opaque)
{
    n32g455_reset_chip(opaque, N32_RESET_SOFTWARE);
}

static void n32g455_set_boot0(void *opaque, int n, int level)
{
    N32G455State *s = opaque;

    s->boot0 = level;
}

/*
 * Only a real falling-then-rising pulse resets the chip. The board pull-up on
 * PG13 keeps NRST high while the T113 pin is an input or in reset, so a T113
 * watchdog reset does not pull NRST low.
 */
static void n32g455_set_nrst(void *opaque, int n, int level)
{
    N32G455State *s = opaque;

    if (!level) {
        s->nrst_low = true;
    } else if (s->nrst_low) {
        s->nrst_low = false;
        s->nrst_edges++;
        n32g455_reset_chip(s, N32_RESET_PIN);
    }
}

/* RCC peripheral reset bits follow the address map, see get_rcc_info(). */
static void n32g455_periph_reset(void *opaque, int bus, uint32_t bits)
{
    N32G455State *s = opaque;
    uint32_t bus_base = bus == 1 ? 0x40000000 : 0x40010000;
    int i;

#define HIT(base) ((base) >= bus_base && (base) < bus_base + 0x8000 && \
                   (bits & BIT(((base) - bus_base) / 0x400)))
    for (i = 0; i < N32_NUM_USARTS; i++) {
        if (HIT(usart_map[i].base)) {
            device_cold_reset(DEVICE(&s->usart[i]));
        }
    }
    for (i = 0; i < N32_NUM_TIMS; i++) {
        if (HIT(tim_map[i].base)) {
            device_cold_reset(DEVICE(&s->tim[i]));
        }
    }
    for (i = 0; i < N32_NUM_SPIS; i++) {
        if (HIT(spi_base[i])) {
            device_cold_reset(DEVICE(&s->spi[i]));
        }
    }
#undef HIT
    if (bus == 2) {
        n32_gpio_periph_reset(&s->gpio, bits);
    }
}

static void n32g455_af_changed(void *opaque)
{
    N32G455State *s = opaque;
    int i;

    for (i = 0; i < N32_NUM_TIMS; i++) {
        n32_tim_refresh_pwm(&s->tim[i]);
    }
}

static void n32g455_dma_kick(void *opaque)
{
    N32G455State *s = opaque;
    int i;

    for (i = 0; i < N32_NUM_USARTS; i++) {
        n32_usart_dma_kick(&s->usart[i]);
    }
}

/* ---- images ---- */

static bool n32g455_parse_hex(const char *name, const char *text,
                              uint8_t *flash, Error **errp)
{
    uint32_t upper = 0;
    int line = 0;

    while (*text) {
        uint8_t rec[260];
        uint8_t sum = 0;
        uint32_t addr;
        int n = 0;

        text += strspn(text, "\r\n\t ");
        if (!*text) {
            break;
        }
        line++;
        if (*text++ != ':') {
            goto bad;
        }
        while (g_ascii_isxdigit(text[0]) && g_ascii_isxdigit(text[1])) {
            if (n == sizeof(rec)) {
                goto bad;
            }
            rec[n] = g_ascii_xdigit_value(text[0]) << 4 |
                     g_ascii_xdigit_value(text[1]);
            sum += rec[n++];
            text += 2;
        }
        if (n < 5 || n != rec[0] + 5 || sum) {
            goto bad;
        }
        switch (rec[3]) {
        case 0:
            addr = upper + lduw_be_p(rec + 1);
            if (addr < N32_FLASH_BASE ||
                addr + rec[0] > N32_FLASH_BASE + N32_FLASH_SIZE) {
                goto bad;
            }
            memcpy(flash + addr - N32_FLASH_BASE, rec + 4, rec[0]);
            break;
        case 1:
            return true;
        case 2:
        case 4:
            if (rec[0] != 2) {
                goto bad;
            }
            upper = lduw_be_p(rec + 4) << (rec[3] == 4 ? 16 : 4);
            break;
        }
    }
    error_setg(errp, "%s: Intel HEX file has no end record", name);
    return false;

bad:
    error_setg(errp, "%s: bad Intel HEX record %d", name, line);
    return false;
}

static bool n32g455_load(N32G455State *s, const char *name, uint32_t base,
                         Error **errp)
{
    uint8_t *flash = memory_region_get_ram_ptr(&s->flash.array);
    g_autofree char *path = NULL;
    g_autofree char *data = NULL;
    g_autoptr(GError) gerr = NULL;
    gsize len;

    if (!name || !*name) {
        return true;
    }
    path = qemu_find_file(QEMU_FILE_TYPE_BIOS, name);
    if (!g_file_get_contents(path ? path : name, &data, &len, &gerr)) {
        error_setg(errp, "%s", gerr->message);
        return false;
    }
    if (len && data[0] == ':') {
        return n32g455_parse_hex(name, data, flash, errp);
    }
    if (base < N32_FLASH_BASE || base - N32_FLASH_BASE > N32_FLASH_SIZE ||
        len > N32_FLASH_SIZE - (base - N32_FLASH_BASE)) {
        error_setg(errp, "%s does not fit in flash at 0x%x", name, base);
        return false;
    }
    memcpy(flash + base - N32_FLASH_BASE, data, len);
    return true;
}

/*
 * ---- idle loop ----
 *
 * After a pass in which no task was woken, run_tasks() in sched.c sets
 * tasks_status to -1 and spins on irq_poll() until an interrupt handler
 * clears it. Interrupts are masked outside irq_poll(). No task runs and no
 * peripheral is read there, so the core may sleep at the loop head:
 *
 *        movs   r3, #255
 *        strb   r3, [rN, #8]
 *  head: bl     irq_poll             ; cpsie i; nop; cpsid i; bx lr
 *        ldrsb  r3, [rN, #8]
 *        cmp    r3, #0
 *        bne    head
 *
 * Both stock images contain it exactly once. Guest memory is never changed.
 */
#define IDLE_LOOP_INSNS 8

static bool n32g455_is_idle_loop(const uint8_t *flash, uint32_t at)
{
    static const uint16_t poll[] = { 0xb662, 0xbf00, 0xb672, 0x4770 };
    uint16_t op[9];
    uint32_t target, s, i1, i2;
    int i;

    for (i = 0; i < ARRAY_SIZE(op); i++) {
        op[i] = lduw_le_p(flash + at + i * 2);
    }
    if (op[0] != 0x23ff || (op[1] & 0xffc7) != 0x7203 ||
        (op[2] & 0xf800) != 0xf000 || (op[3] & 0xd000) != 0xd000 ||
        op[4] != (0xf990 | extract32(op[1], 3, 3)) || op[5] != 0x3008 ||
        op[6] != 0x2b00 || op[7] != 0xd1f9) {
        return false;
    }
    s = extract32(op[2], 10, 1);
    i1 = !(extract32(op[3], 13, 1) ^ s);
    i2 = !(extract32(op[3], 11, 1) ^ s);
    target = at + 8 + sextract32(s << 24 | i1 << 23 | i2 << 22 |
                                 extract32(op[2], 0, 10) << 12 |
                                 extract32(op[3], 0, 11) << 1, 0, 25);
    if (target > N32_FLASH_SIZE - sizeof(poll)) {
        return false;
    }
    for (i = 0; i < ARRAY_SIZE(poll); i++) {
        if (lduw_le_p(flash + target + i * 2) != poll[i]) {
            return false;
        }
    }
    return true;
}

/* ARMCPU::idle_loop_same: whoever changed the flash, it is compared here. */
static bool n32g455_idle_loop_same(void *opaque)
{
    N32G455State *s = opaque;

    return n32g455_is_idle_loop(memory_region_get_ram_ptr(&s->flash.array),
                                s->armv7m.cpu->idle_loop_pc - 4 -
                                N32_FLASH_BASE);
}

/* Returns the number of matches; the CPU gets the loop only if it is one. */
static int n32g455_find_idle_loop(N32G455State *s)
{
    const uint8_t *flash = memory_region_get_ram_ptr(&s->flash.array);
    uint32_t at, head = 0;
    int found = 0;

    for (at = 0; at + 18 <= N32_FLASH_SIZE; at += 2) {
        if (lduw_le_p(flash + at) == 0x23ff &&
            n32g455_is_idle_loop(flash, at)) {
            head = N32_FLASH_BASE + at + 4;
            found++;
        }
    }
    s->armv7m.cpu->idle_loop_insns = IDLE_LOOP_INSNS;
    s->armv7m.cpu->idle_loop_pc = found == 1 ? head : 0;
    s->armv7m.cpu->idle_loop_same = n32g455_idle_loop_same;
    s->armv7m.cpu->idle_loop_opaque = s;
    return found;
}

static bool n32g455_app_is_blank(N32G455State *s)
{
    const uint8_t *flash = memory_region_get_ram_ptr(&s->flash.array);
    uint32_t off = s->app_base - N32_FLASH_BASE;

    return off <= N32_FLASH_SIZE - 4 && ldl_le_p(flash + off) == UINT32_MAX;
}

/* The bootloader or the application has programmed the flash. */
static void n32g455_flash_relocked(void *opaque)
{
    N32G455State *s = opaque;

    if (s->idle_skip) {
        n32g455_find_idle_loop(s);
    }
    n32_tick_find(s);
}

/* ---- construction ---- */

static void n32g455_map(N32G455State *s, void *dev, int n, uint32_t base)
{
    memory_region_add_subregion(&s->container, base,
                                sysbus_mmio_get_region(SYS_BUS_DEVICE(dev), n));
}

static void n32g455_irq(N32G455State *s, void *dev, int n, int irq)
{
    sysbus_connect_irq(SYS_BUS_DEVICE(dev), n,
                       qdev_get_gpio_in(DEVICE(&s->armv7m), irq));
}

static int n32g455_reparent_sysbus(Object *child, void *opaque)
{
    BusState *bus = opaque;
    DeviceState *dev = (DeviceState *)object_dynamic_cast(child, TYPE_DEVICE);

    if (dev && dev->parent_bus == sysbus_get_default()) {
        qdev_set_parent_bus(dev, bus, &error_abort);
    }
    return 0;
}

static void n32g455_realize(DeviceState *dev, Error **errp)
{
    N32G455State *s = N32G455_SOC(dev);
    static const UnimplementedDeviceConfig unimp[] = {
        { "unimp-periph", "n32g455.periph", 0x40000000, 0x40000, -1000 },
        { "unimp-system", "n32g455.system", 0x1ffff000, 0x1000, -1000 },
        { }
    };
    /* RAM block names must be unique, and a board may hold several SoCs. */
    g_autofree char *path = object_get_canonical_path(OBJECT(dev));
    g_autofree char *sram_name = g_strdup_printf("%s/sram", path);
    int i, j;

    /* Clock consumers must be connected before they are realized. */
    qdev_connect_clock_in(DEVICE(&s->armv7m), "cpuclk", s->rcc.hclk);
    qdev_connect_clock_in(DEVICE(&s->coretim), "clk", s->rcc.hclk);
    for (i = 0; i < N32_NUM_USARTS; i++) {
        qdev_connect_clock_in(DEVICE(&s->usart[i]), "clk",
                              usart_map[i].base >= 0x40010000 ? s->rcc.pclk2
                                                              : s->rcc.pclk1);
    }
    for (i = 0; i < N32_NUM_TIMS; i++) {
        qdev_connect_clock_in(DEVICE(&s->tim[i]), "clk",
                              tim_map[i].base >= 0x40010000 ? s->rcc.timclk2
                                                            : s->rcc.timclk1);
    }

    if (!memory_region_init_ram(&s->sram, OBJECT(dev), sram_name,
                                s->sram_size, errp)) {
        return;
    }
    memory_region_add_subregion(&s->container, N32_SRAM_BASE, &s->sram);

    if (!qdev_realize(DEVICE(&s->flash), &s->bus, errp)) {
        return;
    }
    n32g455_map(s, &s->flash, 0, 0x40022000);
    n32g455_map(s, &s->flash, 1, N32_FLASH_BASE);
    /* BOOT0 low: flash also appears at 0, where the core fetches vectors. */
    memory_region_init_alias(&s->flash_alias, OBJECT(dev), "n32g455-boot",
                             &s->flash.array, 0, N32_FLASH_SIZE);
    memory_region_add_subregion(&s->container, 0, &s->flash_alias);
    if (!n32g455_load(s, s->bootloader, N32_FLASH_BASE, errp) ||
        !n32g455_load(s, s->app, s->app_base, errp)) {
        return;
    }

    create_unimplemented_devices(OBJECT(dev), &s->container, unimp);

    s->rcc.periph_reset = n32g455_periph_reset;
    s->rcc.periph_reset_opaque = s;
    if (!qdev_realize(DEVICE(&s->rcc), &s->bus, errp)) {
        return;
    }
    n32g455_map(s, &s->rcc, 0, 0x40021000);

    /* Core. The bit-band alias carries PWR_BackupAccessEnable(). */
    qdev_prop_set_uint32(DEVICE(&s->armv7m), "num-irq", N32_NUM_IRQ);
    qdev_prop_set_uint8(DEVICE(&s->armv7m), "num-prio-bits", 4);
    qdev_prop_set_string(DEVICE(&s->armv7m), "cpu-type",
                         ARM_CPU_TYPE_NAME("cortex-m4"));
    qdev_prop_set_bit(DEVICE(&s->armv7m), "enable-bitband", true);
    object_property_set_link(OBJECT(&s->armv7m), "memory",
                             OBJECT(&s->container), &error_abort);
    if (!qdev_realize(DEVICE(&s->armv7m), &s->bus, errp)) {
        return;
    }
    qdev_connect_gpio_out_named(DEVICE(&s->armv7m), "SYSRESETREQ", 0,
                                qdev_get_gpio_in_named(dev, "reset-req", 0));

    if (!qdev_realize(DEVICE(&s->coretim), &s->bus, errp)) {
        return;
    }
    memory_region_add_subregion_overlap(&s->armv7m.container, 0xe000e010,
        sysbus_mmio_get_region(SYS_BUS_DEVICE(&s->coretim), 0), 2);
    memory_region_add_subregion_overlap(&s->armv7m.container, 0xe0001000,
        sysbus_mmio_get_region(SYS_BUS_DEVICE(&s->coretim), 1), 2);
    sysbus_connect_irq(SYS_BUS_DEVICE(&s->coretim), 0,
                       qdev_get_gpio_in_named(DEVICE(&s->armv7m.nvic),
                                              "systick-trigger", M_REG_NS));

    s->gpio.af_changed = n32g455_af_changed;
    s->gpio.af_opaque = s;
    if (!qdev_realize(DEVICE(&s->gpio), &s->bus, errp)) {
        return;
    }
    for (i = 0; i < N32_NUM_PORTS; i++) {
        n32g455_map(s, &s->gpio, i, 0x40010800 + i * 0x400);
    }
    n32g455_map(s, &s->gpio, N32_NUM_PORTS, 0x40010000);
    n32g455_map(s, &s->gpio, N32_NUM_PORTS + 1, 0x40010400);
    for (i = 0; i < ARRAY_SIZE(exti_irq); i++) {
        n32g455_irq(s, &s->gpio, i, exti_irq[i]);
    }

    address_space_init(&s->as, &s->container, "n32g455-dma");
    for (i = 0; i < N32_NUM_DMAS; i++) {
        s->dma[i].as = &s->as;
        s->dma[i].kick = n32g455_dma_kick;
        s->dma[i].kick_opaque = s;
        if (!qdev_realize(DEVICE(&s->dma[i]), &s->bus, errp)) {
            return;
        }
        n32g455_map(s, &s->dma[i], 0, dma_base[i]);
        for (j = 0; j < N32_DMA_CHANNELS; j++) {
            n32g455_irq(s, &s->dma[i], j, dma_irq[i][j]);
        }
    }

    for (i = 0; i < N32_NUM_USARTS; i++) {
        s->usart[i].base = usart_map[i].base;
        s->usart[i].lossless = i == 0;
        for (j = 0; j < N32_NUM_DMAS; j++) {
            s->usart[i].dma[j] = &s->dma[j];
        }
        if (!qdev_realize(DEVICE(&s->usart[i]), &s->bus, errp)) {
            return;
        }
        n32g455_map(s, &s->usart[i], 0, usart_map[i].base);
        n32g455_irq(s, &s->usart[i], 0, usart_map[i].irq);
    }

    for (i = 0; i < N32_NUM_TIMS; i++) {
        s->tim[i].index = i + 1;
        s->tim[i].gpio = &s->gpio;
        s->tim[i].pwm = &s->pwm;
        s->tim[i].core = &s->coretim;
        s->tim[i].nvic = &s->armv7m.nvic;
        if (!qdev_realize(DEVICE(&s->tim[i]), &s->bus, errp)) {
            return;
        }
        n32g455_map(s, &s->tim[i], 0, tim_map[i].base);
        n32g455_irq(s, &s->tim[i], 0, tim_map[i].irq);
    }

    for (i = 0; i < N32_NUM_ADCS; i++) {
        s->adc[i].index = i;
        s->adc[i].rcc = &s->rcc;
        s->adc[i].pins = s->analog;
        if (!qdev_realize(DEVICE(&s->adc[i]), &s->bus, errp)) {
            return;
        }
        n32g455_map(s, &s->adc[i], 0, adc_base[i]);
    }

    for (i = 0; i < N32_NUM_SPIS; i++) {
        if (!qdev_realize(DEVICE(&s->spi[i]), &s->bus, errp)) {
            return;
        }
        n32g455_map(s, &s->spi[i], 0, spi_base[i]);
    }

    if (!qdev_realize(DEVICE(&s->bkp), &s->bus, errp)) {
        return;
    }
    n32g455_map(s, &s->bkp, 0, 0x40006c00);
    n32g455_map(s, &s->bkp, 1, 0x40007000);

    if (!qdev_realize(DEVICE(&s->iwdg), &s->bus, errp)) {
        return;
    }
    n32g455_map(s, &s->iwdg, 0, 0x40003000);
    sysbus_connect_irq(SYS_BUS_DEVICE(&s->iwdg), 0,
                       qdev_get_gpio_in_named(dev, "reset-req", 1));

    s->rom.usart = &s->usart[0];
    s->rom.flash = &s->flash.array;
    s->rom.reset = n32g455_rom_reset;
    s->rom.reset_opaque = s;
    if (!qdev_realize(DEVICE(&s->rom), &s->bus, errp)) {
        return;
    }
    s->usart[0].rom = &s->rom;

    /*
     * armv7m_realize() places nvic, systick and bitband on main_system_bus.
     * Move every descendant sysbus device onto s->bus so a T113 watchdog
     * reset (skip_reset=true) does not reset NVIC or SysTick.
     */
    object_child_foreach_recursive(OBJECT(dev), n32g455_reparent_sysbus,
                                   &s->bus);

    qemu_register_reset(n32g455_cpu_reset, s);

    /* Guest insns charged under icount without being executed. */
    object_property_add_uint64_ptr(OBJECT(dev), "idle-skipped-insns",
                                   &s->armv7m.cpu->idle_loop_skipped,
                                   OBJ_PROP_FLAG_READ);
    object_property_add_uint64_ptr(OBJECT(dev), "ticks-skipped",
                                   &s->tick.skipped, OBJ_PROP_FLAG_READ);
    object_property_add_uint32_ptr(OBJECT(dev), "nrst-edges",
                                   &s->nrst_edges, OBJ_PROP_FLAG_READ);
    n32_tick_find(s);
    s->flash.relocked = n32g455_flash_relocked;
    s->flash.relocked_opaque = s;
    if (s->idle_skip) {
        int found = n32g455_find_idle_loop(s);

        /* Without an application the bootloader has yet to flash one. */
        if (found != 1 && !(found == 0 && n32g455_app_is_blank(s))) {
            error_setg(errp, "idle-skip: the idle loop of run_tasks() occurs "
                       "%d times in flash, expected once; start without "
                       "idle-skip", found);
        }
    }
}

static void n32g455_init(Object *obj)
{
    N32G455State *s = N32G455_SOC(obj);
    DeviceState *dev = DEVICE(obj);
    int i;

    qbus_init(&s->bus, sizeof(s->bus), TYPE_SYSTEM_BUS, dev, "n32-bus");
    memory_region_init(&s->container, obj, "n32g455", UINT64_MAX);

    object_initialize_child(obj, "armv7m", &s->armv7m, TYPE_ARMV7M);
    object_initialize_child(obj, "rcc", &s->rcc, TYPE_N32_RCC);
    object_initialize_child(obj, "coretim", &s->coretim, TYPE_N32_CORETIM);
    object_initialize_child(obj, "gpio", &s->gpio, TYPE_N32_GPIO);
    object_initialize_child(obj, "flash", &s->flash, TYPE_N32_FLASH);
    object_initialize_child(obj, "bkp", &s->bkp, TYPE_N32_BKP);
    object_initialize_child(obj, "iwdg", &s->iwdg, TYPE_N32_IWDG);
    object_initialize_child(obj, "rom", &s->rom, TYPE_N32_ROM);
    for (i = 0; i < N32_NUM_DMAS; i++) {
        object_initialize_child(obj, "dma[*]", &s->dma[i], TYPE_N32_DMA);
    }
    for (i = 0; i < N32_NUM_USARTS; i++) {
        g_autofree char *name = g_strdup_printf("serial%d", i);

        object_initialize_child(obj, "usart[*]", &s->usart[i],
                                TYPE_N32_USART);
        object_property_add_alias(obj, name, OBJECT(&s->usart[i]), "chardev");
    }
    for (i = 0; i < N32_NUM_TIMS; i++) {
        object_initialize_child(obj, "tim[*]", &s->tim[i], TYPE_N32_TIM);
    }
    for (i = 0; i < N32_NUM_ADCS; i++) {
        object_initialize_child(obj, "adc[*]", &s->adc[i], TYPE_N32_ADC);
    }
    for (i = 0; i < N32_NUM_SPIS; i++) {
        object_initialize_child(obj, "spi[*]", &s->spi[i], TYPE_N32_SPI);
    }
    object_property_add_alias(obj, "hse-hz", OBJECT(&s->rcc), "hse-hz");

    qdev_pass_gpios(DEVICE(&s->gpio), dev, "pin-out");
    qdev_pass_gpios(DEVICE(&s->gpio), dev, "pin-oe");
    qdev_pass_gpios(DEVICE(&s->gpio), dev, "pin-in");
    qdev_init_gpio_in_named(dev, n32g455_reset_request, "reset-req", 2);
    qdev_init_gpio_in_named(dev, n32g455_set_boot0, "boot0", 1);
    qdev_init_gpio_in_named(dev, n32g455_set_nrst, "nrst", 1);
}

/* Registered after its children, so their state and the flash are loaded. */
static int n32g455_post_load(void *opaque, int version_id)
{
    N32G455State *s = opaque;

    for (int i = 0; i < N32_NUM_TIMS; i++) {
        n32_tim_loaded(&s->tim[i]);
    }
    if (s->idle_skip) {
        n32g455_find_idle_loop(s);
    }
    n32_tick_find(s);
    return 0;
}

static bool n32g455_nrst_needed(void *opaque)
{
    N32G455State *s = opaque;

    return s->nrst_low || s->nrst_edges != 0 || s->reset_time_ns != 0;
}

static const VMStateDescription n32g455_vmstate_nrst = {
    .name = TYPE_N32G455_SOC "/nrst",
    .version_id = 1,
    .minimum_version_id = 1,
    .needed = n32g455_nrst_needed,
    .fields = (const VMStateField[]) {
        VMSTATE_BOOL(nrst_low, N32G455State),
        VMSTATE_UINT32(nrst_edges, N32G455State),
        VMSTATE_INT64(reset_time_ns, N32G455State),
        VMSTATE_END_OF_LIST()
    }
};

static const VMStateDescription n32g455_vmstate = {
    .name = TYPE_N32G455_SOC,
    .version_id = 1,
    .minimum_version_id = 1,
    .post_load = n32g455_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_BOOL(boot0, N32G455State),
        VMSTATE_BOOL(boot_rom, N32G455State),
        VMSTATE_END_OF_LIST()
    },
    .subsections = (const VMStateDescription * const []) {
        &n32g455_vmstate_nrst,
        NULL
    }
};

static bool n32g455_get_skip_reset(Object *obj, Error **errp)
{
    return N32G455_SOC(obj)->skip_reset;
}

static void n32g455_set_skip_reset(Object *obj, bool value, Error **errp)
{
    N32G455_SOC(obj)->skip_reset = value;
}

static void n32g455_get_uptime_ns(Object *obj, Visitor *v, const char *name,
                                  void *opaque, Error **errp)
{
    N32G455State *s = N32G455_SOC(obj);
    int64_t up = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) - s->reset_time_ns;

    visit_type_int64(v, name, &up, errp);
}

static void n32g455_reset_enter(Object *obj, ResetType type)
{
    N32G455State *s = N32G455_SOC(obj);
    N32G455Class *nc = N32G455_SOC_GET_CLASS(obj);

    if (s->skip_reset) {
        return;
    }
    if (nc->parent_phases.enter) {
        nc->parent_phases.enter(obj, type);
    }
    s->nrst_low = false;
    s->nrst_edges = 0;
    s->reset_time_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
}

static void n32g455_reset_hold(Object *obj, ResetType type)
{
    N32G455State *s = N32G455_SOC(obj);
    N32G455Class *nc = N32G455_SOC_GET_CLASS(obj);

    if (s->skip_reset) {
        return;
    }
    if (nc->parent_phases.hold) {
        nc->parent_phases.hold(obj, type);
    }
}

static void n32g455_reset_exit(Object *obj, ResetType type)
{
    N32G455State *s = N32G455_SOC(obj);
    N32G455Class *nc = N32G455_SOC_GET_CLASS(obj);

    if (s->skip_reset) {
        return;
    }
    if (nc->parent_phases.exit) {
        nc->parent_phases.exit(obj, type);
    }
}

static void n32g455_reset_child_foreach(Object *obj,
                                        ResettableChildCallback cb,
                                        void *opaque, ResetType type)
{
    N32G455State *s = N32G455_SOC(obj);
    N32G455Class *nc = N32G455_SOC_GET_CLASS(obj);

    if (s->skip_reset) {
        return;
    }
    if (nc->parent_child_foreach) {
        nc->parent_child_foreach(obj, cb, opaque, type);
    }
}

static const Property n32g455_properties[] = {
    DEFINE_PROP_STRING("bootloader", N32G455State, bootloader),
    DEFINE_PROP_STRING("app", N32G455State, app),
    DEFINE_PROP_UINT32("app-base", N32G455State, app_base, N32_FLASH_BASE),
    DEFINE_PROP_BOOL("idle-skip", N32G455State, idle_skip, false),
    DEFINE_PROP_BOOL("tick-skip", N32G455State, tick_skip, true),
    DEFINE_PROP_UINT32("sram-size", N32G455State, sram_size, N32_SRAM_SIZE),
};

static void n32g455_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);
    ResettableClass *rc = RESETTABLE_CLASS(klass);
    N32G455Class *nc = N32G455_SOC_CLASS(klass);

    dc->realize = n32g455_realize;
    dc->vmsd = &n32g455_vmstate;
    dc->desc = "Nationstech N32G455 SoC";
    device_class_set_props(dc, n32g455_properties);
    object_class_property_add_bool(klass, "skip-reset", n32g455_get_skip_reset,
                                   n32g455_set_skip_reset);
    object_class_property_add(klass, "uptime-ns", "int64", &int64_type_info,
                              n32g455_get_uptime_ns, NULL, NULL, NULL);
    resettable_class_set_parent_phases(rc, n32g455_reset_enter,
                                       n32g455_reset_hold,
                                       n32g455_reset_exit,
                                       &nc->parent_phases);
    nc->parent_child_foreach = rc->child_foreach;
    rc->child_foreach = n32g455_reset_child_foreach;
    /* Reason: the board has to connect pins and own the CPU. */
    dc->user_creatable = false;
}

/*
 * ---- test machines ----
 *
 * -kernel is the application, -bios the bootloader, -serial the host link.
 * pin-log=FILE records one line per event with its virtual time:
 *   NS out PIN LEVEL | NS oe PIN LEVEL | NS pwm PIN DUTY HZ
 * ad5m-mcus holds both boards: -kernel is the mainboard application,
 * eboard-app= the eboard one, -bios the eboard bootloader. Serial ports 0..6
 * and pins 0..111 are the mainboard, 7..13 and 112..223 the eboard. PWM is not
 * logged there.
 * busy-cores=N adds up to two Cortex-A7 that spin, to test how the MCUs share
 * virtual time with them.
 * analog=X is the level every ADC pin reads, as a fraction of VREF.
 */
#define N32_APP_MAINBOARD   0x08000000
#define N32_APP_EBOARD      0x08010000

#define TYPE_AD5M_MCU_MACHINE "ad5m-mcu-base-machine"
OBJECT_DECLARE_SIMPLE_TYPE(Ad5mMcuMachine, AD5M_MCU_MACHINE)

struct Ad5mMcuMachine {
    MachineState parent_obj;
    char *pin_log;
    char *analog;
    char *eboard_app;
    uint32_t busy_cores;
    MemoryRegion busy_rom;
    double analog_level;
    FILE *log;
};

static void ad5m_mcu_log_out(void *opaque, int n, int level)
{
    Ad5mMcuMachine *m = opaque;

    fprintf(m->log, "%" PRId64 " out %d %d\n",
            qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL), n, level);
}

static void ad5m_mcu_log_oe(void *opaque, int n, int level)
{
    Ad5mMcuMachine *m = opaque;

    fprintf(m->log, "%" PRId64 " oe %d %d\n",
            qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL), n, level);
}

static void ad5m_mcu_log_pwm(void *opaque, int pin, double duty, double hz)
{
    Ad5mMcuMachine *m = opaque;

    fprintf(m->log, "%" PRId64 " pwm %d %.6f %.3f\n",
            qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL), pin, duty, hz);
}

static double ad5m_mcu_analog(void *opaque, int64_t vtime_ns)
{
    return AD5M_MCU_MACHINE(opaque)->analog_level;
}

static DeviceState *ad5m_mcu_add(Ad5mMcuMachine *m, const char *name,
                                 const char *app, uint32_t app_base,
                                 const char *bootloader, int hd, int first_pin)
{
    DeviceState *soc = qdev_new(TYPE_N32G455_SOC);
    int i;

    if (!app) {
        error_report("no application image for the %s", name);
        exit(1);
    }
    object_property_add_child(OBJECT(m), name, OBJECT(soc));
    qdev_prop_set_string(soc, "app", app);
    qdev_prop_set_uint32(soc, "app-base", app_base);
    if (bootloader) {
        qdev_prop_set_string(soc, "bootloader", bootloader);
    }
    for (i = 0; i < N32_NUM_USARTS; i++) {
        g_autofree char *prop = g_strdup_printf("serial%d", i);

        qdev_prop_set_chr(soc, prop, serial_hd(hd + i));
    }
    sysbus_realize_and_unref(SYS_BUS_DEVICE(soc), &error_fatal);

    for (i = 0; i < N32_NUM_PINS; i++) {
        n32g455_set_analog_source(soc, i, ad5m_mcu_analog, m);
    }
    if (m->log) {
        for (i = 0; i < N32_NUM_PINS; i++) {
            qdev_connect_gpio_out_named(soc, "pin-out", i,
                qemu_allocate_irq(ad5m_mcu_log_out, m, first_pin + i));
            qdev_connect_gpio_out_named(soc, "pin-oe", i,
                qemu_allocate_irq(ad5m_mcu_log_oe, m, first_pin + i));
        }
    }
    return soc;
}

static void ad5m_mcu_open(Ad5mMcuMachine *m)
{
    if (m->analog && qemu_strtod_finite(m->analog, NULL,
                                        &m->analog_level) < 0) {
        error_report("analog: not a number: %s", m->analog);
        exit(1);
    }
    if (m->pin_log) {
        m->log = fopen(m->pin_log, "w");
        if (!m->log) {
            error_report("%s: %s", m->pin_log, strerror(errno));
            exit(1);
        }
        setvbuf(m->log, NULL, _IOLBF, 0);
    }
}

static void ad5m_mcu_init(MachineState *machine, uint32_t app_base)
{
    Ad5mMcuMachine *m = AD5M_MCU_MACHINE(machine);
    DeviceState *soc;

    ad5m_mcu_open(m);
    soc = ad5m_mcu_add(m, "soc", machine->kernel_filename, app_base,
                       machine->firmware, 0, 0);
    if (m->log) {
        n32g455_set_pwm_sink(soc, ad5m_mcu_log_pwm, m);
    }
}

static void ad5m_mainboard_init(MachineState *machine)
{
    ad5m_mcu_init(machine, N32_APP_MAINBOARD);
}

static void ad5m_eboard_init(MachineState *machine)
{
    ad5m_mcu_init(machine, N32_APP_EBOARD);
}

static void ad5m_busy_core_reset(void *opaque)
{
    cpu_reset(CPU(opaque));
}

/* As in the ad5m machine, the A7 cores come before the MCUs. */
static void ad5m_busy_cores_add(Ad5mMcuMachine *m)
{
    static const uint32_t spin[] = {
        0xe2800001,             /* add r0, r0, #1 */
        0xeafffffd,             /* b   .-4 */
    };
    int i;

    if (!m->busy_cores) {
        return;
    }
    memory_region_init_rom(&m->busy_rom, NULL, "busy.rom", 4 * KiB,
                           &error_fatal);
    memory_region_add_subregion(get_system_memory(), 0, &m->busy_rom);
    for (i = 0; i < ARRAY_SIZE(spin); i++) {
        stl_le_p(memory_region_get_ram_ptr(&m->busy_rom) + i * 4, spin[i]);
    }
    for (i = 0; i < m->busy_cores; i++) {
        Object *cpu = object_new(ARM_CPU_TYPE_NAME("cortex-a7"));

        object_property_add_child(OBJECT(m), "busy[*]", cpu);
        qdev_realize_and_unref(DEVICE(cpu), NULL, &error_fatal);
        qemu_register_reset(ad5m_busy_core_reset, cpu);
    }
}

static void ad5m_mcus_init(MachineState *machine)
{
    Ad5mMcuMachine *m = AD5M_MCU_MACHINE(machine);

    ad5m_mcu_open(m);
    if (m->busy_cores > 2) {
        error_report("busy-cores: at most 2");
        exit(1);
    }
    ad5m_busy_cores_add(m);
    ad5m_mcu_add(m, "mainboard", machine->kernel_filename, N32_APP_MAINBOARD,
                 NULL, 0, 0);
    ad5m_mcu_add(m, "eboard", m->eboard_app, N32_APP_EBOARD,
                 machine->firmware, N32_NUM_USARTS, N32_NUM_PINS);
}

static char *ad5m_mcus_get_eboard_app(Object *obj, Error **errp)
{
    return g_strdup(AD5M_MCU_MACHINE(obj)->eboard_app);
}

static void ad5m_mcus_set_eboard_app(Object *obj, const char *val,
                                     Error **errp)
{
    Ad5mMcuMachine *m = AD5M_MCU_MACHINE(obj);

    g_free(m->eboard_app);
    m->eboard_app = g_strdup(val);
}

static void ad5m_mcus_get_busy_cores(Object *obj, Visitor *v,
                                     const char *name, void *opaque,
                                     Error **errp)
{
    visit_type_uint32(v, name, &AD5M_MCU_MACHINE(obj)->busy_cores, errp);
}

static void ad5m_mcus_set_busy_cores(Object *obj, Visitor *v,
                                     const char *name, void *opaque,
                                     Error **errp)
{
    visit_type_uint32(v, name, &AD5M_MCU_MACHINE(obj)->busy_cores, errp);
}

static char *ad5m_mcu_get_pin_log(Object *obj, Error **errp)
{
    return g_strdup(AD5M_MCU_MACHINE(obj)->pin_log);
}

static void ad5m_mcu_set_pin_log(Object *obj, const char *val, Error **errp)
{
    Ad5mMcuMachine *m = AD5M_MCU_MACHINE(obj);

    g_free(m->pin_log);
    m->pin_log = g_strdup(val);
}

static char *ad5m_mcu_get_analog(Object *obj, Error **errp)
{
    return g_strdup(AD5M_MCU_MACHINE(obj)->analog);
}

static void ad5m_mcu_set_analog(Object *obj, const char *val, Error **errp)
{
    Ad5mMcuMachine *m = AD5M_MCU_MACHINE(obj);

    g_free(m->analog);
    m->analog = g_strdup(val);
}

static void ad5m_mcu_base_class_init(ObjectClass *oc, const void *data)
{
    static const char * const cpu_types[] = {
        ARM_CPU_TYPE_NAME("cortex-m4"), NULL
    };
    MachineClass *mc = MACHINE_CLASS(oc);

    mc->valid_cpu_types = cpu_types;
    mc->max_cpus = 1;
    mc->no_parallel = 1;
    mc->no_floppy = 1;
    mc->no_cdrom = 1;
    object_class_property_add_str(oc, "pin-log", ad5m_mcu_get_pin_log,
                                  ad5m_mcu_set_pin_log);
    object_class_property_set_description(oc, "pin-log",
                                          "File for pin edges and PWM duty");
    object_class_property_add_str(oc, "analog", ad5m_mcu_get_analog,
                                  ad5m_mcu_set_analog);
    object_class_property_set_description(oc, "analog",
                                          "Level of all ADC pins, 0..1");
}

static void ad5m_mainboard_class_init(ObjectClass *oc, const void *data)
{
    MachineClass *mc = MACHINE_CLASS(oc);

    mc->desc = "AD5M mainboard MCU alone (N32G455)";
    mc->init = ad5m_mainboard_init;
}

static void ad5m_eboard_class_init(ObjectClass *oc, const void *data)
{
    MachineClass *mc = MACHINE_CLASS(oc);

    mc->desc = "AD5M eboard MCU alone (N32G455)";
    mc->init = ad5m_eboard_init;
}

static void ad5m_mcus_class_init(ObjectClass *oc, const void *data)
{
    MachineClass *mc = MACHINE_CLASS(oc);

    mc->desc = "AD5M mainboard and eboard MCUs (2x N32G455)";
    mc->init = ad5m_mcus_init;
    mc->min_cpus = mc->max_cpus = mc->default_cpus = 4;
    object_class_property_add_str(oc, "eboard-app", ad5m_mcus_get_eboard_app,
                                  ad5m_mcus_set_eboard_app);
    object_class_property_set_description(oc, "eboard-app",
                                          "Eboard application image");
    object_class_property_add(oc, "busy-cores", "uint32", &uint32_type_info,
                              ad5m_mcus_get_busy_cores,
                              ad5m_mcus_set_busy_cores, NULL, NULL);
    object_class_property_set_description(oc, "busy-cores",
                                          "Spinning Cortex-A7 cores, 0..2");
}

static const TypeInfo n32g455_soc_types[] = {
    {
        .name = TYPE_N32G455_SOC,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(N32G455State),
        .instance_init = n32g455_init,
        .class_size = sizeof(N32G455Class),
        .class_init = n32g455_class_init,
    }, {
        .name = TYPE_AD5M_MCU_MACHINE,
        .parent = TYPE_MACHINE,
        .instance_size = sizeof(Ad5mMcuMachine),
        .class_init = ad5m_mcu_base_class_init,
        .abstract = true,
    }, {
        .name = MACHINE_TYPE_NAME("ad5m-mainboard"),
        .parent = TYPE_AD5M_MCU_MACHINE,
        .class_init = ad5m_mainboard_class_init,
    }, {
        .name = MACHINE_TYPE_NAME("ad5m-eboard"),
        .parent = TYPE_AD5M_MCU_MACHINE,
        .class_init = ad5m_eboard_class_init,
    }, {
        .name = MACHINE_TYPE_NAME("ad5m-mcus"),
        .parent = TYPE_AD5M_MCU_MACHINE,
        .class_init = ad5m_mcus_class_init,
    },
};

DEFINE_TYPES(n32g455_soc_types)
