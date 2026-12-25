/*
 * Allwinner T113-S3 (sun8iw20p1) SoC.
 *
 * Addresses and interrupt numbers come from the stock device tree
 * (ad5m-decomp, br-external/board/ad5m/stock/kernel.dts). Interrupts are GIC
 * SPI numbers: the second cell of a DT "interrupts" entry, and the input
 * number of the arm_gic device.
 *
 * Optional blocks
 * ---------------
 * The devices below are created by type name when the type is registered.
 * Otherwise t113-regs stubs cover their addresses. Adding one needs no edit
 * here: register the type with exactly this interface.
 *
 * "dma-memory" is a link<memory-region> property. Every property marked (opt)
 * is set only if the device has it. All types derive from sys-bus-device.
 *
 * t113-iommu
 *   property dma-memory      physical address space to walk and forward to
 *   mmio 0  0x02010000 +0x1000
 *   mmio 1..5  never mapped into the CPU's address space: one translated
 *              view (IOMMUMemoryRegion or similar) per DT master ID:
 *              1 = VE (0), 2 = CSI (1), 3 = DE (2), 4 = G2D (3), 5 = DI (4)
 *   irq 0   SPI 64
 *   Realized before its masters. Master N gets region 1 + N as dma-memory.
 *
 * t113-de
 *   property dma-memory      IOMMU view of master 2, or system memory
 *   mmio 0  0x05000000 +0x400000
 *   no interrupt: the stock driver takes none for the DE (dev_disp.c, only
 *   with DE_VERSION_V33X). An irq output is left unconnected.
 *
 * t113-tcon
 *   property de (opt)        link to the t113-de device, realized before
 *   mmio 0  0x05460000 +0x1000   TCON-TOP (DPSS)
 *   mmio 1  0x05461000 +0x1000   TCON-LCD0
 *   mmio 2  0x05470000 +0x1000   TCON-TV0
 *   irq 0   SPI 90  TCON-LCD0
 *   irq 1   SPI 91  TCON-TV0
 *   The DSI block at 0x05450000 (SPI 92) stays a stub of the SoC.
 *
 * t113-twi (four instances)
 *   mmio 0  0x02502000 + n * 0x400, size 0x400
 *   irq 0   SPI 9 + n
 *   child bus "i2c" (TYPE_I2C_BUS). The machine puts nothing on it: the
 *   touch screen is on the TPADC.
 *   (opt) named GPIO outputs "drq-tx" and "drq-rx": level, high while the
 *   FIFO can take or give one burst. Wired to the DMAC inputs "drq-dst" and
 *   "drq-src" number 43 + n, where the DT has a request for TWI n.
 *
 * t113-tpadc
 *   mmio 0  0x02009c00 +0x400
 *   irq 0   SPI 62
 *
 * t113-pwm
 *   mmio 0  0x02000c00 +0x400
 *   no interrupt in the DT
 *
 * t113-usb
 *   property dma-memory
 *   mmio 0  0x04100000 +0x1000   OTG core and PHY control
 *   mmio 1  0x04101000 +0x1000   EHCI0 +0, OHCI0 +0x400, PHY +0x800
 *   mmio 2  0x04200000 +0x1000   EHCI1 +0, OHCI1 +0x400, PHY +0x800
 *   irq 0..4  SPI 29 OTG, 30 EHCI0, 31 OHCI0, 33 EHCI1, 34 OHCI1
 *
 * t113-emac
 *   property dma-memory; NIC properties, configured as model "emac"
 *   mmio 0  0x04500000 +0x10000
 *   irq 0   SPI 46
 *
 * The controller boards and the plant belong to the machine, see ad5m.c.
 *
 * PIO pins are the named GPIO arrays "pin-out" and "pin-in" of the PIO
 * device, indexed by T113_PIN(bank, n).
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/cutils.h"
#include "qemu/module.h"
#include "qemu/units.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-properties-system.h"
#include "hw/core/irq.h"
#include "hw/cpu/cluster.h"
#include "hw/arm/boot.h"
#include "net/net.h"
#include "system/address-spaces.h"
#include "system/runstate.h"
#include "system/system.h"
#include "target/arm/gtimer.h"
#include "t113.h"

/* In twin.c of the plant; absent from builds without it. */
int ad5m_twin_watch(MemoryRegion *mr, const char *name, uint32_t base,
                    uint32_t size, unsigned core, bool stub)
    __attribute__((weak));

void t113_mmio_add(MemoryRegion *mr, const char *name, hwaddr base, bool stub)
{
    if (ad5m_twin_watch) {
        ad5m_twin_watch(mr, name, base, memory_region_size(mr), 0, stub);
    }
}

static qemu_irq soc_spi(T113SocState *s, int spi)
{
    return qdev_get_gpio_in(DEVICE(&s->gic), spi);
}

static void soc_map(DeviceState *dev, int n, const char *name, hwaddr base,
                    bool stub)
{
    MemoryRegion *mr = sysbus_mmio_get_region(SYS_BUS_DEVICE(dev), n);

    sysbus_mmio_map(SYS_BUS_DEVICE(dev), n, base);
    t113_mmio_add(mr, name, base, stub);
}

static DeviceState *soc_new(T113SocState *s, const char *type,
                            const char *name)
{
    DeviceState *dev = qdev_new(type);

    object_property_add_child(OBJECT(s), name, OBJECT(dev));
    return dev;
}

static void soc_realize(DeviceState *dev)
{
    sysbus_realize_and_unref(SYS_BUS_DEVICE(dev), &error_fatal);
}

static void soc_set_dma(DeviceState *dev, MemoryRegion *mr)
{
    object_property_set_link(OBJECT(dev), "dma-memory", OBJECT(mr),
                             &error_fatal);
}

/* Registers latch and nothing else happens. */
static void soc_stub(T113SocState *s, const char *name, hwaddr base,
                     uint32_t size)
{
    DeviceState *dev = soc_new(s, TYPE_T113_REGS, name);

    qdev_prop_set_string(dev, "name", name);
    qdev_prop_set_uint32(dev, "size", size);
    soc_realize(dev);
    soc_map(dev, 0, name, base, true);
}

/* One region, at most one interrupt (spi < 0: none). */
static void soc_place(T113SocState *s, DeviceState *dev, const char *name,
                      hwaddr base, int spi, bool stub)
{
    if (object_property_find(OBJECT(dev), "dma-memory")) {
        soc_set_dma(dev, get_system_memory());
    }
    soc_realize(dev);
    soc_map(dev, 0, name, base, stub);
    if (spi >= 0) {
        sysbus_connect_irq(SYS_BUS_DEVICE(dev), 0, soc_spi(s, spi));
    }
}

static DeviceState *soc_simple(T113SocState *s, const char *type,
                               const char *name, hwaddr base, int spi,
                               bool stub)
{
    DeviceState *dev = soc_new(s, type, name);

    soc_place(s, dev, name, base, spi, stub);
    return dev;
}

static bool soc_has(const char *type)
{
    return module_object_class_by_name(type) != NULL;
}

static MemoryRegion *soc_master_view(T113SocState *s, int master)
{
    if (!s->iommu) {
        return get_system_memory();
    }
    return sysbus_mmio_get_region(SYS_BUS_DEVICE(s->iommu), 1 + master);
}

static void soc_create_cpus(T113SocState *s)
{
    DeviceState *cluster = soc_new(s, TYPE_CPU_CLUSTER, "cluster");
    DeviceState *gic = DEVICE(&s->gic);
    /* PPIs of the DT timer_arch node. */
    static const int timer_ppi[] = {
        [GTIMER_PHYS] = 30, [GTIMER_VIRT] = 27,
        [GTIMER_HYP] = 26, [GTIMER_SEC] = 29,
    };
    int i, t;

    qdev_prop_set_uint32(cluster, "cluster-id", 0);
    for (i = 0; i < T113_NUM_CPUS; i++) {
        Object *cpu = object_new(ARM_CPU_TYPE_NAME("cortex-a7"));

        object_property_add_child(OBJECT(cluster), "cpu[*]", cpu);
        s->cpus[i] = ARM_CPU(cpu);
        object_property_set_int(cpu, "cntfrq", T113_HOSC_HZ, &error_abort);
        object_property_set_int(cpu, "reset-cbar", 0x03020000, &error_abort);
        object_property_set_bool(cpu, "start-powered-off", i > 0,
                                 &error_abort);
        qdev_realize_and_unref(DEVICE(cpu), NULL, &error_fatal);
    }
    qdev_realize_and_unref(cluster, NULL, &error_fatal);

    qdev_prop_set_uint32(gic, "num-irq", T113_NUM_SPI_IRQS + GIC_INTERNAL);
    qdev_prop_set_uint32(gic, "revision", 2);
    qdev_prop_set_uint32(gic, "num-cpu", T113_NUM_CPUS);
    qdev_prop_set_bit(gic, "has-virtualization-extensions", true);
    qdev_prop_set_bit(gic, "has-security-extensions", s->secure);
    sysbus_realize(SYS_BUS_DEVICE(gic), &error_fatal);
    soc_map(gic, 0, "gic-dist", 0x03021000, false);
    soc_map(gic, 1, "gic-cpu", 0x03022000, false);
    soc_map(gic, 2, "gic-hyp", 0x03024000, false);
    soc_map(gic, 3, "gic-vcpu", 0x03026000, false);

    for (i = 0; i < T113_NUM_CPUS; i++) {
        DeviceState *cpu = DEVICE(s->cpus[i]);
        int ppi = T113_NUM_SPI_IRQS + i * GIC_INTERNAL;
        static const int line[] = {
            ARM_CPU_IRQ, ARM_CPU_FIQ, ARM_CPU_VIRQ, ARM_CPU_VFIQ,
        };

        for (t = 0; t < ARRAY_SIZE(timer_ppi); t++) {
            qdev_connect_gpio_out(cpu, t,
                                  qdev_get_gpio_in(gic, ppi + timer_ppi[t]));
        }
        for (t = 0; t < ARRAY_SIZE(line); t++) {
            sysbus_connect_irq(SYS_BUS_DEVICE(gic), i + t * T113_NUM_CPUS,
                               qdev_get_gpio_in(cpu, line[t]));
        }
        sysbus_connect_irq(SYS_BUS_DEVICE(gic), i + 4 * T113_NUM_CPUS,
                           qdev_get_gpio_in(gic, ppi + 25));
        qdev_connect_gpio_out_named(cpu, "pmu-interrupt", 0,
                                    soc_spi(s, 172 + i));
    }
}

static void soc_ram(T113SocState *s, MemoryRegion *mr, const char *name,
                    hwaddr base, uint64_t size)
{
    memory_region_init_ram(mr, OBJECT(s), name, size, &error_fatal);
    memory_region_add_subregion(get_system_memory(), base, mr);
    t113_mmio_add(mr, name, base, false);
}

static void soc_connect_drq(T113SocState *s, DeviceState *dev,
                            const char *out, const char *in, int drq)
{
    g_autofree char *prop = g_strdup_printf("%s[0]", out);

    if (object_property_find(OBJECT(dev), prop)) {
        qdev_connect_gpio_out_named(dev, out, 0,
                                    qdev_get_gpio_in_named(s->dmac, in, drq));
    }
}

static void soc_create_optional(T113SocState *s)
{
    MemoryRegion *sys = get_system_memory();
    DeviceState *dev, *de = NULL;
    char name[16];
    int i;

    if (soc_has("t113-iommu")) {
        s->iommu = soc_new(s, "t113-iommu", "iommu");
        soc_set_dma(s->iommu, sys);
        soc_realize(s->iommu);
        soc_map(s->iommu, 0, "iommu", 0x02010000, false);
        sysbus_connect_irq(SYS_BUS_DEVICE(s->iommu), 0, soc_spi(s, 64));
    } else {
        soc_simple(s, TYPE_T113_IOMMU_STUB, "iommu", 0x02010000, 64, true);
    }

    dev = soc_new(s, TYPE_T113_VE, "ve");
    soc_set_dma(dev, soc_master_view(s, 0));
    soc_realize(dev);
    soc_map(dev, 0, "ve", 0x01c0e000, false);
    sysbus_connect_irq(SYS_BUS_DEVICE(dev), 0, soc_spi(s, 66));

    if (soc_has("t113-de")) {
        de = soc_new(s, "t113-de", "de");
        soc_set_dma(de, soc_master_view(s, 2));
        soc_realize(de);
        soc_map(de, 0, "de", 0x05000000, false);
    } else {
        soc_stub(s, "de", 0x05000000, 0x400000);
    }

    soc_stub(s, "dsi", 0x05450000, 0x2000);
    if (soc_has("t113-tcon")) {
        dev = soc_new(s, "t113-tcon", "tcon");
        if (de && object_property_find(OBJECT(dev), "de")) {
            object_property_set_link(OBJECT(dev), "de", OBJECT(de),
                                     &error_fatal);
        }
        soc_realize(dev);
        soc_map(dev, 0, "tcon-top", 0x05460000, false);
        soc_map(dev, 1, "tcon-lcd", 0x05461000, false);
        soc_map(dev, 2, "tcon-tv", 0x05470000, false);
        sysbus_connect_irq(SYS_BUS_DEVICE(dev), 0, soc_spi(s, 90));
        sysbus_connect_irq(SYS_BUS_DEVICE(dev), 1, soc_spi(s, 91));
    } else {
        soc_stub(s, "tcon-top", 0x05460000, 0x1000);
        soc_stub(s, "tcon-lcd", 0x05461000, 0x1000);
        soc_stub(s, "tcon-tv", 0x05470000, 0x1000);
    }

    for (i = 0; i < T113_NUM_TWIS; i++) {
        hwaddr base = 0x02502000 + i * 0x400;

        snprintf(name, sizeof(name), "twi%d", i);
        if (soc_has("t113-twi")) {
            dev = soc_simple(s, "t113-twi", name, base, 9 + i, false);
            s->twi[i] = dev;
            soc_connect_drq(s, dev, "drq-tx", "drq-dst", 43 + i);
            soc_connect_drq(s, dev, "drq-rx", "drq-src", 43 + i);
        } else {
            soc_stub(s, name, base, 0x400);
        }
    }

    if (soc_has("t113-pwm")) {
        soc_simple(s, "t113-pwm", "pwm", 0x02000c00, -1, false);
    } else {
        soc_stub(s, "pwm", 0x02000c00, 0x400);
    }

    if (soc_has("t113-usb")) {
        static const int usb_spi[] = { 29, 30, 31, 33, 34 };

        dev = soc_new(s, "t113-usb", "usb");
        soc_set_dma(dev, sys);
        soc_realize(dev);
        soc_map(dev, 0, "usb-otg", 0x04100000, true);
        soc_map(dev, 1, "usb-host0", 0x04101000, false);
        soc_map(dev, 2, "usb-host1", 0x04200000, false);
        for (i = 0; i < ARRAY_SIZE(usb_spi); i++) {
            sysbus_connect_irq(SYS_BUS_DEVICE(dev), i, soc_spi(s, usb_spi[i]));
        }
    } else {
        soc_stub(s, "usb-otg", 0x04100000, 0x1000);
        soc_stub(s, "usb-host0", 0x04101000, 0x1000);
        soc_stub(s, "usb-host1", 0x04200000, 0x1000);
    }

    if (soc_has("t113-emac")) {
        dev = soc_new(s, "t113-emac", "emac");
        soc_set_dma(dev, sys);
        /*
         * Only a NIC that names the model. Without any network option QEMU
         * makes one without a model, on a user network with a way out.
         */
        qemu_configure_nic_device(dev, false, "emac");
        soc_realize(dev);
        soc_map(dev, 0, "emac", 0x04500000, false);
        sysbus_connect_irq(SYS_BUS_DEVICE(dev), 0, soc_spi(s, 46));
    } else {
        soc_stub(s, "emac", 0x04500000, 0x10000);
    }
}

static void soc_create_timer(T113SocState *s)
{
    SysBusDevice *sbd = SYS_BUS_DEVICE(&s->timer);

    /* Clock sources of the control register: 0 = LOSC, 1 = HOSC. */
    qdev_prop_set_uint32(DEVICE(sbd), "clk0-freq", 32768);
    qdev_prop_set_uint32(DEVICE(sbd), "clk1-freq", T113_HOSC_HZ);
    sysbus_realize(sbd, &error_fatal);
    soc_map(DEVICE(sbd), 0, "timer", 0x02050000, false);
    sysbus_connect_irq(sbd, 0, soc_spi(s, 59));
    sysbus_connect_irq(sbd, 1, soc_spi(s, 60));
}

static void soc_create_pio(T113SocState *s)
{
    int i;

    s->pio = soc_new(s, TYPE_T113_PIO, "pio");
    soc_realize(s->pio);
    soc_map(s->pio, 0, "pio", 0x02000000, false);
    /* Banks B..G. */
    for (i = 0; i < T113_PIO_BANKS - 1; i++) {
        sysbus_connect_irq(SYS_BUS_DEVICE(s->pio), i, soc_spi(s, 69 + 2 * i));
    }
}

static void soc_create_uarts(T113SocState *s)
{
    int i;

    for (i = 0; i < T113_NUM_UARTS; i++) {
        g_autofree char *name = g_strdup_printf("uart%d", i);
        DeviceState *dev = soc_new(s, TYPE_T113_UART, name);

        s->uart[i] = dev;
        if (s->uart_cabled & (1u << i)) {
            /* The cable reports the bytes to the twin and keeps the pace. */
            qdev_prop_set_bit(dev, "line-rate", true);
        } else {
            qdev_prop_set_uint8(dev, "port", i);
        }
        if (s->uart_chr[i]) {
            qdev_prop_set_chr(dev, "chardev", s->uart_chr[i]);
        }
        soc_realize(dev);
        soc_map(dev, 0, name, 0x02500000 + i * 0x400, false);
        sysbus_connect_irq(SYS_BUS_DEVICE(dev), 0, soc_spi(s, 2 + i));
    }
}

/* Sits inside the timer block's page, hence the higher priority. */
static void soc_create_wdt(T113SocState *s)
{
    DeviceState *dev = soc_new(s, TYPE_T113_WDT, "wdt");

    object_property_set_link(OBJECT(dev), "soc", OBJECT(s), &error_fatal);
    soc_realize(dev);
    sysbus_mmio_map_overlap(SYS_BUS_DEVICE(dev), 0, 0x020500a0, 1);
    t113_mmio_add(sysbus_mmio_get_region(SYS_BUS_DEVICE(dev), 0), "wdt",
                  0x020500a0, false);
    sysbus_connect_irq(SYS_BUS_DEVICE(dev), 0, soc_spi(s, 63));
}

void t113_soc_reset(T113SocState *soc)
{
    soc->wdt_reset = true;
    qemu_system_reset_request(SHUTDOWN_CAUSE_GUEST_RESET);
}

/*
 * Blocks with one region and one interrupt. "stub" is about the model named
 * by "type": registers latch, status bits may be right, no function behind.
 */
static const struct {
    const char *name;
    const char *type;   /* NULL: always a plain stub */
    uint32_t base;
    uint32_t size;      /* used for plain stubs */
    int spi;            /* -1: none */
    bool stub;
} soc_blocks[] = {
    { "dsp-cfg",    NULL,               0x01700000, 0x1000, -1, true },
    { "msgbox-dsp", NULL,               0x01701000, 0x1000, -1, true },
    { "ccu",        TYPE_T113_CCU,      0x02001000, 0x1000, -1, false },
    { "ir-tx",      NULL,               0x02003000, 0x400, 19, true },
    { "ledc",       NULL,               0x02008000, 0x400, 20, true },
    { "gpadc",      NULL,               0x02009000, 0x400, 57, true },
    { "ths",        TYPE_T113_THS,      0x02009400, 0x400, -1, false },
    { "lradc",      NULL,               0x02009800, 0x400, 61, true },
    { "tpadc",      "t113-tpadc",       0x02009c00, 0x400, 62, false },
    { "codec",      NULL,               0x02030000, 0x1000, 25, true },
    { "dmic",       NULL,               0x02031000, 0x1000, 24, true },
    { "i2s0",       NULL,               0x02032000, 0x1000, 26, true },
    { "i2s1",       NULL,               0x02033000, 0x1000, 27, true },
    { "i2s2",       NULL,               0x02034000, 0x1000, 28, true },
    { "spdif",      NULL,               0x02036000, 0x400, 23, true },
    { "sysctrl",    TYPE_T113_SYSCTRL,  0x03000000, 0x1000, -1, false },
    { "dmac",       TYPE_T113_DMAC,     0x03002000, 0x1000, 50, false },
    { "msgbox",     NULL,               0x03003000, 0x1000, -1, true },
    { "hwspinlock", TYPE_T113_HWSPINLOCK, 0x03005000, 0x1000, -1, false },
    { "sid",        TYPE_T113_SID,      0x03006000, 0x1000, -1, false },
    { "hstimer",    NULL,               0x03008000, 0x1000, 55, true },
    { "ce",         NULL,               0x03040000, 0x1000, 52, true },
    { "dramc",      TYPE_T113_DRAMC,    0x03102000, 0x2000, -1, false },
    { "smhc0",      TYPE_T113_SMHC,     0x04020000, 0x1000, 40, false },
    { "smhc1",      TYPE_T113_SMHC,     0x04021000, 0x1000, 41, false },
    { "smhc2",      TYPE_T113_SMHC,     0x04022000, 0x1000, 42, false },
    { "spi0",       TYPE_T113_SPI_STUB, 0x04025000, 0x1000, 15, true },
    { "spi1",       TYPE_T113_SPI_STUB, 0x04026000, 0x1000, 16, true },
    { "di",         NULL,               0x05400000, 0x10000, 88, true },
    { "g2d",        NULL,               0x05410000, 0x40000, 89, true },
    { "hdmi",       NULL,               0x05500000, 0x100000, 93, true },
    { "tve",        NULL,               0x05600000, 0x8000, -1, true },
    { "csi",        NULL,               0x05800000, 0x10000, -1, true },
    { "tvd",        NULL,               0x05c00000, 0x20000, 107, true },
    { "msgbox-rv",  NULL,               0x0601f000, 0x1000, -1, true },
    { "ppu",        NULL,               0x07001000, 0x1000, -1, true },
    { "r-ccu",      TYPE_T113_R_CCU,    0x07010000, 0x1000, -1, false },
    { "cir-rx",     NULL,               0x07040000, 0x400, 151, true },
    { "rtc",        TYPE_T113_RTC,      0x07090000, 0x400, 144, false },
};

static void soc_create_blocks(T113SocState *s)
{
    int i;

    for (i = 0; i < ARRAY_SIZE(soc_blocks); i++) {
        DeviceState *dev;

        if (!soc_blocks[i].type || !soc_has(soc_blocks[i].type)) {
            /* Whatever the table says about the missing model. */
            soc_stub(s, soc_blocks[i].name, soc_blocks[i].base,
                     soc_blocks[i].size);
            continue;
        }
        dev = soc_new(s, soc_blocks[i].type, soc_blocks[i].name);
        if (!strncmp(soc_blocks[i].name, "smhc", 4)) {
            int index = soc_blocks[i].name[4] - '0';

            qdev_prop_set_uint32(dev, "index", index);
            s->smhc[index] = dev;
        }
        if (object_property_find(OBJECT(dev), "ccu")) {
            object_property_set_link(OBJECT(dev), "ccu", OBJECT(s->ccu),
                                     &error_fatal);
        }
        if (s->cpu_speed && !strcmp(soc_blocks[i].name, "ccu")) {
            qdev_prop_set_bit(dev, "cpu-speed", true);
        }
        soc_place(s, dev, soc_blocks[i].name, soc_blocks[i].base,
                  soc_blocks[i].spi, soc_blocks[i].stub);
        if (!strcmp(soc_blocks[i].name, "ccu")) {
            s->ccu = dev;
        } else if (!strcmp(soc_blocks[i].name, "dmac")) {
            s->dmac = dev;
        }
    }
}

static void t113_soc_realize(DeviceState *socdev, Error **errp)
{
    T113SocState *s = T113_SOC(socdev);

    soc_create_cpus(s);
    soc_ram(s, &s->sram_a1, "sram-a1", 0x00020000, 32 * KiB);
    soc_ram(s, &s->sram_c, "sram-c", 0x00028000, 160 * KiB);
    soc_ram(s, &s->dsp_ram, "dsp-ram", 0x00400000, 128 * KiB);
    soc_create_timer(s);
    soc_create_wdt(s);
    soc_create_pio(s);
    soc_create_uarts(s);
    soc_create_blocks(s);
    soc_create_optional(s);
}

static void t113_soc_init(Object *obj)
{
    T113SocState *s = T113_SOC(obj);

    object_initialize_child(obj, "gic", &s->gic, TYPE_ARM_GIC);
    object_initialize_child(obj, "timer", &s->timer, TYPE_AW_A10_PIT);
}

static void t113_soc_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);

    dc->realize = t113_soc_realize;
    /* Maps into system memory and owns the board's only CPUs. */
    dc->user_creatable = false;
}

static const TypeInfo t113_soc_types[] = {
    {
        .name = TYPE_T113_SOC,
        .parent = TYPE_DEVICE,
        .instance_size = sizeof(T113SocState),
        .instance_init = t113_soc_init,
        .class_init = t113_soc_class_init,
    },
};

DEFINE_TYPES(t113_soc_types)
