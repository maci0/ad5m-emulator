/*
 * T113-S3 display, touch and PWM models: type names and the calls between
 * them. The wiring is described in hw/arm/ad5m/t113-soc.c.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_AD5M_T113_DISPLAY_H
#define HW_AD5M_T113_DISPLAY_H

#include "hw/core/sysbus.h"
#include "hw/ad5m/twin_state.h"
#include "qom/object.h"

#define TYPE_T113_IOMMU "t113-iommu"
#define TYPE_T113_TCON "t113-tcon"
#define TYPE_T113_TWI "t113-twi"
#define TYPE_T113_PWM "t113-pwm"
#define TYPE_T113_TPADC "t113-tpadc"
#define TYPE_GT911 "gt911"

#define TYPE_T113_DE "t113-de"
OBJECT_DECLARE_SIMPLE_TYPE(T113DeState, T113_DE)

/* TCON to DE: time to fetch the next frame, and loss of video. */
void t113_de_frame_start(T113DeState *s);
void t113_de_blank(T113DeState *s);

/* Report the KERNEL and USERSPACE stages; see boot-stage.c. */
void ad5m_boot_stage_init(void);

/*
 * Place a BMP where the stock U-Boot leaves the boot logo. The machine must
 * reserve the buffer in the device tree. Call before machine init is done.
 */
void ad5m_boot_logo_load(const char *path, Error **errp);

#endif
