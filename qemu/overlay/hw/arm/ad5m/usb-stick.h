/*
 * A USB stick in the front port of the printer.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_ARM_AD5M_USB_STICK_H
#define HW_ARM_AD5M_USB_STICK_H

#include "hw/core/qdev.h"

#define TYPE_AD5M_USB_STICK "ad5m-usb-stick"

/*
 * Create the unplugged stick as "usb-stick" under parent. host is the EHCI
 * of the front port. Needs ad5m_twin_init().
 */
void ad5m_usb_stick_create(Object *parent, DeviceState *host, Error **errp);

#endif
