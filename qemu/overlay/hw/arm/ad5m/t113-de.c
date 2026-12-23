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

#define FB_BYTES        (AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4)

enum { DE_VI, DE_UI, DE_CHANNELS };

/* A layer decoded from the active registers. Not migrated. */
typedef struct DeLayer {
    bool visible;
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
    bool dirty[DE_MAX_PAGES];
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
    for (i = 0; i < pages; i++) {
        hwaddr xlat, len = DE_PAGE_SIZE;
        MemoryRegion *mr;

        mr = address_space_translate(&s->dma_as,
                                     (hwaddr)(first + i) << DE_PAGE_BITS,
                                     &xlat, &len, false,
                                     MEMTXATTRS_UNSPECIFIED);
        if (!memory_region_is_ram(mr) || len < DE_PAGE_SIZE) {
            l->mr[i] = NULL;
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
}

/* ---- Composition ---- */

/* One layer row, as premultiplied ARGB, for columns [0, w). */
static void de_layer_row(DeLayer *l, int row, uint32_t *out)
{
    const DeFormat *f;
    unsigned alpmod = FIELD_EX32(l->attr, LAY_ATTR, ALPMOD);
    uint32_t galpha = FIELD_EX32(l->attr, LAY_ATTR, ALPHA);
    bool premul = FIELD_EX32(l->attr, LAY_ATTR, ALPCTL) == 2;
    uint8_t buf[8192 * 4];
    const uint8_t *src;
    uint32_t start, len, first, last, p;
    bool contiguous = true;
    int x;

    if (l->attr & R_LAY_ATTR_FCOLOR_EN_MASK) {
        for (x = 0; x < l->w; x++) {
            out[x] = premultiply(l->fcolor);
        }
        return;
    }
    f = &de_formats[FIELD_EX32(l->attr, LAY_ATTR, FMT)];
    start = (l->base & (DE_PAGE_SIZE - 1)) + l->pitch * row;
    len = l->w * l->bpp;
    first = start >> DE_PAGE_BITS;
    last = (start + len - 1) >> DE_PAGE_BITS;
    for (p = first; p <= last; p++) {
        if (!l->mr[p] || l->host[p] != l->host[first] +
                                       (p - first) * DE_PAGE_SIZE) {
            contiguous = false;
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
        for (x = 0; x < l->w; x++) {
            uint32_t v = ldl_le_p(src + x * 4);

            out[x] = premul ? v : premultiply(v);
        }
        return;
    }
    for (x = 0; x < l->w; x++) {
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

/* One channel row after scaling. Higher layers replace lower ones. */
static void de_channel_row(DeChannel *c, int row, uint32_t *out, int width)
{
    static uint32_t line[8192], window[8192]; /* under the BQL */
    bool scaled = c->in_w != c->out_w;
    uint32_t *dst = scaled ? window : out;
    int dst_w = scaled ? c->in_w : width;
    int n, x;

    row = (int64_t)row * c->in_h / c->out_h;
    memset(dst, 0, dst_w * 4);
    for (n = 0; n < DE_LAYERS; n++) {
        DeLayer *l = &c->layer[n];
        int from, to;

        if (!l->visible || row < l->y || row >= l->y + l->h) {
            continue;
        }
        from = MAX(l->x, 0);
        to = MIN(l->x + l->w, dst_w);
        if (from < to) {
            de_layer_row(l, row - l->y, line);
            memcpy(dst + from, line + (from - l->x), (to - from) * 4);
        }
    }
    if (scaled) {
        for (x = 0; x < width; x++) {
            out[x] = window[(int64_t)x * c->in_w / c->out_w];
        }
    }
}

static void de_compose_row(T113DeState *s, int y, uint32_t *out)
{
    uint32_t acc[AD5M_FB_WIDTH], pipe[AD5M_FB_WIDTH];
    uint32_t ctl = s->active[R_BLD_FCOLOR_CTL];
    uint32_t bg = s->active[R_BLD_BKCOLOR] | 0xff000000;
    int out_w = MIN(size_w(s->active[R_BLD_OUTSIZE]), AD5M_FB_WIDTH);
    int p, x;

    if (y >= size_h(s->active[R_BLD_OUTSIZE])) {
        memset(out, 0, AD5M_FB_WIDTH * 4);
        return;
    }
    memset(acc, 0, sizeof(acc));
    for (p = 0; p < DE_PIPES; p++) {
        const uint32_t *r = &s->active[R_BLD_PIPE0 + p * 4];
        unsigned ch = extract32(s->active[R_BLD_ROUTE], p * 4, 4);
        uint32_t mode = p ? s->active[R_BLD_MODE0 + p - 1] : BLD_SRCOVER;
        int px = extract32(r[2], 0, 16);
        int py = y - (int)extract32(r[2], 16, 16);
        int w = MIN(size_w(r[1]), out_w - px);
        bool en = extract32(ctl, 8 + p, 1) && ch < DE_CHANNELS;

        /* The bottom fill colour is there even without a channel. */
        if (extract32(ctl, p, 1) && py >= 0 && py < size_h(r[1])) {
            for (x = 0; x < w; x++) {
                acc[px + x] = blend(premultiply(r[0]), acc[px + x],
                                    BLD_SRCOVER);
            }
        }
        if (!en || py < 0 || py >= size_h(r[1]) || w <= 0) {
            continue;
        }
        w = MIN(w, s->ch[ch].out_w);
        if (py >= s->ch[ch].out_h) {
            continue;
        }
        de_channel_row(&s->ch[ch], py, pipe, w);
        for (x = 0; x < w; x++) {
            if (mode == BLD_SRCOVER && pipe[x] >= 0xff000000) {
                acc[px + x] = pipe[x];
            } else {
                acc[px + x] = blend(pipe[x], acc[px + x], mode);
            }
        }
    }
    for (x = 0; x < out_w; x++) {
        out[x] = acc[x] >= 0xff000000 ? acc[x] :
                 blend(acc[x], bg, BLD_SRCOVER) | 0xff000000;
    }
    memset(out + out_w, 0, (AD5M_FB_WIDTH - out_w) * 4);
}

/* ---- Dirty tracking ---- */

/* The dirty bitmap has 1 KiB pages once a Cortex-M core is in the machine. */
static bool de_page_dirty(ram_addr_t start)
{
    ram_addr_t off;

    for (off = 0; off < DE_PAGE_SIZE; off += qemu_target_page_size()) {
        if (physical_memory_get_dirty_flag(start + off, DIRTY_MEMORY_VGA)) {
            return true;
        }
    }
    return false;
}

static void de_clear_run(ram_addr_t start, ram_addr_t len)
{
    physical_memory_test_and_clear_dirty(start, len, DIRTY_MEMORY_VGA, NULL);
}

/* Call fn for each contiguous run of dirty pages. */
static void de_for_dirty_runs(T113DeState *s,
                              void (*fn)(ram_addr_t start, ram_addr_t len))
{
    int ch, n;
    unsigned i, j;

    for (ch = 0; ch < DE_CHANNELS; ch++) {
        for (n = 0; n < DE_LAYERS; n++) {
            DeLayer *l = &s->ch[ch].layer[n];

            for (i = 0; l->visible && i < l->num_pages; i = j) {
                j = i + 1;
                if (!l->dirty[i]) {
                    continue;
                }
                while (j < l->num_pages && l->dirty[j] &&
                       l->ram[j] == l->ram[i] + (j - i) * DE_PAGE_SIZE) {
                    j++;
                }
                fn(l->ram[i], (j - i) * DE_PAGE_SIZE);
            }
        }
    }
}

/*
 * Collect the dirty pages of every layer before clearing any, because layers
 * may share pages.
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
    bool any = false;
    int ch, n;
    unsigned i;

    for (ch = 0; ch < DE_CHANNELS; ch++) {
        for (n = 0; n < DE_LAYERS; n++) {
            DeLayer *l = &s->ch[ch].layer[n];

            for (i = 0; l->visible && i < l->num_pages; i++) {
                l->dirty[i] = l->mr[i] && de_page_dirty(l->ram[i]);
                any |= l->dirty[i];
            }
        }
    }
    if (!any) {
        return false;
    }
    de_for_dirty_runs(s, de_clear_run);
    if (icount_enabled() && qemu_in_vcpu_thread()) {
        return true;
    }
    memory_global_after_dirty_log_sync();
    de_for_dirty_runs(s, physical_memory_dirty_bits_cleared);
    return true;
}

static bool de_row_dirty(DeLayer *l, int row)
{
    uint32_t start, p;

    if (!l->visible || !l->num_pages || row < 0 || row >= l->h) {
        return false;
    }
    start = (l->base & (DE_PAGE_SIZE - 1)) + l->pitch * row;
    for (p = start >> DE_PAGE_BITS;
         p <= (start + l->w * l->bpp - 1) >> DE_PAGE_BITS; p++) {
        if (l->dirty[p]) {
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
    bool dirty, drew, full;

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
            drawn += !!memcmp(row, row + 1, sizeof(row) - sizeof(*row));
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
    if (drew && drawn > 1 &&
        ad5m_twin_state()->boot_stage == AD5M_STAGE_USERSPACE) {
        ad5m_twin_set_stage(AD5M_STAGE_UI);
    }
}

/*
 * What the hardware reads for one frame, for the DRAM traffic of the twin. The
 * layers are behind the IOMMU, so each physically contiguous run counts once.
 */
static void de_count_scanout(T113DeState *s)
{
    int ch, n;
    unsigned i, j;

    for (ch = 0; ch < DE_CHANNELS; ch++) {
        for (n = 0; n < DE_LAYERS; n++) {
            DeLayer *l = &s->ch[ch].layer[n];

            for (i = 0; l->visible && i < l->num_pages; i = j) {
                MemoryRegion *mr = l->mr[i];

                j = i + 1;
                if (!mr || mr->container != get_system_memory()) {
                    continue;
                }
                while (j < l->num_pages && l->mr[j] == mr &&
                       l->ram[j] == l->ram[i] + (j - i) * DE_PAGE_SIZE) {
                    j++;
                }
                ad5m_twin_dram_touch(mr->addr + l->ram[i] -
                                     memory_region_get_ram_addr(mr),
                                     (j - i) * DE_PAGE_SIZE);
            }
        }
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
        .class_init = t113_de_class_init,
    },
};
DEFINE_TYPES(t113_de_types)
