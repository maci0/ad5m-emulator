/*
 * Prints on UART3 a dot, and 2 s of virtual time later whether a TLB entry of
 * before is still there: K for kept, E for evicted. An architecture may do
 * both. A machine that was saved in between has to print the same as one that
 * was not. Assembled as said in tlb.S; test_repeat.py holds the words.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    .equ    L1, 0x42000000
    .equ    L2, 0x42010000
    .equ    PAGES, 0x10000000       /* 8 MiB of 4 KiB pages */
    .equ    OLD, 0x43000000
    .equ    NEW, 0x43001000
start:                              /* loaded at 0x41000000 */
    ldr     r0, =L1                 /* all of memory as it is, in sections */
    ldr     r1, =0xc02
    mov     r2, #0
1:  str     r1, [r0, r2, lsl #2]
    add     r1, r1, #0x100000
    add     r2, r2, #1
    cmp     r2, #4096
    bne     1b
    add     r0, r0, #0x400          /* PAGES >> 20 << 2 */
    ldr     r1, =L2 + 1
    mov     r2, #8
2:  str     r1, [r0], #4
    add     r1, r1, #0x400
    subs    r2, r2, #1
    bne     2b
    ldr     r0, =L2                 /* each page shows OLD */
    ldr     r1, =OLD + 0x32
    mov     r2, #2048
3:  str     r1, [r0], #4
    subs    r2, r2, #1
    bne     3b
    ldr     r0, =OLD
    mov     r1, #'K'
    str     r1, [r0]
    ldr     r0, =NEW
    mov     r1, #'E'
    str     r1, [r0]
    mov     r0, #0
    mcr     p15, 0, r0, c2, c0, 2   /* TTBCR */
    ldr     r0, =L1
    mcr     p15, 0, r0, c2, c0, 0   /* TTBR0 */
    mov     r0, #1
    mcr     p15, 0, r0, c3, c0, 0   /* DACR: client of domain 0 */
    mcr     p15, 0, r0, c8, c7, 0
    mrc     p15, 0, r0, c1, c0, 0
    orr     r0, r0, #1
    mcr     p15, 0, r0, c1, c0, 0
    isb

    mov     r4, #8                  /* use all pages, flush, 8 times */
4:  ldr     r0, =PAGES
    mov     r1, #2048
5:  ldr     r2, [r0]
    add     r0, r0, #4096
    subs    r1, r1, #1
    bne     5b
    mcr     p15, 0, r1, c8, c7, 0
    subs    r4, r4, #1
    bne     4b

    ldr     r0, =PAGES
    ldr     r2, [r0]                /* the TLB has the page now */
    ldr     r4, =0x02500c00         /* UART3 */
    mov     r1, #'.'
    str     r1, [r4]
    ldr     r1, =1000000000         /* 2 s: the machine is saved in here */
6:  subs    r1, r1, #1
    bne     6b
    ldr     r3, =L2
    ldr     r1, =NEW + 0x32
    str     r1, [r3]
    dsb
    ldr     r2, [r0]
    str     r2, [r4]
9:  wfi
    b       9b
    .ltorg
