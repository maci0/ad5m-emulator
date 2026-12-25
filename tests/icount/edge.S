/*
 * The delay loop of patch 0211 with the first word of a function alone at the
 * end of a page. The word after the first branch says what is tried:
 *
 * 0: all pages stay as they are, the loop runs to its end.
 * 1: the page of `wait` is made execute-never, 2: that of `second`. The next page,
 *    with the rest of the function, is not touched and has been run before. The
 *    branch to the function must abort in the first round.
 *
 * Prints on UART3, each as eight hexadecimal digits and a space: IFAR (0 without
 * an abort), PMCCNTR and CNTPCT from the start of the loop to its end or the abort,
 * the time that the loop has seen last, and the four words below the stack pointer.
 * PMCCNTR counts ns, which is instructions at -icount shift=0 and 1008 MHz.
 *   arm-none-eabi-as -march=armv7ve -o edge.o edge.S
 *   arm-none-eabi-objcopy -O binary edge.o edge.bin
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    .arch_extension virt
    .syntax unified
    .equ    TABLE, 0x43000000
    .equ    PAGES, 0x43010000       /* of the MiB at X */
    .equ    COPY, 0x42000000
    .equ    X, 0x90000000           /* away from all sections */
    .equ    LOOP, X + 0x100
    .equ    WAIT, X + 0x1ffc
    .equ    SECOND, X + 0x3ffc
    .equ    STACK, 0x44020800       /* no entry of the TLB in common with X */
    .equ    SECTION, 0x0c0e         /* full access, normal memory */
    .equ    SMALL, 0x003e           /* the same for 4 KiB */
    .equ    TICKS, 24000            /* 1 ms */
start:
    b       1f
what:
    .word   0
1:  mov     r0, #3
    mcr     p15, 4, r0, c14, c1, 0  /* CNTHCTL: CNTPCT is free */
    adr     r0, svc                 /* started with -kernel in Hyp mode */
    msr     elr_hyp, r0
    mov     r0, #0x1d3
    msr     spsr_cxsf, r0
    eret
svc:
    adr     r0, vectors
    mcr     p15, 0, r0, c12, c0, 0  /* VBAR */
    adrl    r0, pages
    ldr     r1, =COPY
    mov     r2, #0x5000
1:  ldr     r3, [r0], #4
    str     r3, [r1], #4
    subs    r2, r2, #4
    bne     1b

    ldr     r0, =TABLE              /* flat, all as sections */
    ldr     r1, =SECTION
    mov     r2, #0
1:  orr     r3, r1, r2, lsl #20
    str     r3, [r0, r2, lsl #2]
    add     r2, r2, #1
    cmp     r2, #4096
    bne     1b
    ldr     r1, =PAGES
    orr     r3, r1, #1
    ldr     r2, =TABLE + (X >> 18)
    str     r3, [r2]
    ldr     r3, =COPY | SMALL
    mov     r2, #5
1:  str     r3, [r1], #4
    add     r3, r3, #0x1000
    subs    r2, r2, #1
    bne     1b
    mov     r1, #0
    mcr     p15, 0, r1, c2, c0, 2   /* TTBCR */
    mcr     p15, 0, r0, c2, c0, 0   /* TTBR0 */
    mov     r1, #1
    mcr     p15, 0, r1, c3, c0, 0   /* DACR */
    mcr     p15, 0, r1, c8, c7, 0   /* TLBIALL */
    mrc     p15, 0, r1, c1, c0, 0
    orr     r1, r1, #1
    mcr     p15, 0, r1, c1, c0, 0   /* the MMU on */
    isb
    mov     r1, #1
    mcr     p15, 0, r1, c9, c12, 0  /* PMCR.E */
    mov     r1, #0x80000000
    mcr     p15, 0, r1, c9, c12, 1  /* PMCNTENSET: PMCCNTR */

    ldr     sp, =STACK              /* once, so that all pages are known */
    ldr     r7, =LOOP
    mov     r6, #240
    adr     r8, 1f
    mrrc    p15, 0, r5, r1, c14     /* CNTPCT */
    bx      r7

1:  ldr     r0, what
    cmp     r0, #0
    beq     2f
    ldr     r1, =WAIT
    ldr     r2, =PAGES + 4
    cmp     r0, #2
    ldreq   r1, =SECOND
    ldreq   r2, =PAGES + 12
    ldr     r3, [r2]
    orr     r3, r3, #1              /* XN */
    str     r3, [r2]
    dsb
    mcr     p15, 0, r1, c8, c7, 1   /* TLBIMVA, that page only */
    dsb
    isb
2:  ldr     r1, =WAIT   /* all but code as data again */
    ldr     r2, [r1]
    ldr     r2, [r1, #12]
    ldr     r1, =SECOND
    ldr     r2, [r1]
    ldr     r2, [r1, #12]
    mov     r0, #0
    str     r0, [sp, #-16]
    str     r0, [sp, #-12]
    str     r0, [sp, #-8]
    str     r0, [sp, #-4]
    str     r0, [sp]
    mov     r4, #0
    ldr     r6, =TICKS
    adr     r8, ended
    isb
    mrrc    p15, 0, r5, r1, c14
    mrc     p15, 0, r9, c9, c13, 0  /* PMCCNTR */
    bx      r7

    .balign 32
vectors:
    b       bad
    b       bad
    b       bad
    b       aborted                 /* 0x0c: prefetch abort */
bad:
    mov     r10, #0
    mvn     r11, #0
    b       say
aborted:
    mrc     p15, 0, r10, c9, c13, 0
    mrc     p15, 0, r11, c6, c0, 2  /* IFAR */
    b       say
ended:
    mrc     p15, 0, r10, c9, c13, 0
    mov     r11, #0
say:
    isb
    mrrc    p15, 0, r2, r3, c14
    sub     r10, r10, r9
    sub     r2, r2, r5
    ldr     r12, =STACK
    ldr     r9, =0x02500c00         /* UART3 */
    mov     r4, r11
    bl      word
    mov     r4, r10
    bl      word
    mov     r4, r2
    bl      word
    ldr     r4, [r12]
    cmp     r4, #0
    subne   r4, r4, r5
    bl      word
    ldr     r4, [r12, #-16]
    bl      word
    ldr     r4, [r12, #-12]
    bl      word
    ldr     r4, [r12, #-8]
    bl      word
    ldr     r4, [r12, #-4]
    bl      word
1:  wfi
    b       1b
word:
    mov     r3, #8
1:  ror     r4, r4, #28
    and     r0, r4, #15
    cmp     r0, #10
    addlo   r0, r0, #'0'
    addhs   r0, r0, #'a' - 10
    str     r0, [r9]
    subs    r3, r3, #1
    bne     1b
    mov     r0, #' '
    str     r0, [r9]
    bx      lr
    .ltorg

    .balign 0x1000, 0
pages:                              /* copied to COPY, run at X */
    .org    pages + LOOP - X
loop:
    mov     r0, sp
    bl      wait
    cmp     r0, #0
    ldreq   r3, [sp]
    movne   r3, #0
    sub     r3, r3, r5
    cmp     r3, r6
    bcs     1f
    b       loop
1:  bx      r8
read:
    isb
    mrrc    p15, 0, r0, r1, c14
    bx      lr

    .org    pages + WAIT - X
wait:
    ldr     r3, p1
    ldr     r3, [r3]                /* the next page */
    cmp     r3, #0
    beq     2f
    push    {r4, lr}
    mov     r4, r0
    ldr     r3, [r3]
    blx     r3
    str     r0, [r4]
    mov     r0, #0
    pop     {r4, pc}
2:  mvn     r0, #0
    bx      lr
p1: .word   X + p2 - pages
p2: .word   X + p3 - pages
p3: .word   SECOND

    .org    pages + SECOND - X
second:
    ldr     r3, p4
    push    {r4, lr}                /* the next page */
    ldr     r3, [r3]
    blx     r3
    pop     {r4, pc}
p4: .word   X + p5 - pages
p5: .word   X + read - pages
    .org    pages + 0x5000
