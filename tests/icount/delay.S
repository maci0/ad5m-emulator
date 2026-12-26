/*
 * The delay loop of patch 0211, which waits for CNTPCT through two function
 * pointers, run by SVC mode below Hyp mode. The word after the first branch
 * says what is tried. Prints on UART3 R for right, W for wrong.
 *
 * 0: the loop is translated at its own address and then runs at the same place
 *    plus MOVE. A timer interrupts it to Hyp mode 300 times. The return
 *    addresses on its stack must be those of the place where it runs.
 * 1: CNTHCTL.PL1PCTEN is 0, so each read of CNTPCT is a trap to Hyp mode, which
 *    hands out a count of its own. What the loop has stored must be the last
 *    count that it was given.
 *   arm-none-eabi-as -march=armv7ve -o delay.o delay.S
 *   arm-none-eabi-objcopy -O binary delay.o delay.bin
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    .arch_extension virt
    .equ    GICD, 0x03021000
    .equ    GICC, 0x03022000
    .equ    TABLE, 0x43000000
    .equ    STACK, 0x44000800
    .equ    HYP_STACK, 0x44102000
    .equ    MOVE, 0x40000000
    .equ    SECTION, 0x0c0e         /* full access, normal memory */
    .equ    TIMES, 300
start:
    b       1f
what:
    .word   0
1:  adr     r0, vectors
    mcr     p15, 4, r0, c12, c0, 0  /* HVBAR */
    ldr     sp, =HYP_STACK
    ldr     r0, what
    eor     r0, r0, #1
    orr     r0, r0, #2
    mcr     p15, 4, r0, c14, c1, 0  /* CNTHCTL */
    mov     r0, #0x10               /* interrupts go to Hyp mode */
    mcr     p15, 4, r0, c1, c1, 0   /* HCR.IMO */
    ldr     r1, =GICD
    ldr     r2, =GICC
    mov     r0, #1
    str     r0, [r1]                /* GICD_CTLR */
    mov     r3, #0x40000000         /* 30: the physical timer */
    str     r3, [r1, #0x100]        /* GICD_ISENABLER0 */
    mov     r3, #0xff
    str     r3, [r2, #4]            /* GICC_PMR */
    str     r0, [r2]                /* GICC_CTLR */
    adr     r0, svc
    msr     elr_hyp, r0
    mov     r0, #0x1d3
    msr     spsr_cxsf, r0
    eret

svc:
    ldr     sp, =STACK
    ldr     r0, =TABLE              /* all as sections: flat, */
    ldr     r1, =SECTION
    mov     r2, #0
1:  orr     r3, r1, r2, lsl #20
    str     r3, [r0, r2, lsl #2]
    add     r2, r2, #1
    cmp     r2, #4096
    bne     1b
    mov     r2, #0x400              /* and 1 GiB from 0x40000000 again */
2:  orr     r3, r1, r2, lsl #20
    add     r4, r0, #MOVE >> 18
    str     r3, [r4, r2, lsl #2]
    add     r2, r2, #1
    cmp     r2, #0x800
    bne     2b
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

    adrl    r0, first               /* absolute, as in the kernel */
    adrl    r1, second
    str     r1, [r0]
    str     r0, [r0, #4]
    adrl    r1, read
    str     r1, [r0, #8]
    add     r1, r0, #4
    adrl    r2, p2
    str     r1, [r2]
    add     r1, r0, #8
    str     r1, [r2, #4]

    ldr     r0, what
    cmp     r0, #0
    movne   r5, #0
    bne     3f
    mrrc    p15, 0, r5, r1, c14     /* here, for 0.1 ms */
    ldr     r6, =2400
    adr     r8, 3f
    b       loop
3:  mvn     r6, #0x80000000         /* and without an end */
    mov     r0, #0
    str     r0, [sp, #-4]
    str     r0, [sp, #-12]
    str     r0, [sp]
    ldr     r0, what
    cmp     r0, #0
    bne     loop
    mrrc    p15, 0, r5, r1, c14
    adrl    r0, loop
    add     r0, r0, #MOVE
    mov     r1, #1000
    mcr     p15, 0, r1, c14, c2, 0  /* CNTP_TVAL */
    mov     r1, #1
    mcr     p15, 0, r1, c14, c2, 1  /* CNTP_CTL */
    bx      r0

    .balign 32
vectors:
    b       bad
    b       bad
    b       bad
    b       bad
    b       bad
    b       trap                    /* 0x14: from a lower mode */
    b       irq                     /* 0x18 */
bad:
    mov     r1, #'X'
    b       say

irq:
    push    {r0-r4}
    ldr     r0, =STACK
    ldr     r1, [r0, #-4]
    adrl    r2, loop + 8
    cmp     r1, r2
    ldrne   r1, [r0, #-12]
    adrl    r2, wait + 32
    cmpne   r1, r2
    beq     wrong
    ldr     r3, =GICC
    ldr     r4, [r3, #12]           /* GICC_IAR */
    ldr     r1, times
    subs    r1, r1, #1
    str     r1, times
    beq     right
    add     r1, r1, #1000           /* another place in the loop */
    mcr     p15, 0, r1, c14, c2, 0
    isb
    str     r4, [r3, #16]           /* GICC_EOIR */
    pop     {r0-r4}
    eret

trap:
    push    {r2-r4}
    ldr     r2, =STACK
    ldr     r2, [r2]
    ldr     r3, count
    cmp     r2, r3
    bne     wrong
    add     r3, r3, #1
    str     r3, count
    cmp     r3, #TIMES
    beq     right
    mov     r0, r3
    mov     r1, #0
    mrs     r2, elr_hyp
    add     r2, r2, #4
    msr     elr_hyp, r2
    pop     {r2-r4}
    eret

wrong:
    mov     r1, #'W'
    b       say
right:
    mov     r1, #'R'
say:
    ldr     r0, =0x02500c00         /* UART3 */
    str     r1, [r0]
1:  wfi
    b       1b
times:
    .word   TIMES
count:
    .word   0
    .ltorg

    .balign 4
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

wait:
    ldr     r3, p2
    ldr     r3, [r3]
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

second:
    ldr     r3, p5
    push    {r4, lr}
    ldr     r3, [r3]
    blx     r3
    pop     {r4, pc}

read:
    isb
    mrrc    p15, 0, r0, r1, c14
    bx      lr
p2: .word   0
p5: .word   0

first:
    .word   0, 0, 0
