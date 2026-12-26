/*
 * Allwinner T113-S3 (sun8iw20) two-wire interface.
 *
 * Register layout and handshakes from the BSP driver,
 * drivers/i2c/busses/i2c-sunxi.c. Both paths are modelled:
 *  - engine mode (0x00..0x20), one interrupt per bus phase;
 *  - driver mode (0x200..0x304), the packet engine with 32-byte FIFOs and DMA
 *    requests. The stock device tree selects it with twi_drv_used.
 * Slave mode is not modelled. Bus phases take 9 SCL periods of virtual time.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/fifo8.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "hw/ad5m/t113_display.h"
#include "hw/core/irq.h"
#include "hw/core/registerfields.h"
#include "hw/i2c/i2c.h"
#include "migration/vmstate.h"

REG32(ADDR, 0x00)
REG32(XADDR, 0x04)
REG32(DATA, 0x08)
REG32(CNTR, 0x0c)
    FIELD(CNTR, A_ACK, 2, 1)
    FIELD(CNTR, INT_FLAG, 3, 1)
    FIELD(CNTR, M_STP, 4, 1)
    FIELD(CNTR, M_STA, 5, 1)
    FIELD(CNTR, BUS_EN, 6, 1)
    FIELD(CNTR, INT_EN, 7, 1)
REG32(STAT, 0x10)
REG32(CCR, 0x14)
    FIELD(CCR, CLK_N, 0, 3)
    FIELD(CCR, CLK_M, 3, 4)
REG32(SRST, 0x18)
REG32(EFR, 0x1c)
REG32(LCR, 0x20)
    FIELD(LCR, SDA_CTL_EN, 0, 1)
    FIELD(LCR, SDA_CTL, 1, 1)
    FIELD(LCR, SCL_CTL_EN, 2, 1)
    FIELD(LCR, SCL_CTL, 3, 1)
    FIELD(LCR, SDA_STATE, 4, 1)
    FIELD(LCR, SCL_STATE, 5, 1)
REG32(DRV_CTRL, 0x200)
    FIELD(DRV_CTRL, EN, 0, 1)
    FIELD(DRV_CTRL, SOFT_RESET, 1, 1)
    FIELD(DRV_CTRL, STAT, 16, 8)
    FIELD(DRV_CTRL, RESULT, 24, 3)
    FIELD(DRV_CTRL, READ_MODE, 28, 1)
    FIELD(DRV_CTRL, START, 31, 1)
REG32(DRV_CFG, 0x204)
    FIELD(DRV_CFG, PACKET_CNT, 0, 16)
REG32(DRV_SLV, 0x208)
    FIELD(DRV_SLV, CMD_READ, 8, 1)
    FIELD(DRV_SLV, SLV_ID, 9, 7)
REG32(DRV_FMT, 0x20c)
    FIELD(DRV_FMT, DATA_BYTE, 0, 16)
    FIELD(DRV_FMT, ADDR_BYTE, 16, 8)
REG32(DRV_BUS_CTRL, 0x210)
    FIELD(DRV_BUS_CTRL, SDA_MOE, 0, 1)
    FIELD(DRV_BUS_CTRL, SCL_MOE, 1, 1)
    FIELD(DRV_BUS_CTRL, SDA_MOV, 2, 1)
    FIELD(DRV_BUS_CTRL, SCL_MOV, 3, 1)
    FIELD(DRV_BUS_CTRL, SDA_STA, 6, 1)
    FIELD(DRV_BUS_CTRL, SCL_STA, 7, 1)
    FIELD(DRV_BUS_CTRL, CLK_M, 8, 4)
    FIELD(DRV_BUS_CTRL, CLK_N, 12, 3)
REG32(DRV_INT_CTRL, 0x214)
    FIELD(DRV_INT_CTRL, PENDING, 0, 4)
    FIELD(DRV_INT_CTRL, ENABLE, 16, 4)
REG32(DRV_DMA_CFG, 0x218)
    FIELD(DRV_DMA_CFG, TX_TRIG, 0, 6)
    FIELD(DRV_DMA_CFG, TX_EN, 8, 1)
    FIELD(DRV_DMA_CFG, RX_TRIG, 16, 6)
    FIELD(DRV_DMA_CFG, RX_EN, 24, 1)
REG32(DRV_FIFO_CON, 0x21c)
    FIELD(DRV_FIFO_CON, TX_COUNT, 0, 6)
    FIELD(DRV_FIFO_CON, TX_CLEAR, 5, 1)
    FIELD(DRV_FIFO_CON, RX_COUNT, 16, 6)
    FIELD(DRV_FIFO_CON, RX_CLEAR, 22, 1)
REG32(DRV_SEND_FIFO, 0x300)
REG32(DRV_RECV_FIFO, 0x304)

/* DRV_INT_CTRL pending bits */
#define PD_TRAN_COM (1u << 0)
#define PD_TRAN_ERR (1u << 1)
#define PD_TX_REQ   (1u << 2)
#define PD_RX_REQ   (1u << 3)

/* Bus status codes, listed at the top of i2c-sunxi.c */
enum {
    STAT_START = 0x08,
    STAT_RESTART = 0x10,
    STAT_AW_ACK = 0x18,
    STAT_AW_NAK = 0x20,
    STAT_TXD_ACK = 0x28,
    STAT_TXD_NAK = 0x30,
    STAT_AR_ACK = 0x40,
    STAT_AR_NAK = 0x48,
    STAT_RXD_ACK = 0x50,
    STAT_RXD_NAK = 0x58,
    STAT_IDLE = 0xf8,
};

/* Packet engine phases */
enum {
    DRV_IDLE,
    DRV_ADDR_W,
    DRV_TX,
    DRV_ADDR_R,
    DRV_RX,
};

#define TWI_FIFO_LEN 32
#define TWI_CLK_HZ 24000000 /* sunxi_i2c_set_frequency() assumes 24 MHz */

OBJECT_DECLARE_SIMPLE_TYPE(T113TwiState, T113_TWI)

struct T113TwiState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    qemu_irq irq;
    qemu_irq drq_tx;
    qemu_irq drq_rx;
    I2CBus *bus;

    uint32_t regs[0x400 / 4];
    QEMUTimer *engine_timer;

    QEMUTimer *drv_timer;
    Fifo8 tx;
    Fifo8 rx;
    uint32_t drv_phase;
    uint32_t tx_left;
    uint32_t rx_left;
    bool drv_stalled;
};

static int64_t t113_twi_phase_ns(unsigned m, unsigned n)
{
    /* Foscl = Fin / (2^N * (M + 1) * 10), nine clocks per byte with ACK */
    uint64_t ticks = (uint64_t)(9 * 10 * (m + 1)) << n;

    if (TWI_CLK_HZ == 24000000 && ticks <= UINT64_MAX / 125) {
        return (ticks * 125) / 3;
    }
    return muldiv64(ticks, NANOSECONDS_PER_SECOND, TWI_CLK_HZ);
}

static void t113_twi_update(T113TwiState *s)
{
    uint32_t dma = s->regs[R_DRV_DMA_CFG];
    uint32_t intc = s->regs[R_DRV_INT_CTRL];
    uint32_t cntr = s->regs[R_CNTR];
    uint32_t tx_used = fifo8_num_used(&s->tx);
    uint32_t rx_used = fifo8_num_used(&s->rx);
    bool tx_req = tx_used <= FIELD_EX32(dma, DRV_DMA_CFG, TX_TRIG) &&
                  tx_used < TWI_FIFO_LEN;
    bool rx_req = rx_used && (s->drv_phase != DRV_RX ||
                              rx_used >= FIELD_EX32(dma, DRV_DMA_CFG,
                                                    RX_TRIG));

    /* TX_REQ only while the packet still lacks data. */
    if (s->drv_phase != DRV_IDLE && s->tx_left > tx_used && tx_req) {
        intc |= PD_TX_REQ;
    }
    if (rx_req) {
        intc |= PD_RX_REQ;
    }
    s->regs[R_DRV_INT_CTRL] = intc;

    qemu_set_irq(s->irq,
                 (FIELD_EX32(intc, DRV_INT_CTRL, PENDING) &
                  FIELD_EX32(intc, DRV_INT_CTRL, ENABLE)) ||
                 ((cntr & R_CNTR_INT_EN_MASK) &&
                  (cntr & R_CNTR_INT_FLAG_MASK)));
    qemu_set_irq(s->drq_tx, (dma & R_DRV_DMA_CFG_TX_EN_MASK) && tx_req);
    qemu_set_irq(s->drq_rx, (dma & R_DRV_DMA_CFG_RX_EN_MASK) && rx_req);
}

/* ---- Packet engine (driver mode) ---- */

static void t113_twi_drv_schedule(T113TwiState *s)
{
    uint32_t bc = s->regs[R_DRV_BUS_CTRL];

    timer_mod(s->drv_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
              t113_twi_phase_ns(FIELD_EX32(bc, DRV_BUS_CTRL, CLK_M),
                                FIELD_EX32(bc, DRV_BUS_CTRL, CLK_N)));
}

static void t113_twi_drv_finish(T113TwiState *s, uint8_t stat, bool ok)
{
    uint32_t *ctrl = &s->regs[R_DRV_CTRL];

    i2c_end_transfer(s->bus);
    s->drv_phase = DRV_IDLE;
    s->drv_stalled = false;
    s->tx_left = 0;
    s->rx_left = 0;
    *ctrl = FIELD_DP32(*ctrl, DRV_CTRL, STAT, stat);
    *ctrl = FIELD_DP32(*ctrl, DRV_CTRL, RESULT, !ok);
    *ctrl = FIELD_DP32(*ctrl, DRV_CTRL, START, 0);
    s->regs[R_DRV_INT_CTRL] |= ok ? PD_TRAN_COM : PD_TRAN_ERR;
    t113_twi_update(s);
}

static void t113_twi_drv_step(void *opaque)
{
    T113TwiState *s = opaque;
    uint8_t slave = FIELD_EX32(s->regs[R_DRV_SLV], DRV_SLV, SLV_ID);

    switch (s->drv_phase) {
    case DRV_ADDR_W:
        if (i2c_start_send(s->bus, slave)) {
            t113_twi_drv_finish(s, STAT_AW_NAK, false);
            return;
        }
        s->drv_phase = DRV_TX;
        break;
    case DRV_TX:
        if (fifo8_is_empty(&s->tx)) {
            s->drv_stalled = true;
            t113_twi_update(s);
            return;
        }
        if (i2c_send(s->bus, fifo8_pop(&s->tx))) {
            t113_twi_drv_finish(s, STAT_TXD_NAK, false);
            return;
        }
        s->tx_left--;
        break;
    case DRV_ADDR_R:
        if (i2c_start_recv(s->bus, slave)) {
            t113_twi_drv_finish(s, STAT_AR_NAK, false);
            return;
        }
        s->drv_phase = DRV_RX;
        break;
    case DRV_RX:
        if (fifo8_is_full(&s->rx)) {
            s->drv_stalled = true;
            t113_twi_update(s);
            return;
        }
        fifo8_push(&s->rx, i2c_recv(s->bus));
        s->rx_left--;
        break;
    default:
        return;
    }

    if (s->drv_phase == DRV_TX && !s->tx_left) {
        s->drv_phase = s->rx_left ? DRV_ADDR_R : DRV_IDLE;
    } else if (s->drv_phase == DRV_RX && !s->rx_left) {
        s->drv_phase = DRV_IDLE;
    }
    if (s->drv_phase == DRV_IDLE) {
        t113_twi_drv_finish(s, STAT_IDLE, true);
        return;
    }
    t113_twi_update(s);
    t113_twi_drv_schedule(s);
}

static void t113_twi_drv_resume(T113TwiState *s)
{
    if (s->drv_stalled) {
        s->drv_stalled = false;
        t113_twi_drv_schedule(s);
    }
}

static void t113_twi_drv_start(T113TwiState *s)
{
    uint32_t fmt = s->regs[R_DRV_FMT];
    uint32_t data = FIELD_EX32(fmt, DRV_FMT, DATA_BYTE);
    bool read = FIELD_EX32(s->regs[R_DRV_SLV], DRV_SLV, CMD_READ);

    if (FIELD_EX32(s->regs[R_DRV_CFG], DRV_CFG, PACKET_CNT) != 1) {
        qemu_log_mask(LOG_UNIMP, "t113-twi: multi-packet transfer\n");
    }
    s->tx_left = FIELD_EX32(fmt, DRV_FMT, ADDR_BYTE) + (read ? 0 : data);
    s->rx_left = read ? data : 0;
    if (read && (s->regs[R_DRV_CTRL] & R_DRV_CTRL_READ_MODE_MASK)) {
        s->tx_left = 0;
        s->drv_phase = DRV_ADDR_R;
    } else {
        s->drv_phase = DRV_ADDR_W;
    }
    s->drv_stalled = false;
    t113_twi_update(s);
    t113_twi_drv_schedule(s);
}

static void t113_twi_drv_reset(T113TwiState *s)
{
    if (s->drv_phase != DRV_IDLE) {
        i2c_end_transfer(s->bus);
    }
    timer_del(s->drv_timer);
    s->drv_phase = DRV_IDLE;
    s->drv_stalled = false;
    s->tx_left = 0;
    s->rx_left = 0;
    fifo8_reset(&s->tx);
    fifo8_reset(&s->rx);
    s->regs[R_DRV_CTRL] = FIELD_DP32(s->regs[R_DRV_CTRL], DRV_CTRL, STAT,
                                     STAT_IDLE);
    s->regs[R_DRV_CTRL] &= ~R_DRV_CTRL_START_MASK;
    s->regs[R_DRV_INT_CTRL] &= ~R_DRV_INT_CTRL_PENDING_MASK;
}

/* ---- Engine mode ---- */

static void t113_twi_engine_step(void *opaque)
{
    T113TwiState *s = opaque;
    uint32_t *cntr = &s->regs[R_CNTR];
    uint32_t *stat = &s->regs[R_STAT];
    uint8_t data = s->regs[R_DATA];
    bool nak;

    if (*cntr & R_CNTR_M_STP_MASK) {
        i2c_end_transfer(s->bus);
        *cntr &= ~R_CNTR_M_STP_MASK;
        *stat = STAT_IDLE;
        if (!(*cntr & R_CNTR_M_STA_MASK)) {
            t113_twi_update(s);
            return;
        }
    }
    if (*cntr & R_CNTR_M_STA_MASK) {
        *cntr &= ~R_CNTR_M_STA_MASK;
        *stat = *stat == STAT_IDLE ? STAT_START : STAT_RESTART;
    } else {
        switch (*stat) {
        case STAT_START:
        case STAT_RESTART:
            nak = i2c_start_transfer(s->bus, data >> 1, data & 1);
            if (data & 1) {
                *stat = nak ? STAT_AR_NAK : STAT_AR_ACK;
            } else {
                *stat = nak ? STAT_AW_NAK : STAT_AW_ACK;
            }
            break;
        case STAT_AW_ACK:
        case STAT_TXD_ACK:
            *stat = i2c_send(s->bus, data) ? STAT_TXD_NAK : STAT_TXD_ACK;
            break;
        case STAT_AR_ACK:
        case STAT_RXD_ACK:
            s->regs[R_DATA] = i2c_recv(s->bus);
            if (*cntr & R_CNTR_A_ACK_MASK) {
                *stat = STAT_RXD_ACK;
            } else {
                i2c_nack(s->bus);
                *stat = STAT_RXD_NAK;
            }
            break;
        default:
            return;
        }
    }
    *cntr |= R_CNTR_INT_FLAG_MASK;
    t113_twi_update(s);
}

static void t113_twi_cntr_write(T113TwiState *s, uint32_t value)
{
    uint32_t old = s->regs[R_CNTR];
    uint32_t pend = (old | value) & (R_CNTR_M_STA_MASK | R_CNTR_M_STP_MASK);
    uint32_t flag = old & R_CNTR_INT_FLAG_MASK;
    bool advance = pend != 0;

    /* INT_FLAG is write 1 to clear, and clearing it starts the next phase. */
    if (flag && (value & R_CNTR_INT_FLAG_MASK)) {
        flag = 0;
        advance = true;
    }
    s->regs[R_CNTR] = (value & 0xc5) | pend | flag;
    if (advance && !flag && (value & R_CNTR_BUS_EN_MASK)) {
        uint32_t ccr = s->regs[R_CCR];

        if (!timer_pending(s->engine_timer)) {
            timer_mod(s->engine_timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
                      t113_twi_phase_ns(FIELD_EX32(ccr, CCR, CLK_M),
                                        FIELD_EX32(ccr, CCR, CLK_N)));
        }
    }
    t113_twi_update(s);
}

/* ---- Registers ---- */

static uint64_t t113_twi_read(void *opaque, hwaddr offset, unsigned size)
{
    T113TwiState *s = opaque;
    uint32_t v = s->regs[(offset & 0x3ff) / 4];
    bool sda, scl;

    switch (offset & ~3) {
    case A_LCR:
        sda = !(v & R_LCR_SDA_CTL_EN_MASK) || (v & R_LCR_SDA_CTL_MASK);
        scl = !(v & R_LCR_SCL_CTL_EN_MASK) || (v & R_LCR_SCL_CTL_MASK);
        v = FIELD_DP32(v, LCR, SDA_STATE, sda);
        v = FIELD_DP32(v, LCR, SCL_STATE, scl);
        break;
    case A_DRV_BUS_CTRL:
        sda = !(v & R_DRV_BUS_CTRL_SDA_MOE_MASK) ||
              (v & R_DRV_BUS_CTRL_SDA_MOV_MASK);
        scl = !(v & R_DRV_BUS_CTRL_SCL_MOE_MASK) ||
              (v & R_DRV_BUS_CTRL_SCL_MOV_MASK);
        v = FIELD_DP32(v, DRV_BUS_CTRL, SDA_STA, sda);
        v = FIELD_DP32(v, DRV_BUS_CTRL, SCL_STA, scl);
        break;
    case A_DRV_FIFO_CON:
        v = FIELD_DP32(0, DRV_FIFO_CON, TX_COUNT, fifo8_num_used(&s->tx));
        v = FIELD_DP32(v, DRV_FIFO_CON, RX_COUNT, fifo8_num_used(&s->rx));
        break;
    case A_DRV_RECV_FIFO:
        if (fifo8_is_empty(&s->rx)) {
            qemu_log_mask(LOG_GUEST_ERROR, "t113-twi: RX FIFO underflow\n");
            return 0;
        }
        v = fifo8_pop(&s->rx);
        t113_twi_drv_resume(s);
        t113_twi_update(s);
        return v;
    default:
        break;
    }
    return v >> ((offset & 3) * 8);
}

static void t113_twi_write(void *opaque, hwaddr offset, uint64_t value,
                           unsigned size)
{
    T113TwiState *s = opaque;

    switch (offset) {
    case A_CNTR:
        t113_twi_cntr_write(s, value);
        return;
    case A_STAT:
        return;
    case A_SRST:
        if (value & 1) {
            /* Self-clearing; configuration registers are kept. */
            timer_del(s->engine_timer);
            i2c_end_transfer(s->bus);
            s->regs[R_CNTR] &= R_CNTR_INT_EN_MASK | R_CNTR_BUS_EN_MASK;
            s->regs[R_STAT] = STAT_IDLE;
        }
        break;
    case A_DRV_CTRL: {
        uint32_t ro = R_DRV_CTRL_STAT_MASK | R_DRV_CTRL_RESULT_MASK |
                      R_DRV_CTRL_START_MASK;
        uint32_t old = s->regs[R_DRV_CTRL];

        s->regs[R_DRV_CTRL] = (value & ~ro) | (old & ro);
        if (value & R_DRV_CTRL_SOFT_RESET_MASK) {
            t113_twi_drv_reset(s);
        } else if ((value & R_DRV_CTRL_EN_MASK) &&
                   (value & R_DRV_CTRL_START_MASK) &&
                   !(old & R_DRV_CTRL_START_MASK)) {
            s->regs[R_DRV_CTRL] |= R_DRV_CTRL_START_MASK;
            t113_twi_drv_start(s);
        }
        break;
    }
    case A_DRV_INT_CTRL: {
        uint32_t pd = s->regs[R_DRV_INT_CTRL] & ~value &
                      R_DRV_INT_CTRL_PENDING_MASK;

        s->regs[R_DRV_INT_CTRL] = (value & R_DRV_INT_CTRL_ENABLE_MASK) | pd;
        break;
    }
    case A_DRV_FIFO_CON:
        /* TX_CLEAR overlaps bit 5 of the read-only count. */
        if (value & R_DRV_FIFO_CON_TX_CLEAR_MASK) {
            fifo8_reset(&s->tx);
        }
        if (value & R_DRV_FIFO_CON_RX_CLEAR_MASK) {
            fifo8_reset(&s->rx);
        }
        break;
    case A_DRV_SEND_FIFO:
        if (fifo8_is_full(&s->tx)) {
            qemu_log_mask(LOG_GUEST_ERROR, "t113-twi: TX FIFO overflow\n");
            return;
        }
        fifo8_push(&s->tx, value);
        t113_twi_drv_resume(s);
        break;
    default:
        s->regs[(offset & 0x3ff) / 4] = value;
        break;
    }
    t113_twi_update(s);
}

static const MemoryRegionOps t113_twi_ops = {
    .read = t113_twi_read,
    .write = t113_twi_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid.min_access_size = 1,
    .valid.max_access_size = 4,
};

static void t113_twi_reset(DeviceState *dev)
{
    T113TwiState *s = T113_TWI(dev);

    timer_del(s->engine_timer);
    t113_twi_drv_reset(s);
    memset(s->regs, 0, sizeof(s->regs));
    s->regs[R_STAT] = STAT_IDLE;
    s->regs[R_DRV_CTRL] = STAT_IDLE << R_DRV_CTRL_STAT_SHIFT;
    s->regs[R_DRV_CFG] = 1;
    s->regs[R_DRV_DMA_CFG] = (16 << R_DRV_DMA_CFG_RX_TRIG_SHIFT) | 16;
    t113_twi_update(s);
}

static void t113_twi_init(Object *obj)
{
    T113TwiState *s = T113_TWI(obj);
    DeviceState *dev = DEVICE(obj);

    memory_region_init_io(&s->iomem, obj, &t113_twi_ops, s, TYPE_T113_TWI,
                          sizeof(s->regs));
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq);
    qdev_init_gpio_out_named(dev, &s->drq_tx, "drq-tx", 1);
    qdev_init_gpio_out_named(dev, &s->drq_rx, "drq-rx", 1);
    s->bus = i2c_init_bus(dev, "i2c");
    s->engine_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, t113_twi_engine_step,
                                   s);
    s->drv_timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, t113_twi_drv_step, s);
    fifo8_create(&s->tx, TWI_FIFO_LEN);
    fifo8_create(&s->rx, TWI_FIFO_LEN);
}

static void t113_twi_finalize(Object *obj)
{
    T113TwiState *s = T113_TWI(obj);

    timer_free(s->engine_timer);
    timer_free(s->drv_timer);
    fifo8_destroy(&s->tx);
    fifo8_destroy(&s->rx);
}

static const VMStateDescription vmstate_t113_twi = {
    .name = TYPE_T113_TWI,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, T113TwiState, 0x400 / 4),
        VMSTATE_TIMER_PTR(engine_timer, T113TwiState),
        VMSTATE_TIMER_PTR(drv_timer, T113TwiState),
        VMSTATE_FIFO8(tx, T113TwiState),
        VMSTATE_FIFO8(rx, T113TwiState),
        VMSTATE_UINT32(drv_phase, T113TwiState),
        VMSTATE_UINT32(tx_left, T113TwiState),
        VMSTATE_UINT32(rx_left, T113TwiState),
        VMSTATE_BOOL(drv_stalled, T113TwiState),
        VMSTATE_END_OF_LIST()
    },
};

static void t113_twi_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &vmstate_t113_twi;
    device_class_set_legacy_reset(dc, t113_twi_reset);
}

static const TypeInfo t113_twi_types[] = {
    {
        .name = TYPE_T113_TWI,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113TwiState),
        .instance_init = t113_twi_init,
        .instance_finalize = t113_twi_finalize,
        .class_init = t113_twi_class_init,
    },
};
DEFINE_TYPES(t113_twi_types)
