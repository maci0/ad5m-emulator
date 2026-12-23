/*
 * Allwinner T113-S3 (sun8iw20) video engine: the JPEG encoder.
 *
 * Models what one JPEG of the vendor's encoder library needs: software puts
 * the file header into the output through the put-bits port, the engine
 * appends the entropy-coded scan (baseline, 4:2:0, the Huffman tables of
 * ITU-T T.81 Annex K), software appends the end marker. The picture is packed
 * RGB, which the engine converts, or NV12. Other formats, the decoder, H.264,
 * scaling, rotation and overlays are not modelled: such a start is refused.
 *
 * Sources:
 * - interrupt, module select: BSP driver, drivers/media/cedar-ve/cedar_ve.c;
 * - register names: public CedarX and linux-sunxi headers;
 * - register use and values: accesses of the vendor library, observed on a
 *   stub of this block;
 * - the encoder is written from ITU-T T.81.
 *
 * Assumptions, not checked on hardware:
 * - the time from start to interrupt, VE_ENCODE_NS;
 * - the rounding of the transform and of the quantiser, so the bits may
 *   differ from those of the chip although the picture is the same;
 * - the colour conversion: full-range BT.601, as JFIF decoders expect, and
 *   chroma as the mean of four pixels;
 * - which status bit a refused start or a bus error sets;
 * - the size limit, VE_MAX_MBS.
 *
 * The picture is encoded within the register write that starts it, with
 * integers only, so that a replayed run gives the same bytes. Status and
 * interrupt follow in virtual time.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/bswap.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "qemu/units.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/registerfields.h"
#include "system/address-spaces.h"
#include "system/dma.h"
#include "t113.h"

#define VE_SIZE         0x2000
#define VE_ENCODE_NS    (2 * SCALE_MS)
#define VE_MAX_MBS      256     /* per direction: 4096 pixels */
#define VE_QUANT_WORDS  128     /* luma, then chroma, in raster order */
#define VE_OUT_BYTES    4096
/* Six blocks of the shortest DC and end-of-block codes: 4 * 6 + 2 * 4. */
#define VE_MIN_MB_BITS  32

REG32(MODE, 0x000)
    FIELD(MODE, ENC_ENABLE, 7, 1)
REG32(STATUS, 0x004)
    FIELD(STATUS, IDLE, 9, 3)   /* the library polls one of the three */
/*
 * The library takes the path for this chip if 0x0f0 holds this value, and
 * then reads the chip's id from the other two. The id was read on a printer
 * through the library: 0x0001301000010210.
 */
REG32(IC_ID_HI, 0x0e0)
REG32(IC_ID_LO, 0x0e4)
REG32(VERSION, 0x0f0)

REG32(ISP_SIZE, 0xa00)          /* input, in macroblocks */
    FIELD(ISP_SIZE, HEIGHT, 0, 11)
    FIELD(ISP_SIZE, WIDTH, 16, 11)
REG32(ISP_STRIDE, 0xa04)
    FIELD(ISP_STRIDE, LUMA, 16, 10)     /* macroblocks; RGB too */
REG32(ISP_CTRL, 0xa08)
    FIELD(ISP_CTRL, FORMAT, 27, 5)      /* the other bits are options */
#define FORMAT_NV12     0
#define FORMAT_XRGB     16              /* bytes B, G, R, unused */
REG32(ISP_STRIDE_C, 0xa14)
    FIELD(ISP_STRIDE_C, CHROMA, 0, 12)  /* macroblocks */
REG32(ISP_SCALED, 0xa2c)        /* output of the scaler, in macroblocks */
    FIELD(ISP_SCALED, WIDTH, 0, 11)
    FIELD(ISP_SCALED, HEIGHT, 16, 11)
REG32(ISP_LUMA, 0xa78)
REG32(ISP_CHROMA, 0xa7c)

REG32(ENC_PARA, 0xb04)
    FIELD(ENC_PARA, DC_LUMA, 0, 11)     /* DC value before the first block */
    FIELD(ENC_PARA, DC_CHROMA, 16, 11)
    FIELD(ENC_PARA, STUFF_ZERO, 30, 1)  /* a 0 after every 0xff */
REG32(ENC_INT_EN, 0xb14)
REG32(ENC_START, 0xb18)
    FIELD(ENC_START, TYPE, 0, 4)
    FIELD(ENC_START, BITS, 8, 6)
    FIELD(ENC_START, CODEC, 16, 4)
#define START_PUT_BITS  1
#define START_ENCODE    8
#define CODEC_JPEG      1
REG32(ENC_STATUS, 0xb1c)
    FIELD(ENC_STATUS, DONE, 0, 1)
    FIELD(ENC_STATUS, FULL, 1, 1)
    FIELD(ENC_STATUS, MB_OVERTIME, 2, 1)
    FIELD(ENC_STATUS, OVERTIME, 3, 1)
    FIELD(ENC_STATUS, PUT_READY, 9, 1)
#define ENC_STATUS_EVENTS   0xf
#define ENC_INT_MASK        0x7     /* the bits the driver clears */
REG32(ENC_PUT_DATA, 0xb20)
REG32(ENC_OUT_START, 0xb80)
REG32(ENC_OUT_END, 0xb84)       /* last byte */
REG32(ENC_OUT_OFFSET, 0xb88)    /* bits */
REG32(ENC_OUT_MAX, 0xb8c)       /* bits */
REG32(ENC_OUT_POS, 0xb90)       /* bits from the start address */
REG32(ENC_RAM_ADDR, 0xbe0)
REG32(ENC_RAM_DATA, 0xbe4)

OBJECT_DECLARE_SIMPLE_TYPE(T113VeState, T113_VE)

struct T113VeState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    MemoryRegion *dma_mr;
    AddressSpace dma_as;
    qemu_irq irq;
    QEMUTimer *timer;

    uint32_t regs[VE_SIZE / 4];
    uint32_t quant[VE_QUANT_WORDS];
    uint32_t outcome;       /* status bits the timer sets */
    /* Put-bits port: bits not yet written, less than a byte. */
    uint32_t put_acc;
    uint32_t put_bits;
};

/* Bus errors and device registers behind an address count as faults. */
static const MemTxAttrs ve_attrs = { .memory = 1 };

/* Output of one start. */
typedef struct VeWriter {
    T113VeState *s;
    uint64_t pos;           /* bytes from the start address, buf included */
    uint64_t limit;         /* bytes from the start address */
    uint64_t acc;
    unsigned bits;          /* valid low bits of acc */
    unsigned fill;
    bool stuff;
    bool full;              /* no room, or the write failed */
    uint8_t buf[VE_OUT_BYTES];
} VeWriter;

typedef struct VeHuffman {
    uint16_t code[256];
    uint8_t len[256];
} VeHuffman;

static VeHuffman ve_dc[2], ve_ac[2];    /* luma, chroma; fixed after init */

/* ITU-T T.81, tables K.3 to K.6: codes of each length, then the symbols. */
static const uint8_t ve_dc_lengths[2][16] = {
    { 0, 1, 5, 1, 1, 1, 1, 1, 1 },
    { 0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1 },
};
static const uint8_t ve_ac_lengths[2][16] = {
    { 0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d },
    { 0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77 },
};
static const uint8_t ve_dc_symbols[] = {
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
};
static const uint8_t ve_ac_symbols[2][162] = {
    {
        0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41,
        0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91,
        0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24,
        0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a,
        0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38,
        0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53,
        0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66,
        0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
        0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93,
        0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
        0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7,
        0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9,
        0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1,
        0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2,
        0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
    }, {
        0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12,
        0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14,
        0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15,
        0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17,
        0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37,
        0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a,
        0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65,
        0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
        0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a,
        0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3,
        0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5,
        0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7,
        0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9,
        0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2,
        0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
    },
};

/* T.81, figure A.6: raster position of each coefficient in scan order. */
static const uint8_t ve_zigzag[64] = {
     0,  1,  8, 16,  9,  2,  3, 10, 17, 24, 32, 25, 18, 11,  4,  5,
    12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13,  6,  7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
};

/* T.81, annex C. */
static void ve_huffman_init(VeHuffman *h, const uint8_t *lengths,
                            const uint8_t *symbols)
{
    unsigned len, i, code = 0;

    for (len = 1; len <= 16; len++) {
        for (i = 0; i < lengths[len - 1]; i++) {
            h->code[*symbols] = code++;
            h->len[*symbols++] = len;
        }
        code <<= 1;
    }
}

/* Writes the buffer out. After a failure the rest is only counted. */
static void ve_flush(VeWriter *w)
{
    uint64_t at = w->pos - w->fill;

    if (w->fill && !w->full &&
        (w->pos > w->limit ||
         address_space_write(&w->s->dma_as,
                             w->s->regs[R_ENC_OUT_START] + at, ve_attrs,
                             w->buf, w->fill) != MEMTX_OK)) {
        w->full = true;
    }
    w->fill = 0;
}

static void ve_put_byte(VeWriter *w, uint8_t byte)
{
    w->buf[w->fill++] = byte;
    w->pos++;
    if (w->fill == sizeof(w->buf)) {
        ve_flush(w);
    }
}

static void ve_put(VeWriter *w, uint32_t value, unsigned bits)
{
    w->acc = w->acc << bits | value;
    w->bits += bits;
    while (w->bits >= 8) {
        uint8_t byte = w->acc >> (w->bits -= 8);

        ve_put_byte(w, byte);
        if (byte == 0xff && w->stuff) {
            ve_put_byte(w, 0);
        }
    }
}

/* Starts at the current position. False when the registers leave no room. */
static bool ve_writer_init(VeWriter *w, T113VeState *s)
{
    uint64_t start = s->regs[R_ENC_OUT_START];
    uint64_t end = (uint64_t)s->regs[R_ENC_OUT_END] + 1;
    uint64_t max = ((uint64_t)s->regs[R_ENC_OUT_OFFSET] +
                    s->regs[R_ENC_OUT_MAX]) / 8;

    w->s = s;
    w->pos = s->regs[R_ENC_OUT_POS] / 8;
    w->limit = end > start ? MIN(end - start, max) : 0;
    w->acc = s->put_acc;
    w->bits = s->put_bits;
    w->fill = 0;
    w->stuff = FIELD_EX32(s->regs[R_ENC_PARA], ENC_PARA, STUFF_ZERO);
    w->full = false;
    return w->pos < w->limit;
}

static void ve_writer_done(VeWriter *w)
{
    T113VeState *s = w->s;

    ve_flush(w);
    s->put_acc = w->acc & ((1u << w->bits) - 1);
    s->put_bits = w->bits;
    s->regs[R_ENC_OUT_POS] = w->pos * 8 + w->bits;
}

/*
 * Eight-point DCT-II over every stride-th value, cos(k * pi / 16) / 2 with
 * 13 fraction bits. The result is shifted right by "shift" and rounded.
 */
static void ve_dct8(int32_t *v, unsigned stride, unsigned shift)
{
    enum { C1 = 4017, C2 = 3784, C3 = 3406, C4 = 2896,
           C5 = 2276, C6 = 1567, C7 = 799 };
    int32_t x0 = v[0], x1 = v[stride], x2 = v[2 * stride];
    int32_t x3 = v[3 * stride], x4 = v[4 * stride], x5 = v[5 * stride];
    int32_t x6 = v[6 * stride], x7 = v[7 * stride];
    int32_t s0 = x0 + x7, s1 = x1 + x6, s2 = x2 + x5, s3 = x3 + x4;
    int32_t d0 = x0 - x7, d1 = x1 - x6, d2 = x2 - x5, d3 = x3 - x4;
    int32_t e0 = s0 + s3, e1 = s1 + s2, e2 = s1 - s2, e3 = s0 - s3;
    int32_t half = 1 << (shift - 1);

    v[0] = (C4 * (e0 + e1) + half) >> shift;
    v[4 * stride] = (C4 * (e0 - e1) + half) >> shift;
    v[2 * stride] = (C2 * e3 + C6 * e2 + half) >> shift;
    v[6 * stride] = (C6 * e3 - C2 * e2 + half) >> shift;
    v[stride] = (C1 * d0 + C3 * d1 + C5 * d2 + C7 * d3 + half) >> shift;
    v[3 * stride] = (C3 * d0 - C7 * d1 - C1 * d2 - C5 * d3 + half) >> shift;
    v[5 * stride] = (C5 * d0 - C1 * d1 + C7 * d2 + C3 * d3 + half) >> shift;
    v[7 * stride] = (C7 * d0 - C5 * d1 + C3 * d2 - C1 * d3 + half) >> shift;
}

/*
 * Quantiser word: rounding offset << 16 | reciprocal. The library writes
 * q / 2 and MIN(65536 / q + 1, 65535); 65535 stands for q = 1.
 */
static int32_t ve_quantise(int32_t c, uint32_t word, int32_t max)
{
    uint32_t recip = word & 0xffff;
    uint64_t level = (uint64_t)(ABS(c) + (word >> 16)) *
                     (recip == 0xffff ? 0x10000 : recip) >> 16;

    level = MIN(level, max);
    return c < 0 ? -(int32_t)level : level;
}

/* T.81, F.1.2: category symbol, then the value's low bits. */
static void ve_put_value(VeWriter *w, const VeHuffman *h, unsigned run,
                         int32_t value)
{
    unsigned size = value ? 32 - clz32(ABS(value)) : 0;
    unsigned symbol = run << 4 | size;

    ve_put(w, h->code[symbol], h->len[symbol]);
    if (size) {
        ve_put(w, (value < 0 ? value - 1 : value) & ((1u << size) - 1),
               size);
    }
}

/*
 * One block of "step"-spaced samples. The samples are not level-shifted;
 * the DC value that software sets for the first block makes up for it.
 */
static void ve_block(VeWriter *w, const uint8_t *src, unsigned stride,
                     unsigned step, unsigned chroma, int32_t *dc)
{
    const uint32_t *quant = &w->s->quant[chroma * 64];
    const VeHuffman *ac = &ve_ac[chroma];
    int32_t v[64], level;
    unsigned x, y, i, run = 0;

    for (y = 0; y < 8; y++) {
        for (x = 0; x < 8; x++) {
            v[y * 8 + x] = src[y * stride + x * step];
        }
        ve_dct8(&v[y * 8], 1, 10);
    }
    for (x = 0; x < 8; x++) {
        ve_dct8(&v[x], 8, 16);
    }

    level = ve_quantise(v[0], quant[0], 2047);
    ve_put_value(w, &ve_dc[chroma], 0, level - *dc);
    *dc = level;

    for (i = 1; i < 64; i++) {
        unsigned at = ve_zigzag[i];

        level = ve_quantise(v[at], quant[at], 1023);
        if (!level) {
            run++;
            continue;
        }
        for (; run > 15; run -= 16) {
            ve_put(w, ac->code[0xf0], ac->len[0xf0]);
        }
        ve_put_value(w, ac, run, level);
        run = 0;
    }
    if (run) {
        ve_put(w, ac->code[0], ac->len[0]);
    }
}

/* Reads and converts 16 rows. "sum" has room for one row of chroma. */
static bool ve_read_rgb(T113VeState *s, uint8_t *luma, uint8_t *chroma,
                        uint8_t *line, int32_t *sum, uint64_t addr,
                        unsigned stride, unsigned width)
{
    unsigned x, y;

    for (y = 0; y < 16; y++, addr += stride, luma += width) {
        if (address_space_read(&s->dma_as, addr, ve_attrs, line,
                               width * 4) != MEMTX_OK) {
            return false;
        }
        if (!(y & 1)) {
            memset(sum, 0, width * sizeof(*sum));
        }
        /* JFIF 1.02, with 16 fraction bits. */
        for (x = 0; x < width; x++) {
            int32_t b = line[x * 4], g = line[x * 4 + 1];
            int32_t r = line[x * 4 + 2];

            luma[x] = (19595 * r + 38470 * g + 7471 * b + 0x8000) >> 16;
            sum[x & ~1u] += -11059 * r - 21709 * g + 32768 * b;
            sum[x | 1] += 32768 * r - 27439 * g - 5329 * b;
        }
        if (y & 1) {
            for (x = 0; x < width; x++) {
                chroma[x] = MIN(128 + ((sum[x] + 0x20000) >> 18), 255);
            }
            chroma += width;
        }
    }
    return true;
}

static bool ve_read_rows(T113VeState *s, uint8_t *buf, uint64_t addr,
                         unsigned stride, unsigned bytes, unsigned rows)
{
    for (; rows; rows--, addr += stride, buf += bytes) {
        if (address_space_read(&s->dma_as, addr, ve_attrs, buf, bytes) !=
            MEMTX_OK) {
            return false;
        }
    }
    return true;
}

/* Returns the status bits the encode ends with. */
static uint32_t ve_encode(T113VeState *s)
{
    uint32_t size = s->regs[R_ISP_SIZE], scaled = s->regs[R_ISP_SCALED];
    uint64_t width = FIELD_EX32(size, ISP_SIZE, WIDTH);
    uint64_t height = FIELD_EX32(size, ISP_SIZE, HEIGHT);
    uint64_t stride_y = FIELD_EX32(s->regs[R_ISP_STRIDE], ISP_STRIDE, LUMA);
    uint64_t stride_c = FIELD_EX32(s->regs[R_ISP_STRIDE_C], ISP_STRIDE_C,
                                   CHROMA);
    uint64_t luma = s->regs[R_ISP_LUMA], chroma = s->regs[R_ISP_CHROMA];
    bool rgb = s->regs[R_ISP_CTRL] == FORMAT_XRGB << R_ISP_CTRL_FORMAT_SHIFT;
    unsigned pixel = rgb ? 4 : 1;
    int32_t dc[3];
    unsigned bytes = width * 16;
    g_autofree uint8_t *rows = NULL;
    g_autofree VeWriter *w = NULL;
    g_autofree uint8_t *line = NULL;
    g_autofree int32_t *sum = NULL;
    uint8_t *rows_c;
    unsigned mx, my;

    if ((!rgb && s->regs[R_ISP_CTRL] != FORMAT_NV12) ||
        FIELD_EX32(scaled, ISP_SCALED, WIDTH) != width ||
        FIELD_EX32(scaled, ISP_SCALED, HEIGHT) != height) {
        qemu_log_mask(LOG_UNIMP, "t113-ve: input format 0x%08x, size 0x%08x "
                      "scaled to 0x%08x\n", s->regs[R_ISP_CTRL], size,
                      scaled);
        return R_ENC_STATUS_OVERTIME_MASK;
    }
    if (!width || !height || width > VE_MAX_MBS || height > VE_MAX_MBS ||
        stride_y < width ||
        luma + stride_y * 16 * pixel * height * 16 > 4 * GiB ||
        (!rgb && (stride_c < width ||
                  chroma + stride_c * 16 * height * 8 > 4 * GiB))) {
        qemu_log_mask(LOG_GUEST_ERROR, "t113-ve: %" PRIu64 "x%" PRIu64
                      " macroblocks, strides %" PRIu64 " and %" PRIu64 "\n",
                      width, height, stride_y, stride_c);
        return R_ENC_STATUS_OVERTIME_MASK;
    }
    w = g_new(VeWriter, 1);
    if (!ve_writer_init(w, s) ||
        width * height * VE_MIN_MB_BITS / 8 > w->limit - w->pos) {
        return R_ENC_STATUS_FULL_MASK;
    }

    dc[0] = FIELD_EX32(s->regs[R_ENC_PARA], ENC_PARA, DC_LUMA);
    dc[1] = dc[2] = FIELD_EX32(s->regs[R_ENC_PARA], ENC_PARA, DC_CHROMA);
    rows = g_malloc(bytes * 24);
    rows_c = rows + bytes * 16;
    if (rgb) {
        line = g_malloc(bytes * 4);
        sum = g_new(int32_t, bytes);
    }
    for (my = 0; my < height && !w->full; my++) {
        uint64_t from = luma + my * stride_y * 256 * pixel;

        if (rgb ? !ve_read_rgb(s, rows, rows_c, line, sum, from,
                               stride_y * 64, bytes)
                : !ve_read_rows(s, rows, from, stride_y * 16, bytes, 16) ||
                  !ve_read_rows(s, rows_c, chroma + my * stride_c * 128,
                                stride_c * 16, bytes, 8)) {
            ve_writer_done(w);
            return R_ENC_STATUS_MB_OVERTIME_MASK;
        }
        for (mx = 0; mx < width; mx++) {
            const uint8_t *y = rows + mx * 16, *c = rows_c + mx * 16;

            ve_block(w, y, bytes, 1, 0, &dc[0]);
            ve_block(w, y + 8, bytes, 1, 0, &dc[0]);
            ve_block(w, y + 8 * bytes, bytes, 1, 0, &dc[0]);
            ve_block(w, y + 8 * bytes + 8, bytes, 1, 0, &dc[0]);
            ve_block(w, c, bytes, 2, 1, &dc[1]);
            ve_block(w, c + 1, bytes, 2, 1, &dc[2]);
        }
    }
    if (w->bits) {
        /* T.81, F.1.2.3: the last byte is filled with ones. */
        ve_put(w, 0xff >> w->bits, 8 - w->bits);
    }
    ve_writer_done(w);
    return w->full ? R_ENC_STATUS_FULL_MASK : R_ENC_STATUS_DONE_MASK;
}

static void ve_update_irq(T113VeState *s)
{
    /*
     * The driver acknowledges by clearing three enable bits; the library
     * leaves the fourth set. What an enabled fourth bit does is not known.
     */
    qemu_set_irq(s->irq, (s->regs[R_ENC_STATUS] & ENC_STATUS_EVENTS) &&
                         (s->regs[R_ENC_INT_EN] & ENC_INT_MASK));
}

static void ve_timer(void *opaque)
{
    T113VeState *s = opaque;

    s->regs[R_ENC_STATUS] |= s->outcome;
    s->outcome = 0;
    ve_update_irq(s);
}

static void ve_put_bits(T113VeState *s)
{
    unsigned bits = FIELD_EX32(s->regs[R_ENC_START], ENC_START, BITS);
    VeWriter w;

    if (!bits || bits > 32) {
        return;
    }
    if (ve_writer_init(&w, s)) {
        ve_put(&w, extract32(s->regs[R_ENC_PUT_DATA], 0, bits), bits);
        ve_writer_done(&w);
    } else {
        w.full = true;
    }
    if (w.full) {
        s->regs[R_ENC_STATUS] |= R_ENC_STATUS_FULL_MASK;
        ve_update_irq(s);
    }
}

static void ve_start(T113VeState *s)
{
    uint32_t start = s->regs[R_ENC_START];
    unsigned type = FIELD_EX32(start, ENC_START, TYPE);

    if (type != START_PUT_BITS && type != START_ENCODE) {
        return;
    }
    if (!FIELD_EX32(s->regs[R_MODE], MODE, ENC_ENABLE) ||
        timer_pending(s->timer)) {
        qemu_log_mask(LOG_GUEST_ERROR, "t113-ve: start 0x%08x while %s\n",
                      start, timer_pending(s->timer) ? "busy" : "off");
        return;
    }
    if (FIELD_EX32(start, ENC_START, CODEC) != CODEC_JPEG) {
        qemu_log_mask(LOG_UNIMP, "t113-ve: start 0x%08x\n", start);
        return;
    }
    if (type == START_PUT_BITS) {
        ve_put_bits(s);
        return;
    }
    s->outcome = ve_encode(s);
    timer_mod(s->timer,
              qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) + VE_ENCODE_NS);
}

static uint64_t t113_ve_read(void *opaque, hwaddr offset, unsigned size)
{
    T113VeState *s = opaque;

    switch (offset) {
    case A_STATUS:
        return FIELD_DP32(s->regs[R_STATUS], STATUS, IDLE,
                          timer_pending(s->timer) ? 0 : 7);
    case A_ENC_STATUS:
        /* A put is over when the register write returns. */
        return s->regs[R_ENC_STATUS] | R_ENC_STATUS_PUT_READY_MASK;
    default:
        return s->regs[offset / 4];
    }
}

static void t113_ve_write(void *opaque, hwaddr offset, uint64_t value,
                          unsigned size)
{
    T113VeState *s = opaque;
    uint32_t index;

    switch (offset) {
    case A_VERSION:
    case A_IC_ID_HI:
    case A_IC_ID_LO:
    case A_ENC_OUT_POS:
        return;
    case A_ENC_STATUS:
        s->regs[R_ENC_STATUS] &= ~(value & ENC_STATUS_EVENTS);
        ve_update_irq(s);
        return;
    case A_ENC_RAM_DATA:
        /* The library sets the address to 0 and writes both tables. */
        index = s->regs[R_ENC_RAM_ADDR] / 4;
        if (index < VE_QUANT_WORDS) {
            s->quant[index] = value;
            s->regs[R_ENC_RAM_ADDR] += 4;
        }
        return;
    }
    s->regs[offset / 4] = value;
    switch (offset) {
    case A_ENC_INT_EN:
        ve_update_irq(s);
        break;
    case A_ENC_OUT_OFFSET:
        s->regs[R_ENC_OUT_POS] = value & ~7u;
        s->put_acc = 0;
        s->put_bits = 0;
        break;
    case A_ENC_START:
        ve_start(s);
        break;
    }
}

static const MemoryRegionOps t113_ve_ops = {
    .read = t113_ve_read,
    .write = t113_ve_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid.min_access_size = 4,
    .valid.max_access_size = 4,
};

static void t113_ve_reset(DeviceState *dev)
{
    T113VeState *s = T113_VE(dev);

    timer_del(s->timer);
    memset(s->regs, 0, sizeof(s->regs));
    memset(s->quant, 0, sizeof(s->quant));
    s->outcome = 0;
    s->put_acc = 0;
    s->put_bits = 0;
    s->regs[R_VERSION] = 0x16670040;
    s->regs[R_IC_ID_HI] = 0x00013010;
    s->regs[R_IC_ID_LO] = 0x00010210;
    ve_update_irq(s);
}

static void t113_ve_realize(DeviceState *dev, Error **errp)
{
    T113VeState *s = T113_VE(dev);
    int i;

    if (!s->dma_mr) {
        error_setg(errp, "t113-ve: dma-memory is not set");
        return;
    }
    address_space_init(&s->dma_as, s->dma_mr, TYPE_T113_VE);
    s->timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, ve_timer, s);
    for (i = 0; i < 2; i++) {
        ve_huffman_init(&ve_dc[i], ve_dc_lengths[i], ve_dc_symbols);
        ve_huffman_init(&ve_ac[i], ve_ac_lengths[i], ve_ac_symbols[i]);
    }
}

static void t113_ve_init(Object *obj)
{
    T113VeState *s = T113_VE(obj);

    memory_region_init_io(&s->iomem, obj, &t113_ve_ops, s, TYPE_T113_VE,
                          VE_SIZE);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq);
}

static bool t113_ve_post_load(void *opaque, int version_id, Error **errp)
{
    T113VeState *s = opaque;

    if (s->put_bits > 7) {
        error_setg(errp, "t113-ve: %u bits left over", s->put_bits);
        return false;
    }
    return true;
}

static const VMStateDescription vmstate_t113_ve = {
    .name = TYPE_T113_VE,
    .version_id = 1,
    .minimum_version_id = 1,
    .post_load_errp = t113_ve_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, T113VeState, VE_SIZE / 4),
        VMSTATE_UINT32_ARRAY(quant, T113VeState, VE_QUANT_WORDS),
        VMSTATE_UINT32(outcome, T113VeState),
        VMSTATE_UINT32(put_acc, T113VeState),
        VMSTATE_UINT32(put_bits, T113VeState),
        VMSTATE_TIMER_PTR(timer, T113VeState),
        VMSTATE_END_OF_LIST()
    },
};

static const Property t113_ve_properties[] = {
    DEFINE_PROP_LINK("dma-memory", T113VeState, dma_mr, TYPE_MEMORY_REGION,
                     MemoryRegion *),
};

static void t113_ve_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->realize = t113_ve_realize;
    dc->vmsd = &vmstate_t113_ve;
    device_class_set_legacy_reset(dc, t113_ve_reset);
    device_class_set_props(dc, t113_ve_properties);
    /* Created by the SoC only. */
    dc->user_creatable = false;
}

static const TypeInfo t113_ve_types[] = {
    {
        .name = TYPE_T113_VE,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113VeState),
        .instance_init = t113_ve_init,
        .class_init = t113_ve_class_init,
    },
};
DEFINE_TYPES(t113_ve_types)
