/*
 * Allwinner T113-S3 Ethernet controller (EMAC) with a simple 100 Mbit/s PHY.
 *
 * Modelled: descriptor DMA in both directions, transmit checksums, the frame
 * filter, interrupts and MDIO. Not modelled: pause frames, loopback, RGMII
 * status, cut-through thresholds, transfer times, the PHY reset pin (PE13)
 * and the clock gate. Speed and duplex do not change the data path.
 *
 * Sources
 *   Registers, descriptors: BSP drivers/net/ethernet/allwinner/
 *     sunxi-gmac-ops.c and sunxi-gmac.h (dual BSD/GPL), Linux
 *     drivers/net/ethernet/stmicro/stmmac/dwmac-sun8i.c, and
 *     hw/net/allwinner-sun8i-emac.c of QEMU, which models the same block in
 *     the H3. The T113 manual was not at hand.
 *   PHY: IEEE 802.3 clause 22, include/hw/net/mii.h.
 *
 * Descriptors come from the guest. One start of a DMA handles a bounded
 * number of them, buffers are at most 2047 bytes, and only RAM is accessed.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include <zlib.h>
#include "qapi/error.h"
#include "qemu/bitops.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "qemu/units.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/registerfields.h"
#include "hw/net/mii.h"
#include "net/checksum.h"
#include "net/eth.h"
#include "net/net.h"
#include "system/dma.h"
#include "hw/ad5m/twin.h"
#include "t113.h"

#define TYPE_T113_EMAC "t113-emac"
OBJECT_DECLARE_SIMPLE_TYPE(T113EmacState, T113_EMAC)

REG32(BASIC_CTL0, 0x00)
REG32(BASIC_CTL1, 0x04)
    FIELD(BASIC_CTL1, SOFT_RST, 0, 1)
REG32(INT_STA, 0x08)
    FIELD(INT_STA, TX, 0, 1)
    FIELD(INT_STA, TX_STOPPED, 1, 1)
    FIELD(INT_STA, TX_BUF_UA, 2, 1)
    FIELD(INT_STA, RX, 8, 1)
    FIELD(INT_STA, RX_BUF_UA, 9, 1)
    FIELD(INT_STA, RX_STOPPED, 10, 1)
REG32(INT_EN, 0x0c)
REG32(TX_CTL0, 0x10)
    FIELD(TX_CTL0, TX_EN, 31, 1)
REG32(TX_CTL1, 0x14)
    FIELD(TX_CTL1, FLUSH, 0, 1)
    FIELD(TX_CTL1, DMA_EN, 30, 1)
    FIELD(TX_CTL1, DMA_START, 31, 1)
REG32(TX_FLOW_CTL, 0x1c)
REG32(TX_DESC_LIST, 0x20)
REG32(RX_CTL0, 0x24)
    FIELD(RX_CTL0, RX_EN, 31, 1)
REG32(RX_CTL1, 0x28)
    FIELD(RX_CTL1, FLUSH, 0, 1)
    FIELD(RX_CTL1, DMA_EN, 30, 1)
    FIELD(RX_CTL1, DMA_START, 31, 1)
REG32(RX_DESC_LIST, 0x34)
REG32(RX_FRM_FLT, 0x38)
    FIELD(RX_FRM_FLT, RX_ALL, 0, 1)
    FIELD(RX_FRM_FLT, DA_INV, 4, 1)
    FIELD(RX_FRM_FLT, HASH_UNICAST, 8, 1)
    FIELD(RX_FRM_FLT, HASH_MULTICAST, 9, 1)
    FIELD(RX_FRM_FLT, ALL_MULTICAST, 16, 1)
    FIELD(RX_FRM_FLT, NO_BROADCAST, 17, 1)
    FIELD(RX_FRM_FLT, NO_ADDR_FILTER, 31, 1)
REG32(RX_HASH0, 0x40)       /* bits 63 to 32 */
REG32(RX_HASH1, 0x44)       /* bits 31 to 0 */
REG32(MII_CMD, 0x48)
    FIELD(MII_CMD, BUSY, 0, 1)
    FIELD(MII_CMD, WRITE, 1, 1)
    FIELD(MII_CMD, REG, 4, 5)
    FIELD(MII_CMD, PHY, 12, 5)
REG32(MII_DATA, 0x4c)
REG32(ADDR_HIGH0, 0x50)
    FIELD(ADDR_HIGH0, ENABLE, 31, 1)    /* always on for address 0 */
REG32(ADDR_LOW0, 0x54)
REG32(TX_DMA_STA, 0xb0)
REG32(TX_CUR_DESC, 0xb4)
REG32(TX_CUR_BUF, 0xb8)
REG32(RX_DMA_STA, 0xc0)
REG32(RX_CUR_DESC, 0xc4)
REG32(RX_CUR_BUF, 0xc8)
REG32(RGMII_STA, 0xd0)

#define EMAC_NUM_REGS       (0x100 / 4)
#define EMAC_NUM_ADDRS      8
#define INT_MASK            0x3fff

/* Values of TX_DMA_STA and RX_DMA_STA. */
enum {
    DMA_STOPPED = 0,
    RX_DMA_WAIT_FRAME = 3,
    RX_DMA_SUSPENDED = 4,
    TX_DMA_SUSPENDED = 6,
};

/* Descriptor: status, control, buffer address, next descriptor. */
FIELD(DESC0, OWN, 31, 1)
FIELD(TDES0, ERR_SUM, 15, 1)
FIELD(TDES0, LEN_ERR, 14, 1)
FIELD(RDES0, LAST, 8, 1)
FIELD(RDES0, FIRST, 9, 1)
FIELD(RDES0, NO_BUF, 14, 1)     /* the frame did not fit */
FIELD(RDES0, ERR_SUM, 15, 1)
FIELD(RDES0, FRM_LEN, 16, 14)
FIELD(DESC1, SIZE, 0, 11)
FIELD(TDES1, CHECKSUM, 27, 2)
FIELD(TDES1, FIRST, 29, 1)
FIELD(TDES1, LAST, 30, 1)
FIELD(TDES1, INT, 31, 1)
FIELD(RDES1, NO_INT, 31, 1)

/*
 * Descriptors handled per DMA start. The BSP driver has rings of 256. A
 * longer chain goes on at the next start, so a chain without an end, or one
 * in memory that ignores writes, cannot hold the emulator.
 */
#define TX_DESC_LIMIT       1024
#define RX_DESC_LIMIT       64
#define FRAME_MAX           2048
#define FRAME_MIN           60      /* without the check sequence */
#define FCS_LEN             4

/*
 * The PHY on the board is not known. The BSP driver takes the first of the 32
 * addresses that answers, and the stock kernel has no driver for a certain
 * chip, so both values are ours. The identifier belongs to no real part.
 */
#define PHY_ADDR            1
#define PHY_ID1             0x0ad5
#define PHY_ID2             0x0001
#define PHY_BMSR            (MII_BMSR_100TX_FD | MII_BMSR_100TX_HD | \
                             MII_BMSR_10T_FD | MII_BMSR_10T_HD | \
                             MII_BMSR_MFPS | MII_BMSR_AUTONEG | \
                             MII_BMSR_EXTCAP)
#define PHY_ANAR            (MII_ANAR_TXFD | MII_ANAR_TX | MII_ANAR_10FD | \
                             MII_ANAR_10 | MII_ANAR_CSMACD)
#define PHY_BMCR            (MII_BMCR_AUTOEN | MII_BMCR_SPEED100 | \
                             MII_BMCR_FD)

typedef struct EmacDesc {
    uint32_t status;
    uint32_t ctl;
    uint32_t buf;
    uint32_t next;
} EmacDesc;

struct T113EmacState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    MemoryRegion *dma_mr;
    AddressSpace dma_as;
    NICState *nic;              /* NULL without a network */
    NICConf conf;
    qemu_irq irq;

    uint32_t regs[EMAC_NUM_REGS];
    uint32_t tx_len;            /* bytes of the frame collected so far */
    bool tx_bad;                /* that frame is too long or unreadable */
    uint8_t tx_buf[FRAME_MAX];

    uint16_t bmcr;
    uint16_t anar;
    bool link_lost;             /* until BMSR is read */
};

static void emac_update_irq(T113EmacState *s)
{
    qemu_set_irq(s->irq, (s->regs[R_INT_STA] & s->regs[R_INT_EN]) != 0);
}

static void emac_raise(T113EmacState *s, uint32_t mask)
{
    s->regs[R_INT_STA] |= mask;
    emac_update_irq(s);
}

/* Descriptors and buffers. Anything but RAM is refused. */

static const MemTxAttrs emac_dma_attrs = { .memory = true };

static bool emac_read_desc(T113EmacState *s, uint32_t addr, EmacDesc *d)
{
    uint32_t w[4];

    if (dma_memory_read(&s->dma_as, addr & ~3u, w, sizeof(w),
                        emac_dma_attrs) != MEMTX_OK) {
        qemu_log_mask(LOG_GUEST_ERROR, "t113-emac: no descriptor at 0x%x\n",
                      addr);
        return false;
    }
    ad5m_twin_dram_touch(addr & ~3u, sizeof(w));
    d->status = le32_to_cpu(w[0]);
    d->ctl = le32_to_cpu(w[1]);
    d->buf = le32_to_cpu(w[2]);
    d->next = le32_to_cpu(w[3]);
    return true;
}

/* Only the status word goes back, as the guest may own the rest already. */
static void emac_close_desc(T113EmacState *s, uint32_t addr, uint32_t status)
{
    uint32_t w = cpu_to_le32(status & ~R_DESC0_OWN_MASK);

    dma_memory_write(&s->dma_as, addr & ~3u, &w, sizeof(w), emac_dma_attrs);
}

/* Transmit */

static bool emac_tx_enabled(T113EmacState *s)
{
    return FIELD_EX32(s->regs[R_TX_CTL0], TX_CTL0, TX_EN) &&
           FIELD_EX32(s->regs[R_TX_CTL1], TX_CTL1, DMA_EN);
}

static void emac_send(T113EmacState *s, const EmacDesc *last)
{
    /* 1: IP header only. 2 leaves out the pseudo header; no driver uses it. */
    int csum = FIELD_EX32(last->ctl, TDES1, CHECKSUM);

    if (csum && s->tx_len >= sizeof(struct eth_header)) {
        net_checksum_calculate(s->tx_buf, s->tx_len,
                               csum == 1 ? CSUM_IP : CSUM_ALL);
    }
    /* An empty frame would also block the network backend for good. */
    if (s->tx_len < FRAME_MIN) {
        memset(s->tx_buf + s->tx_len, 0, FRAME_MIN - s->tx_len);
        s->tx_len = FRAME_MIN;
    }
    if (s->nic) {
        qemu_send_packet(qemu_get_queue(s->nic), s->tx_buf, s->tx_len);
    }
}

static void emac_transmit(T113EmacState *s)
{
    uint32_t done = 0;
    int i;

    if (!emac_tx_enabled(s)) {
        return;
    }
    for (i = 0; i < TX_DESC_LIMIT; i++) {
        uint32_t addr = s->regs[R_TX_CUR_DESC];
        uint32_t size;
        EmacDesc d;

        if (!emac_read_desc(s, addr, &d) ||
            !FIELD_EX32(d.status, DESC0, OWN)) {
            done |= R_INT_STA_TX_BUF_UA_MASK;
            break;
        }
        s->regs[R_TX_CUR_BUF] = d.buf;
        if (FIELD_EX32(d.ctl, TDES1, FIRST)) {
            s->tx_len = 0;
            s->tx_bad = false;
        }
        size = FIELD_EX32(d.ctl, DESC1, SIZE);
        if (size > sizeof(s->tx_buf) - s->tx_len ||
            dma_memory_read(&s->dma_as, d.buf, s->tx_buf + s->tx_len, size,
                            emac_dma_attrs) != MEMTX_OK) {
            s->tx_bad = true;
        } else {
            ad5m_twin_dram_touch(d.buf, size);
            s->tx_len += size;
        }
        d.status = 0;
        if (FIELD_EX32(d.ctl, TDES1, LAST)) {
            if (s->tx_bad) {
                d.status = R_TDES0_ERR_SUM_MASK | R_TDES0_LEN_ERR_MASK;
            } else {
                emac_send(s, &d);
            }
            s->tx_len = 0;
            s->tx_bad = false;
            if (FIELD_EX32(d.ctl, TDES1, INT)) {
                done |= R_INT_STA_TX_MASK;
            }
        }
        s->regs[R_TX_CUR_DESC] = d.next;
        emac_close_desc(s, addr, d.status);
    }
    emac_raise(s, done);
}

/* Receive */

static bool emac_rx_enabled(T113EmacState *s)
{
    return FIELD_EX32(s->regs[R_RX_CTL0], RX_CTL0, RX_EN) &&
           FIELD_EX32(s->regs[R_RX_CTL1], RX_CTL1, DMA_EN);
}

static bool emac_match_addr(T113EmacState *s, const uint8_t *da)
{
    int i;

    for (i = 0; i < EMAC_NUM_ADDRS; i++) {
        uint32_t high = s->regs[R_ADDR_HIGH0 + 2 * i];

        if ((i == 0 || FIELD_EX32(high, ADDR_HIGH0, ENABLE)) &&
            ldl_le_p(da) == s->regs[R_ADDR_LOW0 + 2 * i] &&
            lduw_le_p(da + 4) == (high & 0xffff)) {
            return true;
        }
    }
    return false;
}

static bool emac_accept(T113EmacState *s, const uint8_t *da)
{
    uint32_t flt = s->regs[R_RX_FRM_FLT];
    bool multicast = is_multicast_ether_addr(da);
    bool hashed, match;

    if (flt & (R_RX_FRM_FLT_RX_ALL_MASK | R_RX_FRM_FLT_NO_ADDR_FILTER_MASK)) {
        return true;
    }
    if (is_broadcast_ether_addr(da)) {
        return !FIELD_EX32(flt, RX_FRM_FLT, NO_BROADCAST);
    }
    if (multicast && FIELD_EX32(flt, RX_FRM_FLT, ALL_MULTICAST)) {
        return true;
    }
    hashed = multicast ? FIELD_EX32(flt, RX_FRM_FLT, HASH_MULTICAST)
                       : FIELD_EX32(flt, RX_FRM_FLT, HASH_UNICAST);
    if (hashed) {
        uint32_t bit = ~net_crc32(da, ETH_ALEN) >> 26;

        match = extract32(s->regs[bit & 32 ? R_RX_HASH0 : R_RX_HASH1],
                          bit & 31, 1);
    } else {
        match = emac_match_addr(s, da);
    }
    return match != FIELD_EX32(flt, RX_FRM_FLT, DA_INV);
}

static bool emac_can_receive(NetClientState *nc)
{
    return emac_rx_enabled(qemu_get_nic_opaque(nc));
}

/* Returning 0 keeps the frame queued until emac_flush_rx(). */
static ssize_t emac_receive(NetClientState *nc, const uint8_t *data,
                            size_t size)
{
    T113EmacState *s = qemu_get_nic_opaque(nc);
    uint8_t frame[FRAME_MAX];
    uint32_t addr = s->regs[R_RX_CUR_DESC];
    uint32_t len = MAX(size, FRAME_MIN), pos = 0, irq = 0;
    EmacDesc d;
    int i;

    if (!emac_rx_enabled(s)) {
        return 0;
    }
    if (size < ETH_ALEN || len > sizeof(frame) - FCS_LEN ||
        !emac_accept(s, data)) {
        return size;
    }
    if (!emac_read_desc(s, addr, &d) || !FIELD_EX32(d.status, DESC0, OWN)) {
        emac_raise(s, R_INT_STA_RX_BUF_UA_MASK);
        return 0;
    }

    memcpy(frame, data, size);
    memset(frame + size, 0, len - size);
    stl_le_p(frame + len, crc32(0, frame, len));
    len += FCS_LEN;

    for (i = 1; ; i++) {
        uint32_t part = MIN(FIELD_EX32(d.ctl, DESC1, SIZE), len - pos);
        uint32_t status = pos ? 0 : R_RDES0_FIRST_MASK;
        uint32_t next = d.next;
        bool int_on = !FIELD_EX32(d.ctl, RDES1, NO_INT);
        bool full = false;

        s->regs[R_RX_CUR_BUF] = d.buf;
        if (dma_memory_write(&s->dma_as, d.buf, frame + pos, part,
                             emac_dma_attrs) != MEMTX_OK) {
            full = true;
        } else {
            ad5m_twin_dram_touch(d.buf, part);
        }
        pos += part;
        if (pos < len && !full) {
            full = i == RX_DESC_LIMIT || !emac_read_desc(s, next, &d) ||
                   !FIELD_EX32(d.status, DESC0, OWN);
        }
        if (pos == len || full) {
            status |= R_RDES0_LAST_MASK;
            status = FIELD_DP32(status, RDES0, FRM_LEN, pos);
            if (full) {
                status |= R_RDES0_NO_BUF_MASK | R_RDES0_ERR_SUM_MASK;
            }
            if (int_on) {
                irq |= R_INT_STA_RX_MASK;
            }
        }
        s->regs[R_RX_CUR_DESC] = next;
        emac_close_desc(s, addr, status);
        if (FIELD_EX32(status, RDES0, LAST)) {
            break;
        }
        addr = next;
    }
    emac_raise(s, irq);
    return size;
}

static void emac_flush_rx(T113EmacState *s)
{
    if (s->nic && emac_rx_enabled(s)) {
        qemu_flush_queued_packets(qemu_get_queue(s->nic));
    }
}

/* PHY. Without a network the port is one without a cable. */

static bool emac_link(T113EmacState *s)
{
    return s->nic && !qemu_get_queue(s->nic)->link_down &&
           !(s->bmcr & MII_BMCR_PDOWN);
}

static void emac_link_changed(NetClientState *nc)
{
    T113EmacState *s = qemu_get_nic_opaque(nc);

    if (!emac_link(s)) {
        s->link_lost = true;
    }
}

static void phy_reset(T113EmacState *s)
{
    s->bmcr = PHY_BMCR;
    s->anar = PHY_ANAR;
}

static uint16_t phy_read(T113EmacState *s, int reg)
{
    bool link = emac_link(s);
    uint16_t val;

    switch (reg) {
    case MII_BMCR:
        return s->bmcr;
    case MII_BMSR:
        /* Negotiation ends at once; a real PHY needs about two seconds. */
        val = PHY_BMSR;
        if (link && !s->link_lost) {
            val |= MII_BMSR_LINK_ST;
        }
        if (link && (s->bmcr & MII_BMCR_AUTOEN)) {
            val |= MII_BMSR_AN_COMP;
        }
        s->link_lost = false;
        return val;
    case MII_PHYID1:
        return PHY_ID1;
    case MII_PHYID2:
        return PHY_ID2;
    case MII_ANAR:
        return s->anar;
    case MII_ANLPAR:
        return link ? PHY_ANAR | MII_ANLPAR_ACK : 0;
    case MII_ANER:
        return link ? MII_ANER_NWAY : 0;
    default:
        return 0;
    }
}

static void phy_write(T113EmacState *s, int reg, uint16_t val)
{
    switch (reg) {
    case MII_BMCR:
        if (val & MII_BMCR_RESET) {
            phy_reset(s);
        } else {
            s->bmcr = val & ~(MII_BMCR_ANRESTART | MII_BMCR_SPEED1000);
        }
        break;
    case MII_ANAR:
        s->anar = val;
        break;
    }
}

static void emac_mdio(T113EmacState *s, uint32_t cmd)
{
    int reg = FIELD_EX32(cmd, MII_CMD, REG);
    bool here = FIELD_EX32(cmd, MII_CMD, PHY) == PHY_ADDR;

    if (!FIELD_EX32(cmd, MII_CMD, BUSY)) {
        return;
    }
    if (!FIELD_EX32(cmd, MII_CMD, WRITE)) {
        /* Nobody drives the line at the other addresses. */
        s->regs[R_MII_DATA] = here ? phy_read(s, reg) : 0xffff;
    } else if (here) {
        phy_write(s, reg, s->regs[R_MII_DATA]);
    }
}

/* Registers */

static void emac_soft_reset(T113EmacState *s)
{
    int i;

    memset(s->regs, 0, sizeof(s->regs));
    s->regs[R_BASIC_CTL1] = 0x08000000;
    for (i = 0; i < EMAC_NUM_ADDRS; i++) {
        s->regs[R_ADDR_HIGH0 + 2 * i] = 0xffff;
        s->regs[R_ADDR_LOW0 + 2 * i] = 0xffffffff;
    }
    s->tx_len = 0;
    s->tx_bad = false;
}

static uint64_t emac_mmio_read(void *opaque, hwaddr offset, unsigned size)
{
    T113EmacState *s = opaque;
    EmacDesc d;

    if (offset / 4 >= EMAC_NUM_REGS) {
        return 0;
    }
    switch (offset / 4) {
    case R_TX_DMA_STA:
        return emac_tx_enabled(s) ? TX_DMA_SUSPENDED : DMA_STOPPED;
    case R_RX_DMA_STA:
        if (!emac_rx_enabled(s)) {
            return DMA_STOPPED;
        }
        return emac_read_desc(s, s->regs[R_RX_CUR_DESC], &d) &&
               FIELD_EX32(d.status, DESC0, OWN) ? RX_DMA_WAIT_FRAME
                                                : RX_DMA_SUSPENDED;
    default:
        return s->regs[offset / 4];
    }
}

static void emac_mmio_write(void *opaque, hwaddr offset, uint64_t value,
                            unsigned size)
{
    T113EmacState *s = opaque;
    uint32_t val = value, old;

    if (offset / 4 >= EMAC_NUM_REGS) {
        return;
    }
    old = s->regs[offset / 4];

    switch (offset / 4) {
    case R_BASIC_CTL1:
        if (FIELD_EX32(val, BASIC_CTL1, SOFT_RST)) {
            emac_soft_reset(s);
            emac_update_irq(s);
        } else {
            s->regs[R_BASIC_CTL1] = val;
        }
        break;
    case R_INT_STA:
        s->regs[R_INT_STA] = old & ~val;
        emac_update_irq(s);
        break;
    case R_INT_EN:
        s->regs[R_INT_EN] = val & INT_MASK;
        emac_update_irq(s);
        /*
         * The driver gives descriptors back without a receive start and then
         * enables the interrupts, so look at the ring again here.
         */
        emac_flush_rx(s);
        break;
    case R_TX_CTL0:
        s->regs[R_TX_CTL0] = val;
        emac_transmit(s);
        break;
    case R_TX_CTL1:
        s->regs[R_TX_CTL1] = val & ~(R_TX_CTL1_FLUSH_MASK |
                                     R_TX_CTL1_DMA_START_MASK);
        if (FIELD_EX32(old & ~val, TX_CTL1, DMA_EN)) {
            emac_raise(s, R_INT_STA_TX_STOPPED_MASK);
        }
        emac_transmit(s);
        break;
    case R_TX_DESC_LIST:
        s->regs[R_TX_DESC_LIST] = val & ~3u;
        s->regs[R_TX_CUR_DESC] = val & ~3u;
        break;
    case R_RX_CTL0:
        s->regs[R_RX_CTL0] = val;
        emac_flush_rx(s);
        break;
    case R_RX_CTL1:
        s->regs[R_RX_CTL1] = val & ~(R_RX_CTL1_FLUSH_MASK |
                                     R_RX_CTL1_DMA_START_MASK);
        if (FIELD_EX32(old & ~val, RX_CTL1, DMA_EN)) {
            emac_raise(s, R_INT_STA_RX_STOPPED_MASK);
        }
        emac_flush_rx(s);
        break;
    case R_RX_DESC_LIST:
        s->regs[R_RX_DESC_LIST] = val & ~3u;
        s->regs[R_RX_CUR_DESC] = val & ~3u;
        break;
    case R_MII_CMD:
        s->regs[R_MII_CMD] = val & ~R_MII_CMD_BUSY_MASK;
        emac_mdio(s, val);
        break;
    case R_MII_DATA:
        s->regs[R_MII_DATA] = val & 0xffff;
        break;
    case R_TX_DMA_STA:
    case R_TX_CUR_DESC:
    case R_TX_CUR_BUF:
    case R_RX_DMA_STA:
    case R_RX_CUR_DESC:
    case R_RX_CUR_BUF:
    case R_RGMII_STA:
        break;
    default:
        s->regs[offset / 4] = val;
        break;
    }
}

static const MemoryRegionOps emac_ops = {
    .read = emac_mmio_read,
    .write = emac_mmio_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
    .valid.min_access_size = 4,
    .valid.max_access_size = 4,
};

/* Device */

static NetClientInfo emac_net_info = {
    .type = NET_CLIENT_DRIVER_NIC,
    .size = sizeof(NICState),
    .can_receive = emac_can_receive,
    .receive = emac_receive,
    .link_status_changed = emac_link_changed,
};

static void emac_reset_hold(Object *obj, ResetType type)
{
    T113EmacState *s = T113_EMAC(obj);

    emac_soft_reset(s);
    phy_reset(s);
    s->link_lost = false;
    emac_update_irq(s);
}

static void emac_realize(DeviceState *dev, Error **errp)
{
    T113EmacState *s = T113_EMAC(dev);

    if (!s->dma_mr) {
        error_setg(errp, "t113-emac: \"dma-memory\" is not set");
        return;
    }
    address_space_init(&s->dma_as, s->dma_mr, "t113-emac-dma");
    if (!s->conf.peers.ncs[0]) {
        return;
    }
    qemu_macaddr_default_if_unset(&s->conf.macaddr);
    s->nic = qemu_new_nic(&emac_net_info, &s->conf, TYPE_T113_EMAC, dev->id,
                          &dev->mem_reentrancy_guard, s);
    qemu_format_nic_info_str(qemu_get_queue(s->nic), s->conf.macaddr.a);
}

static void emac_init(Object *obj)
{
    T113EmacState *s = T113_EMAC(obj);

    memory_region_init_io(&s->iomem, obj, &emac_ops, s, TYPE_T113_EMAC,
                          64 * KiB);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq);
}

static int emac_post_load(void *opaque, int version_id)
{
    T113EmacState *s = opaque;

    return s->tx_len <= sizeof(s->tx_buf) ? 0 : -EINVAL;
}

static const VMStateDescription vmstate_emac = {
    .name = TYPE_T113_EMAC,
    .version_id = 1,
    .minimum_version_id = 1,
    .post_load = emac_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, T113EmacState, EMAC_NUM_REGS),
        VMSTATE_UINT32(tx_len, T113EmacState),
        VMSTATE_BOOL(tx_bad, T113EmacState),
        VMSTATE_UINT8_ARRAY(tx_buf, T113EmacState, FRAME_MAX),
        VMSTATE_UINT16(bmcr, T113EmacState),
        VMSTATE_UINT16(anar, T113EmacState),
        VMSTATE_BOOL(link_lost, T113EmacState),
        VMSTATE_END_OF_LIST()
    }
};

static const Property emac_properties[] = {
    DEFINE_NIC_PROPERTIES(T113EmacState, conf),
    DEFINE_PROP_LINK("dma-memory", T113EmacState, dma_mr,
                     TYPE_MEMORY_REGION, MemoryRegion *),
};

static void emac_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);

    dc->realize = emac_realize;
    dc->vmsd = &vmstate_emac;
    device_class_set_props(dc, emac_properties);
    set_bit(DEVICE_CATEGORY_NETWORK, dc->categories);
    RESETTABLE_CLASS(oc)->phases.hold = emac_reset_hold;
}

static const TypeInfo emac_info = {
    .name = TYPE_T113_EMAC,
    .parent = TYPE_SYS_BUS_DEVICE,
    .instance_size = sizeof(T113EmacState),
    .instance_init = emac_init,
    .class_init = emac_class_init,
};

static void emac_register_types(void)
{
    type_register_static(&emac_info);
}

type_init(emac_register_types)
