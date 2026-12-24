/*
 * Computes with integers and floating point and prints a line on UART3 again
 * and again: a sum over all results so far, and the counter of the generic
 * timer. Equal machines print equal bytes at equal virtual times.
 *
 * An image for the boot ROM of the T113: it checks the header and starts it in
 * SRAM. start.ts holds the assembled words and fills in the checksum:
 *   arm-none-eabi-as -march=armv7ve -mfpu=neon-vfpv4 -o guest.o guest.S
 *   arm-none-eabi-objcopy -O binary guest.o guest.bin
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    b       start
    .ascii  "eGON.BT0"
    .word   0x5f0a6c39              /* checksum, see brom_read_copy() */
    .word   512                     /* length */
    .org    0x60
start:
    ldr     sp, =0x38000
    mrc     p15, 0, r0, c1, c0, 2   /* CPACR: floating point for all */
    orr     r0, r0, #(0xf << 20)
    mcr     p15, 0, r0, c1, c0, 2
    isb
    mov     r0, #(1 << 30)
    vmsr    fpexc, r0
    ldr     r4, =0x02500c00         /* UART3 */
    ldr     r5, =2463534242
    mov     r7, #0
    ldr     r0, =0x9999999a         /* 1.1 */
    ldr     r1, =0x3ff19999
    vmov    d1, r0, r1
1:  ldr     r6, =100000
2:  eor     r5, r5, r5, lsl #13
    eor     r5, r5, r5, lsr #17
    eor     r5, r5, r5, lsl #5
    vmov    s8, r5
    vcvt.f64.u32 d5, s8
    vdiv.f64 d6, d5, d1
    vsqrt.f64 d7, d6
    vfma.f64 d6, d7, d1
    vmov    r0, r1, d6
    eor     r7, r7, r0
    add     r7, r1, r7, ror #7
    vcvt.f32.f64 s10, d7
    vmul.f32 s11, s10, s10
    vmov    r0, s11
    add     r7, r0, r7, ror #3
    subs    r6, r6, #1
    bne     2b
    mov     r0, r7
    bl      hex
    mov     r0, #' '
    bl      put
    mrrc    p15, 0, r0, r1, c14
    bl      hex
    mov     r0, #'\n'
    bl      put
    b       1b
hex:
    push    {r8, r9, lr}
    mov     r8, r0
    mov     r9, #8
3:  ror     r8, r8, #28
    and     r0, r8, #15
    cmp     r0, #10
    addlt   r0, r0, #'0'
    addge   r0, r0, #('a' - 10)
    bl      put
    subs    r9, r9, #1
    bne     3b
    pop     {r8, r9, pc}
put:
    ldr     r1, [r4, #0x14]
    tst     r1, #0x20
    beq     put
    str     r0, [r4]
    bx      lr
    .ltorg
    .org    512
