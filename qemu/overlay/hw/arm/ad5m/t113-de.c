/*
 * Allwinner T113-S3 (sun8iw20) display engine 2.
 *
 * Register layout from the BSP driver, disp2/disp/de/lowlevel_v2x:
 * de_rtmx_type.h, de_rtmx.c, de_vsu_type.h and de_gsu_type.h.
 *
 * Functional, on mixer 0: double-buffered commit, one video and one UI
 * channel with four RGB layers each, scaling (nearest neighbour), blender.
 * Latched only: clocks and resets, mixer 1, write-back, colour keys, YUV and
 * palette layers, and the enhancement and colour space blocks.
 *
 * The frame is composed at the moment the TCON asks for it, and only for rows
 * whose layer memory or configuration changed. Only rows whose pixels differ
 * reach the output.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/bitops.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "qemu/rcu.h"
#include "qemu/units.h"
#include "exec/icount.h"
#include "exec/target_page.h"
#include "hw/ad5m/t113_display.h"
#include "hw/ad5m/twin.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/registerfields.h"
#include "migration/vmstate.h"
#include "system/address-spaces.h"
#include "system/cpus.h"
#include "system/memory.h"
#include "system/physmem.h"
#include "system/ramlist.h"
#include "ui/console.h"
#include "ui/surface.h"

/* Mixer 0, relative to the DE base */
#define DE_MIXER0       0x100000
#define DE_ACTIVE_LEN   0x4000      /* global, blender, VI, UI */
#define DE_VSU          0x120000
#define DE_GSU          0x140000
#define DE_SCALER_LEN   0x100
#define DE_SIZE         (4 * MiB)

REG32(GLB_CTL, 0x0000)
    FIELD(GLB_CTL, RT_EN, 0, 1)
    FIELD(GLB_CTL, FINISH_IRQ_EN, 4, 1)
REG32(GLB_STATUS, 0x0004)
    FIELD(GLB_STATUS, FINISH, 0, 1)
REG32(GLB_DBUFF, 0x0008)
REG32(BLD_FCOLOR_CTL, 0x1000)
REG32(BLD_PIPE0, 0x1004)        /* fcolor, insize, offset; stride 0x10 */
REG32(BLD_ROUTE, 0x1080)
REG32(BLD_PREMUL, 0x1084)
REG32(BLD_BKCOLOR, 0x1088)
REG32(BLD_OUTSIZE, 0x108c)
REG32(BLD_MODE0, 0x1090)
#define DE_VI_OVL       0x2000
#define DE_UI_OVL       0x3000

REG32(LAY_ATTR, 0x00)
    FIELD(LAY_ATTR, EN, 0, 1)
    FIELD(LAY_ATTR, ALPMOD, 1, 2)
    FIELD(LAY_ATTR, FCOLOR_EN, 4, 1)
    FIELD(LAY_ATTR, FMT, 8, 5)
    FIELD(LAY_ATTR, UI_SEL, 15, 1)
    FIELD(LAY_ATTR, ALPCTL, 16, 2)
    FIELD(LAY_ATTR, ALPHA, 24, 8)

REG32(SCALER_CTRL, 0x00)
REG32(SCALER_OUTSIZE, 0x40)
REG32(SCALER_INSIZE, 0x80)

#define DE_PIPES        4
#define DE_LAYERS       4
#define DE_PAGE_BITS    12
#define DE_PAGE_SIZE    (1u << DE_PAGE_BITS)
/* Enough for a 32-bit layer of twice the panel height */
#define DE_MAX_PAGES    (AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 8 / DE_PAGE_SIZE + 2)
#define DE_DIRTY_WORDS  DIV_ROUND_UP(DE_MAX_PAGES, 64)

#define FB_BYTES        (AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4)

enum { DE_VI, DE_UI, DE_CHANNELS };

typedef struct DeDirtyRun {
    ram_addr_t start;
    ram_addr_t end;
} DeDirtyRun;

typedef struct DeScanRun {
    uint64_t addr;
    uint32_t len;
} DeScanRun;

/* A layer decoded from the active registers. Not migrated. */
typedef struct DeLayer {
    bool visible;
    bool any_dirty;
    bool all_contig;
    bool ram_contig;
    uint32_t attr;
    uint32_t fcolor;
    int x, y, w, h;         /* in the overlay window */
    uint32_t pitch;
    uint32_t base;          /* bus address of the first pixel */
    unsigned bpp;           /* bytes */

    unsigned num_pages;
    MemoryRegion *mr[DE_MAX_PAGES];     /* NULL: not RAM */
    uint8_t *host[DE_MAX_PAGES];
    ram_addr_t ram[DE_MAX_PAGES];
    uint64_t dirty_bits[DE_DIRTY_WORDS];
} DeLayer;

typedef struct DeChannel {
    DeLayer layer[DE_LAYERS];
    int in_w, in_h;         /* overlay window */
    int out_w, out_h;       /* after the scaler */
} DeChannel;

struct T113DeState {
    SysBusDevice parent_obj;

    MemoryRegion iomem;
    MemoryRegion *dma_mr;
    AddressSpace dma_as;
    IOMMUNotifier iommu_notifier;
    qemu_irq irq;
    QemuConsole *con;

    uint32_t regs[DE_SIZE / 4];
    uint32_t active[DE_ACTIVE_LEN / 4];
    uint32_t active_scaler[DE_CHANNELS][DE_SCALER_LEN / 4];

    DeChannel ch[DE_CHANNELS];
    GArray *dirty_runs;
    GArray *scanout_runs;
    MemoryRegion *logged;   /* RAM region with dirty logging enabled */
    bool stale;             /* decode and map the layers again */
    bool redraw;            /* compose every row */
    bool loaded;            /* no frame since a state was loaded */
    bool blank;

    uint8_t *own_fb;
    uint8_t *fb;            /* own_fb, or inside the twin region */

    char *boot_logo;
    /* Cost counters, readable as properties. */
    uint64_t frames;        /* publications */
    uint64_t rows_composed;
    uint64_t rows_changed;
};

static uint32_t *de_mixer(T113DeState *s)
{
    return &s->regs[DE_MIXER0 / 4];
}

static int size_w(uint32_t v)
{
    return extract32(v, 0, 13) + 1;
}

static int size_h(uint32_t v)
{
    return extract32(v, 16, 13) + 1;
}

/* ---- Pixel formats ---- */

enum {
    FMT_ARGB8888, FMT_ABGR8888, FMT_RGBA8888, FMT_BGRA8888,
    FMT_XRGB8888, FMT_XBGR8888, FMT_RGBX8888, FMT_BGRX8888,
    FMT_RGB888, FMT_BGR888, FMT_RGB565, FMT_BGR565,
    FMT_ARGB4444, FMT_ABGR4444, FMT_RGBA4444, FMT_BGRA4444,
    FMT_ARGB1555, FMT_ABGR1555, FMT_RGBA5551, FMT_BGRA5551,
    FMT_COUNT,
};

typedef struct DeFormat {
    uint8_t bytes;
    /* bit position and width of each component in the little-endian word */
    uint8_t a, al, r, rl, g, gl, b, bl;
} DeFormat;

static const DeFormat de_formats[FMT_COUNT] = {
    [FMT_ARGB8888] = { 4, 24, 8, 16, 8, 8, 8, 0, 8 },
    [FMT_ABGR8888] = { 4, 24, 8, 0, 8, 8, 8, 16, 8 },
    [FMT_RGBA8888] = { 4, 0, 8, 24, 8, 16, 8, 8, 8 },
    [FMT_BGRA8888] = { 4, 0, 8, 8, 8, 16, 8, 24, 8 },
    [FMT_XRGB8888] = { 4, 0, 0, 16, 8, 8, 8, 0, 8 },
    [FMT_XBGR8888] = { 4, 0, 0, 0, 8, 8, 8, 16, 8 },
    [FMT_RGBX8888] = { 4, 0, 0, 24, 8, 16, 8, 8, 8 },
    [FMT_BGRX8888] = { 4, 0, 0, 8, 8, 16, 8, 24, 8 },
    [FMT_RGB888] = { 3, 0, 0, 16, 8, 8, 8, 0, 8 },
    [FMT_BGR888] = { 3, 0, 0, 0, 8, 8, 8, 16, 8 },
    [FMT_RGB565] = { 2, 0, 0, 11, 5, 5, 6, 0, 5 },
    [FMT_BGR565] = { 2, 0, 0, 0, 5, 5, 6, 11, 5 },
    [FMT_ARGB4444] = { 2, 12, 4, 8, 4, 4, 4, 0, 4 },
    [FMT_ABGR4444] = { 2, 12, 4, 0, 4, 4, 4, 8, 4 },
    [FMT_RGBA4444] = { 2, 0, 4, 12, 4, 8, 4, 4, 4 },
    [FMT_BGRA4444] = { 2, 0, 4, 4, 4, 8, 4, 12, 4 },
    [FMT_ARGB1555] = { 2, 15, 1, 10, 5, 5, 5, 0, 5 },
    [FMT_ABGR1555] = { 2, 15, 1, 0, 5, 5, 5, 10, 5 },
    [FMT_RGBA5551] = { 2, 0, 1, 11, 5, 6, 5, 1, 5 },
    [FMT_BGRA5551] = { 2, 0, 1, 1, 5, 6, 5, 11, 5 },
};

static uint32_t component(uint32_t word, unsigned pos, unsigned len)
{
    uint32_t v;

    if (!len) {
        return 0xff;
    }
    v = extract32(word, pos, len);
    switch (len) {
    case 8:
        return v;
    case 6:
        return v << 2 | v >> 4;
    case 5:
        return v << 3 | v >> 2;
    case 4:
        return v * 0x11;
    default:
        return v ? 0xff : 0;
    }
}

static uint32_t de_pixel(const DeFormat *f, const uint8_t *p)
{
    uint32_t w = f->bytes == 4 ? ldl_le_p(p) :
                 f->bytes == 3 ? p[0] | p[1] << 8 | p[2] << 16 : lduw_le_p(p);

    return component(w, f->a, f->al) << 24 | component(w, f->r, f->rl) << 16 |
           component(w, f->g, f->gl) << 8 | component(w, f->b, f->bl);
}

static uint32_t mul255(uint32_t a, uint32_t b)
{
    uint32_t t = a * b + 128;

    return (t + (t >> 8)) >> 8;
}

static uint32_t premultiply(uint32_t p)
{
    uint32_t a = p >> 24;

    if (a == 0xff) {
        return p;
    }
    if (a == 0) {
        return 0;
    }
    return a << 24 | mul255(p >> 16 & 0xff, a) << 16 |
           mul255(p >> 8 & 0xff, a) << 8 | mul255(p & 0xff, a);
}

/* ---- Layer setup ---- */

static void de_map_layer(T113DeState *s, DeLayer *l)
{
    uint32_t first = l->base >> DE_PAGE_BITS;
    uint64_t last = l->base + (uint64_t)l->pitch * (l->h - 1) +
                    (uint64_t)l->w * l->bpp - 1;
    uint64_t pages = (last >> DE_PAGE_BITS) - first + 1;
    unsigned i;

    if (pages > DE_MAX_PAGES) {
        qemu_log_mask(LOG_UNIMP, "t113-de: layer of %" PRIu64 " pages\n",
                      pages);
        l->visible = false;
        return;
    }
    l->num_pages = pages;
    l->all_contig = pages > 0;
    l->ram_contig = pages > 0;
    for (i = 0; i < pages; i++) {
        hwaddr xlat, len = DE_PAGE_SIZE;
        MemoryRegion *mr;

        mr = address_space_translate(&s->dma_as,
                                     (hwaddr)(first + i) << DE_PAGE_BITS,
                                     &xlat, &len, false,
                                     MEMTXATTRS_UNSPECIFIED);
        if (!memory_region_is_ram(mr) || len < DE_PAGE_SIZE) {
            l->mr[i] = NULL;
            l->all_contig = false;
            l->ram_contig = false;
            continue;
        }
        if (s->logged != mr) {
            if (s->logged) {
                memory_region_set_log(s->logged, false, DIRTY_MEMORY_VGA);
                memory_region_unref(s->logged);
            }
            memory_region_ref(mr);
            memory_region_set_log(mr, true, DIRTY_MEMORY_VGA);
            s->logged = mr;
        }
        l->mr[i] = mr;
        l->host[i] = (uint8_t *)memory_region_get_ram_ptr(mr) + xlat;
        l->ram[i] = memory_region_get_ram_addr(mr) + xlat;
        if (i == 0 && (l->ram[0] & (DE_PAGE_SIZE - 1))) {
            l->ram_contig = false;
        }
        if (i > 0 && l->host[i] != l->host[0] + (size_t)i * DE_PAGE_SIZE) {
            l->all_contig = false;
        }
        if (i > 0 && l->ram[i] != l->ram[0] + (ram_addr_t)i * DE_PAGE_SIZE) {
            l->ram_contig = false;
        }
    }
}

static void de_decode_layer(T113DeState *s, int ch, int n)
{
    const uint32_t *ovl = &s->active[(ch == DE_VI ? DE_VI_OVL :
                                      DE_UI_OVL) / 4];
    const uint32_t *r = ovl + n * (ch == DE_VI ? 0x30 : 0x20) / 4;
    DeLayer *l = &s->ch[ch].layer[n];
    uint32_t attr = r[R_LAY_ATTR];
    unsigned fmt = FIELD_EX32(attr, LAY_ATTR, FMT);

    l->attr = attr;
    l->num_pages = 0;
    l->visible = FIELD_EX32(attr, LAY_ATTR, EN);
    if (!l->visible) {
        return;
    }
    l->w = size_w(r[1]);
    l->h = size_h(r[1]);
    l->x = (int16_t)extract32(r[2], 0, 16);
    l->y = (int16_t)extract32(r[2], 16, 16);
    l->pitch = r[3];
    if (ch == DE_VI) {
        l->base = r[0x18 / 4];
        l->fcolor = ovl[0xc0 / 4 + n];
    } else {
        l->base = r[0x10 / 4];
        l->fcolor = r[0x18 / 4];
    }
    if (attr & R_LAY_ATTR_FCOLOR_EN_MASK) {
        return;
    }
    if (fmt >= FMT_COUNT ||
        (ch == DE_VI && !(attr & R_LAY_ATTR_UI_SEL_MASK))) {
        qemu_log_mask(LOG_UNIMP, "t113-de: channel %d format 0x%x\n", ch,
                      fmt);
        l->visible = false;
        return;
    }
    l->bpp = de_formats[fmt].bytes;
    de_map_layer(s, l);
}

static void de_build_scanout_runs(T113DeState *s)
{
    int ch, n;
    unsigned i, j;

    g_array_set_size(s->scanout_runs, 0);
    for (ch = 0; ch < DE_CHANNELS; ch++) {
        for (n = 0; n < DE_LAYERS; n++) {
            DeLayer *l = &s->ch[ch].layer[n];

            for (i = 0; l->visible && i < l->num_pages; i = j) {
                MemoryRegion *mr = l->mr[i];
                DeScanRun run;

                j = i + 1;
                if (!mr || mr->container != get_system_memory()) {
                    continue;
                }
                while (j < l->num_pages && l->mr[j] == mr &&
                       l->ram[j] == l->ram[i] + (j - i) * DE_PAGE_SIZE) {
                    j++;
                }
                run.addr = mr->addr + l->ram[i] -
                           memory_region_get_ram_addr(mr);
                run.len = (j - i) * DE_PAGE_SIZE;
                g_array_append_val(s->scanout_runs, run);
            }
        }
    }
}

static void de_decode(T113DeState *s)
{
    int ch, n;

    for (ch = 0; ch < DE_CHANNELS; ch++) {
        DeChannel *c = &s->ch[ch];
        const uint32_t *sc = s->active_scaler[ch];
        uint32_t win = s->active[(ch == DE_VI ? DE_VI_OVL + 0xe8 :
                                  DE_UI_OVL + 0x88) / 4];

        for (n = 0; n < DE_LAYERS; n++) {
            de_decode_layer(s, ch, n);
        }
        c->in_w = c->out_w = size_w(win);
        c->in_h = c->out_h = size_h(win);
        if (sc[R_SCALER_CTRL] & 1) {
            c->in_w = size_w(sc[R_SCALER_INSIZE]);
            c->in_h = size_h(sc[R_SCALER_INSIZE]);
            c->out_w = size_w(sc[R_SCALER_OUTSIZE]);
            c->out_h = size_h(sc[R_SCALER_OUTSIZE]);
        }
    }
    de_build_scanout_runs(s);
}

/* ---- Composition ---- */

/* One layer row, as premultiplied ARGB, for columns [0, w). */
static void de_layer_row(DeLayer *l, int row, uint32_t *out)
{
    static uint8_t buf[8192 * 4]; /* under the BQL */
    const DeFormat *f;
    unsigned alpmod = FIELD_EX32(l->attr, LAY_ATTR, ALPMOD);
    uint32_t galpha = FIELD_EX32(l->attr, LAY_ATTR, ALPHA);
    bool premul = FIELD_EX32(l->attr, LAY_ATTR, ALPCTL) == 2;
    const uint8_t *src;
    uint32_t start, len, first, last, p;
    bool contiguous = l->all_contig;
    int w = l->w;
    int x;

    if (l->attr & R_LAY_ATTR_FCOLOR_EN_MASK) {
        uint32_t pm = premultiply(l->fcolor);

        for (x = 0; x < w; x++) {
            out[x] = pm;
        }
        return;
    }
    f = &de_formats[FIELD_EX32(l->attr, LAY_ATTR, FMT)];
    start = (l->base & (DE_PAGE_SIZE - 1)) + l->pitch * row;
    len = w * l->bpp;
    first = start >> DE_PAGE_BITS;
    last = (start + len - 1) >> DE_PAGE_BITS;
    if (!contiguous) {
        contiguous = true;
        for (p = first; p <= last; p++) {
            if (!l->mr[p] || l->host[p] != l->host[first] +
                                           (size_t)(p - first) * DE_PAGE_SIZE) {
                contiguous = false;
                break;
            }
        }
    }
    if (contiguous) {
        src = l->host[first] + (start & (DE_PAGE_SIZE - 1));
    } else {
        uint32_t done = 0;

        while (done < len) {
            uint32_t at = start + done;
            uint32_t off = at & (DE_PAGE_SIZE - 1);
            uint32_t n = MIN(len - done, DE_PAGE_SIZE - off);

            p = at >> DE_PAGE_BITS;
            if (l->mr[p]) {
                memcpy(buf + done, l->host[p] + off, n);
            } else {
                memset(buf + done, 0, n);
            }
            done += n;
        }
        src = buf;
    }

    if (f == &de_formats[FMT_ARGB8888] && alpmod == 0) {
        if (premul && !HOST_BIG_ENDIAN) {
            memcpy(out, src, (size_t)w * 4);
            return;
        }
        if (!premul && !HOST_BIG_ENDIAN) {
            for (x = 0; x + 1 < w; x += 2) {
                uint64_t q;
                uint64_t amask = 0xff000000ff000000ULL;

                memcpy(&q, src + (size_t)x * 4, 8);
                if ((q & amask) == amask) {
                    memcpy(out + x, &q, 8);
                } else if ((q & amask) == 0) {
                    out[x] = 0;
                    out[x + 1] = 0;
                } else {
                    uint32_t v0 = (uint32_t)q;
                    uint32_t v1 = (uint32_t)(q >> 32);

                    out[x] = v0 >= 0xff000000u ? v0 : premultiply(v0);
                    out[x + 1] = v1 >= 0xff000000u ? v1 : premultiply(v1);
                }
            }
            if (x < w) {
                uint32_t v = ldl_le_p(src + (size_t)x * 4);

                out[x] = v >= 0xff000000u ? v : premultiply(v);
            }
            return;
        }
        for (x = 0; x < w; x++) {
            uint32_t v = ldl_le_p(src + x * 4);

            out[x] = (premul || v >= 0xff000000u) ? v : premultiply(v);
        }
        return;
    }
    if (f == &de_formats[FMT_XRGB8888] && alpmod == 0) {
        for (x = 0; x < w; x++) {
            out[x] = ldl_le_p(src + x * 4) | 0xff000000u;
        }
        return;
    }
    for (x = 0; x < w; x++) {
        uint32_t v = de_pixel(f, src + x * f->bytes);

        if (alpmod == 1) {
            v = (v & 0xffffff) | galpha << 24;
        }
        if (!premul || alpmod == 1) {
            v = premultiply(v);
        }
        if (alpmod == 2) {
            v = mul255(v >> 24, galpha) << 24 |
                mul255(v >> 16 & 0xff, galpha) << 16 |
                mul255(v >> 8 & 0xff, galpha) << 8 |
                mul255(v & 0xff, galpha);
        }
        out[x] = v;
    }
}

/* Porter-Duff factor codes of BLD_MODE, see de_rtmx_set_blend_mode() */
static uint32_t blend_factor(unsigned code, uint32_t other_alpha)
{
    switch (code) {
    case 0:
        return 0;
    case 1:
        return 0xff;
    case 2:
        return other_alpha;
    default:
        return 0xff - other_alpha;
    }
}

static uint32_t blend(uint32_t src, uint32_t dst, uint32_t mode)
{
    uint32_t sa = src >> 24, da = dst >> 24;
    uint32_t fs = blend_factor(extract32(mode, 0, 4), da);
    uint32_t fd = blend_factor(extract32(mode, 8, 4), sa);
    uint32_t afs = blend_factor(extract32(mode, 16, 4), da);
    uint32_t afd = blend_factor(extract32(mode, 24, 4), sa);
    uint32_t out;
    int sh;

    out = MIN(mul255(sa, afs) + mul255(da, afd), 0xff) << 24;
    for (sh = 0; sh < 24; sh += 8) {
        out |= MIN(mul255(src >> sh & 0xff, fs) +
                   mul255(dst >> sh & 0xff, fd), 0xff) << sh;
    }
    return out;
}

#define BLD_SRCOVER 0x03010301

static inline uint32_t blend_srcover(uint32_t src, uint32_t dst)
{
    uint32_t sa = src >> 24;
    uint32_t inv, a, r, g, b;

    if (sa == 0xff) {
        return src;
    }
    if (src == 0) {
        return dst;
    }
    inv = 0xff - sa;
    a = MIN(sa + mul255(dst >> 24, inv), 0xff);
    r = MIN((src >> 16 & 0xff) + mul255(dst >> 16 & 0xff, inv), 0xff);
    g = MIN((src >> 8 & 0xff) + mul255(dst >> 8 & 0xff, inv), 0xff);
    b = MIN((src & 0xff) + mul255(dst & 0xff, inv), 0xff);
    return a << 24 | r << 16 | g << 8 | b;
}

static void de_fill_u32(uint32_t *dst, uint32_t val, int n)
{
    int x;

    for (x = 0; x < n; x++) {
        dst[x] = val;
    }
}

static void de_blend_srcover_row(uint32_t *dst, const uint32_t *src, int w)
{
    int x = 0;

    while (x < w) {
        uint32_t v = src[x];

        if (v >= 0xff000000u) {
            int s0 = x++;

            while (x < w && src[x] >= 0xff000000u) {
                x++;
            }
            memcpy(dst + s0, src + s0, (size_t)(x - s0) * 4);
        } else if (v == 0) {
            x++;
            while (x < w && src[x] == 0) {
                x++;
            }
        } else {
            dst[x] = blend_srcover(v, dst[x]);
            x++;
        }
    }
}

static void de_apply_bg(uint32_t *out, const uint32_t *src, int out_w,
                        uint32_t bg)
{
    int x;

    if (bg == 0xff000000u) {
        for (x = 0; x < out_w; x++) {
            out[x] = src[x] | 0xff000000u;
        }
        return;
    }
    for (x = 0; x < out_w; x++) {
        uint32_t a = src[x];

        out[x] = a >= 0xff000000u ? a :
                 a == 0 ? bg : blend_srcover(a, bg) | 0xff000000u;
    }
}

/* One channel row after scaling. Higher layers replace lower ones. */
static void de_channel_row(DeChannel *c, int row, uint32_t *out, int width)
{
    static uint32_t line[8192], window[8192]; /* under the BQL */
    bool scaled = c->in_w != c->out_w;
    uint32_t *dst = scaled ? window : out;
    int dst_w = scaled ? c->in_w : width;
    DeLayer *only = NULL;
    int hits = 0;
    int n, x;

    row = (int64_t)row * c->in_h / c->out_h;
    for (n = 0; n < DE_LAYERS; n++) {
        DeLayer *l = &c->layer[n];

        if (!l->visible || row < l->y || row >= l->y + l->h) {
            continue;
        }
        if (MAX(l->x, 0) < MIN(l->x + l->w, dst_w)) {
            only = l;
            hits++;
        }
    }
    if (hits == 0) {
        memset(out, 0, (size_t)width * 4);
        return;
    }
    if (!scaled && hits == 1 && only->x >= 0 && only->x + only->w <= dst_w) {
        if (only->x > 0) {
            memset(out, 0, (size_t)only->x * 4);
        }
        de_layer_row(only, row - only->y, out + only->x);
        if (only->x + only->w < dst_w) {
            memset(out + only->x + only->w, 0,
                   (size_t)(dst_w - only->x - only->w) * 4);
        }
        return;
    }
    memset(dst, 0, (size_t)dst_w * 4);
    for (n = 0; n < DE_LAYERS; n++) {
        DeLayer *l = &c->layer[n];
        int from, to;

        if (!l->visible || row < l->y || row >= l->y + l->h) {
            continue;
        }
        from = MAX(l->x, 0);
        to = MIN(l->x + l->w, dst_w);
        if (from < to) {
            if (l->x >= 0 && l->x + l->w <= dst_w) {
                de_layer_row(l, row - l->y, dst + l->x);
            } else {
                de_layer_row(l, row - l->y, line);
                memcpy(dst + from, line + (from - l->x), (to - from) * 4);
            }
        }
    }
    if (scaled) {
        for (x = 0; x < width; x++) {
            out[x] = window[(int64_t)x * c->in_w / c->out_w];
        }
    }
}

static bool de_later_pipe_active(const T113DeState *s, int from_p, int y,
                                 int out_w, uint32_t ctl)
{
    int q;

    for (q = from_p; q < DE_PIPES; q++) {
        const uint32_t *rq = &s->active[R_BLD_PIPE0 + q * 4];
        unsigned qch = extract32(s->active[R_BLD_ROUTE], q * 4, 4);
        int qpx = extract32(rq[2], 0, 16);
        int qpy = y - (int)extract32(rq[2], 16, 16);
        int qw = MIN(size_w(rq[1]), out_w - qpx);

        if (qpy < 0 || qpy >= size_h(rq[1]) || qw <= 0) {
            continue;
        }
        if (extract32(ctl, q, 1) && premultiply(rq[0]) != 0) {
            return true;
        }
        if (extract32(ctl, 8 + q, 1) && qch < DE_CHANNELS &&
            qpy < s->ch[qch].out_h && s->ch[qch].out_w > 0) {
            return true;
        }
    }
    return false;
}

static void de_compose_row(T113DeState *s, int y, uint32_t *out)
{
    uint32_t acc[AD5M_FB_WIDTH], pipe[AD5M_FB_WIDTH];
    uint32_t ctl = s->active[R_BLD_FCOLOR_CTL];
    uint32_t bg = s->active[R_BLD_BKCOLOR] | 0xff000000;
    int out_w = MIN(size_w(s->active[R_BLD_OUTSIZE]), AD5M_FB_WIDTH);
    bool acc_set = false;
    int p, x;

    if (y >= size_h(s->active[R_BLD_OUTSIZE])) {
        memset(out, 0, AD5M_FB_WIDTH * 4);
        return;
    }
    for (p = 0; p < DE_PIPES; p++) {
        const uint32_t *r = &s->active[R_BLD_PIPE0 + p * 4];
        unsigned ch = extract32(s->active[R_BLD_ROUTE], p * 4, 4);
        uint32_t mode = p ? s->active[R_BLD_MODE0 + p - 1] : BLD_SRCOVER;
        int px = extract32(r[2], 0, 16);
        int py = y - (int)extract32(r[2], 16, 16);
        int w = MIN(size_w(r[1]), out_w - px);
        bool en = extract32(ctl, 8 + p, 1) && ch < DE_CHANNELS;

        /* The bottom fill colour is there even without a channel. */
        if (extract32(ctl, p, 1) && py >= 0 && py < size_h(r[1]) && w > 0) {
            uint32_t fpm = premultiply(r[0]);

            if (fpm != 0) {
                if (!acc_set) {
                    if (px > 0) {
                        memset(acc, 0, (size_t)px * 4);
                    }
                    de_fill_u32(acc + px, fpm, w);
                    if (px + w < out_w) {
                        memset(acc + px + w, 0, (size_t)(out_w - px - w) * 4);
                    }
                    acc_set = true;
                } else if (fpm >= 0xff000000u) {
                    de_fill_u32(acc + px, fpm, w);
                } else {
                    for (x = 0; x < w; x++) {
                        acc[px + x] = blend_srcover(fpm, acc[px + x]);
                    }
                }
            }
        }
        if (!en || py < 0 || py >= size_h(r[1]) || w <= 0) {
            continue;
        }
        w = MIN(w, s->ch[ch].out_w);
        if (py >= s->ch[ch].out_h) {
            continue;
        }
        if (!acc_set && mode == BLD_SRCOVER && px == 0 && w == out_w &&
            !de_later_pipe_active(s, p + 1, y, out_w, ctl)) {
            de_channel_row(&s->ch[ch], py, out, w);
            de_apply_bg(out, out, out_w, bg);
            memset(out + out_w, 0, (AD5M_FB_WIDTH - out_w) * 4);
            return;
        }
        de_channel_row(&s->ch[ch], py, pipe, w);
        if (!acc_set && mode == BLD_SRCOVER) {
            if (px > 0) {
                memset(acc, 0, (size_t)px * 4);
            }
            memcpy(acc + px, pipe, (size_t)w * 4);
            if (px + w < out_w) {
                memset(acc + px + w, 0, (size_t)(out_w - px - w) * 4);
            }
            acc_set = true;
        } else if (mode == BLD_SRCOVER) {
            de_blend_srcover_row(acc + px, pipe, w);
        } else {
            if (!acc_set) {
                memset(acc, 0, sizeof(acc));
                acc_set = true;
            }
            for (x = 0; x < w; x++) {
                acc[px + x] = blend(pipe[x], acc[px + x], mode);
            }
        }
    }
    if (!acc_set) {
        de_fill_u32(out, bg, out_w);
    } else {
        de_apply_bg(out, acc, out_w, bg);
    }
    memset(out + out_w, 0, (AD5M_FB_WIDTH - out_w) * 4);
}

/* ---- Dirty tracking ---- */

/*
 * Check DIRTY_MEMORY_VGA directly under the caller's RCU read lock.
 * A dirty page can be smaller than one of the display.
 */
static bool de_page_dirty_blocks(const DirtyMemoryBlocks *blocks,
                                 ram_addr_t start, unsigned tpb)
{
    unsigned long page = start >> tpb;
    unsigned long end = ((start + DE_PAGE_SIZE - 1) >> tpb) + 1;

    while (page < end) {
        unsigned long idx = page / DIRTY_MEMORY_BLOCK_SIZE;
        unsigned long offset = page % DIRTY_MEMORY_BLOCK_SIZE;
        unsigned long limit = MIN(end - (page - offset),
                                  DIRTY_MEMORY_BLOCK_SIZE);
        unsigned long word_idx = offset / BITS_PER_LONG;
        unsigned long bit = offset % BITS_PER_LONG;
        unsigned long take = MIN(limit - offset, BITS_PER_LONG - bit);
        unsigned long mask = take == BITS_PER_LONG ? ~0UL :
                             (((1UL << take) - 1) << bit);
        unsigned long word = qatomic_read(&blocks->blocks[idx][word_idx]);

        if (word & mask) {
            return true;
        }
        page += take;
    }
    return false;
}

static void de_scan_contig_dirty(const DirtyMemoryBlocks *blocks,
                                 DeLayer *l, GArray *runs,
                                 unsigned tpb, unsigned sub_shift,
                                 unsigned nsub)
{
    unsigned long p0 = l->ram[0] >> tpb;
    unsigned long end = p0 + ((unsigned long)l->num_pages << sub_shift);
    unsigned long page = p0;
    unsigned long sub_mask = ~0UL >> (BITS_PER_LONG - nsub);
    DeDirtyRun run = { 0, 0 };
    bool have_run = false;

    while (page < end) {
        unsigned long idx = page / DIRTY_MEMORY_BLOCK_SIZE;
        unsigned long offset = page % DIRTY_MEMORY_BLOCK_SIZE;
        unsigned long blk_base = page - offset;
        unsigned long blk_end = MIN(end, blk_base + DIRTY_MEMORY_BLOCK_SIZE);
        unsigned long *bm = blocks->blocks[idx];

        while (page < blk_end) {
            unsigned long w_off = page - blk_base;
            unsigned long w_idx = w_off / BITS_PER_LONG;
            unsigned long bit0 = w_off % BITS_PER_LONG;
            unsigned long take = MIN(blk_end - page, BITS_PER_LONG - bit0);
            unsigned long mask = take == BITS_PER_LONG ? ~0UL :
                                 (((1UL << take) - 1) << bit0);
            unsigned long w = qatomic_read(&bm[w_idx]) & mask;

            while (w) {
                unsigned long b = ctzl(w);
                unsigned long dp = (blk_base + w_idx * BITS_PER_LONG + b - p0)
                                   >> sub_shift;
                ram_addr_t rstart = l->ram[dp];

                l->any_dirty = true;
                l->dirty_bits[dp >> 6] |= 1ULL << (dp & 63);
                if (have_run && run.end == rstart) {
                    run.end += DE_PAGE_SIZE;
                } else {
                    if (have_run) {
                        g_array_append_val(runs, run);
                    }
                    run.start = rstart;
                    run.end = rstart + DE_PAGE_SIZE;
                    have_run = true;
                }
                w &= ~(sub_mask << (b & ~(unsigned long)(nsub - 1)));
            }
            page += take;
        }
    }
    if (have_run) {
        g_array_append_val(runs, run);
    }
}

static int de_cmp_dirty_run(const void *a, const void *b)
{
    const DeDirtyRun *ra = a, *rb = b;

    return (ra->start > rb->start) - (ra->start < rb->start);
}

/*
 * Collect the dirty pages of every layer before clearing any, because layers
 * may share pages. Merge overlapping or adjacent runs across layers so each
 * run clears dirty state and walks TLBs only once.
 *
 * TCG marks a page dirty, may return its TLB entry to the fast path, and only
 * then stores. A bit cleared in between belongs to a store that is still to
 * come. So after clearing, wait until every vCPU has left its current block,
 * and put the pages back on the slow path in case an entry was made fast
 * after the clear. Pixels are read after that.
 *
 * The wait drops the BQL, so guest register writes can happen in here.
 *
 * The first pass has put the pages back on the slow path as well. The second is
 * only for entries made fast after the clear. With icount one thread runs every
 * vCPU, and timers between blocks, so none can be made when the frame timer runs
 * there. When it runs in the main loop, the long path is still needed.
 */
static bool de_collect_dirty(T113DeState *s)
{
    unsigned tpb = ctz32(qemu_target_page_size());
    bool can_word_scan = tpb <= DE_PAGE_BITS &&
                         (1u << (DE_PAGE_BITS - tpb)) <= BITS_PER_LONG;
    unsigned sub_shift = can_word_scan ? DE_PAGE_BITS - tpb : 0;
    unsigned nsub = 1u << sub_shift;
    int ch, n;
    unsigned i, j, out;
    DeDirtyRun *runs;

    g_array_set_size(s->dirty_runs, 0);
    WITH_RCU_READ_LOCK_GUARD() {
        DirtyMemoryBlocks *blocks =
            qatomic_rcu_read(&ram_list.dirty_memory[DIRTY_MEMORY_VGA]);

        for (ch = 0; ch < DE_CHANNELS; ch++) {
            for (n = 0; n < DE_LAYERS; n++) {
                DeLayer *l = &s->ch[ch].layer[n];

                if (l->any_dirty) {
                    memset(l->dirty_bits, 0, sizeof(l->dirty_bits));
                    l->any_dirty = false;
                }
                if (!l->visible || !l->num_pages) {
                    continue;
                }
                if (can_word_scan && l->ram_contig) {
                    de_scan_contig_dirty(blocks, l, s->dirty_runs, tpb,
                                         sub_shift, nsub);
                    continue;
                }
                for (i = 0; i < l->num_pages; i = j) {
                    DeDirtyRun run;

                    j = i + 1;
                    if (!l->mr[i] ||
                        !de_page_dirty_blocks(blocks, l->ram[i], tpb)) {
                        continue;
                    }
                    l->any_dirty = true;
                    l->dirty_bits[i >> 6] |= 1ULL << (i & 63);
                    run.start = l->ram[i];
                    run.end = run.start + DE_PAGE_SIZE;
                    while (j < l->num_pages && l->mr[j] &&
                           l->ram[j] == run.end &&
                           de_page_dirty_blocks(blocks, l->ram[j], tpb)) {
                        l->dirty_bits[j >> 6] |= 1ULL << (j & 63);
                        run.end += DE_PAGE_SIZE;
                        j++;
                    }
                    g_array_append_val(s->dirty_runs, run);
                }
            }
        }
    }
    if (!s->dirty_runs->len) {
        return false;
    }
    runs = (DeDirtyRun *)s->dirty_runs->data;
    if (s->dirty_runs->len > 1) {
        qsort(runs, s->dirty_runs->len, sizeof(*runs), de_cmp_dirty_run);
        out = 0;
        for (i = 1; i < s->dirty_runs->len; i++) {
            if (runs[i].start <= runs[out].end) {
                runs[out].end = MAX(runs[out].end, runs[i].end);
            } else {
                runs[++out] = runs[i];
            }
        }
        g_array_set_size(s->dirty_runs, out + 1);
    }
    for (i = 0; i < s->dirty_runs->len; i++) {
        physical_memory_test_and_clear_dirty(runs[i].start,
                                             runs[i].end - runs[i].start,
                                             DIRTY_MEMORY_VGA, NULL);
    }
    if (icount_enabled() && qemu_in_vcpu_thread()) {
        return true;
    }
    memory_global_after_dirty_log_sync();
    for (i = 0; i < s->dirty_runs->len; i++) {
        physical_memory_dirty_bits_cleared(runs[i].start,
                                           runs[i].end - runs[i].start);
    }
    return true;
}

static bool de_row_dirty(const DeLayer *l, int row)
{
    uint32_t start, p0, p1;
    unsigned w, w0, w1;

    if (!l->visible || !l->any_dirty || !l->num_pages ||
        row < 0 || row >= l->h) {
        return false;
    }
    start = (l->base & (DE_PAGE_SIZE - 1)) + l->pitch * row;
    p0 = start >> DE_PAGE_BITS;
    p1 = (start + l->w * l->bpp - 1) >> DE_PAGE_BITS;
    w0 = p0 >> 6;
    w1 = p1 >> 6;
    for (w = w0; w <= w1; w++) {
        uint64_t mask = ~0ULL;

        if (w == w0) {
            mask &= ~0ULL << (p0 & 63);
        }
        if (w == w1) {
            mask &= ~0ULL >> (63 - (p1 & 63));
        }
        if (l->dirty_bits[w] & mask) {
            return true;
        }
    }
    return false;
}

static bool de_output_row_dirty(T113DeState *s, int y)
{
    int p, n;

    for (p = 0; p < DE_PIPES; p++) {
        unsigned ch = extract32(s->active[R_BLD_ROUTE], p * 4, 4);
        int row = y - (int)extract32(s->active[R_BLD_PIPE0 + p * 4 + 2],
                                     16, 16);

        if (!extract32(s->active[R_BLD_FCOLOR_CTL], 8 + p, 1) ||
            ch >= DE_CHANNELS || row < 0) {
            continue;
        }
        row = (int64_t)row * s->ch[ch].in_h / s->ch[ch].out_h;
        for (n = 0; n < DE_LAYERS; n++) {
            DeLayer *l = &s->ch[ch].layer[n];

            if (de_row_dirty(l, row - l->y)) {
                return true;
            }
        }
    }
    return false;
}

/* ---- Output ---- */

/* The twin framebuffer once the region exists, else a private one. */
static void de_select_fb(T113DeState *s)
{
    uint8_t *region = ad5m_twin_region();
    const Ad5mTwinHeader *h = (const Ad5mTwinHeader *)region;
    uint8_t *fb = s->own_fb;

    if (region && h->magic == AD5M_TWIN_MAGIC && h->off_fb) {
        fb = region + h->off_fb;
    }
    if (fb != s->fb) {
        s->fb = fb;
        s->redraw = true;
        qemu_console_set_surface(s->con,
            qemu_create_displaysurface_from(AD5M_FB_WIDTH, AD5M_FB_HEIGHT,
                                            PIXMAN_x8r8g8b8,
                                            AD5M_FB_WIDTH * 4, fb));
    }
}

static void de_publish(T113DeState *s, int first, int last)
{
    ad5m_twin_state()->fb_seq++;
    s->frames++;
    qemu_console_update(s->con, 0, first, AD5M_FB_WIDTH, last - first + 1);
}

/*
 * Rows are composed when a page under them was written, but copied only if
 * their pixels differ: a page holds more than one row, and Qt repaints areas
 * that did not change. A frame without a changed row is not published.
 */
static void de_compose(T113DeState *s)
{
    uint32_t row[AD5M_FB_WIDTH];
    int first = -1, last = 0, drawn = 0, y;
    bool dirty, drew, full, need_drawn;

    if (s->stale) {
        s->stale = false;
        WITH_RCU_READ_LOCK_GUARD() {
            de_decode(s);
        }
    }
    dirty = de_collect_dirty(s);
    /* All of memory counts as written then, also under the boot logo. */
    drew = dirty && !s->loaded;
    s->loaded = false;
    full = s->redraw;
    if ((!dirty && !full) || s->blank) {
        return;
    }
    s->redraw = false;
    need_drawn = drew && ad5m_twin_state()->boot_stage == AD5M_STAGE_USERSPACE;
    for (y = 0; y < AD5M_FB_HEIGHT; y++) {
        uint8_t *shown = s->fb + y * sizeof(row);

        if (!full && !de_output_row_dirty(s, y)) {
            continue;
        }
        de_compose_row(s, y, row);
        s->rows_composed++;
        if (memcmp(shown, row, sizeof(row))) {
            memcpy(shown, row, sizeof(row));
            s->rows_changed++;
            first = first < 0 ? y : first;
            last = y;
            if (need_drawn && drawn <= 1) {
                drawn += !!memcmp(row, row + 1, sizeof(row) - sizeof(*row));
            }
        }
    }
    if (first < 0) {
        return;
    }
    de_publish(s, first, last);
    /*
     * The first picture that userspace draws. Clearing the boot logo is none:
     * it leaves rows of one colour, and at most one half-cleared row.
     */
    if (need_drawn && drawn > 1) {
        ad5m_twin_set_stage(AD5M_STAGE_UI);
    }
}

/*
 * What the hardware reads for one frame, for the DRAM traffic of the twin. The
 * layers are behind the IOMMU, so each physically contiguous run counts once.
 */
static void de_count_scanout(T113DeState *s)
{
    const DeScanRun *runs = (const DeScanRun *)s->scanout_runs->data;
    unsigned i;

    for (i = 0; i < s->scanout_runs->len; i++) {
        ad5m_twin_dram_touch(runs[i].addr, runs[i].len);
    }
}

static void de_update_irq(T113DeState *s)
{
    const uint32_t *m = de_mixer(s);

    qemu_set_irq(s->irq, (m[R_GLB_CTL] & R_GLB_CTL_FINISH_IRQ_EN_MASK) &&
                         (m[R_GLB_STATUS] & R_GLB_STATUS_FINISH_MASK));
}

static bool de_latch(uint32_t *to, const uint32_t *from, size_t len)
{
    if (!memcmp(to, from, len)) {
        return false;
    }
    memcpy(to, from, len);
    return true;
}

void t113_de_frame_start(T113DeState *s)
{
    uint32_t *m = de_mixer(s);

    if (!(m[R_GLB_CTL] & R_GLB_CTL_RT_EN_MASK)) {
        t113_de_blank(s);
        return;
    }
    if (m[R_GLB_DBUFF] & 1) {
        bool changed;

        m[R_GLB_DBUFF] = 0;
        /* The first 16 bytes are control and status, not configuration. */
        changed = de_latch(s->active + 4, m + 4, DE_ACTIVE_LEN - 16);
        changed |= de_latch(s->active_scaler[DE_VI], &s->regs[DE_VSU / 4],
                            DE_SCALER_LEN);
        changed |= de_latch(s->active_scaler[DE_UI], &s->regs[DE_GSU / 4],
                            DE_SCALER_LEN);
        if (changed) {
            s->stale = true;
            s->redraw = true;
        }
    }
    if (s->blank) {
        s->blank = false;
        s->redraw = true;
    }
    de_select_fb(s);
    de_compose(s);
    de_count_scanout(s);
    m[R_GLB_STATUS] |= R_GLB_STATUS_FINISH_MASK;
    de_update_irq(s);
}

void t113_de_blank(T113DeState *s)
{
    if (s->blank) {
        return;
    }
    s->blank = true;
    de_select_fb(s);
    memset(s->fb, 0, FB_BYTES);
    de_publish(s, 0, AD5M_FB_HEIGHT - 1);
}

static void de_console_invalidate(void *opaque)
{
    T113DeState *s = opaque;

    qemu_console_update_full(s->con);
}

static const GraphicHwOps de_console_ops = {
    .invalidate = de_console_invalidate,
};

/* ---- Registers ---- */

static uint64_t t113_de_read(void *opaque, hwaddr offset, unsigned size)
{
    T113DeState *s = opaque;

    return extract32(s->regs[offset / 4], (offset & 3) * 8, size * 8);
}

static void t113_de_write(void *opaque, hwaddr offset, uint64_t value,
                          unsigned size)
{
    T113DeState *s = opaque;
    uint32_t *reg = &s->regs[offset / 4];

    switch (offset & ~3) {
    case DE_MIXER0 + A_GLB_STATUS:
        *reg &= ~((uint32_t)value << ((offset & 3) * 8));
        de_update_irq(s);
        return;
    default:
        *reg = deposit32(*reg, (offset & 3) * 8, size * 8, value);
        break;
    }
    if ((offset & ~3) == DE_MIXER0 + A_GLB_CTL) {
        de_update_irq(s);
    }
}

static const MemoryRegionOps t113_de_ops = {
    .read = t113_de_read,
    .write = t113_de_write,
    .endianness = DEVICE_LITTLE_ENDIAN,
    .valid.min_access_size = 1,
    .valid.max_access_size = 4,
};

static void de_iommu_unmap(IOMMUNotifier *n, IOMMUTLBEntry *entry)
{
    T113DeState *s = container_of(n, T113DeState, iommu_notifier);

    s->stale = true;
    s->redraw = true;
}

static void t113_de_reset(DeviceState *dev)
{
    T113DeState *s = T113_DE(dev);

    memset(s->regs, 0, sizeof(s->regs));
    memset(s->active, 0, sizeof(s->active));
    memset(s->active_scaler, 0, sizeof(s->active_scaler));
    s->stale = true;
    s->redraw = true;
    s->blank = false;
    de_update_irq(s);
}

static void t113_de_realize(DeviceState *dev, Error **errp)
{
    T113DeState *s = T113_DE(dev);

    if (!s->dma_mr) {
        error_setg(errp, "t113-de: dma-memory is not set");
        return;
    }
    address_space_init(&s->dma_as, s->dma_mr, "t113-de");
    if (memory_region_is_iommu(s->dma_mr)) {
        iommu_notifier_init(&s->iommu_notifier, de_iommu_unmap,
                            IOMMU_NOTIFIER_UNMAP, 0, UINT32_MAX, 0);
        if (memory_region_register_iommu_notifier(s->dma_mr,
                                                  &s->iommu_notifier, errp)) {
            return;
        }
    }
    s->own_fb = g_malloc0(FB_BYTES);
    s->con = qemu_graphic_console_create(dev, 0, &de_console_ops, s);
    de_select_fb(s);
    ad5m_boot_stage_init();
    ad5m_dram_sample_init();
    if (s->boot_logo) {
        ad5m_boot_logo_load(s->boot_logo, errp);
    }
}

static void t113_de_init(Object *obj)
{
    T113DeState *s = T113_DE(obj);

    s->dirty_runs = g_array_new(false, false, sizeof(DeDirtyRun));
    s->scanout_runs = g_array_new(false, false, sizeof(DeScanRun));
    memory_region_init_io(&s->iomem, obj, &t113_de_ops, s, TYPE_T113_DE,
                          DE_SIZE);
    sysbus_init_mmio(SYS_BUS_DEVICE(obj), &s->iomem);
    object_property_add_uint64_ptr(obj, "frames", &s->frames,
                                   OBJ_PROP_FLAG_READ);
    object_property_add_uint64_ptr(obj, "rows-composed", &s->rows_composed,
                                   OBJ_PROP_FLAG_READ);
    object_property_add_uint64_ptr(obj, "rows-changed", &s->rows_changed,
                                   OBJ_PROP_FLAG_READ);
    sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq);
}

static void t113_de_finalize(Object *obj)
{
    T113DeState *s = T113_DE(obj);

    g_array_free(s->dirty_runs, true);
    g_array_free(s->scanout_runs, true);
}

static int t113_de_post_load(void *opaque, int version_id)
{
    T113DeState *s = opaque;

    s->stale = true;
    s->redraw = true;
    s->loaded = true;
    return 0;
}

static const VMStateDescription vmstate_t113_de = {
    .name = TYPE_T113_DE,
    .version_id = 1,
    .minimum_version_id = 1,
    .post_load = t113_de_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_UINT32_ARRAY(regs, T113DeState, DE_SIZE / 4),
        VMSTATE_UINT32_ARRAY(active, T113DeState, DE_ACTIVE_LEN / 4),
        VMSTATE_UINT32_2DARRAY(active_scaler, T113DeState, DE_CHANNELS,
                               DE_SCALER_LEN / 4),
        VMSTATE_BOOL(blank, T113DeState),
        VMSTATE_END_OF_LIST()
    },
};

static const Property t113_de_properties[] = {
    DEFINE_PROP_LINK("dma-memory", T113DeState, dma_mr, TYPE_MEMORY_REGION,
                     MemoryRegion *),
    /* bootlogo.bmp of the first eMMC partition; see boot-logo.c */
    DEFINE_PROP_STRING("boot-logo", T113DeState, boot_logo),
};

static void t113_de_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->realize = t113_de_realize;
    dc->vmsd = &vmstate_t113_de;
    device_class_set_legacy_reset(dc, t113_de_reset);
    device_class_set_props(dc, t113_de_properties);
    set_bit(DEVICE_CATEGORY_DISPLAY, dc->categories);
    /* Created by the SoC only. */
    dc->user_creatable = false;
}

static const TypeInfo t113_de_types[] = {
    {
        .name = TYPE_T113_DE,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113DeState),
        .instance_init = t113_de_init,
        .instance_finalize = t113_de_finalize,
        .class_init = t113_de_class_init,
    },
};
DEFINE_TYPES(t113_de_types)
