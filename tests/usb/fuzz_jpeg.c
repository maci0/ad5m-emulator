/*
 * libFuzzer target for the picture check of the camera.
 *
 *   clang -g -O1 -fsanitize=fuzzer,address,undefined tests/usb/fuzz_jpeg.c \
 *       -o DIR/fuzz_jpeg && DIR/fuzz_jpeg -max_total_time=20 -max_len=4096
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "../../qemu/overlay/hw/arm/ad5m/usb-camera-jpeg.h"

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size)
{
    /* Half of the inputs get the markers, so that the segments are reached. */
    size_t extra = size && (data[0] & 1) ? 4 : 0;
    size_t len = size + extra;
    uint8_t *p = malloc(len ? len : 1);
    unsigned w = 0x10000, h = 0x10000;

    if (extra) {
        memcpy(p, "\xff\xd8", 2);
        memcpy(p + 2, data, size);
        memcpy(p + 2 + size, "\xff\xd9", 2);
    } else {
        memcpy(p, data, size);
    }
    if (ad5m_jpeg_size(p, len, &w, &h)) {
        /* Both come from two bytes each, inside a file with both markers. */
        if (w > 0xffff || h > 0xffff || p[0] != 0xff || p[1] != 0xd8 ||
            p[len - 2] != 0xff || p[len - 1] != 0xd9) {
            abort();
        }
    }
    free(p);
    return 0;
}
