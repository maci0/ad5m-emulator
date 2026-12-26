/*
 * The walk through a free list of the SLOB allocator, patch 0211.
 *
 * The loop of the kernel is copied to P1, where the helper knows it, and across
 * the end of a page, where it does not and each instruction runs.
 *
 * what = 0: both go through the same lists and have to leave the same registers,
 * flags and stack in the same time. The lists end at their tail, at an entry
 * that is large enough, and with an alignment.
 * what = 1: the second half of P1 is changed, it counts the rounds in ip. The
 * first half, a block of its own, keeps its translation. X, where P1 was, is now
 * P2 with the loop as it was, and P1 runs at Y. Each round has to be counted.
 *
 * Prints R or W on UART3.
 *   arm-none-eabi-as -march=armv7ve -o walk.o walk.S
 *   arm-none-eabi-objcopy -O binary walk.o walk.bin
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    .arch_extension virt
    .syntax unified
    .equ    TABLE, 0x43000000
    .equ    P1, 0x42000000
    .equ    P2, 0x42100000
    .equ    PLAIN, 0x42200fe0       /* the first 12 insns cross the page */
    .equ    LIST, 0x42400000
    .equ    STACK, 0x42500800
    .equ    SEEN, 0x42600000        /* 0x40 of each run */
    .equ    X, 0x90300000           /* of these no two share an entry of the TLB */
    .equ    Y, 0xa0500000
    .equ    ENTRIES, 500
    .equ    SECTION, 0x0c0e         /* full access, normal memory */
start:
    b       1f
what:
    .word   0
1:  adr     r0, svc                 /* started with -kernel in Hyp mode */
    msr     elr_hyp, r0
    mov     r0, #0x1d3
    msr     spsr_cxsf, r0
    eret
svc:
    ldr     r4, =P1
    bl      copy
    ldr     r4, =P2
    bl      copy
    ldr     r4, =PLAIN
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

    /* Entry i at 8 * (i + 1): size 3 and the next one, or the next one alone. */
    ldr     r0, =LIST + 8
    mov     r1, #1
1:  add     r2, r1, #1
    lsl     r2, r2, #2              /* in units of 16 bits */
    cmp     r1, #ENTRIES
    movge   r2, #0
    tst     r1, #1
    bne     2f
    cmp     r2, #0
    rsbne   r3, r2, #0
    strhne  r3, [r0]
    bne     3f
2:  mov     r3, #3
    strh    r3, [r0]
    strh    r2, [r0, #2]
3:  add     r0, r0, #8
    add     r1, r1, #1
    cmp     r1, #ENTRIES
    ble     1b

    ldr     r0, what
    cmp     r0, #0
    bne     moved

    mov     r10, #0                 /* tail, no alignment */
    mov     r11, #0
    bl      both
    mov     r11, #1                 /* tail, with an alignment */
    bl      both
    ldr     r0, =LIST + 8 * 301     /* an entry that is large enough */
    mov     r1, #200
    strh    r1, [r0]
    mov     r11, #0
    bl      both
    mov     r11, #1
    bl      both
    b       right

moved:
    mov     r11, #0
    ldr     r4, =X
    bl      run
    ldr     r4, =P1
    ldr     r1, =0xe28cc001         /* add ip, ip, #1 for mov ip, r5 */
    str     r1, [r4, #turn - loop]
    mcr     p15, 0, r1, c7, c5, 0   /* ICIALLU */
    ldr     r2, =P2 | SECTION
    ldr     r3, =TABLE + (X >> 18)
    str     r2, [r3]
    dsb
    mcr     p15, 0, r1, c8, c7, 0
    dsb
    isb
    ldr     r4, =X
    bl      run
    ldr     r4, =Y
    bl      run
    ldr     r1, =ENTRIES
    cmp     r12, r1
    bne     wrong
right:
    mov     r1, #'R'
    b       say
wrong:
    mov     r1, #'W'
say:
    ldr     r0, =0x02500c00         /* UART3 */
    str     r1, [r0]
2:  wfi
    b       2b

/* The same walk in P1 and in PLAIN; r11 as in the loop. */
both:
    ldr     r0, =SEEN + 0x100
    str     lr, [r0]
    ldr     r4, =P1
    bl      run
    ldr     r9, =SEEN
    bl      keep
    ldr     r4, =PLAIN
    bl      run
    ldr     r9, =SEEN + 0x40
    bl      keep
    ldr     r0, =SEEN
    mov     r1, #14
1:  ldr     r3, [r0, #0x40]
    ldr     r2, [r0], #4
    cmp     r2, r3
    bne     wrong
    subs    r1, r1, #1
    bne     1b
    ldr     r3, [r0, #0x40]         /* the time, one count of 24 MHz apart */
    ldr     r2, [r0]
    sub     r2, r2, r3
    add     r2, r2, #1
    cmp     r2, #2
    bhi     wrong
    ldr     r0, =SEEN + 0x100
    ldr     pc, [r0]

/* r0 to r8, r12, lr, flags, the word on the stack, r13; then the time */
keep:
    stmia   r9!, {r0-r8, r12}
    ldr     r0, =SEEN + 0x110
    ldmia   r0, {r1-r3}             /* lr, flags, time */
    ldr     r4, [sp, #8]
    stmia   r9!, {r1, r2, r4, sp}
    str     r3, [r9]
    bx      lr

/* Goes through the list with the loop at r4. */
run:
    ldr     r0, =SEEN + 0x120
    str     lr, [r0]
    ldr     sp, =STACK
    mov     r0, #0
    str     r0, [sp, #8]
    mov     r9, r4
    mrrc    p15, 0, r2, r3, c14     /* CNTPCT */
    ldr     r0, =SEEN + 0x124
    str     r2, [r0]
    mov     r0, #0
    mov     r1, #15
    mvn     r2, #15
    mov     r3, #0
    mov     r4, #0
    ldr     r5, =LIST + 8
    mov     r6, #0
    mov     r7, #0
    mov     r8, #100
    mov     r10, #0
    mov     r12, #0
    mov     lr, r9
    adr     r9, 1f
    bx      lr
1:  ldr     r9, =SEEN + 0x110
    str     lr, [r9]
    mrs     lr, cpsr
    str     lr, [r9, #4]
    push    {r2, r3}
    isb
    mrrc    p15, 0, r2, r3, c14
    ldr     r3, [r9, #0x14]
    sub     r2, r2, r3
    str     r2, [r9, #8]
    pop     {r2, r3}
    ldr     pc, [r9, #0x10]

copy:
    adr     r0, loop
    mov     r1, #(end - loop) / 4
1:  ldr     r2, [r0], #4
    str     r2, [r4], #4
    subs    r1, r1, #1
    bne     1b
    bx      lr
    .ltorg

/* As the kernel has it, but for the ends. */
loop:
    ldrsh   r6, [r5]
    cmp     r6, #1
    movlt   r6, #1
    cmp     r11, #0
    addne   r4, r5, r1
    andne   r4, r4, r2
    subne   r4, r4, r10
    subne   r7, r4, r5
    asrne   r7, r7, #1
    add     r0, r7, r8
    cmp     r6, r0
    blt     1f
    bx      r9
1:  mov     r0, r5
    str     r2, [sp, #8]
    bl      next
    ubfx    lr, r0, #0, #12
turn:
    mov     r12, r5
    cmp     lr, #0
    ldr     r2, [sp, #8]
    movne   r5, r0
    bne     loop
    bx      r9
next:
    ldrsh   r3, [r0]
    bic     r2, r0, #0xff0
    bic     r2, r2, #0xf
    cmp     r3, #0
    ldrshge r0, [r0, #2]
    rsblt   r3, r3, #0
    sxthlt  r0, r3
    add     r0, r2, r0, lsl #1
    bx      lr
end:
