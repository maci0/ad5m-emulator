/*
 * Check of a picture that comes from outside QEMU. Plain C, so that
 * tests/usb/fuzz_jpeg.c can run it on its own.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#ifndef HW_ARM_AD5M_USB_CAMERA_JPEG_H
#define HW_ARM_AD5M_USB_CAMERA_JPEG_H

/*
 * The picture size in the frame header (ITU-T T.81, B.2.2). False unless the
 * data has a start marker, an end marker as its last two bytes and, before
 * the first scan, a frame header. The compressed data is not decoded.
 */
static inline bool ad5m_jpeg_size(const uint8_t *p, size_t len,
                                  unsigned *width, unsigned *height)
{
    size_t pos = 2;

    if (len < 4 || p[0] != 0xff || p[1] != 0xd8 ||
        p[len - 2] != 0xff || p[len - 1] != 0xd9) {
        return false;
    }
    while (pos < len && len - pos >= 9) {
        uint8_t marker = p[pos + 1];
        size_t segment = (size_t)p[pos + 2] << 8 | p[pos + 3];

        if (p[pos] != 0xff) {
            return false;
        }
        if (marker == 0xff) {           /* fill byte */
            pos++;
            continue;
        }
        if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xda) ||
            segment < 2) {
            return false;
        }
        if (marker <= 0xcf && marker != 0xc4 && marker != 0xc8 &&
            marker != 0xcc) {
            *height = (unsigned)p[pos + 5] << 8 | p[pos + 6];
            *width = (unsigned)p[pos + 7] << 8 | p[pos + 8];
            return true;
        }
        pos += 2 + segment;
    }
    return false;
}

#endif
