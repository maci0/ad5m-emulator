/*
 * QEMU-side API of the AD5M twin region. The layout itself, shared with
 * readers outside QEMU, is in twin_state.h.
 *
 * Every function here needs the BQL.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_AD5M_TWIN_H
#define HW_AD5M_TWIN_H

#include "hw/ad5m/twin_state.h"
#include "qapi/error.h"
#include "qemu/notify.h"
#include "system/memory.h"

/*
 * Create the twin device, which owns the timers and the mapping. A NULL path
 * leaves the choice to "-global ad5m-twin.path=FILE" or, without that, to a
 * static buffer. Later calls do nothing.
 *
 * Regions may be registered before or after this call. The mapping moves
 * during the call when a file is used, so do not cache ad5m_twin_region().
 */
void ad5m_twin_init(const char *path, Error **errp);

/*
 * ad5m_twin_state() returns the working copy. Writers change its fields at
 * any time; readers of the region see it at the next publication. Do not
 * touch seq, vtime_ns, insns_total, the ring heads or cmd_*: twin.c owns them.
 */

enum {
    AD5M_CORE_T113 = 0,
    AD5M_CORE_MAIN = 1,
    AD5M_CORE_EBOARD = 2,
};

/* Add a row to the MMIO table. Returns its index, or -1 if it is full. */
int ad5m_twin_add_region(const char *name, uint32_t base, uint32_t size,
                         unsigned core, bool stub);

/* Count one access. addr is absolute. Ignored when region is negative. */
void ad5m_twin_mmio(int region, uint32_t addr, uint32_t value,
                    unsigned size, bool is_write);

/*
 * Add a row and count every access to mr, which may be a plain I/O region, an
 * alias or a container. Works for stock QEMU devices too, because it wraps
 * mr->ops. Call once per region, after the device is realized. RAM is not
 * counted. Returns the row index, or -1.
 */
int ad5m_twin_watch(MemoryRegion *mr, const char *name, uint32_t base,
                    uint32_t size, unsigned core, bool stub);

/*
 * Watch each I/O region directly inside container under its own name, with its
 * offset as base address. For an MCU that has its own address space.
 */
void ad5m_twin_watch_container(MemoryRegion *container, unsigned core);

/*
 * Count one transfer in every DRAM block that [addr, addr + len) overlaps.
 * addr is physical, after any IOMMU; addresses outside DRAM are ignored. Call
 * it once per transfer, not per word. off_dram_heat in twin_state.h tells what
 * is counted.
 */
void ad5m_twin_dram_touch(uint64_t addr, uint32_t len);

/* Sample the DRAM blocks that the A7 cores use, at each publication. */
void ad5m_dram_sample_init(void);

/* Append to the deposition ring. */
void ad5m_twin_deposit(const Ad5mDepRecord *rec);

/* Runs just before each publication. data is the Ad5mTwinState. */
void ad5m_twin_add_refresh_notifier(Notifier *n);

/*
 * Runs for each command except TOUCH and MMIO_TRACE, which twin.c handles.
 * data is a const Ad5mCmdRecord *. farg0/farg1 come from outside QEMU and may
 * be NaN or infinite.
 */
void ad5m_twin_add_command_notifier(Notifier *n);

#endif
