/*
 * Guest programs for one kind of work each, for wasm/bench/kinds.ts. Runs
 * without an operating system on -M orangepi-pc, on the first Cortex-A7.
 *
 * The harness writes a plan behind the word "PLAN": pairs of a kind (index
 * into the table below) and a count of loops, closed by ~0. For each pair the
 * program sends 'S' to UART0, runs the loop that often and sends 'E'. 'Z' is
 * the end, '!' an exception that was not expected.
 *
 * Addresses: hw/arm/allwinner-h3.c. GIC: Arm IHI 0048B.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
        .syntax unified
        .arm
        .fpu    neon-vfpv4

        .equ    UART, 0x01c28000
        .equ    GICD, 0x01c81000
        .equ    GICC, 0x01c82000
        .equ    DATA, 0x44000000        /* 16 MiB that nothing else uses */
        .equ    CODE, 0x48000000        /* for the blocks that are made here */

        .text
        .global _start
_start:
        cpsid   if
        ldr     sp, =0x40100000
        ldr     r0, =vectors
        mcr     p15, 0, r0, c12, c0, 0          /* VBAR */
        cps     #0x12                           /* IRQ mode has its own stack */
        ldr     sp, =0x400f0000
        cps     #0x13

        /* Flat map in sections: memory cached, the first GiB as device. */
        ldr     r0, =0x40080000
        mov     r1, #0
1:      lsl     r2, r1, #20
        cmp     r1, #0x400
        orrlo   r2, r2, #0x0c00                 /* AP = 11 */
        orrlo   r2, r2, #0x16                   /* device, XN */
        orrhs   r2, r2, #0x1c00                 /* TEX = 1, AP = 11 */
        orrhs   r2, r2, #0x0e                   /* cached */
        str     r2, [r0, r1, lsl #2]
        add     r1, r1, #1
        cmp     r1, #0x1000
        blo     1b
        mcr     p15, 0, r0, c2, c0, 0           /* TTBR0 */
        mov     r0, #0
        mcr     p15, 0, r0, c2, c0, 2           /* TTBCR */
        mvn     r0, #0
        mcr     p15, 0, r0, c3, c0, 0           /* DACR */
        mov     r0, #0
        mcr     p15, 0, r0, c8, c7, 0           /* TLBIALL */
        mrc     p15, 0, r0, c1, c0, 0
        ldr     r1, =0x1805                     /* M, C, Z, I */
        orr     r0, r0, r1
        mcr     p15, 0, r0, c1, c0, 0
        isb

        mrc     p15, 0, r0, c1, c0, 2           /* CPACR: VFP and NEON on */
        orr     r0, r0, #0xf00000
        mcr     p15, 0, r0, c1, c0, 2
        isb
        mov     r0, #0x40000000
        vmsr    fpexc, r0

        ldr     r0, =GICD
        mov     r1, #1
        str     r1, [r0]                        /* GICD_CTLR */
        ldr     r0, =GICC
        mov     r2, #0xff
        str     r2, [r0, #4]                    /* GICC_PMR */
        str     r1, [r0]                        /* GICC_CTLR */

        ldr     r10, =plan
next:   ldr     r4, [r10], #4
        ldr     r5, [r10], #4
        cmn     r4, #1
        beq     end
        mov     r0, #'S'
        bl      put
        ldr     r6, =DATA
        mov     r0, #1
        mov     r1, #3
        mov     r2, #5
        mov     r3, #7
        ldr     r7, =kinds
        ldr     r7, [r7, r4, lsl #2]
        blx     r7
        mov     r0, #'E'
        bl      put
        b       next
end:    mov     r0, #'Z'
        bl      put
1:      wfi
        b       1b

put:    ldr     r12, =UART
        str     r0, [r12]
        bx      lr

/* The order is that of KINDS in kinds.ts. */
        .align  2
kinds:  .word   integer, flags, memory, pages, branches, calls
        .word   neon, fill, double, syscall, irq, device, blocks, real
        .word   words

        /* All loops: 8 units, then subs and bne. */
        .align  5
integer:
        add     r0, r0, r1
        eor     r2, r2, r0, lsl #3
        sub     r3, r3, r2
        and     r1, r1, #0xff
        orr     r1, r1, r3, lsr #5
        ror     r0, r0, #7
        mul     r2, r1, r2
        bic     r3, r3, #0x80
        subs    r5, r5, #1
        bne     integer
        bx      lr

        .align  5
flags:  adds    r0, r0, r1
        adcs    r2, r2, r3
        cmp     r0, r2
        addlt   r1, r1, #1
        subsge  r3, r3, r0
        movcc   r2, #9
        tst     r0, #1
        eorne   r1, r1, r2
        subs    r5, r5, #1
        bne     flags
        bx      lr

        .align  5
memory: ldr     r0, [r6]
        ldr     r1, [r6, #64]
        str     r0, [r6, #128]
        ldrb    r2, [r6, #193]
        strh    r1, [r6, #202]
        ldrd    r2, r3, [r6, #208]
        strd    r0, r1, [r6, #224]
        str     r2, [r6, #384]
        subs    r5, r5, #1
        bne     memory
        bx      lr

        /* Every load is on the next of 4096 pages. */
        .align  5
pages:  add     r8, r6, #0x1000000
        ldr     r9, =4160
1:      ldr     r0, [r6], r9
        ldr     r1, [r6], r9
        ldr     r2, [r6], r9
        ldr     r3, [r6], r9
        ldr     r0, [r6], r9
        ldr     r1, [r6], r9
        cmp     r6, r8
        subhs   r6, r6, #0xf00000
        subs    r5, r5, #1
        bne     1b
        bx      lr

        .align  5
branches:
        .rept   8
        b       1f
        nop
1:
        .endr
        subs    r5, r5, #1
        bne     branches
        bx      lr

        /* Four calls and four returns. */
        .align  5
calls:  mov     r9, lr
1:      bl      2f
        bl      2f
        bl      2f
        bl      2f
        subs    r5, r5, #1
        bne     1b
        bx      r9
        .align  5
2:      bx      lr

        .align  5
neon:   vadd.i32    q0, q0, q1
        veor        q2, q2, q0
        vshl.i16    q3, q2, #3
        vmul.i16    q1, q1, q3
        vqadd.u8    q0, q0, q2
        vand        q2, q2, q1
        vsub.i32    q3, q3, q0
        vorr        q1, q1, q3
        subs    r5, r5, #1
        bne     neon
        bx      lr

        /* 128 bytes a loop, up to 64 KiB and again. */
        .align  5
fill:   ldr     r9, =0xffff
        mov     r8, r6
        mov     r3, #0
1:      add     r6, r8, r3
        vst1.32 {q0, q1}, [r6]!
        vst1.32 {q0, q1}, [r6]!
        vst1.32 {q0, q1}, [r6]!
        vst1.32 {q0, q1}, [r6]
        add     r3, r3, #128
        and     r3, r3, r9
        nop
        subs    r5, r5, #1
        bne     1b
        bx      lr

        /*
         * The same area by 32-bit words, eight stores in a row, as the fill of
         * a line on the screen does it. 32 bytes a loop.
         */
        .align  5
words:  ldr     r9, =0xffff
        mov     r8, r6
        mov     r3, #0
1:      add     r6, r8, r3
        .rept   8
        str     r1, [r6]
        add     r6, r6, #4
        .endr
        add     r3, r3, #32
        and     r3, r3, r9
        subs    r5, r5, #1
        bne     1b
        bx      lr

        .align  5
double: vmov.f64    d0, #1.0
        vmov.f64    d1, #1.5
        vmov.f64    d2, #0.5
1:      vadd.f64    d3, d0, d1
        vmul.f64    d4, d3, d2
        vsub.f64    d5, d4, d0
        vmla.f64    d3, d4, d2
        vadd.f64    d4, d5, d1
        vmul.f64    d5, d3, d2
        vsub.f64    d3, d4, d5
        vadd.f64    d4, d3, d2
        subs    r5, r5, #1
        bne     1b
        bx      lr

        /*
         * The same after an inexact result, which every real program has soon.
         * QEMU uses the host's arithmetic from then on (can_use_fpu() in
         * fpu/softfloat.c); in "double" all results are exact and it does not.
         */
        .align  5
real:   vmov.f64    d0, #1.0
        vmov.f64    d1, #3.0
        vdiv.f64    d2, d0, d1
        vmov.f64    d1, #1.5
1:      vadd.f64    d3, d0, d1
        vmul.f64    d4, d3, d2
        vsub.f64    d5, d4, d0
        vmla.f64    d3, d4, d2
        vadd.f64    d4, d5, d1
        vmul.f64    d5, d3, d2
        vsub.f64    d3, d4, d5
        vadd.f64    d4, d3, d2
        subs    r5, r5, #1
        bne     1b
        bx      lr

        /* One exception and its return. */
        .align  5
syscall:
        mov     r9, lr
1:      svc     #0
        subs    r5, r5, #1
        bne     1b
        bx      r9

        /* One interrupt that this CPU sends to itself. */
        .align  5
irq:    mov     r9, lr
        ldr     r7, =GICD
        ldr     r8, =(2 << 24)
        cpsie   i
1:      str     r8, [r7, #0xf00]                /* GICD_SGIR */
        subs    r5, r5, #1
        bne     1b
        cpsid   i
        bx      r9

        /* One register of the UART. */
        .align  5
device: ldr     r7, =UART
1:      ldr     r0, [r7, #0x14]
        subs    r5, r5, #1
        bne     1b
        bx      lr

        /* n different blocks of two instructions, run 200 times. */
        .align  5
blocks: mov     r9, lr
        ldr     r7, =CODE
        ldr     r1, =0xe2800001                 /* add r0, r0, #1 */
        ldr     r2, =0xeaffffff                 /* b to the next word */
        mov     r3, r5
1:      stmia   r7!, {r1, r2}
        subs    r3, r3, #1
        bne     1b
        ldr     r1, =0xe12fff1e                 /* bx lr */
        str     r1, [r7]
        dsb
        mov     r0, #0
        mcr     p15, 0, r0, c7, c5, 0           /* ICIALLU */
        isb
        ldr     r7, =CODE
        mov     r5, #200
2:      blx     r7
        subs    r5, r5, #1
        bne     2b
        bx      r9

        .align  5
vectors:
        b       bad
        b       bad
        movs    pc, lr                          /* svc */
        b       bad
        b       bad
        b       bad
        b       on_irq
bad:    mov     r0, #'!'
        bl      put
1:      b       1b

on_irq: push    {r0, r1}
        ldr     r1, =GICC
        ldr     r0, [r1, #12]                   /* GICC_IAR */
        str     r0, [r1, #16]                   /* GICC_EOIR */
        pop     {r0, r1}
        subs    pc, lr, #4

        .ltorg
        .align  2
        .ascii  "PLAN"
plan:   .space  4096
