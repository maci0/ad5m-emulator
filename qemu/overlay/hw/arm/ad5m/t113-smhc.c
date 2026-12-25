/*
 * Allwinner T113-S3 SD/MMC host controller (SMHC), version 5.3.
 *
 * Commands complete inside the write to CMDR. With DMA their data moves there
 * too, so a power cut never tears a request. With "timing" the end of the data
 * is reported when the bus and the chip would have finished; else at once.
 * Without DMA the data moves word by word through the FIFO register, as boot0
 * and U-Boot do up to 512 bytes, and takes no time. Not modelled: clock phases,
 * HS400, inline encryption.
 *
 * Register layout, descriptors and interrupt use: BSP
 * drivers/mmc/host/sunxi-mmc.[ch] and sunxi-mmc-v5p3x.c. From version 5.3 on,
 * descriptor and buffer addresses are stored shifted right by 2.
 *
 * properties dma-memory, ccu, index, timing; child bus "sd-bus"; sysbus MMIO 0,
 * IRQ 0.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "qemu/units.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-properties.h"
#include "migration/vmstate.h"
#include "system/dma.h"
#include "hw/ad5m/twin.h"
#include "t113.h"

#define SMHC_SIZE   0x1000

#define R_GCTRL     0x000
#define R_CLKCR     0x004
#define R_WIDTH     0x00c
#define R_BLKSZ     0x010
#define R_BCNTR     0x014
#define R_CMDR      0x018
#define R_CARG      0x01c
#define R_RESP0     0x020
#define R_IMASK     0x030
#define R_MISTA     0x034
#define R_RINTR     0x038
#define R_STAS      0x03c
#define R_CBCR      0x048
#define R_BBCR      0x04c
#define R_A12A      0x058
#define R_NTSR      0x05c
#define R_DMAC      0x080
#define R_DLBA      0x084
#define R_IDST      0x088
#define R_IDIE      0x08c
#define R_FIFO      0x200
#define R_SMCV      0x300

#define GCTRL_RESETS        0x7
#define GCTRL_INT_ENABLE    (1u << 4)
#define GCTRL_DMA_ENABLE    (1u << 5)
#define GCTRL_DDR           (1u << 10)

#define CLKCR_DIV_MASK      0xff
#define NTSR_2X_MODE        (1u << 31)

#define CMDR_RESP           (1u << 6)
#define CMDR_LONG_RESP      (1u << 7)
#define CMDR_DATA           (1u << 9)
#define CMDR_WRITE          (1u << 10)
#define CMDR_AUTO_STOP      (1u << 12)
#define CMDR_VOLTAGE        (1u << 28)
#define CMDR_UPCLK_ONLY     (1u << 21)
#define CMDR_START          (1u << 31)

#define INT_CMD_DONE        (1u << 2)
#define INT_DATA_OVER       (1u << 3)
#define INT_RESP_TIMEOUT    (1u << 8)
#define INT_DATA_TIMEOUT    (1u << 9)
#define INT_VOLTAGE_DONE    (1u << 10)
#define INT_AUTO_STOP_DONE  (1u << 14)

#define STAS_FIFO_EMPTY     (1u << 2)
#define STAS_CARD_PRESENT   (1u << 8)
#define STAS_CARD_BUSY      (1u << 9)

#define DMAC_RESET          (1u << 0)
#define DMAC_ON             (1u << 7)

#define IDST_TX             (1u << 0)
#define IDST_RX             (1u << 1)
#define IDST_FATAL          (1u << 2)
#define IDST_DES_INVALID    (1u << 4)

#define DES_LAST            (1u << 2)
#define DES_OWN             (1u << 31)
#define DES_SIZE_MASK       0x1fff
#define DES_MAX             65536   /* stops a descriptor loop */

/*
 * Start bit, CRC16 and end bit of a block, on every line. With DDR the CRCs of
 * both edges share the 16 clocks (JESD84-B51).
 */
#define BLOCK_EXTRA_CLOCKS  18
/*
 * What the chip adds to the time on the bus: the delay of each command and,
 * for a write, the programming. Not from a data sheet: set so that Forge-X's
 * test of a stock machine reads and writes about what its author measured on a
 * printer, 11.5 and 8.3 MiB/s at 25 MHz and 4 bits (overclocking_tests.py). The
 * faster modes follow from the same two numbers and were not measured.
 */
#define CHIP_COMMAND_NS     100000
#define CHIP_PROGRAM_NS_KIB 32000

OBJECT_DECLARE_SIMPLE_TYPE(T113SmhcState, T113_SMHC)

struct T113SmhcState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    MemoryRegion *dma_mr;
    AddressSpace dma_as;
    SDBus sdbus;
    qemu_irq irq;
    uint32_t regs[SMHC_SIZE / 4];
    uint32_t fifo_left;     /* bytes the CPU still has to move */
    bool fifo_write;

    T113RegsState *ccu;
    uint32_t index;
    bool timing;
    QEMUTimer done;
    uint32_t done_rintr;    /* bits for RINTR and IDST once done fires */
    uint32_t done_idst;
};

#define SREG(s, off) ((s)->regs[(off) / 4])

static void smhc_update_irq(T113SmhcState *s)
{
    bool level = (SREG(s, R_RINTR) & SREG(s, R_IMASK)) ||
                 (SREG(s, R_IDST) & SREG(s, R_IDIE));

    qemu_set_irq(s->irq, level && (SREG(s, R_GCTRL) & GCTRL_INT_ENABLE));
}

/* Returns false when descriptors are wrong or memory faults. */
static bool smhc_dma(T113SmhcState *s, bool to_card)
{
    dma_addr_t desc = (dma_addr_t)SREG(s, R_DLBA) << 2;
    uint32_t left = SREG(s, R_BCNTR);
    uint8_t buf[4096];
    int i;

    for (i = 0; left && i < DES_MAX; i++) {
        uint32_t d[4];
        uint32_t start = left;
        uint32_t len, chunk;
        dma_addr_t addr;

        if (dma_memory_read(&s->dma_as, desc, d, sizeof(d),
                            MEMTXATTRS_UNSPECIFIED)) {
            SREG(s, R_IDST) |= IDST_FATAL;
            return false;
        }
        le32_to_cpus(&d[0]);
        le32_to_cpus(&d[1]);
        le32_to_cpus(&d[2]);
        le32_to_cpus(&d[3]);
        if (!(d[0] & DES_OWN)) {
            SREG(s, R_IDST) |= IDST_DES_INVALID;
            return false;
        }
        addr = (dma_addr_t)d[2] << 2;
        for (len = MIN(d[1] & DES_SIZE_MASK, left); len; len -= chunk) {
            MemTxResult r;

            chunk = MIN(len, sizeof(buf));
            if (to_card) {
                r = dma_memory_read(&s->dma_as, addr, buf, chunk,
                                    MEMTXATTRS_UNSPECIFIED);
                sdbus_write_data(&s->sdbus, buf, chunk);
            } else {
                sdbus_read_data(&s->sdbus, buf, chunk);
                r = dma_memory_write(&s->dma_as, addr, buf, chunk,
                                     MEMTXATTRS_UNSPECIFIED);
            }
            if (r) {
                SREG(s, R_IDST) |= IDST_FATAL;
                return false;
            }
            addr += chunk;
            left -= chunk;
        }
        ad5m_twin_dram_touch((dma_addr_t)d[2] << 2, start - left);
        ad5m_twin_dram_touch(desc, sizeof(d));
        stl_le_dma(&s->dma_as, desc, d[0] & ~DES_OWN, MEMTXATTRS_UNSPECIFIED);
        if (d[0] & DES_LAST) {
            break;
        }
        desc = (dma_addr_t)d[3] << 2;
    }
    SREG(s, R_CBCR) = SREG(s, R_BBCR) = SREG(s, R_BCNTR) - left;
    return left == 0;
}

/*
 * The clock of the card: half of the module clock in the mode that BSP
 * sunxi_mmc_clk_set_rate_for_sdmmc_v5p3x() selects, then the divider that DDR
 * needs. 0: no clock.
 */
uint32_t t113_smhc_card_khz(DeviceState *smhc)
{
    T113SmhcState *s = T113_SMHC(smhc);
    uint32_t khz = s->ccu ? t113_ccu_smhc_khz(s->ccu, s->index) : 0;

    if (SREG(s, R_NTSR) & NTSR_2X_MODE) {
        khz /= 2;
    }
    return khz / ((SREG(s, R_CLKCR) & CLKCR_DIV_MASK) + 1);
}

/* How long bytes take from the start of the command to the end of the data. */
static uint64_t smhc_data_ns(T113SmhcState *s, uint32_t bytes, bool write)
{
    uint32_t khz = t113_smhc_card_khz(DEVICE(s));
    uint32_t block = MAX(SREG(s, R_BLKSZ) & 0xffff, 1);
    /* 0, 1, 2: 1, 4 and 8 lines */
    uint32_t lines = (uint32_t[]){ 1, 4, 8, 8 }[SREG(s, R_WIDTH) & 3];
    uint64_t clocks = (uint64_t)bytes * 8 / lines;

    if (!khz) {
        return 0;
    }
    if (SREG(s, R_GCTRL) & GCTRL_DDR) {
        clocks /= 2;
    }
    clocks += (uint64_t)DIV_ROUND_UP(bytes, block) * BLOCK_EXTRA_CLOCKS;
    return clocks * 1000000 / khz + CHIP_COMMAND_NS +
           (write ? (uint64_t)bytes * CHIP_PROGRAM_NS_KIB / KiB : 0);
}

/* Reports the end of a transfer now, or when it would have ended. */
static void smhc_finish(T113SmhcState *s, uint32_t rintr, uint32_t idst,
                        uint64_t ns)
{
    if (!s->timing || !ns) {
        SREG(s, R_RINTR) |= rintr;
        SREG(s, R_IDST) |= idst;
        return;
    }
    s->done_rintr = rintr;
    s->done_idst = idst;
    timer_mod(&s->done, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + ns);
}

static void smhc_done(void *opaque)
{
    T113SmhcState *s = opaque;

    SREG(s, R_RINTR) |= s->done_rintr;
    SREG(s, R_IDST) |= s->done_idst;
    s->done_rintr = s->done_idst = 0;
    smhc_update_irq(s);
}

static void smhc_cancel(T113SmhcState *s)
{
    timer_del(&s->done);
    s->done_rintr = s->done_idst = 0;
}

/* The end of the data, for RINTR */
static uint32_t smhc_data_done(T113SmhcState *s)
{
    uint8_t resp[16];
    uint32_t rintr = INT_DATA_OVER;
    if (SREG(s, R_CMDR) & CMDR_AUTO_STOP) {
        SDRequest stop = { .cmd = 12, .arg = SREG(s, R_A12A) & 0xffff };

        /* The response of the automatic CMD12 is left in RESP3. */
        if (sdbus_do_command(&s->sdbus, &stop, resp, sizeof(resp)) == 4) {
            SREG(s, R_RESP0 + 12) = ldl_be_p(resp);
        }
        rintr |= INT_AUTO_STOP_DONE;
    }
    return rintr;
}

static uint32_t smhc_fifo_access(T113SmhcState *s, bool write, uint32_t value)
{
    uint8_t buf[4] = { 0 };
    uint32_t len = MIN(s->fifo_left, sizeof(buf));

    if (!len || write != s->fifo_write) {
        qemu_log_mask(LOG_GUEST_ERROR, "t113-smhc: FIFO %s without data\n",
                      write ? "write" : "read");
        return 0;
    }
    if (write) {
        stl_le_p(buf, value);
        sdbus_write_data(&s->sdbus, buf, len);
    } else {
        sdbus_read_data(&s->sdbus, buf, len);
    }
    s->fifo_left -= len;
    SREG(s, R_CBCR) += len;
    SREG(s, R_BBCR) += len;
    if (!s->fifo_left) {
        SREG(s, R_RINTR) |= smhc_data_done(s);
        smhc_update_irq(s);
    }
    return ldl_le_p(buf);
}

static void smhc_command(T113SmhcState *s, uint32_t cmdr)
{
    SDRequest req = { .cmd = cmdr & 0x3f, .arg = SREG(s, R_CARG) };
    uint8_t resp[16];
    bool write = cmdr & CMDR_WRITE;
    size_t len;
    int i;

    s->fifo_left = 0;
    smhc_cancel(s);
    len = sdbus_do_command(&s->sdbus, &req, resp, sizeof(resp));
    SREG(s, R_RINTR) |= INT_CMD_DONE;
    if (cmdr & CMDR_VOLTAGE) {
        SREG(s, R_RINTR) |= INT_VOLTAGE_DONE;
    }
    if (cmdr & CMDR_RESP) {
        if (len != ((cmdr & CMDR_LONG_RESP) ? 16 : 4)) {
            SREG(s, R_RINTR) |= INT_RESP_TIMEOUT;
            return;
        }
        /* RESP0 holds the least significant word. */
        for (i = 0; i < len / 4; i++) {
            SREG(s, R_RESP0 + i * 4) = ldl_be_p(&resp[len - 4 - i * 4]);
        }
    }
    if (!(cmdr & CMDR_DATA)) {
        return;
    }
    if (!(SREG(s, R_GCTRL) & GCTRL_DMA_ENABLE) ||
        !(SREG(s, R_DMAC) & DMAC_ON)) {
        s->fifo_left = SREG(s, R_BCNTR);
        s->fifo_write = write;
        SREG(s, R_CBCR) = SREG(s, R_BBCR) = 0;
        return;
    }
    if (!smhc_dma(s, write)) {
        SREG(s, R_RINTR) |= INT_DATA_TIMEOUT;
        return;
    }
    smhc_finish(s, smhc_data_done(s), write ? IDST_TX : IDST_RX,
                smhc_data_ns(s, SREG(s, R_BCNTR), write));
}

static uint64_t smhc_read(void *opaque, hwaddr offset, unsigned size)
{
    T113SmhcState *s = opaque;

    switch (offset) {
    case R_MISTA:
        return SREG(s, R_RINTR) & SREG(s, R_IMASK);
    case R_STAS:
        return (s->fifo_left && !s->fifo_write ? 0 : STAS_FIFO_EMPTY) |
               (timer_pending(&s->done) ? STAS_CARD_BUSY : 0) |
               (sdbus_get_inserted(&s->sdbus) ? STAS_CARD_PRESENT : 0);
    case R_FIFO:
        return smhc_fifo_access(s, false, 0);
    default:
        return SREG(s, offset);
    }
}

static void smhc_write(void *opaque, hwaddr offset, uint64_t value,
                       unsigned size)
{
    T113SmhcState *s = opaque;

    switch (offset) {
    case R_GCTRL:
        SREG(s, R_GCTRL) = value & ~GCTRL_RESETS;
        if (value & GCTRL_RESETS) {
            s->fifo_left = 0;
            smhc_cancel(s);
        }
        break;
    case R_CMDR:
        SREG(s, R_CMDR) = value & ~CMDR_START;
        if ((value & CMDR_START) && !(value & CMDR_UPCLK_ONLY)) {
            smhc_command(s, value);
        }
        break;
    case R_FIFO:
        smhc_fifo_access(s, true, value);
        break;
    case R_RINTR:
    case R_IDST:
        SREG(s, offset) &= ~value;
        break;
    case R_DMAC:
        SREG(s, R_DMAC) = value & ~DMAC_RESET;
        break;
    case R_MISTA:
    case R_STAS:
    case R_SMCV:
    case R_RESP0 ... R_RESP0 + 12:
        break;
    default:
        SREG(s, offset) = value;
    }
    smhc_update_irq(s);
}

static const MemoryRegionOps smhc_ops = {
    .read = smhc_read,
    .write = smhc_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 4, .max_access_size = 4 },
};

static void smhc_reset_enter(Object *obj, ResetType type)
{
    T113SmhcState *s = T113_SMHC(obj);

    memset(s->regs, 0, sizeof(s->regs));
    s->fifo_left = 0;
    s->fifo_write = false;
    smhc_cancel(s);
    SREG(s, R_BLKSZ) = SREG(s, R_BCNTR) = 0x200;
    SREG(s, R_SMCV) = 0x50300;
}

static void smhc_realize(DeviceState *dev, Error **errp)
{
    T113SmhcState *s = T113_SMHC(dev);

    if (!s->dma_mr) {
        error_setg(errp, "t113-smhc: \"dma-memory\" is not set");
        return;
    }
    address_space_init(&s->dma_as, s->dma_mr, "t113-smhc-dma");
}

static void smhc_init(Object *obj)
{
    T113SmhcState *s = T113_SMHC(obj);

    memory_region_init_io(&s->iomem, obj, &smhc_ops, s, TYPE_T113_SMHC,
                          SMHC_SIZE);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq);
    timer_init_ns(&s->done, QEMU_CLOCK_VIRTUAL, smhc_done, s);
    qbus_init(&s->sdbus, sizeof(s->sdbus), TYPE_SD_BUS, DEVICE(obj),
              "sd-bus");
}

static bool smhc_done_needed(void *opaque)
{
    T113SmhcState *s = opaque;

    return timer_pending(&s->done);
}

static const VMStateDescription vmstate_smhc_done = {
    .name = TYPE_T113_SMHC "/done",
    .version_id = 1,
    .minimum_version_id = 1,
    .needed = smhc_done_needed,
    .fields = (const VMStateField[]) {
        VMSTATE_TIMER(done, T113SmhcState),
        VMSTATE_UINT32(done_rintr, T113SmhcState),
        VMSTATE_UINT32(done_idst, T113SmhcState),
        VMSTATE_END_OF_LIST()
    }
};

static const VMStateDescription vmstate_smhc = {
    .name = TYPE_T113_SMHC,
    .version_id = 2,
    .minimum_version_id = 2,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, T113SmhcState, SMHC_SIZE / 4),
        VMSTATE_UINT32(fifo_left, T113SmhcState),
        VMSTATE_BOOL(fifo_write, T113SmhcState),
        VMSTATE_END_OF_LIST()
    },
    .subsections = (const VMStateDescription * const []) {
        &vmstate_smhc_done,
        NULL
    }
};

static const Property smhc_properties[] = {
    DEFINE_PROP_LINK("dma-memory", T113SmhcState, dma_mr, TYPE_MEMORY_REGION,
                     MemoryRegion *),
    DEFINE_PROP_LINK("ccu", T113SmhcState, ccu, TYPE_T113_REGS,
                     T113RegsState *),
    DEFINE_PROP_UINT32("index", T113SmhcState, index, 0),
    DEFINE_PROP_BOOL("timing", T113SmhcState, timing, false),
};

static void smhc_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);

    dc->realize = smhc_realize;
    dc->vmsd = &vmstate_smhc;
    device_class_set_props(dc, smhc_properties);
    RESETTABLE_CLASS(oc)->phases.enter = smhc_reset_enter;
}

static const TypeInfo t113_smhc_types[] = {
    {
        .name = TYPE_T113_SMHC,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113SmhcState),
        .instance_init = smhc_init,
        .class_init = smhc_class_init,
    },
};

DEFINE_TYPES(t113_smhc_types)
