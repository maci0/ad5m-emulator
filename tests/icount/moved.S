/*
 * The fill loop of patch 0210 in a page that is reached at another address than
 * the one where it was translated.
 *
 * P1 and P2 are two copies of the loop, a MiB apart. X, a virtual address, is
 * first P1, and the loop runs there. Then the second half of P1 is changed: in
 * the place of its last store it counts the rounds in r4. The first half, a
 * block of its own, keeps its translation. X becomes P2, runs once, and P1 runs
 * at Y. Prints on UART3 R if each round was counted, W if not: then the code
 * at X was looked at.
 *   arm-none-eabi-as -march=armv7ve -o moved.o moved.S
 *   arm-none-eabi-objcopy -O binary moved.o moved.bin
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    .arch_extension virt
    .syntax unified
    .equ    TABLE, 0x43000000
    .equ    P1, 0x42000000
    .equ    P2, 0x42100000
    .equ    X, 0x90300000            /* of the four no two share an entry of the TLB */
    .equ    Y, 0xa0500000
    .equ    TO, 0x44700000
    .equ    COUNT, 200
    .equ    SECTION, 0x0c0e         /* full access, normal memory */
start:
    adr     r0, svc                 /* started with -kernel in Hyp mode */
    msr     elr_hyp, r0
    mov     r0, #0x1d3
    msr     spsr_cxsf, r0
    eret
svc:
    ldr     r4, =P1
    bl      copy
    ldr     r4, =P2
    bl      copy

    ldr     r0, =TABLE              /* flat, all as sections */
    ldr     r1, =SECTION
    mov     r2, #0
1:  orr     r3, r1, r2, lsl #20
    str     r3, [r0, r2, lsl #2]
    add     r2, r2, #1
    cmp     r2, #4096
    bne     1b
    ldr     r2, =P1 | SECTION
    ldr     r3, =TABLE + (X >> 18)
    str     r2, [r3]
    ldr     r3, =TABLE + (Y >> 18)
    str     r2, [r3]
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

    ldr     r5, =X
    bl      fill
    ldr     r4, =P1
    ldr     r1, =0x3401             /* adds r4, #1 */
    strh    r1, [r4, #36]
    mcr     p15, 0, r1, c7, c5, 0   /* ICIALLU */
    ldr     r2, =P2 | SECTION
    ldr     r3, =TABLE + (X >> 18)
    str     r2, [r3]
    dsb
    mcr     p15, 0, r1, c8, c7, 0
    dsb
    isb
    ldr     r5, =X
    bl      fill
    ldr     r5, =Y
    bl      fill

    ldr     r0, =0x02500c00         /* UART3 */
    cmp     r4, #COUNT - 1
    moveq   r1, #'R'
    movne   r1, #'W'
    str     r1, [r0]
2:  wfi
    b       2b

/* Rounds counted in r4 */
fill:
    ldr     r0, =TO
    ldr     r1, =0x55aa55aa
    ldr     r3, =COUNT
    mov     r4, #0
    orr     r5, r5, #1
    bx      r5
copy:
    adr     r0, loop
    mov     r1, #11
1:  ldr     r2, [r0], #4
    str     r2, [r4], #4
    subs    r1, r1, #1
    bne     1b
    bx      lr
    .ltorg
    .balign 4
    .thumb
loop:
    adds    r2, r0, #4
    str     r1, [r0]
    adds    r0, r2, #4
    str     r1, [r2]
    adds    r2, r0, #4
    str     r1, [r0]
    adds    r0, r2, #4
    str     r1, [r2]
    str     r1, [r0]
    adds    r0, #4
    subs    r3, #1
    str     r1, [r0]
    cmp     r3, #0
    it      gt
    addgt   r0, #4
    ble     1f
    str     r1, [r0]
    adds    r0, #4
    str     r1, [r0]                /* offset 36 */
    adds    r0, #4
    b       loop
1:  bx      lr
