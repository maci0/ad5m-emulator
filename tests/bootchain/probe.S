/*
 * Test boot0: prints what the boot ROM hands over, then starts CPU 1.
 *
 * One line per CPU on UART3:
 *   CPU <n> media <header word 0x28> cpsr <..> sctlr <..> scr <..>
 * Reading SCR is undefined outside the secure state, so a printed line also
 * proves that state. bootchain.test.ts holds the assembled words:
 *   arm-none-eabi-as -march=armv7ve -o probe.o probe.S
 *   arm-none-eabi-objcopy -O binary probe.o probe.bin
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    .arch_extension sec
start:                          /* loaded at 0x20060, runs on both CPUs */
    mrc     p15, 0, r5, c0, c0, 5
    and     r5, r5, #3
    ldr     r4, =0x02500c00     /* UART3 */
    ldr     r6, =0x20000
    adr     r0, name_cpu
    bl      puts
    mov     r0, r5
    bl      puthex
    adr     r0, name_media
    bl      puts
    ldr     r0, [r6, #0x28]
    bl      puthex
    adr     r0, name_cpsr
    bl      puts
    mrs     r0, cpsr
    bl      puthex
    adr     r0, name_sctlr
    bl      puts
    mrc     p15, 0, r0, c1, c0, 0
    bl      puthex
    adr     r0, name_scr
    bl      puts
    mrc     p15, 0, r0, c1, c1, 0
    bl      puthex
    adr     r0, name_end
    bl      puts
    cmp     r5, #0
    bne     sleep
    adr     r0, start           /* CPU 1: entry, then out of reset */
    ldr     r1, =0x070005c8
    str     r0, [r1]
    ldr     r1, =0x09010000
    ldr     r0, [r1]
    orr     r0, r0, #2
    str     r0, [r1]
sleep:
    wfi
    b       sleep

puts:
    ldrb    r1, [r0], #1
    cmp     r1, #0
    bxeq    lr
    str     r1, [r4]
    b       puts

puthex:
    mov     r2, #8
1:  mov     r1, r0, lsr #28
    cmp     r1, #10
    addlt   r1, r1, #'0'
    addge   r1, r1, #'a' - 10
    str     r1, [r4]
    mov     r0, r0, lsl #4
    subs    r2, r2, #1
    bne     1b
    bx      lr

name_cpu:   .asciz "CPU "
name_media: .asciz " media "
name_cpsr:  .asciz " cpsr "
name_sctlr: .asciz " sctlr "
name_scr:   .asciz " scr "
name_end:   .asciz " end\r\n"
    .balign 4
    .ltorg
