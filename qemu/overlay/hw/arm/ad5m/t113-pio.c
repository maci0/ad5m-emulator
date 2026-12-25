/*
 * Allwinner T113-S3 pin controller (PIO).
 *
 * Bank n (B = 1 .. G = 6) has CFG (4 bits per pin), DAT, DRV and PULL
 * registers at n * 0x30 and external interrupt registers at 0x200 + n * 0x20.
 * Layout: BSP drivers/pinctrl/sunxi/pinctrl-sunxi.h and
 * pinctrl-sun8iw20.c. The DAT register reads the pin level for every mux.
 *
 * GPIO arrays, indexed by T113_PIN(bank, n):
 *   "pin-out"  the level the SoC drives. While the pin is not an output this
 *              is the pull: 1 for pull-up, else 0.
 *   "pin-in"   the external level; it overrides the pull once it was set
 * sysbus IRQ n: bank B + n.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-properties.h"
#include "migration/vmstate.h"
#include "t113.h"

#define PIO_SIZE        0x800
#define PIO_PINS        (T113_PIO_BANKS * 32)
#define BANK_STRIDE     0x30
#define BANK_DAT        0x10
#define BANK_PULL       0x24
#define EINT_BASE       0x200
#define EINT_STRIDE     0x20
#define EINT_CTRL       0x10
#define EINT_STATUS     0x14

#define MUX_OUTPUT      0x1
#define MUX_EINT        0xe
#define MUX_DISABLED    0xf

enum { TRIG_RISING, TRIG_FALLING, TRIG_HIGH, TRIG_LOW, TRIG_BOTH };

OBJECT_DECLARE_SIMPLE_TYPE(T113PioState, T113_PIO)

struct T113PioState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    qemu_irq irq[T113_PIO_BANKS];
    qemu_irq out[PIO_PINS];

    uint32_t regs[PIO_SIZE / 4];
    uint32_t latch[T113_PIO_BANKS];     /* DAT output latch */
    uint32_t ext[T113_PIO_BANKS];       /* external levels */
    uint32_t ext_valid[T113_PIO_BANKS]; /* pins something drives */
    uint32_t level[T113_PIO_BANKS];     /* resolved pin levels */
    uint32_t driven[T113_PIO_BANKS];    /* last "pin-out" levels */
    uint32_t board_pull_up[T113_PIO_BANKS]; /* static board pull-up resistors */
};

void t113_pio_set_pull_up(DeviceState *pio, int pin)
{
    T113PioState *s = T113_PIO(pio);

    g_assert(pin >= 0 && pin < PIO_PINS);
    s->board_pull_up[pin / 32] |= 1u << (pin % 32);
}

static uint32_t *pio_reg(T113PioState *s, int bank, unsigned offset)
{
    return &s->regs[(bank * BANK_STRIDE + offset) / 4];
}

static uint32_t *pio_eint(T113PioState *s, int bank, unsigned offset)
{
    return &s->regs[(EINT_BASE + bank * EINT_STRIDE + offset) / 4];
}

static void pio_update_bank(T113PioState *s, int bank)
{
    uint32_t level = 0, driven = 0, old = s->level[bank], pending = 0;
    uint32_t change;
    int n;

    for (n = 0; n < 32; n++) {
        unsigned mux = extract32(*pio_reg(s, bank, n / 8 * 4), n % 8 * 4, 4);
        unsigned pull = extract32(*pio_reg(s, bank, BANK_PULL + n / 16 * 4),
                                  n % 16 * 2, 2);
        unsigned trig = extract32(*pio_eint(s, bank, n / 8 * 4),
                                  n % 8 * 4, 4);
        bool was = extract32(old, n, 1);
        bool out, in, hit;

        if (mux == MUX_OUTPUT) {
            out = extract32(s->latch[bank], n, 1);
        } else if (pull == 1) {
            out = true;
        } else if (pull == 2) {
            out = false;
        } else {
            out = extract32(s->board_pull_up[bank], n, 1);
        }
        in = out;
        if (mux != MUX_OUTPUT && extract32(s->ext_valid[bank], n, 1)) {
            in = extract32(s->ext[bank], n, 1);
        }
        driven |= (uint32_t)out << n;
        level |= (uint32_t)in << n;

        if (mux != MUX_EINT) {
            continue;
        }
        switch (trig) {
        case TRIG_RISING:
            hit = in && !was;
            break;
        case TRIG_FALLING:
            hit = !in && was;
            break;
        case TRIG_HIGH:
            hit = in;
            break;
        case TRIG_LOW:
            hit = !in;
            break;
        case TRIG_BOTH:
            hit = in != was;
            break;
        default:
            hit = false;
        }
        pending |= (uint32_t)hit << n;
    }

    s->level[bank] = level;
    *pio_eint(s, bank, EINT_STATUS) |= pending;
    change = driven ^ s->driven[bank];
    s->driven[bank] = driven;
    qemu_set_irq(s->irq[bank], (*pio_eint(s, bank, EINT_STATUS) &
                                *pio_eint(s, bank, EINT_CTRL)) != 0);
    for (n = 0; change; n++, change >>= 1) {
        if (change & 1) {
            qemu_set_irq(s->out[bank * 32 + n], extract32(driven, n, 1));
        }
    }
}

static void pio_set_input(void *opaque, int pin, int level)
{
    T113PioState *s = opaque;
    int bank = pin / 32;

    s->ext[bank] = deposit32(s->ext[bank], pin % 32, 1, !!level);
    s->ext_valid[bank] |= 1u << (pin % 32);
    pio_update_bank(s, bank);
}

/* Bank of a register, or -1; *reg is the offset inside its block. */
static int pio_decode(hwaddr offset, bool *eint, unsigned *reg)
{
    int bank;

    *eint = offset >= EINT_BASE;
    if (*eint) {
        bank = (offset - EINT_BASE) / EINT_STRIDE;
        *reg = (offset - EINT_BASE) % EINT_STRIDE;
    } else {
        bank = offset / BANK_STRIDE;
        *reg = offset % BANK_STRIDE;
    }
    return bank < T113_PIO_BANKS ? bank : -1;
}

static uint64_t pio_read(void *opaque, hwaddr offset, unsigned size)
{
    T113PioState *s = opaque;
    unsigned reg, shift = (offset & 3) * 8;
    bool eint;
    int bank = pio_decode(offset & ~3, &eint, &reg);

    if (bank >= 0 && !eint && reg == BANK_DAT) {
        return extract32(s->level[bank], shift, size * 8);
    }
    return extract32(s->regs[offset / 4], shift, size * 8);
}

static void pio_write(void *opaque, hwaddr offset, uint64_t value,
                      unsigned size)
{
    T113PioState *s = opaque;
    unsigned reg, shift = (offset & 3) * 8;
    bool eint;
    int bank = pio_decode(offset & ~3, &eint, &reg);
    uint32_t *r = &s->regs[offset / 4];

    if (bank >= 0 && eint && reg == EINT_STATUS) {
        *r &= ~((uint32_t)value << shift);
        pio_update_bank(s, bank);
        return;
    }
    if (bank >= 0 && !eint && reg == BANK_DAT) {
        r = &s->latch[bank];
    }
    *r = deposit32(*r, shift, size * 8, value);
    if (bank < 0) {
        /* 0x340, 0x344, 0x350: I/O voltage selection, latched. */
        return;
    }
    pio_update_bank(s, bank);
}

static const MemoryRegionOps pio_ops = {
    .read = pio_read,
    .write = pio_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid = { .min_access_size = 1, .max_access_size = 4 },
};

static void pio_reset_enter(Object *obj, ResetType type)
{
    T113PioState *s = T113_PIO(obj);
    int bank, i;

    /* External levels and board pull-ups belong to the board and survive. */
    memset(s->regs, 0, sizeof(s->regs));
    memset(s->latch, 0, sizeof(s->latch));
    memset(s->level, 0, sizeof(s->level));
    memcpy(s->driven, s->board_pull_up, sizeof(s->driven));
    for (bank = 0; bank < T113_PIO_BANKS; bank++) {
        for (i = 0; i < 4; i++) {
            *pio_reg(s, bank, i * 4) = MUX_DISABLED * 0x11111111u;
        }
    }
}

static void pio_reset_hold(Object *obj, ResetType type)
{
    T113PioState *s = T113_PIO(obj);
    int i;

    for (i = 0; i < PIO_PINS; i++) {
        qemu_set_irq(s->out[i],
                     extract32(s->board_pull_up[i / 32], i % 32, 1));
    }
    for (i = 0; i < T113_PIO_BANKS; i++) {
        pio_update_bank(s, i);
    }
}

static void pio_init(Object *obj)
{
    T113PioState *s = T113_PIO(obj);
    DeviceState *dev = DEVICE(obj);
    int i;

    memory_region_init_io(&s->iomem, obj, &pio_ops, s, TYPE_T113_PIO,
                          PIO_SIZE);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    for (i = 1; i < T113_PIO_BANKS; i++) {
        sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq[i]);
    }
    qdev_init_gpio_out_named(dev, s->out, "pin-out", PIO_PINS);
    qdev_init_gpio_in_named(dev, pio_set_input, "pin-in", PIO_PINS);
}

/*
 * Saves written before board_pull_up existed stored driven=0 for idle inputs;
 * restore the idle pull-up level so a later output-low write still emits a
 * falling edge.
 */
static int pio_post_load(void *opaque, int version_id)
{
    T113PioState *s = opaque;
    int bank, n;

    for (bank = 0; bank < T113_PIO_BANKS; bank++) {
        uint32_t mask = s->board_pull_up[bank];

        for (n = 0; mask; n++, mask >>= 1) {
            unsigned mux, pull;

            if (!(mask & 1)) {
                continue;
            }
            mux = extract32(*pio_reg(s, bank, n / 8 * 4), n % 8 * 4, 4);
            pull = extract32(*pio_reg(s, bank, BANK_PULL + n / 16 * 4),
                             n % 16 * 2, 2);
            if (mux != MUX_OUTPUT && pull == 0) {
                s->driven[bank] |= 1u << n;
                if (!extract32(s->ext_valid[bank], n, 1)) {
                    s->level[bank] |= 1u << n;
                }
            }
        }
    }
    return 0;
}

static const VMStateDescription vmstate_pio = {
    .name = TYPE_T113_PIO,
    .version_id = 1,
    .minimum_version_id = 1,
    .post_load = pio_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, T113PioState, PIO_SIZE / 4),
        VMSTATE_UINT32_ARRAY(latch, T113PioState, T113_PIO_BANKS),
        VMSTATE_UINT32_ARRAY(ext, T113PioState, T113_PIO_BANKS),
        VMSTATE_UINT32_ARRAY(ext_valid, T113PioState, T113_PIO_BANKS),
        VMSTATE_UINT32_ARRAY(level, T113PioState, T113_PIO_BANKS),
        VMSTATE_UINT32_ARRAY(driven, T113PioState, T113_PIO_BANKS),
        VMSTATE_END_OF_LIST()
    }
};

static void pio_class_init(ObjectClass *oc, const void *data)
{
    ResettableClass *rc = RESETTABLE_CLASS(oc);

    DEVICE_CLASS(oc)->vmsd = &vmstate_pio;
    rc->phases.enter = pio_reset_enter;
    rc->phases.hold = pio_reset_hold;
}

static const TypeInfo t113_pio_types[] = {
    {
        .name = TYPE_T113_PIO,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113PioState),
        .instance_init = pio_init,
        .class_init = pio_class_init,
    },
};

DEFINE_TYPES(t113_pio_types)
