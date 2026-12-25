/*
 * Times a loop of 40,000,001 instructions with the 24 MHz counter at each clock
 * that the PLL of the Cortex-A7 cores is set to, and prints the ticks on UART3
 * as eight hexadecimal digits and a space. rate.test.ts holds the words:
 *   arm-none-eabi-as -march=armv7ve -o rate.o rate.S
 *   arm-none-eabi-objcopy -O binary rate.o rate.bin
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    .equ    PLL_CPUX, 0x02001000
    .equ    UART3, 0x02500c00
    .equ    LOOPS, 20000000
start:
    ldr     r8, =PLL_CPUX
    ldr     r9, =UART3
    adr     r10, multipliers
1:  ldrb    r0, [r10], #1
    cmp     r0, #0
    beq     5f
    ldr     r1, [r8]
    sub     r0, r0, #1
    bfi     r1, r0, #8, #8
    str     r1, [r8]
    ldr     r2, =LOOPS
    isb
    mrrc    p15, 0, r4, r5, c14     /* CNTPCT */
2:  subs    r2, r2, #1
    bne     2b
    isb
    mrrc    p15, 0, r6, r7, c14
    sub     r4, r6, r4
    mov     r3, #8
3:  ror     r4, r4, #28
    and     r0, r4, #15
    cmp     r0, #10
    addlo   r0, r0, #'0'
    addhs   r0, r0, #'a' - 10
    str     r0, [r9]
    subs    r3, r3, #1
    bne     3b
    mov     r0, #' '
    str     r0, [r9]
    b       1b
5:  wfi
    b       5b
    .ltorg
multipliers:                        /* of 24 MHz */
    .byte   42, 46, 48, 50, 52, 54, 56, 58, 12, 42, 0
