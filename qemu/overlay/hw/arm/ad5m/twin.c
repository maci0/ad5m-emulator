/*
 * AD5M twin region: allocation and header setup.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "hw/ad5m/twin_state.h"

static uint8_t twin_static[AD5M_TWIN_REGION_SIZE] QEMU_ALIGNED(4096);
static uint8_t *twin_base = twin_static;

void *ad5m_twin_region(void)
{
    return twin_base;
}
