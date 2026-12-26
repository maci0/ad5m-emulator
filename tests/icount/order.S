/*
 * CPU 0 does 100 times: a delay, `work`, a look at a count of CPU 1, an
 * instruction that concerns the other core, and a second look. It keeps the
 * first look and by how much the count has moved. Prints on UART3 a dot at the
 * start and an exclamation mark at the end.
 *
 *   kind 0: TLBIMVAAIS; CPU 1 counts all the time
 *   kind 1: SEV; CPU 1 counts all the time
 *   kind 2: SEV; CPU 1 waits in WFE and counts when it is woken
 *
 * order.test.ts sets the kind and puts `work` behind it. Started with -kernel:
 * Hyp mode, the MMU off, and QEMU answers PSCI calls.
 *   arm-none-eabi-as -march=armv7ve+sec -o order.o order.S
 *   arm-none-eabi-objcopy -O binary order.o order.bin
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    .arch_extension sec
    .equ    DATA, 0x42000000        /* first looks; at 0x400 the movements */
    .equ    COUNT, 0x800
start:
    b       1f
kind:                               /* 0x04 */
    .word   0
1:  ldr     r0, =0x84000003         /* CPU_ON */
    mov     r1, #1
    adr     r2, other
    mov     r3, #0
    smc     #0
    ldr     r4, =0x02500c00         /* UART3 */
    ldr     r5, =DATA
    mov     r6, #0
    ldr     r7, kind
    mov     r0, #'.'
    str     r0, [r4]
2:  ldr     r1, =2000000
3:  subs    r1, r1, #1
    bne     3b
    bl      work
    ldr     r2, [r5, #COUNT]
    cmp     r7, #0
    bne     4f
    mcr     p15, 0, r5, c8, c3, 3   /* TLBIMVAAIS */
    b       5f
4:  sev
    b       5f
5:  isb
    ldr     r3, [r5, #COUNT]
    sub     r3, r3, r2
    str     r2, [r5, r6, lsl #2]
    add     r1, r5, #0x400
    str     r3, [r1, r6, lsl #2]
    add     r6, r6, #1
    cmp     r6, #100
    bne     2b
    mov     r0, #'!'
    str     r0, [r4]
6:  wfi
    b       6b

other:
    ldr     r5, =DATA
    mov     r0, #0
    ldr     r7, kind
    cmp     r7, #2
    beq     8f
7:  add     r0, r0, #1
    str     r0, [r5, #COUNT]
    b       7b
8:  wfe
    add     r0, r0, #1
    str     r0, [r5, #COUNT]
    b       8b
    .ltorg
work:                               /* ends with bx lr */
