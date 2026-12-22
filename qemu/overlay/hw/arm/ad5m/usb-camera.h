/*
 * The chamber camera of the printer. The host supplies its pictures.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_ARM_AD5M_USB_CAMERA_H
#define HW_ARM_AD5M_USB_CAMERA_H

#include "hw/core/qdev.h"

#define TYPE_AD5M_USB_CAMERA "ad5m-usb-camera"

/* Create the camera as "usb-camera" under parent, on the EHCI host. */
void ad5m_usb_camera_create(Object *parent, DeviceState *host, Error **errp);

/*
 * The functions below need the BQL and a machine with the camera.
 *
 * Hand over a picture: a complete 640x480 JPEG file, which is copied. A bad
 * one is refused and changes nothing. A good one replaces one that still
 * waits, and is dropped if the guest is not capturing.
 */
bool ad5m_usb_camera_frame(const void *jpeg, size_t len, Error **errp);

/*
 * The guest is capturing, its next picture is due, and none waits: make one
 * now. Paced by virtual time, so the caller only needs to poll this.
 */
bool ad5m_usb_camera_wanted(void);

#endif
