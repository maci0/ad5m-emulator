/*
 * N32G455 USART and UART.
 *
 * Bytes take one frame time of virtual time in both directions, from BRCF and
 * the bus clock. Bytes the far end sent wait on a virtual wire and arrive back
 * to back. If the firmware is late reading DAT, the next byte is held instead
 * of raising an overrun, so a stalled host does not lose data; "-d
 * guest_errors" reports each case. The far end's
 * baud rate is unknown and never causes framing errors. Bytes that finish
 * while the receiver is off are lost, as on the board. So are sent bytes that
 * the far end does not take, except on the host link: there the machine waits,
 * since the host may be slower than virtual time.
 *
 * Layout: USART_Module in regs.h. Flags: USART_GetIntStatus() users in
 * ff_uart_dma.c and USART1_IRQHandler() in ff_main.c.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/host-utils.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-clock.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-properties-system.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"
#include "n32g455.h"

REG32(STS, 0x00)
    FIELD(STS, OREF, 3, 1)
    FIELD(STS, IDLEF, 4, 1)
    FIELD(STS, RXDNE, 5, 1)
    FIELD(STS, TXC, 6, 1)
    FIELD(STS, TXDE, 7, 1)
REG32(DAT, 0x04)
REG32(BRCF, 0x08)
REG32(CTRL1, 0x0c)
    FIELD(CTRL1, RXEN, 2, 1)
    FIELD(CTRL1, TXEN, 3, 1)
    FIELD(CTRL1, IE, 4, 4)          /* IDLE, RXDNE, TXC, TXDE as in STS */
    FIELD(CTRL1, PCEN, 10, 1)
    FIELD(CTRL1, WL, 12, 1)
    FIELD(CTRL1, UEN, 13, 1)
REG32(CTRL2, 0x10)
    FIELD(CTRL2, STPB, 12, 2)
REG32(CTRL3, 0x14)
    FIELD(CTRL3, DMARXEN, 6, 1)
    FIELD(CTRL3, DMATXEN, 7, 1)
REG32(GTP, 0x18)

/* More than one bootloader block (1030 bytes), so that no block is split. */
#define RX_WIRE_SIZE 4096
/* TX FIFO of the T113 UART1: sunxi,uart-fifosize in the stock sunxi.dtb. */
#define HOST_FIFO 256
/* Between the first two bytes of a block; the line rate allows none. */
#define HOST_GAP 4

static void n32_usart_update_irq(N32UsartState *s)
{
    uint32_t sts = s->sts;

    if (sts & R_STS_OREF_MASK) {
        sts |= R_STS_RXDNE_MASK;
    }
    qemu_set_irq(s->irq, (sts & s->ctrl1 & R_CTRL1_IE_MASK) != 0);
}

static int64_t n32_usart_frame_ns(N32UsartState *s)
{
    uint32_t bits = 10 + FIELD_EX32(s->ctrl1, CTRL1, WL) +
                    (FIELD_EX32(s->ctrl2, CTRL2, STPB) >= 2);
    uint32_t hz = clock_get_hz(s->clk);

    if (!hz || !s->brcf) {
        return SCALE_US;
    }
    return muldiv64(bits * s->brcf, NANOSECONDS_PER_SECOND, hz);
}

static bool n32_usart_rx_on(N32UsartState *s)
{
    return FIELD_EX32(s->ctrl1, CTRL1, UEN) &&
           FIELD_EX32(s->ctrl1, CTRL1, RXEN);
}

/* ---- transmit ---- */

static void n32_usart_start_shift(N32UsartState *s, uint32_t byte)
{
    s->tx_shift = byte;
    s->tx_busy = true;
    s->sts &= ~R_STS_TXC_MASK;
    timer_mod(s->tx_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
                           n32_usart_frame_ns(s));
}

static void n32_usart_transmit(N32UsartState *s, uint32_t byte)
{
    if (!s->tx_busy) {
        n32_usart_start_shift(s, byte);
    } else {
        s->tdr = byte;
        s->sts &= ~R_STS_TXDE_MASK;
    }
}

static void n32_usart_deliver(N32UsartState *s);

static bool n32_usart_rx_to_dma(N32UsartState *s, uint32_t val)
{
    int i;

    if (!FIELD_EX32(s->ctrl3, CTRL3, DMARXEN)) {
        return false;
    }
    for (i = 0; i < N32_NUM_DMAS && s->dma[i]; i++) {
        if (n32_dma_to_mem(s->dma[i], s->base + A_DAT, val)) {
            return true;
        }
    }
    return false;
}

/*
 * The requests are levels: serve them when a channel or the USART is enabled.
 * A byte that came while the receive channel was off is waiting in RXDNE.
 */
void n32_usart_dma_kick(N32UsartState *s)
{
    uint32_t val;
    int i;

    if ((s->sts & R_STS_RXDNE_MASK) && n32_usart_rx_to_dma(s, s->rdr)) {
        s->sts &= ~R_STS_RXDNE_MASK;
        if (s->rx_held) {
            n32_usart_deliver(s);
        }
        n32_usart_update_irq(s);
    }
    if (!FIELD_EX32(s->ctrl3, CTRL3, DMATXEN) ||
        !FIELD_EX32(s->ctrl1, CTRL1, UEN) ||
        !FIELD_EX32(s->ctrl1, CTRL1, TXEN)) {
        return;
    }
    for (i = 0; i < N32_NUM_DMAS && s->dma[i]; i++) {
        while ((s->sts & R_STS_TXDE_MASK) &&
               n32_dma_from_mem(s->dma[i], s->base + A_DAT, &val)) {
            n32_usart_transmit(s, val & 0x1ff);
        }
    }
    n32_usart_update_irq(s);
}

static void n32_usart_tx_done(void *opaque)
{
    N32UsartState *s = opaque;
    uint8_t byte = s->tx_shift;

    s->tx_busy = false;
    if (!(s->sts & R_STS_TXDE_MASK)) {
        s->sts |= R_STS_TXDE_MASK;
        n32_usart_start_shift(s, s->tdr);
    }
    n32_usart_dma_kick(s);
    if (!s->tx_busy) {
        s->sts |= R_STS_TXC_MASK;
    }
    n32_usart_update_irq(s);
    /* Last: an in-process peer may answer from inside this call. */
    if (s->lossless) {
        qemu_chr_fe_write_all(&s->chr, &byte, 1);
    } else {
        qemu_chr_fe_write(&s->chr, &byte, 1);
    }
}

/* ---- receive ---- */

/*
 * A frame time from now a byte completes, or the line counts as idle. The host
 * sends a full FIFO without a gap, but a socket or a pty at the other end does
 * not, so the host link is idle only after the time of such a FIFO. A single
 * byte is a bootloader command: there a few frames do, or the next command
 * would join it in one burst. The stock flasher sends 8E1 while the factory
 * bootloader receives 8N1.
 */
static void n32_usart_rx_next(N32UsartState *s)
{
    int frames = 1;

    s->rx_active = !fifo8_is_empty(&s->rx_wire);
    if (!s->rx_active && s->lossless) {
        frames = s->rx_burst > 1 ? HOST_FIFO : HOST_GAP;
    }
    timer_mod(s->rx_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
                           frames * n32_usart_frame_ns(s));
}

static void n32_usart_deliver(N32UsartState *s)
{
    bool was_full = fifo8_is_full(&s->rx_wire);
    uint32_t val = fifo8_pop(&s->rx_wire);

    if (s->corrupt_in && !--s->corrupt_in) {
        val ^= 1;
    }
    if (FIELD_EX32(s->ctrl1, CTRL1, PCEN) && FIELD_EX32(s->ctrl1, CTRL1, WL)) {
        val |= (ctpop32(val) & 1) << 8;     /* even parity bit */
    }
    s->rx_held = false;
    s->rx_burst++;
    n32_usart_rx_next(s);
    if (was_full) {
        qemu_chr_fe_accept_input(&s->chr);
    }

    s->rdr = val;
    if (!n32_usart_rx_to_dma(s, val)) {
        s->sts |= R_STS_RXDNE_MASK;
        n32_usart_update_irq(s);
    }
}

static void n32_usart_rx_done(void *opaque)
{
    N32UsartState *s = opaque;

    if (!n32_usart_rx_on(s)) {
        fifo8_reset(&s->rx_wire);
        s->rx_active = false;
        qemu_chr_fe_accept_input(&s->chr);
        return;
    }
    if (!s->rx_active) {
        /* One frame without a start bit. */
        if (fifo8_is_empty(&s->rx_wire)) {
            s->rx_burst = 0;
            s->sts |= R_STS_IDLEF_MASK;
            n32_usart_update_irq(s);
        } else {
            n32_usart_rx_next(s);
        }
        return;
    }
    if (s->sts & R_STS_RXDNE_MASK) {
        s->rx_held = true;
        qemu_log_mask(LOG_GUEST_ERROR, "n32-usart: byte not read in time, "
                      "the board loses the next one\n");
        return;
    }
    n32_usart_deliver(s);
}

static int n32_usart_can_receive(void *opaque)
{
    N32UsartState *s = opaque;

    if (s->rom && s->rom->active) {
        return N32_ROM_BUF;
    }
    return fifo8_num_free(&s->rx_wire);
}

static void n32_usart_receive(void *opaque, const uint8_t *buf, int size)
{
    N32UsartState *s = opaque;

    if (s->rom && s->rom->active) {
        n32_rom_receive(s->rom, buf, size);
        return;
    }
    if (!n32_usart_rx_on(s)) {
        return;
    }
    fifo8_push_all(&s->rx_wire, buf, size);
    if (!s->rx_active) {
        n32_usart_rx_next(s);
    }
}

/* ---- registers ---- */

static uint64_t n32_usart_read(void *opaque, hwaddr addr, unsigned size)
{
    N32UsartState *s = opaque;
    uint32_t val;

    switch (addr) {
    case A_STS:
        s->sts_seen = s->sts;
        return s->sts;
    case A_DAT:
        val = s->rdr;
        /* STS read followed by DAT read clears IDLE and overrun. */
        s->sts &= ~(s->sts_seen & (R_STS_IDLEF_MASK | R_STS_OREF_MASK));
        s->sts &= ~R_STS_RXDNE_MASK;
        s->sts_seen = 0;
        if (s->rx_held) {
            n32_usart_deliver(s);
        }
        n32_usart_update_irq(s);
        return val;
    case A_BRCF:
        return s->brcf;
    case A_CTRL1:
        return s->ctrl1;
    case A_CTRL2:
        return s->ctrl2;
    case A_CTRL3:
        return s->ctrl3;
    case A_GTP:
        return s->gtp;
    default:
        return 0;
    }
}

static void n32_usart_write(void *opaque, hwaddr addr, uint64_t val64,
                            unsigned size)
{
    N32UsartState *s = opaque;
    uint32_t val = val64 & 0xffff;

    switch (addr) {
    case A_STS:
        /* RXDNE and TXC clear on 0; IDLE only through the read sequence. */
        s->sts &= val | ~(R_STS_RXDNE_MASK | R_STS_TXC_MASK);
        if (s->rx_held && !(s->sts & R_STS_RXDNE_MASK)) {
            n32_usart_deliver(s);
        }
        break;
    case A_DAT:
        if (FIELD_EX32(s->ctrl1, CTRL1, UEN) &&
            FIELD_EX32(s->ctrl1, CTRL1, TXEN)) {
            n32_usart_transmit(s, val & 0x1ff);
        }
        break;
    case A_BRCF:
        s->brcf = val;
        break;
    case A_CTRL1:
        s->ctrl1 = val;
        n32_usart_dma_kick(s);
        break;
    case A_CTRL2:
        s->ctrl2 = val;
        break;
    case A_CTRL3:
        s->ctrl3 = val;
        n32_usart_dma_kick(s);
        break;
    case A_GTP:
        s->gtp = val;
        break;
    default:
        qemu_log_mask(LOG_GUEST_ERROR, "n32-usart: bad write 0x%x\n",
                      (int)addr);
        return;
    }
    n32_usart_update_irq(s);
}

static const MemoryRegionOps n32_usart_ops = {
    .read = n32_usart_read,
    .write = n32_usart_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static void n32_usart_reset(DeviceState *dev)
{
    N32UsartState *s = N32_USART(dev);

    s->sts = R_STS_TXC_MASK | R_STS_TXDE_MASK;
    s->sts_seen = 0;
    s->brcf = s->ctrl1 = s->ctrl2 = s->ctrl3 = s->gtp = 0;
    s->rdr = s->tdr = s->tx_shift = 0;
    s->tx_busy = s->rx_active = s->rx_held = false;
    s->rx_burst = 0;
    fifo8_reset(&s->rx_wire);
    timer_del(s->tx_timer);
    timer_del(s->rx_timer);
    n32_usart_update_irq(s);
}

static void n32_usart_realize(DeviceState *dev, Error **errp)
{
    N32UsartState *s = N32_USART(dev);

    qemu_chr_fe_set_handlers(&s->chr, n32_usart_can_receive,
                             n32_usart_receive, NULL, NULL, s, NULL, true);
}

static void n32_usart_init(Object *obj)
{
    N32UsartState *s = N32_USART(obj);

    memory_region_init_io(&s->iomem, obj, &n32_usart_ops, s, TYPE_N32_USART,
                          0x400);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq);
    s->clk = qdev_init_clock_in(DEVICE(obj), "clk", NULL, NULL, 0);
    s->tx_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, n32_usart_tx_done, s);
    s->rx_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, n32_usart_rx_done, s);
    fifo8_create(&s->rx_wire, RX_WIRE_SIZE);
    object_property_add_uint64_ptr(obj, "corrupt-in", &s->corrupt_in,
                                   OBJ_PROP_FLAG_READWRITE);
}

static void n32_usart_finalize(Object *obj)
{
    N32UsartState *s = N32_USART(obj);

    timer_free(s->tx_timer);
    timer_free(s->rx_timer);
    fifo8_destroy(&s->rx_wire);
}

static const VMStateDescription n32_usart_vmstate = {
    .name = TYPE_N32_USART,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_CLOCK(clk, N32UsartState),
        VMSTATE_TIMER_PTR(tx_timer, N32UsartState),
        VMSTATE_TIMER_PTR(rx_timer, N32UsartState),
        VMSTATE_UINT32(sts, N32UsartState),
        VMSTATE_UINT32(sts_seen, N32UsartState),
        VMSTATE_UINT32(brcf, N32UsartState),
        VMSTATE_UINT32(ctrl1, N32UsartState),
        VMSTATE_UINT32(ctrl2, N32UsartState),
        VMSTATE_UINT32(ctrl3, N32UsartState),
        VMSTATE_UINT32(gtp, N32UsartState),
        VMSTATE_UINT32(rdr, N32UsartState),
        VMSTATE_UINT32(tdr, N32UsartState),
        VMSTATE_UINT32(tx_shift, N32UsartState),
        VMSTATE_BOOL(tx_busy, N32UsartState),
        VMSTATE_BOOL(rx_active, N32UsartState),
        VMSTATE_BOOL(rx_held, N32UsartState),
        VMSTATE_UINT32(rx_burst, N32UsartState),
        VMSTATE_FIFO8(rx_wire, N32UsartState),
        VMSTATE_END_OF_LIST()
    }
};

static const Property n32_usart_properties[] = {
    DEFINE_PROP_CHR("chardev", N32UsartState, chr),
};

static void n32_usart_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->realize = n32_usart_realize;
    dc->vmsd = &n32_usart_vmstate;
    device_class_set_legacy_reset(dc, n32_usart_reset);
    device_class_set_props(dc, n32_usart_properties);
}

static const TypeInfo n32_usart_info = {
    .name = TYPE_N32_USART,
    .parent = TYPE_SYS_BUS_DEVICE,
    .instance_size = sizeof(N32UsartState),
    .instance_init = n32_usart_init,
    .instance_finalize = n32_usart_finalize,
    .class_init = n32_usart_class_init,
};

static void n32_usart_register(void)
{
    type_register_static(&n32_usart_info);
}

type_init(n32_usart_register)
