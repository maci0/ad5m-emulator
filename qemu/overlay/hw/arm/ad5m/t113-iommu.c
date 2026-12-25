/*
 * Allwinner T113-S3 (sun8iw20) IOMMU.
 *
 * Register offsets, page table format and invalidation protocol follow the
 * BSP driver, drivers/iommu/sunxi-iommu.{c,h}. Each bus master sees memory
 * through its own IOMMU memory region. The page walk is done on every lookup;
 * masters that cache results register an unmap notifier, which fires on every
 * invalidation and stands in for the TLBs. PMU counters only latch.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "qemu/units.h"
#include "hw/ad5m/t113_display.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"
#include "system/address-spaces.h"
#include "system/memory.h"
#include "qapi/error.h"

REG32(VERSION, 0x000)
REG32(RESET, 0x010)
REG32(ENABLE, 0x020)
REG32(BYPASS, 0x030)
REG32(TTB, 0x050)
REG32(TLB_FLUSH, 0x080)
REG32(TLB_IVLD_ENABLE, 0x098)
REG32(PC_IVLD_ENABLE, 0x0a8)
REG32(INT_ENABLE, 0x100)
REG32(INT_CLR, 0x104)
REG32(INT_STA, 0x108)
REG32(L1PG_INT, 0x180)
REG32(L2PG_INT, 0x184)
REG32(VA, 0x190)
REG32(VA_DATA, 0x194)
REG32(VA_CONFIG, 0x198)
    FIELD(VA_CONFIG, START, 0, 1)
    FIELD(VA_CONFIG, WRITE, 8, 1)
REG32(PMU_CLR, 0x210)

/* master[] for SUN8IW20 in sunxi-iommu.c: VE, CSI, DE, G2D, DI */
#define IOMMU_NUM_MASTERS 5
#define INT_L1 16
#define INT_L2 17

/* Page directory: 4096 entries of 1 MiB; page table: 256 entries of 4 KiB. */
#define PDE_VALID(e) (((e) & 3) == 1)
#define PTE_VALID (1u << 1)
#define PTE_READ  (1u << 2) /* not enforced, see t113_iommu_walk() */
#define PTE_WRITE (1u << 3)

#define TYPE_T113_IOMMU_VIEW "t113-iommu-view"
OBJECT_DECLARE_SIMPLE_TYPE(T113IommuView, T113_IOMMU_VIEW)
OBJECT_DECLARE_SIMPLE_TYPE(T113IommuState, T113_IOMMU)

struct T113IommuView {
    IOMMUMemoryRegion parent_obj;

    T113IommuState *iommu;
    unsigned master;
};

#define IOMMU_TLB_BITS 9
#define IOMMU_TLB_SIZE (1u << IOMMU_TLB_BITS)
#define IOMMU_TLB_MASK (IOMMU_TLB_SIZE - 1)

typedef struct T113IommuTlbEntry {
    uint64_t gen;
    uint32_t iova;
    uint32_t pa;
    uint8_t perm;
} T113IommuTlbEntry;

struct T113IommuState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    T113IommuView view[IOMMU_NUM_MASTERS];
    MemoryRegion *dma_mr;
    AddressSpace dma_as;
    qemu_irq irq;
    uint32_t regs[0x1000 / 4];

    /* Not migrated: rebuilt lazily after a load. */
    uint64_t tlb_gen;
    T113IommuTlbEntry tlb[IOMMU_TLB_SIZE];
};

/* IOMMU_INT_ERR_ADDR_REG0..8 for SUN8IW20; the data registers follow at 0x40 */
static const uint16_t err_addr_reg[] = {
    0x110, 0x114, 0x118, 0x11c, 0x120, 0x124, 0x128, 0x130, 0x134,
};

static void t113_iommu_update_irq(T113IommuState *s)
{
    qemu_set_irq(s->irq, (s->regs[R_INT_STA] & s->regs[R_INT_ENABLE]) != 0);
}

static void t113_iommu_fault(T113IommuState *s, unsigned master, int cause,
                             uint32_t iova, uint32_t entry)
{
    unsigned slot = cause == INT_L1 ? 7 : cause == INT_L2 ? 8 : master;

    if (!(s->regs[R_INT_STA] & (1u << cause))) {
        qemu_log_mask(LOG_GUEST_ERROR,
                      "t113-iommu: master %u fault at 0x%08x, "
                      "entry 0x%08x\n", master, iova, entry);
        s->regs[err_addr_reg[slot] / 4] = iova;
        s->regs[(err_addr_reg[slot] + 0x40) / 4] = entry;
    }
    s->regs[R_INT_STA] |= 1u << cause;
    if (cause == INT_L1) {
        s->regs[R_L1PG_INT] |= 1u << master;
    } else if (cause == INT_L2) {
        s->regs[R_L2PG_INT] |= 1u << master;
    }
    t113_iommu_update_irq(s);
}

static void t113_iommu_tlb_flush(T113IommuState *s)
{
    if (++s->tlb_gen == 0) {
        memset(s->tlb, 0, sizeof(s->tlb));
        s->tlb_gen = 1;
    }
}

static IOMMUTLBEntry t113_iommu_walk(T113IommuState *s, unsigned master,
                                     uint32_t iova, IOMMUAccessFlags flag)
{
    uint32_t page = iova & ~0xfffu;
    T113IommuTlbEntry *ent = &s->tlb[(page >> 12) & IOMMU_TLB_MASK];
    IOMMUTLBEntry e = {
        .target_as = &s->dma_as,
        .iova = page,
        .addr_mask = 0xfff,
        .perm = IOMMU_NONE,
    };
    uint32_t pde, pte;

    if (!(s->regs[R_ENABLE] & 1) || (s->regs[R_BYPASS] & (1u << master))) {
        e.iova = 0;
        e.addr_mask = UINT32_MAX;
        e.perm = IOMMU_RW;
        return e;
    }
    if (ent->gen == s->tlb_gen && ent->iova == page && !(flag & ~ent->perm)) {
        e.translated_addr = ent->pa;
        e.perm = ent->perm;
        return e;
    }
    pde = address_space_ldl_le(&s->dma_as,
                               (s->regs[R_TTB] & ~0x3fffu) + (iova >> 20) * 4,
                               MEMTXATTRS_UNSPECIFIED, NULL);
    if (!PDE_VALID(pde)) {
        if (flag != IOMMU_NONE) {
            t113_iommu_fault(s, master, INT_L1, iova, pde);
        }
        return e;
    }
    pte = address_space_ldl_le(&s->dma_as,
                               (pde & ~0x3ffu) + ((iova >> 12) & 0xff) * 4,
                               MEMTXATTRS_UNSPECIFIED, NULL);
    if (!(pte & PTE_VALID)) {
        if (flag != IOMMU_NONE) {
            t113_iommu_fault(s, master, INT_L2, iova, pte);
        }
        return e;
    }
    e.translated_addr = pte & ~0xfffu;
    /*
     * Reads need only a valid entry. disp_dma_map() maps the framebuffer with
     * DMA_FROM_DEVICE, which clears PTE_READ, and the DE of the real printer
     * shows it. How the hardware uses PTE_READ is not known.
     */
    e.perm = IOMMU_ACCESS_FLAG(true, pte & PTE_WRITE);
    ent->iova = page;
    ent->pa = e.translated_addr;
    ent->perm = e.perm;
    ent->gen = s->tlb_gen;
    if (flag & ~e.perm) {
        t113_iommu_fault(s, master, master, iova, pte);
    }
    return e;
}

static IOMMUTLBEntry t113_iommu_view_translate(IOMMUMemoryRegion *mr,
                                               hwaddr addr,
                                               IOMMUAccessFlags flag,
                                               int iommu_idx)
{
    T113IommuView *v = T113_IOMMU_VIEW(mr);

    return t113_iommu_walk(v->iommu, v->master, addr, flag);
}

static void t113_iommu_invalidate(T113IommuState *s)
{
    IOMMUTLBEvent event = {
        .type = IOMMU_NOTIFIER_UNMAP,
        .entry = {
            .target_as = &s->dma_as,
            .addr_mask = UINT32_MAX,
            .perm = IOMMU_NONE,
        },
    };
    int i;

    t113_iommu_tlb_flush(s);
    for (i = 0; i < IOMMU_NUM_MASTERS; i++) {
        memory_region_notify_iommu(IOMMU_MEMORY_REGION(&s->view[i]), 0,
                                   event);
    }
}

/* sunxi_iova_test_read/write: a register-driven access in debug mode. */
static void t113_iommu_va_access(T113IommuState *s, uint32_t config)
{
    bool is_write = FIELD_EX32(config, VA_CONFIG, WRITE);
    uint32_t iova = s->regs[R_VA];
    IOMMUAccessFlags flag = is_write ? IOMMU_WO : IOMMU_RO;
    IOMMUTLBEntry e = t113_iommu_walk(s, 0, iova, flag);
    hwaddr pa = e.translated_addr | (iova & e.addr_mask);

    if (!(e.perm & flag)) {
        return;
    }
    if (is_write) {
        address_space_stl_le(&s->dma_as, pa, s->regs[R_VA_DATA],
                             MEMTXATTRS_UNSPECIFIED, NULL);
    } else {
        s->regs[R_VA_DATA] = address_space_ldl_le(&s->dma_as, pa,
                                                  MEMTXATTRS_UNSPECIFIED,
                                                  NULL);
    }
}

static uint64_t t113_iommu_read(void *opaque, hwaddr offset, unsigned size)
{
    T113IommuState *s = opaque;

    return s->regs[offset / 4];
}

static void t113_iommu_write(void *opaque, hwaddr offset, uint64_t value,
                             unsigned size)
{
    T113IommuState *s = opaque;

    switch (offset) {
    case A_VERSION:
    case A_INT_STA:
    case A_L1PG_INT:
    case A_L2PG_INT:
        return;
    case A_TLB_FLUSH:
    case A_TLB_IVLD_ENABLE:
    case A_PC_IVLD_ENABLE:
        /* The driver polls these for 0; invalidation is immediate. */
        t113_iommu_invalidate(s);
        return;
    case A_PMU_CLR:
        /* Polled for 0 by sunxi_iommu_enable_store(). Nothing is counted. */
        return;
    case A_INT_CLR:
        s->regs[R_INT_STA] &= ~value;
        if (value & (1u << INT_L1)) {
            s->regs[R_L1PG_INT] = 0;
        }
        if (value & (1u << INT_L2)) {
            s->regs[R_L2PG_INT] = 0;
        }
        t113_iommu_update_irq(s);
        return;
    case A_VA_CONFIG:
        if (value & R_VA_CONFIG_START_MASK) {
            t113_iommu_va_access(s, value);
        }
        s->regs[R_VA_CONFIG] = value & ~R_VA_CONFIG_START_MASK;
        return;
    case A_ENABLE:
    case A_BYPASS:
    case A_TTB:
        s->regs[offset / 4] = value;
        t113_iommu_invalidate(s);
        return;
    case A_INT_ENABLE:
        s->regs[R_INT_ENABLE] = value;
        t113_iommu_update_irq(s);
        return;
    default:
        s->regs[offset / 4] = value;
        return;
    }
}

static const MemoryRegionOps t113_iommu_ops = {
    .read = t113_iommu_read,
    .write = t113_iommu_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid.min_access_size = 4,
    .valid.max_access_size = 4,
};

static void t113_iommu_reset(DeviceState *dev)
{
    T113IommuState *s = T113_IOMMU(dev);

    memset(s->regs, 0, sizeof(s->regs));
    /*
     * The driver only compares the version with 0x14, the first with range
     * invalidation, which it uses on this SoC. The exact value is a guess.
     */
    s->regs[R_VERSION] = 0x14;
    s->regs[R_RESET] = 0xffffffff;
    t113_iommu_invalidate(s);
}

static void t113_iommu_init(Object *obj)
{
    T113IommuState *s = T113_IOMMU(obj);
    int i;

    s->tlb_gen = 1;
    memory_region_init_io(&s->iomem, obj, &t113_iommu_ops, s, TYPE_T113_IOMMU,
                          sizeof(s->regs));
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    for (i = 0; i < IOMMU_NUM_MASTERS; i++) {
        g_autofree char *name = g_strdup_printf("t113-iommu-master%d", i);

        memory_region_init_iommu(&s->view[i], sizeof(s->view[i]),
                                 TYPE_T113_IOMMU_VIEW, obj, name, 4 * GiB);
        s->view[i].iommu = s;
        s->view[i].master = i;
        sysbus_init_mmio(SYS_BUS_DEVICE(obj), MEMORY_REGION(&s->view[i]));
    }
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq);
}

static void t113_iommu_realize(DeviceState *dev, Error **errp)
{
    T113IommuState *s = T113_IOMMU(dev);

    if (!s->dma_mr) {
        error_setg(errp, "t113-iommu: dma-memory is not set");
        return;
    }
    address_space_init(&s->dma_as, s->dma_mr, "t113-iommu");
}

static const Property t113_iommu_properties[] = {
    DEFINE_PROP_LINK("dma-memory", T113IommuState, dma_mr,
                     TYPE_MEMORY_REGION, MemoryRegion *),
};

static int t113_iommu_post_load(void *opaque, int version_id)
{
    t113_iommu_tlb_flush(opaque);
    return 0;
}

static const VMStateDescription vmstate_t113_iommu = {
    .name = TYPE_T113_IOMMU,
    .version_id = 1,
    .minimum_version_id = 1,
    .post_load = t113_iommu_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, T113IommuState, 0x1000 / 4),
        VMSTATE_END_OF_LIST()
    },
};

static void t113_iommu_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->realize = t113_iommu_realize;
    dc->vmsd = &vmstate_t113_iommu;
    device_class_set_props(dc, t113_iommu_properties);
    device_class_set_legacy_reset(dc, t113_iommu_reset);
}

static void t113_iommu_view_class_init(ObjectClass *klass, const void *data)
{
    IOMMU_MEMORY_REGION_CLASS(klass)->translate = t113_iommu_view_translate;
}

static const TypeInfo t113_iommu_types[] = {
    {
        .name = TYPE_T113_IOMMU_VIEW,
        .parent = TYPE_IOMMU_MEMORY_REGION,
        .instance_size = sizeof(T113IommuView),
        .class_init = t113_iommu_view_class_init,
    },
    {
        .name = TYPE_T113_IOMMU,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113IommuState),
        .instance_init = t113_iommu_init,
        .class_init = t113_iommu_class_init,
    },
};
DEFINE_TYPES(t113_iommu_types)
