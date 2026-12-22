/*
 * N32G455 DMA controller, eight channels.
 *
 * Only peripheral requests are served, one item per request, in no time. A
 * request is matched to the enabled channel whose PADDR and direction fit,
 * not to the fixed request map: with CHMAPEN clear, which is all the stock
 * firmware uses, both give the same channel. Memory-to-memory is not
 * modelled.
 *
 * Layout: DMA_Module and DMA_ChannelType in the SDK. Flags: ff_uart_dma.c.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "hw/core/irq.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"
#include "system/memory.h"
#include "n32g455.h"

REG32(INTSTS, 0x00)
REG32(INTCLR, 0x04)
#define CH_FIRST    0x08
#define CH_STRIDE   0x14
#define CH_END      (CH_FIRST + N32_DMA_CHANNELS * CH_STRIDE)
REG32(CHMAPEN, 0xa8)

REG32(CHCFG, 0x00)
    FIELD(CHCFG, CHEN, 0, 1)
    FIELD(CHCFG, IE, 1, 3)          /* TXC, HTX, ERR: same order as INTSTS */
    FIELD(CHCFG, DIR, 4, 1)         /* 1 = memory to peripheral */
    FIELD(CHCFG, CIRC, 5, 1)
    FIELD(CHCFG, MINC, 7, 1)
    FIELD(CHCFG, MSIZE, 10, 2)
    FIELD(CHCFG, MEM2MEM, 14, 1)
REG32(TXNUM, 0x04)
REG32(PADDR, 0x08)
REG32(MADDR, 0x0c)
REG32(CHSEL, 0x10)

#define INT_GLB     1
#define INT_TXC     2
#define INT_HTX     4

static void n32_dma_update_irq(N32DmaState *s, int n)
{
    uint32_t flags = extract32(s->intsts, n * 4 + 1, 3);

    qemu_set_irq(s->ch[n].irq,
                 (flags & FIELD_EX32(s->ch[n].cfg, CHCFG, IE)) != 0);
}

static void n32_dma_flag(N32DmaState *s, int n, uint32_t flag)
{
    s->intsts |= (flag | INT_GLB) << (n * 4);
    n32_dma_update_irq(s, n);
}

static int n32_dma_match(N32DmaState *s, uint32_t paddr, uint32_t dir)
{
    int n;

    for (n = 0; n < N32_DMA_CHANNELS; n++) {
        N32DmaChannel *c = &s->ch[n];

        if (FIELD_EX32(c->cfg, CHCFG, CHEN) && c->txnum &&
            c->paddr == paddr && FIELD_EX32(c->cfg, CHCFG, DIR) == dir &&
            !FIELD_EX32(c->cfg, CHCFG, MEM2MEM)) {
            return n;
        }
    }
    return -1;
}

static void n32_dma_advance(N32DmaState *s, int n)
{
    N32DmaChannel *c = &s->ch[n];

    if (FIELD_EX32(c->cfg, CHCFG, MINC)) {
        c->cur += 1 << FIELD_EX32(c->cfg, CHCFG, MSIZE);
    }
    c->txnum--;
    if (c->txnum == c->reload / 2 && c->txnum) {
        n32_dma_flag(s, n, INT_HTX);
    }
    if (!c->txnum) {
        if (FIELD_EX32(c->cfg, CHCFG, CIRC)) {
            c->txnum = c->reload;
            c->cur = c->maddr;
        }
        n32_dma_flag(s, n, INT_TXC);
    }
}

bool n32_dma_from_mem(N32DmaState *s, uint32_t paddr, uint32_t *val)
{
    int n = n32_dma_match(s, paddr, 1);
    uint8_t buf[4] = { 0 };

    if (n < 0) {
        return false;
    }
    address_space_read(s->as, s->ch[n].cur, MEMTXATTRS_UNSPECIFIED, buf,
                       1 << MIN(FIELD_EX32(s->ch[n].cfg, CHCFG, MSIZE), 2));
    *val = ldl_le_p(buf);
    n32_dma_advance(s, n);
    return true;
}

bool n32_dma_to_mem(N32DmaState *s, uint32_t paddr, uint32_t val)
{
    int n = n32_dma_match(s, paddr, 0);
    uint8_t buf[4];

    if (n < 0) {
        return false;
    }
    stl_le_p(buf, val);
    address_space_write(s->as, s->ch[n].cur, MEMTXATTRS_UNSPECIFIED, buf,
                        1 << MIN(FIELD_EX32(s->ch[n].cfg, CHCFG, MSIZE), 2));
    n32_dma_advance(s, n);
    return true;
}

static uint64_t n32_dma_read(void *opaque, hwaddr addr, unsigned size)
{
    N32DmaState *s = opaque;

    if (addr >= CH_FIRST && addr < CH_END) {
        N32DmaChannel *c = &s->ch[(addr - CH_FIRST) / CH_STRIDE];

        switch ((addr - CH_FIRST) % CH_STRIDE) {
        case A_CHCFG:
            return c->cfg;
        case A_TXNUM:
            return c->txnum;
        case A_PADDR:
            return c->paddr;
        case A_MADDR:
            return c->maddr;
        case A_CHSEL:
            return c->chsel;
        }
    }
    switch (addr) {
    case A_INTSTS:
        return s->intsts;
    case A_CHMAPEN:
        return s->chmapen;
    default:
        return 0;
    }
}

static void n32_dma_write_channel(N32DmaState *s, int n, hwaddr reg,
                                  uint32_t val)
{
    N32DmaChannel *c = &s->ch[n];
    bool enabled = FIELD_EX32(c->cfg, CHCFG, CHEN);

    if (reg == A_CHCFG) {
        c->cfg = val & 0x7fff;
        n32_dma_update_irq(s, n);
        if (!enabled && FIELD_EX32(val, CHCFG, CHEN)) {
            c->reload = c->txnum;
            c->cur = c->maddr;
            if (FIELD_EX32(val, CHCFG, MEM2MEM)) {
                qemu_log_mask(LOG_UNIMP, "n32-dma: memory to memory\n");
            }
            if (s->kick) {
                s->kick(s->kick_opaque);
            }
        }
        return;
    }
    if (enabled) {
        /* Counter and addresses are read-only while the channel runs. */
        qemu_log_mask(LOG_GUEST_ERROR, "n32-dma: channel %d is enabled\n",
                      n + 1);
        return;
    }
    switch (reg) {
    case A_TXNUM:
        c->txnum = val & 0xffff;
        break;
    case A_PADDR:
        c->paddr = val;
        break;
    case A_MADDR:
        c->maddr = val;
        break;
    case A_CHSEL:
        c->chsel = val;
        break;
    }
}

static void n32_dma_write(void *opaque, hwaddr addr, uint64_t val,
                          unsigned size)
{
    N32DmaState *s = opaque;
    int n;

    if (addr >= CH_FIRST && addr < CH_END) {
        n32_dma_write_channel(s, (addr - CH_FIRST) / CH_STRIDE,
                              (addr - CH_FIRST) % CH_STRIDE, val);
    } else if (addr == A_INTCLR) {
        for (n = 0; n < N32_DMA_CHANNELS; n++) {
            uint32_t clr = extract32(val, n * 4, 4);

            if (clr & INT_GLB) {
                clr = 0xf;
            }
            s->intsts &= ~(clr << (n * 4));
            if (!extract32(s->intsts, n * 4 + 1, 3)) {
                s->intsts &= ~(INT_GLB << (n * 4));
            }
            n32_dma_update_irq(s, n);
        }
    } else if (addr == A_CHMAPEN) {
        s->chmapen = val;
        if (val) {
            qemu_log_mask(LOG_UNIMP, "n32-dma: request remapping\n");
        }
    }
}

static const MemoryRegionOps n32_dma_ops = {
    .read = n32_dma_read,
    .write = n32_dma_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static void n32_dma_reset(DeviceState *dev)
{
    N32DmaState *s = N32_DMA(dev);
    int n;

    s->intsts = 0;
    s->chmapen = 0;
    for (n = 0; n < N32_DMA_CHANNELS; n++) {
        N32DmaChannel *c = &s->ch[n];

        c->cfg = c->txnum = c->paddr = c->maddr = 0;
        c->chsel = c->reload = c->cur = 0;
        n32_dma_update_irq(s, n);
    }
}

static void n32_dma_init(Object *obj)
{
    N32DmaState *s = N32_DMA(obj);
    int n;

    memory_region_init_io(&s->iomem, obj, &n32_dma_ops, s, TYPE_N32_DMA,
                          0x400);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    for (n = 0; n < N32_DMA_CHANNELS; n++) {
        sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->ch[n].irq);
    }
}

static const VMStateDescription n32_dma_channel_vmstate = {
    .name = "n32g455-dma-channel",
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32(cfg, N32DmaChannel),
        VMSTATE_UINT32(txnum, N32DmaChannel),
        VMSTATE_UINT32(paddr, N32DmaChannel),
        VMSTATE_UINT32(maddr, N32DmaChannel),
        VMSTATE_UINT32(chsel, N32DmaChannel),
        VMSTATE_UINT32(reload, N32DmaChannel),
        VMSTATE_UINT32(cur, N32DmaChannel),
        VMSTATE_END_OF_LIST()
    }
};

static const VMStateDescription n32_dma_vmstate = {
    .name = TYPE_N32_DMA,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32(intsts, N32DmaState),
        VMSTATE_UINT32(chmapen, N32DmaState),
        VMSTATE_STRUCT_ARRAY(ch, N32DmaState, N32_DMA_CHANNELS, 1,
                             n32_dma_channel_vmstate, N32DmaChannel),
        VMSTATE_END_OF_LIST()
    }
};

static void n32_dma_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &n32_dma_vmstate;
    device_class_set_legacy_reset(dc, n32_dma_reset);
}

static const TypeInfo n32_dma_info = {
    .name = TYPE_N32_DMA,
    .parent = TYPE_SYS_BUS_DEVICE,
    .instance_size = sizeof(N32DmaState),
    .instance_init = n32_dma_init,
    .class_init = n32_dma_class_init,
};

static void n32_dma_register(void)
{
    type_register_static(&n32_dma_info);
}

type_init(n32_dma_register)
