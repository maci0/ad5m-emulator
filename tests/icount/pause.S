/*
 * CPU 1 counts in memory. CPU 0 sets its timer 1 to 2.3 us ahead, waits until
 * it has expired and reads that count, 4000 times. Prints on UART3 a dot at the start
 * and at the end a checksum of the counts, as eight letters from A to P. It
 * changes when a CPU runs one instruction more or less before a timer.
 *
 * Started with -kernel: non-secure SVC, and QEMU answers PSCI calls.
 *   arm-none-eabi-as -march=armv7ve+sec -o pause.o pause.S
 *   arm-none-eabi-objcopy -O binary pause.o pause.bin
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    .arch_extension sec
    ldr     r0, =0x84000003         /* CPU_ON */
    mov     r1, #1
    adr     r2, busy
    mov     r3, #0
    smc     #0
    ldr     r4, =0x02500c00         /* UART3 */
    mov     r0, #'.'
    str     r0, [r4]
    ldr     r7, =4000
    mov     r8, #0
1:  mrrc    p15, 1, r0, r1, c14     /* CNTVCT */
    and     r2, r7, #31
    add     r2, r2, #24
    adds    r0, r0, r2
    adc     r1, r1, #0
    mcrr    p15, 3, r0, r1, c14     /* CNTV_CVAL */
    mov     r2, #1
    mcr     p15, 0, r2, c14, c3, 1  /* CNTV_CTL */
    isb
2:  mrc     p15, 0, r2, c14, c3, 1
    tst     r2, #4                  /* expired */
    beq     2b
    ldr     r2, count
    eor     r8, r2, r8, ror #27
    mov     r2, #0
    mcr     p15, 0, r2, c14, c3, 1
    and     r2, r8, #0xff0          /* up to 8 us */
    add     r2, r2, #1
3:  subs    r2, r2, #1
    bne     3b
    subs    r7, r7, #1
    bne     1b
    mov     r7, #8
4:  mov     r8, r8, ror #28
    and     r0, r8, #15
    add     r0, r0, #'A'
    str     r0, [r4]
    subs    r7, r7, #1
    bne     4b
5:  wfi
    b       5b
busy:
    adr     r1, count
6:  add     r0, r0, #1
    str     r0, [r1]
    b       6b
count:
    .word   0
    .ltorg
