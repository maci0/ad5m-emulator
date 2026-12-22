/*
 * N32G455: SysTick and DWT, flash controller, PWR and backup registers,
 * independent watchdog, SPI.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/bitops.h"
#include "qemu/host-utils.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "qemu/units.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-clock.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"
#include "n32g455.h"

static int64_t now_ns(void)
{
    return qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
}

/*
 * ---- SysTick and DWT ----
 *
 * QEMU has no DWT cycle counter. Its SysTick loses a one-shot written as
 * SYST_LOAD = n, SYST_VAL = 0, SYST_LOAD = 0 (SysTick_Handler() and
 * timer_kick() in armcm_timer.c): it reloads one tick after the VAL write,
 * when LOAD is already 0, and does not restart once stopped. The core
 * latches LOAD on the next clock edge, before a following store can land, so
 * this model reloads at the VAL write. The SoC maps it over QEMU's own.
 */
REG32(SYST_CSR, 0x00)
    FIELD(SYST_CSR, ENABLE, 0, 1)
    FIELD(SYST_CSR, TICKINT, 1, 1)
    FIELD(SYST_CSR, CLKSOURCE, 2, 1)
    FIELD(SYST_CSR, COUNTFLAG, 16, 1)
REG32(SYST_RVR, 0x04)
REG32(SYST_CVR, 0x08)
REG32(SYST_CALIB, 0x0c)

REG32(DWT_CTRL, 0x00)
    FIELD(DWT_CTRL, CYCCNTENA, 0, 1)
REG32(DWT_CYCCNT, 0x04)

static uint32_t coretim_cyccnt(N32CoreTimState *s)
{
    if (!FIELD_EX32(s->dwt_ctrl, DWT_CTRL, CYCCNTENA)) {
        return s->cyc_base;
    }
    return s->cyc_base + muldiv64(now_ns() - s->cyc_ns, s->hz,
                                  NANOSECONDS_PER_SECOND);
}

static void coretim_set_cyccnt(N32CoreTimState *s, uint32_t val)
{
    s->cyc_base = val;
    s->cyc_ns = now_ns();
}

static uint32_t coretim_remaining(N32CoreTimState *s)
{
    int64_t left = s->expire_ns - now_ns();

    if (!s->counting) {
        return s->cvr;
    }
    if (left <= 0) {
        return 0;
    }
    return muldiv64(left, s->hz, NANOSECONDS_PER_SECOND) & 0xffffff;
}

/* Reach zero after the given number of clocks from a point in time. */
static void coretim_run(N32CoreTimState *s, int64_t from, uint32_t ticks)
{
    if (!ticks || !s->hz) {
        s->counting = false;
        s->cvr = 0;
        timer_del(s->timer);
        return;
    }
    s->counting = true;
    s->expire_ns = from + muldiv64_round_up(ticks, NANOSECONDS_PER_SECOND,
                                            s->hz);
    timer_mod(s->timer, s->expire_ns);
}

static void coretim_reload(N32CoreTimState *s, int64_t from)
{
    coretim_run(s, from, s->rvr ? s->rvr + 1 : 0);
}

static void coretim_expire(void *opaque)
{
    N32CoreTimState *s = opaque;
    int64_t now = now_ns();
    int64_t period;

    s->csr |= R_SYST_CSR_COUNTFLAG_MASK;
    period = s->hz ? muldiv64(s->rvr + 1, NANOSECONDS_PER_SECOND, s->hz) : 0;
    /* Drop whole periods the host slept through. */
    coretim_reload(s, now - s->expire_ns > period ? now : s->expire_ns);
    if (FIELD_EX32(s->csr, SYST_CSR, TICKINT)) {
        qemu_irq_pulse(s->irq);
    }
}

static uint64_t coretim_systick_read(void *opaque, hwaddr addr, unsigned size)
{
    N32CoreTimState *s = opaque;
    uint32_t val;

    switch (addr) {
    case A_SYST_CSR:
        val = s->csr;
        s->csr &= ~R_SYST_CSR_COUNTFLAG_MASK;
        return val;
    case A_SYST_RVR:
        return s->rvr;
    case A_SYST_CVR:
        return coretim_remaining(s);
    default:
        return 0;
    }
}

static void coretim_systick_write(void *opaque, hwaddr addr, uint64_t val,
                                  unsigned size)
{
    N32CoreTimState *s = opaque;
    uint32_t old = s->csr;

    switch (addr) {
    case A_SYST_CSR:
        /* HCLK/8 is not modelled: both users select the core clock. */
        s->csr = (old & R_SYST_CSR_COUNTFLAG_MASK) | (val & 7);
        if (!((old ^ val) & R_SYST_CSR_ENABLE_MASK)) {
            break;
        }
        if (val & R_SYST_CSR_ENABLE_MASK) {
            if (s->cvr) {
                coretim_run(s, now_ns(), s->cvr);
            } else {
                coretim_reload(s, now_ns());
            }
        } else {
            s->cvr = coretim_remaining(s);
            s->counting = false;
            timer_del(s->timer);
        }
        break;
    case A_SYST_RVR:
        s->rvr = val & 0xffffff;
        break;
    case A_SYST_CVR:
        s->csr &= ~R_SYST_CSR_COUNTFLAG_MASK;
        s->cvr = 0;
        if (FIELD_EX32(s->csr, SYST_CSR, ENABLE)) {
            coretim_reload(s, now_ns());
        }
        break;
    }
}

static const MemoryRegionOps coretim_systick_ops = {
    .read = coretim_systick_read,
    .write = coretim_systick_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid.min_access_size = 4,
    .valid.max_access_size = 4,
};

static uint64_t coretim_dwt_read(void *opaque, hwaddr addr, unsigned size)
{
    N32CoreTimState *s = opaque;

    switch (addr) {
    case A_DWT_CYCCNT:
        return coretim_cyccnt(s);
    case A_DWT_CTRL:
        return s->dwt_ctrl;
    default:
        return 0;
    }
}

static void coretim_dwt_write(void *opaque, hwaddr addr, uint64_t val,
                              unsigned size)
{
    N32CoreTimState *s = opaque;

    switch (addr) {
    case A_DWT_CYCCNT:
        coretim_set_cyccnt(s, val);
        break;
    case A_DWT_CTRL:
        coretim_set_cyccnt(s, coretim_cyccnt(s));
        s->dwt_ctrl = val & R_DWT_CTRL_CYCCNTENA_MASK;
        break;
    }
}

static const MemoryRegionOps coretim_dwt_ops = {
    .read = coretim_dwt_read,
    .write = coretim_dwt_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid.min_access_size = 4,
    .valid.max_access_size = 4,
};

static void coretim_clk_update(void *opaque, ClockEvent event)
{
    N32CoreTimState *s = opaque;
    uint32_t left = coretim_remaining(s);
    bool counting = s->counting;

    coretim_set_cyccnt(s, coretim_cyccnt(s));
    s->hz = clock_get_hz(s->clk);
    if (counting) {
        coretim_run(s, now_ns(), MAX(left, 1));
    }
}

static void coretim_reset(DeviceState *dev)
{
    N32CoreTimState *s = N32_CORETIM(dev);

    timer_del(s->timer);
    s->csr = R_SYST_CSR_CLKSOURCE_MASK;
    s->rvr = 0;
    s->cvr = 0;
    s->counting = false;
    s->expire_ns = 0;
    s->dwt_ctrl = 0;
    s->cyc_base = 0;
    s->cyc_ns = 0;
}

static void coretim_init(Object *obj)
{
    N32CoreTimState *s = N32_CORETIM(obj);
    SysBusDevice *sbd = SYS_BUS_DEVICE(obj);

    memory_region_init_io(&s->systick_mem, obj, &coretim_systick_ops, s,
                          "n32g455-systick", 0x10);
    sysbus_init_mmio(sbd, &s->systick_mem);
    memory_region_init_io(&s->dwt_mem, obj, &coretim_dwt_ops, s,
                          "n32g455-dwt", 0x1000);
    sysbus_init_mmio(sbd, &s->dwt_mem);
    sysbus_init_irq(sbd, &s->irq);
    s->clk = qdev_init_clock_in(DEVICE(obj), "clk", coretim_clk_update, s,
                                ClockUpdate);
    s->timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, coretim_expire, s);
}

static void coretim_finalize(Object *obj)
{
    timer_free(N32_CORETIM(obj)->timer);
}

static const VMStateDescription coretim_vmstate = {
    .name = TYPE_N32_CORETIM,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_CLOCK(clk, N32CoreTimState),
        VMSTATE_TIMER_PTR(timer, N32CoreTimState),
        VMSTATE_UINT32(hz, N32CoreTimState),
        VMSTATE_UINT32(csr, N32CoreTimState),
        VMSTATE_UINT32(rvr, N32CoreTimState),
        VMSTATE_UINT32(cvr, N32CoreTimState),
        VMSTATE_BOOL(counting, N32CoreTimState),
        VMSTATE_INT64(expire_ns, N32CoreTimState),
        VMSTATE_UINT32(dwt_ctrl, N32CoreTimState),
        VMSTATE_UINT32(cyc_base, N32CoreTimState),
        VMSTATE_INT64(cyc_ns, N32CoreTimState),
        VMSTATE_END_OF_LIST()
    }
};

static void coretim_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &coretim_vmstate;
    device_class_set_legacy_reset(dc, coretim_reset);
}

/*
 * ---- Flash controller ----
 *
 * Erase and program finish at once, so BUSY is never seen. The array keeps
 * its contents over every reset. Sequence and bits: FLASH_EraseOnePage() and
 * FLASH_ProgramWord() in n32g45x_flash_pwr.c, eboard_iap.c.
 */
REG32(FLASH_AC, 0x00)
REG32(FLASH_KEY, 0x04)
REG32(FLASH_STS, 0x0c)
    FIELD(FLASH_STS, PGERR, 2, 1)
    FIELD(FLASH_STS, EOP, 5, 1)
REG32(FLASH_CTRL, 0x10)
    FIELD(FLASH_CTRL, PG, 0, 1)
    FIELD(FLASH_CTRL, PER, 1, 1)
    FIELD(FLASH_CTRL, MER, 2, 1)
    FIELD(FLASH_CTRL, START, 6, 1)
    FIELD(FLASH_CTRL, LOCK, 7, 1)
REG32(FLASH_ADD, 0x14)

#define FLASH_PAGE      (2 * KiB)
#define FLASH_STS_W1C   0x7c

static void n32_flash_erase(N32FlashState *s, uint32_t off, uint32_t len)
{
    uint8_t *p = memory_region_get_ram_ptr(&s->array);

    if (off >= N32_FLASH_SIZE) {
        s->sts |= R_FLASH_STS_PGERR_MASK;
        return;
    }
    memset(p + off, 0xff, len);
    s->changed = true;
    memory_region_flush_rom_device(&s->array, off, len);
    s->sts |= R_FLASH_STS_EOP_MASK;
}

static uint64_t n32_flash_array_read(void *opaque, hwaddr addr, unsigned size)
{
    N32FlashState *s = opaque;

    return ldn_le_p((uint8_t *)memory_region_get_ram_ptr(&s->array) + addr,
                    size);
}

static void n32_flash_array_write(void *opaque, hwaddr addr, uint64_t val,
                                  unsigned size)
{
    N32FlashState *s = opaque;
    uint8_t *p = (uint8_t *)memory_region_get_ram_ptr(&s->array) + addr;

    if (!FIELD_EX32(s->ctrl, FLASH_CTRL, PG)) {
        qemu_log_mask(LOG_GUEST_ERROR,
                      "n32-flash: write to 0x%x without PG\n", (int)addr);
        s->sts |= R_FLASH_STS_PGERR_MASK;
        return;
    }
    /* Programming only clears bits. */
    stn_le_p(p, size, ldn_le_p(p, size) & val);
    s->changed = true;
    memory_region_flush_rom_device(&s->array, addr, size);
    s->sts |= R_FLASH_STS_EOP_MASK;
}

static const MemoryRegionOps n32_flash_array_ops = {
    .read = n32_flash_array_read,
    .write = n32_flash_array_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid.min_access_size = 1,
    .valid.max_access_size = 4,
};

static uint64_t n32_flash_read(void *opaque, hwaddr addr, unsigned size)
{
    N32FlashState *s = opaque;

    switch (addr) {
    case A_FLASH_AC:
        return s->ac;
    case A_FLASH_STS:
        return s->sts;
    case A_FLASH_CTRL:
        return s->ctrl;
    case A_FLASH_ADD:
        return s->add;
    default:
        return 0;
    }
}

static void n32_flash_write(void *opaque, hwaddr addr, uint64_t val,
                            unsigned size)
{
    N32FlashState *s = opaque;

    switch (addr) {
    case A_FLASH_AC:
        s->ac = val;
        break;
    case A_FLASH_KEY:
        if (s->key_step == 0 && val == 0x45670123) {
            s->key_step = 1;
        } else {
            if (s->key_step == 1 && val == 0xcdef89ab) {
                s->ctrl &= ~R_FLASH_CTRL_LOCK_MASK;
            }
            s->key_step = 0;
        }
        break;
    case A_FLASH_STS:
        s->sts &= ~(val & FLASH_STS_W1C);
        break;
    case A_FLASH_CTRL:
        if (FIELD_EX32(s->ctrl, FLASH_CTRL, LOCK)) {
            break;
        }
        s->ctrl = val & ~R_FLASH_CTRL_START_MASK;
        if (FIELD_EX32(val, FLASH_CTRL, LOCK) && s->changed) {
            s->changed = false;
            s->relocked(s->relocked_opaque);
        }
        if (!FIELD_EX32(val, FLASH_CTRL, START)) {
            break;
        }
        if (FIELD_EX32(val, FLASH_CTRL, MER)) {
            n32_flash_erase(s, 0, N32_FLASH_SIZE);
        } else if (FIELD_EX32(val, FLASH_CTRL, PER)) {
            n32_flash_erase(s, QEMU_ALIGN_DOWN(s->add - N32_FLASH_BASE,
                                               FLASH_PAGE), FLASH_PAGE);
        }
        break;
    case A_FLASH_ADD:
        s->add = val;
        break;
    }
}

static const MemoryRegionOps n32_flash_ops = {
    .read = n32_flash_read,
    .write = n32_flash_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static void n32_flash_reset(DeviceState *dev)
{
    N32FlashState *s = N32_FLASH(dev);

    s->ac = 0x30;
    s->sts = 0;
    s->ctrl = R_FLASH_CTRL_LOCK_MASK;
    s->add = 0;
    s->key_step = 0;
}

static void n32_flash_realize(DeviceState *dev, Error **errp)
{
    N32FlashState *s = N32_FLASH(dev);
    /* RAM block names must be unique, and a board may hold several SoCs. */
    g_autofree char *path = object_get_canonical_path(OBJECT(dev));
    g_autofree char *name = g_strdup_printf("%s/array", path);

    if (!memory_region_init_rom_device(&s->array, OBJECT(dev),
                                       &n32_flash_array_ops, s,
                                       name, N32_FLASH_SIZE, errp)) {
        return;
    }
    memset(memory_region_get_ram_ptr(&s->array), 0xff, N32_FLASH_SIZE);
    sysbus_init_mmio(SYS_BUS_DEVICE(dev), &s->array);
}

static void n32_flash_init(Object *obj)
{
    N32FlashState *s = N32_FLASH(obj);

    memory_region_init_io(&s->iomem, obj, &n32_flash_ops, s, TYPE_N32_FLASH,
                          0x400);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
}

static const VMStateDescription n32_flash_vmstate = {
    .name = TYPE_N32_FLASH,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32(ac, N32FlashState),
        VMSTATE_UINT32(sts, N32FlashState),
        VMSTATE_UINT32(ctrl, N32FlashState),
        VMSTATE_UINT32(add, N32FlashState),
        VMSTATE_UINT32(key_step, N32FlashState),
        VMSTATE_END_OF_LIST()
    }
};

static void n32_flash_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->realize = n32_flash_realize;
    dc->vmsd = &n32_flash_vmstate;
    device_class_set_legacy_reset(dc, n32_flash_reset);
}

/*
 * ---- PWR and backup registers ----
 *
 * PWR only latches. Backup registers are 16 bits wide, writable while DBKP is
 * set, and survive a reset the chip causes itself. A machine reset counts as
 * power-on and clears them, which sends the eboard back to its bootloader.
 * armcm_reset() leaves 0x1234 in DAT1 (0x40006c04).
 */
#define PWR_CTRL_DBKP   BIT(8)

static uint64_t n32_bkp_read(void *opaque, hwaddr addr, unsigned size)
{
    return N32_BKP(opaque)->bkp[addr / 4];
}

static void n32_bkp_write(void *opaque, hwaddr addr, uint64_t val,
                          unsigned size)
{
    N32BkpState *s = opaque;

    if (!(s->pwr[0] & PWR_CTRL_DBKP)) {
        qemu_log_mask(LOG_GUEST_ERROR, "n32-bkp: write while protected\n");
        return;
    }
    s->bkp[addr / 4] = val & 0xffff;
}

static const MemoryRegionOps n32_bkp_ops = {
    .read = n32_bkp_read,
    .write = n32_bkp_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static uint64_t n32_pwr_read(void *opaque, hwaddr addr, unsigned size)
{
    N32BkpState *s = opaque;

    return addr / 4 < ARRAY_SIZE(s->pwr) ? s->pwr[addr / 4] : 0;
}

static void n32_pwr_write(void *opaque, hwaddr addr, uint64_t val,
                          unsigned size)
{
    N32BkpState *s = opaque;

    if (addr / 4 < ARRAY_SIZE(s->pwr)) {
        s->pwr[addr / 4] = val;
    }
}

static const MemoryRegionOps n32_pwr_ops = {
    .read = n32_pwr_read,
    .write = n32_pwr_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static void n32_bkp_reset(DeviceState *dev)
{
    N32BkpState *s = N32_BKP(dev);

    memset(s->pwr, 0, sizeof(s->pwr));
    if (!s->keep) {
        memset(s->bkp, 0, sizeof(s->bkp));
    }
    s->keep = false;
}

static void n32_bkp_init(Object *obj)
{
    N32BkpState *s = N32_BKP(obj);

    memory_region_init_io(&s->bkp_mem, obj, &n32_bkp_ops, s, TYPE_N32_BKP,
                          0x400);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->bkp_mem);
    memory_region_init_io(&s->pwr_mem, obj, &n32_pwr_ops, s, "n32g455-pwr",
                          0x400);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->pwr_mem);
}

static const VMStateDescription n32_bkp_vmstate = {
    .name = TYPE_N32_BKP,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(bkp, N32BkpState, 256),
        VMSTATE_UINT32_ARRAY(pwr, N32BkpState, 4),
        VMSTATE_END_OF_LIST()
    }
};

static void n32_bkp_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &n32_bkp_vmstate;
    device_class_set_legacy_reset(dc, n32_bkp_reset);
}

/*
 * ---- Independent watchdog ----
 *
 * watchdog_init() and watchdog_reset() in ff_system.c. 40 kHz for the LSI is
 * a guess. The firmware feeds the dog on every scheduler pass, so a feed only
 * moves the deadline; the timer re-arms itself when it fires early.
 */
REG32(IWDG_KEY, 0x00)
REG32(IWDG_PREDIV, 0x04)
REG32(IWDG_RELV, 0x08)
REG32(IWDG_STS, 0x0c)

#define LSI_HZ 40000

static void n32_iwdg_feed(N32IwdgState *s)
{
    uint64_t ticks = (uint64_t)(s->relv + 1) << (2 + MIN(s->prediv, 6));

    s->deadline = now_ns() + muldiv64(ticks, NANOSECONDS_PER_SECOND, LSI_HZ);
    if (s->running && !timer_pending(s->timer)) {
        timer_mod(s->timer, s->deadline);
    }
}

static void n32_iwdg_expire(void *opaque)
{
    N32IwdgState *s = opaque;

    if (s->running && now_ns() < s->deadline) {
        timer_mod(s->timer, s->deadline);
        return;
    }
    qemu_irq_pulse(s->reset_out);
}

static uint64_t n32_iwdg_read(void *opaque, hwaddr addr, unsigned size)
{
    N32IwdgState *s = opaque;

    switch (addr) {
    case A_IWDG_PREDIV:
        return s->prediv;
    case A_IWDG_RELV:
        return s->relv;
    default:
        return 0;
    }
}

static void n32_iwdg_write(void *opaque, hwaddr addr, uint64_t val,
                           unsigned size)
{
    N32IwdgState *s = opaque;

    switch (addr) {
    case A_IWDG_KEY:
        s->unlocked = val == 0x5555;
        if (val == 0xcccc) {
            s->running = true;
            timer_del(s->timer);
        }
        if (val == 0xcccc || val == 0xaaaa) {
            n32_iwdg_feed(s);
        }
        break;
    case A_IWDG_PREDIV:
        if (s->unlocked) {
            s->prediv = val & 7;
        }
        break;
    case A_IWDG_RELV:
        if (s->unlocked) {
            s->relv = val & 0xfff;
        }
        break;
    }
}

static const MemoryRegionOps n32_iwdg_ops = {
    .read = n32_iwdg_read,
    .write = n32_iwdg_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static void n32_iwdg_reset(DeviceState *dev)
{
    N32IwdgState *s = N32_IWDG(dev);

    timer_del(s->timer);
    s->prediv = 0;
    s->relv = 0xfff;
    s->unlocked = false;
    s->running = false;
    s->deadline = 0;
}

static void n32_iwdg_init(Object *obj)
{
    N32IwdgState *s = N32_IWDG(obj);

    memory_region_init_io(&s->iomem, obj, &n32_iwdg_ops, s, TYPE_N32_IWDG,
                          0x400);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->reset_out);
    s->timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, n32_iwdg_expire, s);
}

static void n32_iwdg_finalize(Object *obj)
{
    timer_free(N32_IWDG(obj)->timer);
}

static const VMStateDescription n32_iwdg_vmstate = {
    .name = TYPE_N32_IWDG,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_TIMER_PTR(timer, N32IwdgState),
        VMSTATE_UINT32(prediv, N32IwdgState),
        VMSTATE_UINT32(relv, N32IwdgState),
        VMSTATE_BOOL(unlocked, N32IwdgState),
        VMSTATE_BOOL(running, N32IwdgState),
        VMSTATE_INT64(deadline, N32IwdgState),
        VMSTATE_END_OF_LIST()
    }
};

static void n32_iwdg_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &n32_iwdg_vmstate;
    device_class_set_legacy_reset(dc, n32_iwdg_reset);
}

/*
 * ---- SPI ----
 *
 * Master transfers complete at once on an SSI bus named "spi". Interrupts,
 * DMA, CRC and I2S only latch. spi_transfer() in ff_spi_i2c_pwm.c polls
 * RNE, then TE without BUSY. The stock printer config uses software SPI only.
 */
REG32(SPI_CTRL1, 0x00)
    FIELD(SPI_CTRL1, SPIEN, 6, 1)
    FIELD(SPI_CTRL1, DATFF, 11, 1)
REG32(SPI_STS, 0x08)
    FIELD(SPI_STS, RNE, 0, 1)
    FIELD(SPI_STS, TE, 1, 1)
REG32(SPI_DAT, 0x0c)
REG32(SPI_LAST, 0x20)

static uint64_t n32_spi_read(void *opaque, hwaddr addr, unsigned size)
{
    N32SpiState *s = opaque;

    switch (addr) {
    case A_SPI_STS:
        return R_SPI_STS_TE_MASK | s->rx_full;
    case A_SPI_DAT:
        s->rx_full = false;
        return s->rx;
    default:
        return addr <= A_SPI_LAST ? s->regs[addr / 4] : 0;
    }
}

static void n32_spi_write(void *opaque, hwaddr addr, uint64_t val,
                          unsigned size)
{
    N32SpiState *s = opaque;

    if (addr == A_SPI_DAT) {
        if (!FIELD_EX32(s->regs[R_SPI_CTRL1], SPI_CTRL1, SPIEN)) {
            return;
        }
        if (FIELD_EX32(s->regs[R_SPI_CTRL1], SPI_CTRL1, DATFF)) {
            s->rx = ssi_transfer(s->bus, (val >> 8) & 0xff) << 8;
            s->rx |= ssi_transfer(s->bus, val & 0xff);
        } else {
            s->rx = ssi_transfer(s->bus, val & 0xff);
        }
        s->rx_full = true;
    } else if (addr <= A_SPI_LAST && addr != A_SPI_STS) {
        s->regs[addr / 4] = val & 0xffff;
    }
}

static const MemoryRegionOps n32_spi_ops = {
    .read = n32_spi_read,
    .write = n32_spi_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .impl.min_access_size = 4,
    .impl.max_access_size = 4,
};

static void n32_spi_reset(DeviceState *dev)
{
    N32SpiState *s = N32_SPI(dev);

    memset(s->regs, 0, sizeof(s->regs));
    s->rx = 0;
    s->rx_full = false;
}

static void n32_spi_init(Object *obj)
{
    N32SpiState *s = N32_SPI(obj);

    memory_region_init_io(&s->iomem, obj, &n32_spi_ops, s, TYPE_N32_SPI,
                          0x400);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    s->bus = ssi_create_bus(DEVICE(obj), "spi");
}

static const VMStateDescription n32_spi_vmstate = {
    .name = TYPE_N32_SPI,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, N32SpiState, 9),
        VMSTATE_UINT32(rx, N32SpiState),
        VMSTATE_BOOL(rx_full, N32SpiState),
        VMSTATE_END_OF_LIST()
    }
};

static void n32_spi_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &n32_spi_vmstate;
    device_class_set_legacy_reset(dc, n32_spi_reset);
}

static const TypeInfo n32_misc_types[] = {
    {
        .name = TYPE_N32_CORETIM,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(N32CoreTimState),
        .instance_init = coretim_init,
        .instance_finalize = coretim_finalize,
        .class_init = coretim_class_init,
    }, {
        .name = TYPE_N32_FLASH,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(N32FlashState),
        .instance_init = n32_flash_init,
        .class_init = n32_flash_class_init,
    }, {
        .name = TYPE_N32_BKP,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(N32BkpState),
        .instance_init = n32_bkp_init,
        .class_init = n32_bkp_class_init,
    }, {
        .name = TYPE_N32_IWDG,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(N32IwdgState),
        .instance_init = n32_iwdg_init,
        .instance_finalize = n32_iwdg_finalize,
        .class_init = n32_iwdg_class_init,
    }, {
        .name = TYPE_N32_SPI,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(N32SpiState),
        .instance_init = n32_spi_init,
        .class_init = n32_spi_class_init,
    },
};

DEFINE_TYPES(n32_misc_types)
