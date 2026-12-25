/*
 * The guest of stick.test.ts: works through a list of USB requests to the
 * stick in the front port (EHCI1) and notes when and how each one ended.
 * No interrupts, no MMU, one CPU. It polls memory, so the count of its looks
 * shows a difference of a few instructions in the end of a request.
 *
 * arm-none-eabi-gcc -mcpu=cortex-a7 -marm -O1 -ffreestanding -nostdlib \
 *     -Wl,--section-start=.start=0x41000000,-Ttext=0x41000010,--build-id=none \
 *     -o stick-guest.elf stick-guest.c
 * arm-none-eabi-objcopy -O binary stick-guest.elf stick-guest.bin
 * base64 -w 76 stick-guest.bin > stick-guest.b64
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
typedef unsigned int u32;
typedef unsigned char u8;

#define REG(a)      (*(volatile u32 *)(a))
#define UART3       0x02500c00
#define EHCI        0x04200000
#define USBCMD      REG(EHCI + 0x10)
#define USBSTS      REG(EHCI + 0x14)
#define ASYNCLIST   REG(EHCI + 0x28)
#define CONFIGFLAG  REG(EHCI + 0x50)
#define PORTSC      REG(EHCI + 0x54)

#define LIST        0x42000000      /* count, then struct op */
#define NOTES       0x43000000      /* struct note for each op */
#define RING        0x43100000

/* Layout shared with stick.test.ts */
enum { SCSI, WAIT, FILL, CLASS_RESET, PORT_RESET, REPLUG, POKE };

struct op {
    u32 kind, len, in, buf;
    u32 part;           /* bytes in a qTD, which can span 5 pages */
    u32 cdb_len;
    u32 cancel;         /* clocks of 24 MHz after which to give up, or 0 */
    u32 letter;         /* for the serial line, in a wait of letter_at */
    u8 cdb[16];
    u32 letter_at;      /* clocks; the controller has to see the list first */
    u32 pad[3];
};

struct note {
    u32 clock, looks, left, status, residue, sum, late, pad;
};

struct qtd {
    volatile u32 next, alt, token, page[5];
    u32 pad[8];
};

struct qh {
    volatile u32 next, chr, cap, cur, qnext, qalt, token, page[5];
    u32 pad[20];
};

#define HEAD    ((struct qh *)RING)
#define OUT2    (HEAD + 1)
#define IN1     (HEAD + 2)
#define EP0     (HEAD + 3)
#define QTD     ((struct qtd *)(RING + 0x1000))
#define NONE    (QTD + 0)               /* never active: end of a short read */
#define CBW     ((volatile u8 *)(RING + 0x3000))
#define CSW     ((volatile u32 *)(RING + 0x3100))
#define SETUP   ((volatile u32 *)(RING + 0x3200))

enum { PID_OUT, PID_IN, PID_SETUP };
#define ACTIVE  0x80
#define HALTED  0x40
/* In the answer of run() */
#define GAVE_UP 0x100
#define PULLED  0x200

static u32 looks, letter, letter_at;

void __attribute__((naked, section(".start"))) _start(void)
{
    __asm__("mov sp, #0x43000000\n b go");
}

static u32 clock(void)
{
    u32 lo, hi;

    __asm__ volatile("isb\n mrrc p15, 0, %0, %1, c14" : "=r"(lo), "=r"(hi));
    return lo;
}

static void wait(u32 clocks)
{
    u32 from = clock();

    while (clock() - from < clocks) {
        for (volatile u32 i = 0; i < 100; i++) {
        }
    }
}

static void put(u32 c)
{
    REG(UART3) = c;
}

static void qtd_set(struct qtd *t, struct qtd *next, u32 pid, u32 buf, u32 len)
{
    t->next = next ? (u32)next : 1;
    t->alt = (u32)NONE;
    t->page[0] = buf;
    for (int i = 1; i < 5; i++) {
        t->page[i] = (buf & ~0xfffu) + i * 0x1000;
    }
    t->token = len << 16 | 3 << 10 | pid << 8 | ACTIVE;
}

static void unlink_and_link(struct qh *q)
{
    struct qh *before = q - 1;

    before->next = q->next;
    USBSTS = 0x20;
    USBCMD = USBCMD | 0x40;
    while (!(USBSTS & 0x20)) {
    }
    USBSTS = 0x20;
    q->cur = 0;
    q->qnext = 1;
    q->qalt = 1;
    q->token = 0;
    before->next = (u32)q | 2;
}

/* Returns the errors, and in *left the bytes that were not transferred. */
static u32 run(struct qh *q, struct qtd *first, u32 count, u32 cancel,
               u32 *left)
{
    u32 from = clock(), errors = 0;

    q->cur = 0;
    q->qalt = 1;
    q->token = 0;
    q->qnext = (u32)first;      /* last: the controller may look at any time */
    for (u32 i = 0; i < count; i++) {
        while (first[i].token & ACTIVE) {
            /* A look at the clock costs the host far more than the rest. */
            if (++looks & 1023) {
                continue;
            }
            if (letter && clock() - from > letter_at) {
                put(letter);
                letter = 0;
            }
            /* 5 s, more than any test holds a request back */
            if (clock() - from > (cancel ? cancel : 120000000)) {
                errors = GAVE_UP;
                goto out;
            }
            if (PORTSC & 2) {               /* the connection changed */
                errors = PULLED;
                goto out;
            }
        }
        if (first[i].token & 0x7c || first[i].token >> 16 & 0x7fff) {
            errors = first[i].token & 0x7c;
            break;              /* the rest stays active and is not done */
        }
    }
out:
    if (left) {
        *left = 0;
        for (u32 i = 0; i < count; i++) {
            *left += first[i].token >> 16 & 0x7fff;
        }
    }
    if (errors) {
        unlink_and_link(q);
    }
    return errors;
}

static u32 control(u32 word0, u32 word1)
{
    SETUP[0] = word0;
    SETUP[1] = word1;
    qtd_set(QTD + 1, QTD + 2, PID_SETUP, (u32)SETUP, 8);
    qtd_set(QTD + 2, 0, PID_IN, 0, 0);
    QTD[2].token |= 1u << 31;
    return run(EP0, QTD + 1, 2, 0, 0);
}

static void port_reset(void)
{
    while (!(PORTSC & 1)) {
    }
    PORTSC = 0x1100;            /* power, reset */
    wait(24000);
    PORTSC = 0x1000;
    while (!(PORTSC & 4)) {
    }
    PORTSC = 0x1006;            /* clears the change of the connection */
    control(0x00010900, 0);     /* SET_CONFIGURATION 1 */
}

static u32 sum(u32 buf, u32 len)
{
    u32 s = len;

    for (u32 i = 0; i < len; i += 4) {
        s = s * 31 + REG(buf + i);
    }
    return s;
}

static void scsi(struct op *o, struct note *n, u32 tag)
{
    u32 count = 0, errors;

    CBW[0] = 'U', CBW[1] = 'S', CBW[2] = 'B', CBW[3] = 'C';
    for (int i = 0; i < 4; i++) {
        CBW[4 + i] = tag >> 8 * i;
        CBW[8 + i] = o->len >> 8 * i;
        CSW[i] = 0;
    }
    CBW[12] = o->in << 7;
    CBW[13] = 0;
    CBW[14] = o->cdb_len;
    for (int i = 0; i < 16; i++) {
        CBW[15 + i] = o->cdb[i];
    }
    letter = o->letter;
    letter_at = o->letter_at;
    qtd_set(QTD + 1, 0, PID_OUT, (u32)CBW, 31);
    errors = run(OUT2, QTD + 1, 1, 0, 0);
    if (errors) {
        n->status = errors | 0x10000;
        return;
    }
    for (u32 at = 0; at < o->len; at += o->part) {
        u32 len = o->len - at < o->part ? o->len - at : o->part;

        count++;
        qtd_set(QTD + count, at + len < o->len ? QTD + count + 1 : 0,
                o->in ? PID_IN : PID_OUT, o->buf + at, len);
    }
    if (count) {
        errors = run(o->in ? IN1 : OUT2, QTD + 1, count, o->cancel,
                     &n->left);
        if (errors) {
            n->status = errors | 0x20000;
            return;
        }
    }
    qtd_set(QTD + 1, 0, PID_IN, (u32)CSW, 13);
    errors = run(IN1, QTD + 1, 1, o->cancel, 0);
    if (errors) {
        n->status = errors | 0x30000;
        return;
    }
    n->status = CSW[3] & 0xff;
    n->residue = CSW[2];
    if (CSW[0] != 0x53425355 || CSW[1] != tag) {
        n->status |= 0x40000;
    }
}

void go(void)
{
    u32 count = REG(LIST);
    struct op *ops = (struct op *)(LIST + 64);
    struct note *notes = (struct note *)NOTES;
    static const u32 chr[] = { 0x8000, 2 << 8, 1 << 8, 0 };

    for (int i = 0; i < 4; i++) {
        HEAD[i].next = (u32)(HEAD + (i + 1) % 4) | 2;
        HEAD[i].chr = chr[i] | (i < 3 ? 512 : 64) << 16 | 0x6000;
        HEAD[i].cap = 1u << 30;
        HEAD[i].cur = 0;
        HEAD[i].qnext = 1;
        HEAD[i].qalt = 1;
        HEAD[i].token = i ? 0 : HALTED;
    }
    NONE->next = NONE->alt = 1;
    NONE->token = 0;
    CONFIGFLAG = 1;
    ASYNCLIST = (u32)HEAD;
    USBCMD = 0x00080021;        /* run, asynchronous list */
    port_reset();

    for (u32 i = 0; i < count; i++) {
        struct op *o = ops + i;
        struct note *n = notes + i;

        switch (o->kind) {
        case SCSI:
            scsi(o, n, 0x1000 + i);
            break;
        case WAIT:
            if (o->letter) {
                put(o->letter);
            }
            wait(o->len);
            break;
        case FILL:
            for (u32 at = 0; at < o->len; at += 4) {
                REG(o->buf + at) = (o->buf + at) * 2654435761u;
            }
            break;
        case POKE:
            for (int b = 0; b < 16; b++) {
                *(volatile u8 *)(o->buf + b) = o->cdb[b];
            }
            break;
        case CLASS_RESET:
            n->status = control(0x0000ff21, 0);
            break;
        case REPLUG:            /* the host pulls the stick and plugs it in */
            while (!(PORTSC & 2)) {
            }
            /* fall through */
        case PORT_RESET:
            port_reset();
            break;
        }
        n->clock = clock();
        n->looks = looks;
        n->sum = o->kind == SCSI && o->in ? sum(o->buf, o->len) : 0;
    }
    /* What came into the buffers after their request ended */
    for (u32 i = 0; i < count; i++) {
        struct op *o = ops + i;

        notes[i].late = o->kind == SCSI && o->in ? sum(o->buf, o->len) : 0;
    }
    put('D');
    for (;;) {
        __asm__("wfi");
    }
}
