/*
 * The boot logo, as U-Boot leaves it for the kernel.
 *
 * U-Boot draws bootlogo.bmp from the first eMMC partition into the buffer
 * that the disp node names: boot_fb0 = "448ee000,320,1e0,20,c80,0,0,320,1e0".
 * Fb_copy_boot_fb() (BSP disp2/disp/dev_fb.c) copies it to /dev/fb0, where it
 * stays until userspace draws. A direct kernel boot has no U-Boot, so the
 * pixels are placed in DRAM at each reset.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/bswap.h"
#include "qapi/error.h"
#include "hw/ad5m/t113_display.h"
#include "hw/core/loader.h"

#define LOGO_BASE   0x448ee000
#define LOGO_W      800
#define LOGO_H      480
#define BMP_HEADER  54

/* Uncompressed 24-bit BMP, at most as large as the screen; centred. */
static uint32_t *logo_decode(const uint8_t *bmp, size_t len, Error **errp)
{
    int32_t w, h;
    uint32_t offset, stride;
    uint32_t *out;
    bool top_down;
    int x, y;

    if (len < BMP_HEADER || bmp[0] != 'B' || bmp[1] != 'M' ||
        lduw_le_p(bmp + 28) != 24 || ldl_le_p(bmp + 30) != 0) {
        error_setg(errp, "boot logo: not an uncompressed 24-bit BMP");
        return NULL;
    }
    offset = ldl_le_p(bmp + 10);
    w = ldl_le_p(bmp + 18);
    h = ldl_le_p(bmp + 22);
    top_down = h < 0;
    if (w <= 0 || w > LOGO_W || h == 0 || h > LOGO_H || h < -LOGO_H) {
        error_setg(errp, "boot logo: %dx%d does not fit the screen", w, h);
        return NULL;
    }
    h = abs(h);
    stride = ROUND_UP(w * 3, 4);
    if (offset > len || (uint64_t)stride * h > len - offset) {
        error_setg(errp, "boot logo: file is truncated");
        return NULL;
    }

    out = g_new0(uint32_t, LOGO_W * LOGO_H);
    for (y = 0; y < h; y++) {
        const uint8_t *p = bmp + offset + stride * (top_down ? y : h - 1 - y);
        uint32_t *row = out + ((LOGO_H - h) / 2 + y) * LOGO_W +
                        (LOGO_W - w) / 2;

        for (x = 0; x < w; x++, p += 3) {
            stl_le_p(&row[x], 0xff000000 | p[2] << 16 | p[1] << 8 | p[0]);
        }
    }
    return out;
}

void ad5m_boot_logo_load(const char *path, Error **errp)
{
    g_autofree uint32_t *pixels = NULL;
    g_autofree char *bmp = NULL;
    g_autoptr(GError) err = NULL;
    gsize len;

    if (!g_file_get_contents(path, &bmp, &len, &err)) {
        error_setg(errp, "boot logo: %s", err->message);
        return;
    }
    pixels = logo_decode((const uint8_t *)bmp, len, errp);
    if (pixels) {
        rom_add_blob_fixed("ad5m.boot-logo", pixels, LOGO_W * LOGO_H * 4,
                           LOGO_BASE);
    }
}
