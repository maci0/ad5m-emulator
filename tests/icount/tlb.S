/*
 * Prints on UART3 whether a stale TLB entry is still there: K for kept, E for
 * evicted. An architecture may do both. With catchup=on the answer must be
 * the same in each run. In secure state it is E: a TLB of which little is used
 * gets smaller. In non-secure state, where Linux runs, it is K: that TLB never
 * has fewer than 4096 entries (patch 0186).
 *
 * It makes the TLB of QEMU large, uses little of it for 300 ms of virtual
 * time, changes the page table entry of a page without a flush, and reads 15
 * pages that share its place in a TLB of up to 128 entries. repeat.test.ts
 * holds the assembled words:
 *   arm-none-eabi-as -march=armv7ve -o tlb.o tlb.S
 *   arm-none-eabi-objcopy -O binary tlb.o tlb.bin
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

    mov     r4, #30                 /* 10 ms with few pages, flush, 30 times */
6:  ldr     r1, =5000000
7:  subs    r1, r1, #1
    bne     7b
    mcr     p15, 0, r1, c8, c7, 0
    subs    r4, r4, #1
    bne     6b

    ldr     r0, =PAGES
    ldr     r2, [r0]
    ldr     r3, =L2
    ldr     r1, =NEW + 0x32
    str     r1, [r3]
    dsb
    mov     r1, #15
    mov     r3, r0
8:  add     r3, r3, #0x80000        /* 128 pages */
    ldr     r2, [r3]
    subs    r1, r1, #1
    bne     8b
    ldr     r2, [r0]
    ldr     r4, =0x02500c00         /* UART3 */
    str     r2, [r4]
9:  wfi
    b       9b
    .ltorg
