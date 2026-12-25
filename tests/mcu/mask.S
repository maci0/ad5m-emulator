/*
 * For the case "tick_masked" of test-mcu.ts, whose bytes are in ticks.ts:
 *   arm-none-eabi-as -o mask.o mask.S
 *   arm-none-eabi-ld -Ttext=0x08000000 -e 0 -o mask.elf mask.o
 *   arm-none-eabi-objcopy -O binary mask.elf mask.bin
 *
 * An interrupt of higher priority comes between the entry of TIM4 and the first
 * insn of its handler, and masks interrupts. A burst of TIM4 is pending while
 * PRIMASK is set. TIM3 is started, due 4000 insns later, and round I unmasks
 * after a number of insns that grows by one with each round. If the insn that
 * unmasks is the last before TIM3 is due, TIM4 is entered and TIM3 goes first.
 * RESULT gets the ticks of each round, counted right after that insn.
 *
 * The tick at TICK is that of charge.S.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .syntax unified
    .cpu    cortex-m4
    .thumb
    .equ    TIM3, 0x40000400
    .equ    TIM4, 0x40000800
    .equ    STATE, 0x20000200       /* [24]: ticks, [28]: 1 at the end */
    .equ    RESULT, 0x20000400
    .equ    ROUNDS, 128
    .equ    TICK, 0x08000400

vectors:
    .word   0x20002000, reset + 1
    .rept   43
    .word   fault + 1
    .endr
    .word   tim3 + 1                /* interrupt 29 */
    .word   TICK + 1

    .thumb_func
fault:
    b       fault

    .thumb_func
tim3:
    ldr     r0, =TIM3
    movs    r1, #0
    str     r1, [r0, #0x10]
    cpsid   i
    bx      lr

    .thumb_func
reset:
    cpsid   i
    ldr     r5, =STATE
    movs    r0, #0
    str     r0, [r5, #12]
    str     r0, [r5, #16]
    str     r0, [r5, #20]
    str     r0, [r5, #24]
    str     r0, [r5, #28]
    ldr     r1, =0x4002101c         /* RCC: TIM3, TIM4 */
    movs    r0, #6
    str     r0, [r1]
    ldr     r1, =0xe000ed08         /* VTOR */
    ldr     r0, =vectors
    str     r0, [r1]
    ldr     r1, =0xe000e41e         /* TIM4 below TIM3 */
    movs    r0, #0x80
    strb    r0, [r1]
    ldr     r1, =0xe000e100
    ldr     r0, =3 << 29
    str     r0, [r1]
    ldr     r4, =TIM3               /* 4 us of the 8 MHz HSI */
    movs    r0, #31
    str     r0, [r4, #0x2c]
    movs    r0, #1
    str     r0, [r4, #0x0c]
    ldr     r1, =TIM4               /* 10 us */
    movs    r0, #79
    str     r0, [r1, #0x2c]
    movs    r0, #1
    str     r0, [r1, #0x0c]
    str     r0, [r1]
    movs    r6, #0                  /* I */
round:
    ldr     r0, =0xe000e200
1:  ldr     r1, [r0]                /* a burst of TIM4 is pending */
    lsls    r1, r1, #1
    bpl     1b
    ldr     r7, [r5, #24]
    ldr     r2, =unmask + 1
    sub     r2, r2, r6, lsl #1
    ldr     r3, =1965
    movs    r0, #9                  /* once, start */
    str     r0, [r4]
2:  subs    r3, r3, #1
    bne     2b
    bx      r2
    .rept   ROUNDS
    nop
    .endr
unmask:
    cpsie   i
    ldr     r1, [r5, #24]
    cpsie   i
    subs    r1, r1, r7
    ldr     r2, =RESULT
    strb    r1, [r2, r6]
    ldr     r3, =3000               /* the rest of the burst */
3:  subs    r3, r3, #1
    bne     3b
    cpsid   i
    adds    r6, r6, #1
    cmp     r6, #ROUNDS
    bne     round
    movs    r0, #1
    str     r0, [r5, #28]
4:  b       4b
    .ltorg
