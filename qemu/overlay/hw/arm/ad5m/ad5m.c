/*
 * FlashForge Adventurer 5M Pro: T113-S3 host board, eMMC, touch panel,
 * and the two N32G455 controller boards when their models are built.
 *
 * Machine properties
 *   mainboard-fw, eboard-fw, eboard-boot
 *       N32G455 images: mainboard application, eboard application and
 *       bootloader. With the first two, the controller boards and the printer
 *       plant are created (hw/ad5m/plant.h) on UART5 and UART1.
 *   serial1, serial5
 *       chardev IDs for UART1 (eboard) and UART5 (mainboard) when there are
 *       no controller boards
 *   twin
 *       file that backs the twin region
 * UART3 is the console: the first -serial.
 *
 * Boot paths
 *   with -kernel     direct Linux boot, non-secure, PSCI answered by QEMU
 *   eMMC, no -kernel power-on boot through the boot ROM model (t113-brom.c);
 *                    OP-TEE answers SMC and PSCI
 *   neither          nothing to run on the host CPUs; for device tests
 *
 * The GT911 in the stock DTS (node ctp) is left out: the stock UI reads the
 * resistive panel on the TPADC (TSLIB_TSDEVICE=/dev/input/event0). That the
 * board has no GT911 is inferred from this, not checked on a printer. The
 * kernel then logs "I2C communication ERROR" from gt9xxnew_ts.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/error-report.h"
#include "qemu/module.h"
#include "qemu/units.h"
#include "chardev/char.h"
#include "hw/arm/boot.h"
#include "hw/core/boards.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-properties-system.h"
#include "hw/sd/sd.h"
#include "system/address-spaces.h"
#include "system/blockdev.h"
#include "system/reset.h"
#include "system/system.h"
#include "target/arm/cpu.h"
#include <libfdt.h>
#include "t113.h"
#if __has_include("hw/ad5m/plant.h")
#include "hw/ad5m/plant.h"
#include "hw/ad5m/twin.h"
#include "usb-camera.h"
#include "usb-stick.h"
#define HAVE_PLANT 1
#else
#define HAVE_PLANT 0
#endif

#define TYPE_AD5M_MACHINE MACHINE_TYPE_NAME("ad5m")
OBJECT_DECLARE_SIMPLE_TYPE(Ad5mMachineState, AD5M_MACHINE)

typedef enum { STR_SERIAL1, STR_SERIAL5, STR_TWIN, STR_MAIN_FW, STR_EBOARD_FW,
               STR_EBOARD_BOOT, STR_EMMC, STR_COUNT } Ad5mString;

static const struct {
    const char *name;
    const char *help;
} ad5m_strings[STR_COUNT] = {
    [STR_SERIAL1] = { "serial1", "chardev ID for UART1 (eboard)" },
    [STR_SERIAL5] = { "serial5", "chardev ID for UART5 (mainboard)" },
    [STR_TWIN] = { "twin", "file that backs the twin region" },
    [STR_MAIN_FW] = { "mainboard-fw", "mainboard application image" },
    [STR_EBOARD_FW] = { "eboard-fw", "eboard application image" },
    [STR_EBOARD_BOOT] = { "eboard-boot", "eboard bootloader image" },
    [STR_EMMC] = { "emmc", "eMMC chip: hs200 or legacy" },
};

struct Ad5mMachineState {
    MachineState parent_obj;

    struct arm_boot_info bootinfo;
    T113SocState *soc;
    char *str[STR_COUNT];
    DeviceState *emmc;          /* NULL without a drive */
#if HAVE_PLANT
    Notifier refresh;
#endif
    bool idle_skip;
    bool cpu_speed;
};

/*
 * What stock U-Boot passes: setargs_mmc in ad5m-decomp
 * br-external/board/ad5m/stock/environment.txt plus the arguments U-Boot
 * appends, from docs/board-notes/running-unit-probe.txt. disp_reserve is the
 * boot logo buffer, which nothing fills in a direct boot. The stock earlycon
 * address is not UART3; this kernel registers no earlycon, so it is unused.
 */
static const char ad5m_cmdline[] =
    "earlycon=uart8250,mmio32,0x05000000 clk_ignore_unused initcall_debug=0 "
    "console=ttyS3,115200 loglevel=4 root=/dev/mmcblk0p6 init=/init "
    "partitions=boot-resource@mmcblk0p1:env@mmcblk0p2:env-redund@mmcblk0p3:"
    "boot@mmcblk0p4:dsp0@mmcblk0p5:rootfs@mmcblk0p6:UDISK@mmcblk0p7 "
    "cma=16M snum= mac_addr= wifi_mac= bt_mac= specialstr= gpt=1 "
    "androidboot.hardware=sun8iw20p1 boot_type=1 androidboot.boot_type=1 "
    "gpt=1 uboot_message=direct disp_reserve=1536000,0x448ee000 "
    "androidboot.dramsize=128";

static Chardev *ad5m_chardev(const char *id)
{
    Chardev *chr;

    if (!id) {
        return NULL;
    }
    chr = qemu_chr_find(id);
    if (!chr) {
        error_report("ad5m: chardev '%s' not found", id);
        exit(1);
    }
    return chr;
}

/*
 * The soldered eMMC on SMHC0: -drive if=sd,index=0. Without the option emmc it
 * offers high speed only. These printers have one of two kinds:
 *   hs200   The stock kernel runs it in HS200 at 1.8 V, 25 MHz and 4 bits
 *           (ad5m-decomp, docs/board-notes/forge-x-overclock-and-ram-mods.md).
 *   legacy  The stock kernel, whose device tree allows HS200, runs it in the
 *           slowest mode at 3.3 V, and one without HS200 in high speed. By BSP
 *           drivers/mmc/core/mmc.c this is a chip that offers HS200 and refuses
 *           the switch. Inferred, not seen on a printer.
 */
static void ad5m_create_emmc(Ad5mMachineState *m)
{
    /* 26 and 52 MHz, DDR52 at 1.8 or 3 V, HS200 at 1.8 V (EXT_CSD byte 196) */
    const uint8_t card_type = 0x17;
    DriveInfo *di = drive_get(IF_SD, 0, 0);
    const char *chip = m->str[STR_EMMC];
    DeviceState *card;

    if (chip && strcmp(chip, "hs200") && strcmp(chip, "legacy")) {
        error_report("ad5m: emmc can only be hs200 or legacy");
        exit(1);
    }
    if (!di) {
        return;
    }
    card = qdev_new(TYPE_EMMC);
    if (chip) {
        qdev_prop_set_uint8(card, "card-type", card_type);
        qdev_prop_set_bit(card, "hs200-fails", !strcmp(chip, "legacy"));
    }
    m->emmc = card;
    qdev_prop_set_drive_err(card, "drive", blk_by_legacy_dinfo(di),
                            &error_fatal);
    qdev_realize_and_unref(card, qdev_get_child_bus(m->soc->smhc[0], "sd-bus"),
                           &error_fatal);
}

/*
 * The bootloader reserves the boot logo buffer that the disp node's boot_fb0
 * names: Fb_copy_boot_fb() (BSP disp2/disp/dev_fb.c) copies it, then hands
 * it to the page allocator. Unreserved, pages in use would be freed again.
 */
#define LOGO_BASE   0x448ee000
#define LOGO_SIZE   (3200 * 480)

/*
 * The OTA's DTB also says that the bootloader left the LCD running
 * (boot_disp*). dev_disp.c then takes the picture over and programs neither
 * TCON nor DE. Nothing ran before the kernel here, so these become 0.
 */
static void ad5m_modify_dtb(const struct arm_boot_info *info, void *fdt)
{
    static const char * const boot_disp[] = {
        "boot_disp", "boot_disp1", "boot_disp2",
    };
    int node = fdt_node_offset_by_compatible(fdt, -1, "allwinner,sunxi-disp");
    int i;

    for (i = 0; node >= 0 && i < ARRAY_SIZE(boot_disp); i++) {
        if (fdt_getprop(fdt, node, boot_disp[i], NULL)) {
            fdt_setprop_inplace_u32(fdt, node, boot_disp[i], 0);
        }
    }
    if (fdt_add_mem_rsv(fdt, LOGO_BASE, LOGO_SIZE) < 0) {
        error_report("ad5m: cannot reserve the boot logo buffer");
        exit(1);
    }
}

#if HAVE_PLANT
/*
 * PG13 (GPIO 205) is NRST and PG14 (GPIO 206) BOOT0 of the mainboard MCU:
 * chip_hardware_reset() and chip_enter_isp_status() in the stock flasher
 * NationsCommand.
 *
 * Board pulls (guessed from NationsCommand and N32G455 datasheet, not checked
 * on a schematic): NRST has an external pull-up so PG13 as an input or in
 * T113 reset keeps the mainboard running; BOOT0 has a pull-down (0) so normal
 * boots start from flash.
 */
static void ad5m_wire_mainboard_isp(Ad5mMachineState *m)
{
    DeviceState *mcu = DEVICE(object_resolve_path_component(OBJECT(m),
                                                            "mainboard"));

    t113_pio_set_pull_up(m->soc->pio, T113_PIN('G', 13));
    qdev_connect_gpio_out_named(m->soc->pio, "pin-out", T113_PIN('G', 13),
                                qdev_get_gpio_in_named(mcu, "nrst", 0));
    qdev_connect_gpio_out_named(m->soc->pio, "pin-out", T113_PIN('G', 14),
                                qdev_get_gpio_in_named(mcu, "boot0", 0));
}
#endif

#if HAVE_PLANT
/* What the page shows of the hardware, read where it takes effect. */
static void ad5m_refresh(Notifier *n, void *data)
{
    Ad5mMachineState *m = container_of(n, Ad5mMachineState, refresh);
    Ad5mTwinState *t = data;

    t->cpu_khz = t113_ccu_cpu_khz(T113_REGS(m->soc->ccu));
    if (m->emmc) {
        uint64_t mode = object_property_get_uint(OBJECT(m->emmc), "hs-timing",
                                                 &error_abort) & 0xf;
        uint64_t width = object_property_get_uint(OBJECT(m->emmc), "bus-width",
                                                  &error_abort) & 0xf;

        t->emmc_khz = t113_smhc_card_khz(m->soc->smhc[0]);
        /* EXT_CSD bytes 185 and 183 */
        t->emmc_mode = width == 5 || width == 6 ? AD5M_EMMC_DDR52 :
                       mode == 2 ? AD5M_EMMC_HS200 :
                       mode == 1 ? AD5M_EMMC_HS52 : AD5M_EMMC_LEGACY;
    }
}
#endif

static void ad5m_init(MachineState *machine)
{
    Ad5mMachineState *m = AD5M_MACHINE(machine);
    bool want_boards;
#if HAVE_PLANT
    Ad5mBoardsConfig boards = {
        .main_app = m->str[STR_MAIN_FW],
        .eboard_app = m->str[STR_EBOARD_FW],
        .eboard_boot = m->str[STR_EBOARD_BOOT],
    };
    Object *usb;
#endif
    DriveInfo *emmc;

    if (machine->ram_size != 128 * MiB) {
        error_report("ad5m: the T113-S3 has 128 MiB of in-package DRAM");
        exit(1);
    }

    want_boards = m->str[STR_MAIN_FW] || m->str[STR_EBOARD_FW];
#if HAVE_PLANT
    ad5m_twin_init(m->str[STR_TWIN], &error_fatal);
#else
    if (m->str[STR_TWIN] || want_boards) {
        error_report("ad5m: this build has no twin region and no plant");
        exit(1);
    }
#endif
    if (want_boards && (!m->str[STR_MAIN_FW] || !m->str[STR_EBOARD_FW] ||
                        m->str[STR_SERIAL1] || m->str[STR_SERIAL5])) {
        error_report("ad5m: controller boards need mainboard-fw and "
                     "eboard-fw, and exclude serial1 and serial5");
        exit(1);
    }

    m->soc = T113_SOC(object_new(TYPE_T113_SOC));
    object_property_add_child(OBJECT(machine), "soc", OBJECT(m->soc));
    memory_region_add_subregion(get_system_memory(), T113_DRAM_BASE,
                                machine->ram);
    /*
     * As t113-de.c does for its first picture. Switched on in the middle of a
     * run it empties the TLBs, and a loaded machine would do that once more.
     */
    memory_region_set_log(machine->ram, true, DIRTY_MEMORY_VGA);
    t113_mmio_add(machine->ram, "dram", T113_DRAM_BASE, false);
    m->soc->uart_chr[1] = ad5m_chardev(m->str[STR_SERIAL1]);
    m->soc->uart_chr[3] = serial_hd(0);
    m->soc->uart_chr[5] = ad5m_chardev(m->str[STR_SERIAL5]);
#if HAVE_PLANT
    if (want_boards) {
        /* The cables report their bytes to the twin themselves. */
        m->soc->uart_cabled = (1 << 1) | (1 << 5);
        ad5m_serial_cable("ad5m-eboard", 1, &m->soc->uart_chr[1],
                          &boards.eboard_host);
        ad5m_serial_cable("ad5m-main", 5, &m->soc->uart_chr[5],
                          &boards.main_host);
    }
#endif
    /*
     * With an eMMC and no -kernel the boot ROM starts boot0, and OP-TEE owns
     * the secure state. arm_load_kernel() then leaves PSCI off.
     */
    emmc = drive_get(IF_SD, 0, 0);
    m->soc->secure = emmc && !machine->kernel_filename;
    m->soc->cpu_speed = m->cpu_speed;
    qdev_realize_and_unref(DEVICE(m->soc), NULL, &error_fatal);

    ad5m_create_emmc(m);
#if HAVE_PLANT
    m->refresh.notify = ad5m_refresh;
    ad5m_twin_add_refresh_notifier(&m->refresh);
#endif
    if (m->soc->secure) {
        t113_secure_boot_create(m->soc, blk_by_legacy_dinfo(emmc));
    }
#if HAVE_PLANT
    usb = object_resolve_path_component(OBJECT(m->soc), "usb");
    /* The front port is on USB1. */
    ad5m_usb_stick_create(OBJECT(machine),
                          DEVICE(object_resolve_path_component(usb,
                                                               "ehci[1]")),
                          &error_fatal);
    ad5m_usb_camera_create(OBJECT(machine),
                           DEVICE(object_resolve_path_component(usb,
                                                                "ehci[0]")),
                           &error_fatal);
#endif

    if (!machine->kernel_cmdline || !*machine->kernel_cmdline) {
        g_free(machine->kernel_cmdline);
        machine->kernel_cmdline = g_strdup(ad5m_cmdline);
    }
    m->bootinfo.loader_start = T113_DRAM_BASE;
    m->bootinfo.ram_size = machine->ram_size;
    m->bootinfo.modify_dtb = ad5m_modify_dtb;
    m->bootinfo.psci_conduit = QEMU_PSCI_CONDUIT_SMC;
    /* Before the MCUs: it touches every CPU that exists at this point. */
    arm_load_kernel(m->soc->cpus[0], machine, &m->bootinfo);
#if HAVE_PLANT
    if (want_boards) {
        /* A default: -global n32g455-soc.idle-skip still wins. */
        object_register_sugar_prop("n32g455-soc", "idle-skip",
                                   m->idle_skip ? "on" : "off", false);
        ad5m_boards_create(OBJECT(machine), &boards, &error_fatal);
        ad5m_wire_mainboard_isp(m);
    }
#endif
}

static char *ad5m_get_str(Object *obj, Error **errp, int i)
{
    return g_strdup(AD5M_MACHINE(obj)->str[i]);
}

static void ad5m_set_str(Object *obj, const char *value, int i)
{
    Ad5mMachineState *m = AD5M_MACHINE(obj);

    g_free(m->str[i]);
    m->str[i] = g_strdup(value);
}

#define STR_ACCESSORS(name, idx)                                        \
    static char *get_##name(Object *obj, Error **errp)                  \
    {                                                                   \
        return ad5m_get_str(obj, errp, idx);                            \
    }                                                                   \
    static void set_##name(Object *obj, const char *v, Error **errp)    \
    {                                                                   \
        ad5m_set_str(obj, v, idx);                                      \
    }
STR_ACCESSORS(serial1, STR_SERIAL1)
STR_ACCESSORS(serial5, STR_SERIAL5)
STR_ACCESSORS(twin, STR_TWIN)
STR_ACCESSORS(main_fw, STR_MAIN_FW)
STR_ACCESSORS(eboard_fw, STR_EBOARD_FW)
STR_ACCESSORS(eboard_boot, STR_EBOARD_BOOT)
STR_ACCESSORS(emmc, STR_EMMC)

static bool ad5m_get_idle_skip(Object *obj, Error **errp)
{
    return AD5M_MACHINE(obj)->idle_skip;
}

static void ad5m_set_idle_skip(Object *obj, bool value, Error **errp)
{
    AD5M_MACHINE(obj)->idle_skip = value;
}

static bool ad5m_get_cpu_speed(Object *obj, Error **errp)
{
    return AD5M_MACHINE(obj)->cpu_speed;
}

static void ad5m_set_cpu_speed(Object *obj, bool value, Error **errp)
{
    AD5M_MACHINE(obj)->cpu_speed = value;
}

static void ad5m_machine_instance_init(Object *obj)
{
    AD5M_MACHINE(obj)->idle_skip = true;
}

static void ad5m_machine_finalize(Object *obj)
{
    int i;

    for (i = 0; i < STR_COUNT; i++) {
        g_free(AD5M_MACHINE(obj)->str[i]);
    }
}

/*
 * Watchdog resets (r-wdt and wdt) still pass through qemu_system_reset() so
 * the browser page (wasm_reset in patch 0120) counts restarts, checks changed
 * boot files and keeps the icount reset point repeatable. Both N32G455 boards
 * keep running; power cuts (plant.c), QMP system_reset and page resets stay
 * full cold starts because soc->wdt_reset is false.
 */
static void ad5m_machine_reset(MachineState *machine, ResetType type)
{
    Ad5mMachineState *m = AD5M_MACHINE(machine);
    bool wdt = m->soc->wdt_reset;

    m->soc->wdt_reset = false;
    if (wdt && type == RESET_TYPE_COLD) {
        static const char * const boards[] = { "mainboard", "eboard" };
        int i;

        for (i = 0; i < ARRAY_SIZE(boards); i++) {
            Object *mcu = object_resolve_path_component(OBJECT(m), boards[i]);

            if (mcu) {
                object_property_set_bool(mcu, "skip-reset", true,
                                         &error_abort);
            }
        }
        qemu_devices_reset(type);
        for (i = 0; i < ARRAY_SIZE(boards); i++) {
            Object *mcu = object_resolve_path_component(OBJECT(m), boards[i]);

            if (mcu) {
                object_property_set_bool(mcu, "skip-reset", false,
                                         &error_abort);
            }
        }
        return;
    }
    qemu_devices_reset(type);
}

static void ad5m_machine_class_init(ObjectClass *oc, const void *data)
{
    static const char * const valid_cpu_types[] = {
        ARM_CPU_TYPE_NAME("cortex-a7"),
        NULL
    };
    static char *(* const get[STR_COUNT])(Object *, Error **) = {
        get_serial1, get_serial5, get_twin, get_main_fw, get_eboard_fw,
        get_eboard_boot, get_emmc,
    };
    static void (* const set[STR_COUNT])(Object *, const char *, Error **) = {
        set_serial1, set_serial5, set_twin, set_main_fw, set_eboard_fw,
        set_eboard_boot, set_emmc,
    };
    MachineClass *mc = MACHINE_CLASS(oc);
    int i;

    mc->desc = "FlashForge Adventurer 5M Pro (Allwinner T113-S3)";
    mc->init = ad5m_init;
    mc->reset = ad5m_machine_reset;
    /* Two Cortex-A7 and room for the two Cortex-M4 boards. */
    mc->min_cpus = mc->max_cpus = mc->default_cpus = 4;
    mc->default_cpu_type = ARM_CPU_TYPE_NAME("cortex-a7");
    mc->valid_cpu_types = valid_cpu_types;
    mc->default_ram_size = 128 * MiB;
    /* All CPUs work with 4K pages; without this the target starts with 1K. */
    mc->minimum_page_bits = 12;
    mc->default_ram_id = "ad5m.dram";
    mc->block_default_type = IF_SD;
    mc->no_floppy = 1;
    mc->no_parallel = 1;

    for (i = 0; i < STR_COUNT; i++) {
        object_class_property_add_str(oc, ad5m_strings[i].name, get[i],
                                      set[i]);
        object_class_property_set_description(oc, ad5m_strings[i].name,
                                              ad5m_strings[i].help);
    }
    object_class_property_add_bool(oc, "idle-skip", ad5m_get_idle_skip,
                                   ad5m_set_idle_skip);
    object_class_property_set_description(oc, "idle-skip",
        "Halt the controller boards in their idle loop (default on)");
    object_class_property_add_bool(oc, "cpu-speed", ad5m_get_cpu_speed,
                                   ad5m_set_cpu_speed);
    object_class_property_set_description(oc, "cpu-speed",
        "Slow a lone Cortex-A7 core to its real speed (default off)");
}

static const TypeInfo ad5m_machine_types[] = {
    {
        .name = TYPE_AD5M_MACHINE,
        .parent = TYPE_MACHINE,
        .instance_size = sizeof(Ad5mMachineState),
        .instance_init = ad5m_machine_instance_init,
    .instance_finalize = ad5m_machine_finalize,
        .class_init = ad5m_machine_class_init,
    },
};

DEFINE_TYPES(ad5m_machine_types)
