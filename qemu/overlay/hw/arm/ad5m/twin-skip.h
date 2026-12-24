/*
 * MMIO counts of accesses that a model charges without making them.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_ARM_AD5M_TWIN_SKIP_H
#define HW_ARM_AD5M_TWIN_SKIP_H

#include "system/memory.h"

/*
 * Adds the accesses to the row of @mr, if it has one. False, with nothing
 * added, if a trace is on: that has to have each of them with its time.
 */
bool ad5m_twin_skip(MemoryRegion *mr, uint32_t reads, uint32_t writes);

#endif
