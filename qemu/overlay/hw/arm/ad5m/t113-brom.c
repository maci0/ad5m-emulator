/*
 * Allwinner T113-S3 boot ROM and the blocks that only secure software uses:
 * CPU configuration, the reset-domain registers, secure peripheral control.
 * They exist only when the machine starts from the eMMC, without -kernel.
 *
 * The boot ROM here is original code, not a dump. At every machine reset the
 * loader looks for boot0 in the user area of the eMMC, checks it and copies
 * it to SRAM. The ROM code then starts it on CPU 0 in the reset state: secure
 * SVC, interrupts masked, MMU and caches off.
 *
 * Sources
 *   eGON header, checksum, media codes and the two eMMC locations: U-Boot
 *     arch/arm/include/asm/arch-sunxi/spl.h, tools/sunxi_egon.c and
 *     doc/board/allwinner/sunxi.rst; linux-sunxi.org/BROM.
 *   What boot0 reads of it: get_card_num() and load_toc1_from_sdmmc() in the
 *     boot0 source of ad5m-decomp (platform[0] of the header), and FEL_BASE
 *     0x20 in its include/configs/sun8iw20p1.h.
 *   CPU 1 and the reset-domain registers: psci_cpu_on(),
 *     psci_affinity_info() and psci_system_reset() in ad5m-decomp
 *     vendor/optee/standby-host-src.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/bswap.h"
#include "qemu/error-report.h"
#include "qemu/module.h"
#include "qemu/units.h"
#include "hw/core/qdev-properties.h"
#include "hw/misc/unimp.h"
#include "system/address-spaces.h"
#include "system/block-backend.h"
#include "system/runstate.h"
#include "target/arm/arm-powerctl.h"
#include "target/arm/cpu.h"
#include "target/arm/multiprocessing.h"
#include "t113.h"

/* Boot ROM */

#define BROM_SIZE       (64 * KiB)
#define SRAM_BASE       0x00020000      /* A1 and C, contiguous */
#define SRAM_SIZE       (192 * KiB)

#define EGON_MAGIC_OFF  0x04            /* "eGON.BT0" */
#define EGON_SUM_OFF    0x0c
#define EGON_LEN_OFF    0x10
#define EGON_MEDIA_OFF  0x28
#define EGON_HEAD_SIZE  0x60
#define EGON_STAMP      0x5f0a6c39      /* checksum field while summing */
#define EGON_ALIGN      512

/* Media codes the ROM leaves in the header: first and second copy on SMHC0. */
static const struct {
    uint32_t offset;
    uint8_t media;
} brom_copies[] = {
    { 16 * 512, 0x00 },
    { 256 * 512, 0x10 },
};

#define CPU1_ENTRY_REG  0x070005c8

/* ROM words. Exceptions hang at their vector, where a debugger finds them. */
#define ROM_BOOT_ENTRY  0x40    /* filled in by the loader, 0: no boot0 */

static const uint32_t brom_code[] = {
    [0x00 / 4] = 0xea000012,    /*       b     reset */
    [0x04 / 4] = 0xeafffffe,    /*       b     .     undefined */
    [0x08 / 4] = 0xeafffffe,    /*       b     .     SVC */
    [0x0c / 4] = 0xeafffffe,    /*       b     .     prefetch abort */
    [0x10 / 4] = 0xeafffffe,    /*       b     .     data abort */
    [0x14 / 4] = 0xeafffffe,    /*       b     .     unused */
    [0x18 / 4] = 0xeafffffe,    /*       b     .     IRQ */
    [0x1c / 4] = 0xeafffffe,    /*       b     .     FIQ */
    /* USB download mode. Not modelled: the CPU waits for ever. */
    [0x20 / 4] = 0xf10c00c0,    /* fel:  cpsid if */
    [0x24 / 4] = 0xe320f003,    /*       wfi */
    [0x28 / 4] = 0xeafffffd,    /*       b     .-4 */
    [ROM_BOOT_ENTRY / 4] = 0,
    [0x44 / 4] = CPU1_ENTRY_REG,
    [0x50 / 4] = 0xee100fb0,    /* reset: mrc  p15, 0, r0, c0, c0, 5 */
    [0x54 / 4] = 0xe2100003,    /*       ands  r0, r0, #3 */
    [0x58 / 4] = 0x051f1020,    /*       ldreq r1, [pc, #-0x20]  0x40 */
    [0x5c / 4] = 0x151f1020,    /*       ldrne r1, [pc, #-0x20]  0x44 */
    [0x60 / 4] = 0x15911000,    /*       ldrne r1, [r1] */
    [0x64 / 4] = 0xe3510000,    /*       cmp   r1, #0 */
    [0x68 / 4] = 0x112fff11,    /*       bxne  r1 */
    [0x6c / 4] = 0xeaffffeb,    /*       b     fel */
};

OBJECT_DECLARE_SIMPLE_TYPE(T113BromState, T113_BROM)

struct T113BromState {
    SysBusDevice parent_obj;

    MemoryRegion rom;
    BlockBackend *blk;  /* the eMMC, owned by the card; may be NULL */
};

/* Returns the checked image, or NULL and the reason. */
static uint8_t *brom_read_copy(BlockBackend *blk, uint32_t offset,
                               uint32_t *size, const char **why)
{
    g_autofree uint8_t *buf = g_malloc(SRAM_SIZE);
    uint32_t len, sum = 0;
    int i;

    if (blk_pread(blk, offset, EGON_ALIGN, buf, 0) < 0) {
        *why = "read error";
        return NULL;
    }
    if (memcmp(buf + EGON_MAGIC_OFF, "eGON.BT0", 8)) {
        *why = "no eGON header";
        return NULL;
    }
    len = ldl_le_p(buf + EGON_LEN_OFF);
    if (len < EGON_HEAD_SIZE || len > SRAM_SIZE || len % EGON_ALIGN) {
        *why = "bad length";
        return NULL;
    }
    if (blk_pread(blk, offset, len, buf, 0) < 0) {
        *why = "read error";
        return NULL;
    }
    for (i = 0; i < len; i += 4) {
        sum += i == EGON_SUM_OFF ? EGON_STAMP : ldl_le_p(buf + i);
    }
    if (sum != ldl_le_p(buf + EGON_SUM_OFF)) {
        *why = "bad checksum";
        return NULL;
    }
    *size = len;
    return g_steal_pointer(&buf);
}

static void brom_reset_exit(Object *obj, ResetType type)
{
    T113BromState *s = T113_BROM(obj);
    uint32_t *rom = memory_region_get_ram_ptr(&s->rom);
    uint32_t entry = 0;
    int i;

    for (i = 0; s->blk && !entry && i < ARRAY_SIZE(brom_copies); i++) {
        const char *why = NULL;
        uint32_t size = 0;
        g_autofree uint8_t *img = brom_read_copy(s->blk,
                                                 brom_copies[i].offset,
                                                 &size, &why);

        if (!img) {
            warn_report("ad5m: boot0 at eMMC offset 0x%x: %s",
                        brom_copies[i].offset, why);
            continue;
        }
        img[EGON_MEDIA_OFF] = brom_copies[i].media;
        address_space_write(&address_space_memory, SRAM_BASE,
                            MEMTXATTRS_UNSPECIFIED, img, size);
        entry = SRAM_BASE;
    }
    rom[ROM_BOOT_ENTRY / 4] = cpu_to_le32(entry);
    memory_region_set_dirty(&s->rom, ROM_BOOT_ENTRY, 4);
}

static void brom_realize(DeviceState *dev, Error **errp)
{
    T113BromState *s = T113_BROM(dev);
    uint32_t *rom;
    int i;

    if (!memory_region_init_rom(&s->rom, OBJECT(dev), "brom", BROM_SIZE,
                                errp)) {
        return;
    }
    rom = memory_region_get_ram_ptr(&s->rom);
    for (i = 0; i < ARRAY_SIZE(brom_code); i++) {
        rom[i] = cpu_to_le32(brom_code[i]);
    }
    sysbus_init_mmio(SYS_BUS_DEVICE(dev), &s->rom);
}

static void brom_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);

    dc->realize = brom_realize;
    /* Needs the block backend of the machine's eMMC. */
    dc->user_creatable = false;
    RESETTABLE_CLASS(oc)->phases.exit = brom_reset_exit;
}

/*
 * CPU configuration. +0x00 bit n releases core n from reset, +0x80 bit
 * 16 + n says that core n waits in WFI. A released core 1 runs the boot ROM,
 * which jumps to the address in CPU1_ENTRY_REG. The other registers latch.
 */
#define CPUCFG_RST_CTRL     0x00
#define CPUCFG_STATUS       0x80

static void cpucfg_pre_read(T113RegsState *s, hwaddr offset)
{
    uint32_t v = 0;
    int i;

    if (offset != CPUCFG_STATUS) {
        return;
    }
    for (i = 0; i < T113_NUM_CPUS; i++) {
        CPUState *cs = qemu_get_cpu(i);

        v |= (cs && qatomic_read(&cs->halted)) << (16 + i);
    }
    T113_REG(s, CPUCFG_STATUS) = v;
}

static void cpucfg_post_write(T113RegsState *s, hwaddr offset, uint32_t old,
                              uint32_t written)
{
    uint32_t changed = old ^ written;
    uint64_t id;

    if (offset != CPUCFG_RST_CTRL || !(changed & 2)) {
        return;
    }
    id = arm_cpu_mp_affinity(ARM_CPU(qemu_get_cpu(1)));
    if (written & 2) {
        arm_set_cpu_on(id, 0, 0, 3, false);
    } else {
        arm_set_cpu_off(id);
    }
}

/* That core 0 alone is released after reset is inferred from psci_cpu_on. */
static const T113RegRule cpucfg_rules[] = {
    { .offset = CPUCFG_RST_CTRL, .reset = 0x1 },
    { .offset = CPUCFG_STATUS, .ro = ~0u },
};

static void cpucfg_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    c->size = 0x1000;
    c->rules = cpucfg_rules;
    c->num_rules = ARRAY_SIZE(cpucfg_rules);
    c->pre_read = cpucfg_pre_read;
    c->post_write = cpucfg_post_write;
}

/*
 * Watchdog of the reset domain. OP-TEE's PSCI SYSTEM_RESET writes 0x203 to
 * +0x10 and 0x0d140001 to +0x14, then waits. That the second write resets
 * the SoC at once is inferred from this use.
 */
#define R_WDT_CFG       0x14
#define R_WDT_KEY       0x0d14

static void r_wdt_post_write(T113RegsState *s, hwaddr offset, uint32_t old,
                             uint32_t written)
{
    if (offset == R_WDT_CFG && written >> 16 == R_WDT_KEY && (written & 1)) {
        qemu_system_reset_request(SHUTDOWN_CAUSE_GUEST_RESET);
    }
}

static void r_wdt_class_init(ObjectClass *oc, const void *data)
{
    T113RegsClass *c = T113_REGS_CLASS(oc);

    c->size = 0x400;
    c->post_write = r_wdt_post_write;
}

static void brom_map(T113SocState *soc, DeviceState *dev, const char *name,
                     hwaddr base, bool stub)
{
    SysBusDevice *sbd = SYS_BUS_DEVICE(dev);

    object_property_add_child(OBJECT(soc), name, OBJECT(dev));
    sysbus_realize_and_unref(sbd, &error_fatal);
    sysbus_mmio_map(sbd, 0, base);
    t113_mmio_add(sysbus_mmio_get_region(sbd, 0), name, base, stub);
}

void t113_secure_boot_create(T113SocState *soc, BlockBackend *emmc)
{
    /* Registers latch. The access limits they describe are not enforced. */
    static const struct {
        const char *name;
        uint32_t base, size;
    } stubs[] = {
        { "ce-legacy", 0x01c15000, 0x1000 },    /* boot0 id_judge_fun() */
        { "spc", 0x02000800, 0x400 },
        { "secure-bus", 0x02004000, 0x1000 },
        { "smc", 0x03007000, 0x1000 },
        { "r-cpucfg", 0x07000000, 0x1000 },     /* holds CPU1_ENTRY_REG */
        { "r-spc", 0x07002000, 0x1000 },
    };
    DeviceState *dev = qdev_new(TYPE_T113_BROM);
    int i;

    /*
     * Holes between the blocks read 0 and ignore writes instead of aborting.
     * boot0 depends on it: sunxi_serial_init() has it walk six pin entries
     * where the header holds two, and the garbage ends at 0x02002fd0.
     */
    create_unimplemented_device("bus-hole", 0x01000000, 0x09000000);

    T113_BROM(dev)->blk = emmc;
    brom_map(soc, dev, "brom", 0, false);
    brom_map(soc, qdev_new(TYPE_T113_CPUCFG), "cpucfg", 0x09010000, false);
    brom_map(soc, qdev_new(TYPE_T113_R_WDT), "r-wdt", 0x07020800, false);
    for (i = 0; i < ARRAY_SIZE(stubs); i++) {
        dev = qdev_new(TYPE_T113_REGS);
        qdev_prop_set_string(dev, "name", stubs[i].name);
        qdev_prop_set_uint32(dev, "size", stubs[i].size);
        brom_map(soc, dev, stubs[i].name, stubs[i].base, true);
    }
}

static const TypeInfo t113_brom_types[] = {
    {
        .name = TYPE_T113_BROM,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113BromState),
        .class_init = brom_class_init,
    }, {
        .name = TYPE_T113_CPUCFG,
        .parent = TYPE_T113_REGS,
        .class_init = cpucfg_class_init,
    }, {
        .name = TYPE_T113_R_WDT,
        .parent = TYPE_T113_REGS,
        .class_init = r_wdt_class_init,
    },
};

DEFINE_TYPES(t113_brom_types)
