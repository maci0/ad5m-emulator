/*
 * For a board of ad5m-mcus: a tick of SysTick every PERIOD clocks, in which it
 * notes how late it is, works, and goes back to the idle loop of Klipper. Two
 * boards tick at nearly the same time. Which of them goes first is up to their
 * leads, and shows in the times. repeat.test.ts puts the numbers and the work
 * behind it. Assembled as said in tlb.S, with -mcpu=cortex-m4.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .syntax unified
    .thumb
    .equ    LOG, 0x20000200
vectors:
    .word   0x20002000
    .word   0x08000001 + (reset - vectors)
    .fill   13, 4, 0
    .word   0x08000001 + (tick - vectors)
period:                             /* 0x40: PERIOD - 1 */
    .word   0
start:                              /* 0x44: loops before the first period */
    .word   0
before:                             /* 0x48: loops before the clock is read */
    .word   0
after:                              /* 0x4c: loops after it */
    .word   0
rounds:                             /* 0x50 */
    .word   0

reset:
    ldr     r0, =0xe0001000         /* DWT */
    ldr     r5, =0xe000e010         /* SysTick */
    mov.w   r4, #0x20000000
    ldr     r7, =0x40010808         /* the input of port A */
    movs    r1, #1
    str     r1, [r0]
    ldr     r1, period
    str     r1, [r5, #4]
    ldr     r1, start
1:  subs    r1, r1, #1
    bne     1b
    str     r1, [r5, #8]
    str     r1, [r4]
    movs    r1, #7
    str     r1, [r5]
    add.w   r6, r4, #0x100
    movs    r3, #255
    strb    r3, [r6, #8]
2:  bl      poll
    ldrsb.w r3, [r6, #8]
    cmp     r3, #0
    bne     2b
poll:
    cpsie   i
    nop
    cpsid   i
    bx      lr

tick:
    ldr     r2, [r5, #8]
    ldr     r1, [r4]
    ldr     r3, rounds
    cmp     r1, r3
    bhs     4f
    ldr     r3, =LOG
    str     r2, [r3, r1, lsl #2]
    adds    r1, r1, #1
    str     r1, [r4]
    ldr     r1, before
2:  subs    r1, r1, #1
    bne     2b
    ldr     r2, [r0, #4]            /* all insns so far are booked here */
    ldr     r1, after
3:  subs    r1, r1, #1
    bne     3b
    b.w     work
4:  movs    r1, #0                  /* no more ticks */
    str     r1, [r5]
    bx      lr
    .ltorg
    .balign 0x400
work:                               /* ends with bx lr */
