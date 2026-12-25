/*
 * Loads and stores that leave compiled code, for wasm/test/leave.ts. Runs
 * without an operating system on -M orangepi-pc, on the first Cortex-A7.
 *
 * Small blocks run on plain memory until they are compiled, then once on a
 * page that needs more: not mapped, read only, a device, under a watchpoint,
 * or with code in it. One line per case goes to UART0 at the end: name of the case and
 * block, number of aborts, then DFSR, DFAR and the address of the last one, a
 * sum over all registers at each abort and at the end, and the counter of the
 * generic timer. Each build of QEMU has to print the same with -icount.
 *
 * Addresses: hw/arm/allwinner-h3.c. Debug registers: Arm ARM DDI 0406C, C11.
 *
 *   arm-none-eabi-gcc -nostdlib -mcpu=cortex-a7 -Wl,-Ttext=0x40100000 \
 *       -Wl,--build-id=none -o leave.elf leave.S
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
        .syntax unified
        .arm
        .equ    UART, 0x01c28000
        .equ    GICD_PRIO, 0x01c81440   /* GICD_IPRIORITYR of SPIs */
        .equ    L1, 0x40080000
        .equ    L2, 0x40084000
        .equ    DATA, 0x44000000        /* plain memory */
        .equ    BLOCKS, 0x46000000      /* for the blocks that fill the buffer */
        .equ    N_BLOCKS, 12000
        .equ    PAGES, 0x50000000       /* small pages, shown by L2 */
        .equ    FRAMES, 0x45000000      /* what they show */
        .equ    RW, 0x072               /* AP = 11, normal memory */
        .equ    RO, 0x272               /* the same with APX */
        .equ    WARM, 3000

        .text
        .global _start
_start:
        cpsid   if
        cps     #0x17                   /* abort mode has its own stack */
        ldr     sp, =0x400f0000
        cps     #0x13
        ldr     sp, =0x40100000
        ldr     r0, =vectors
        mcr     p15, 0, r0, c12, c0, 0          /* VBAR */
        ldr     r0, =L1
        mov     r1, #0
1:      lsl     r2, r1, #20
        orr     r2, r2, #0x0c00                 /* AP = 11 */
        cmp     r1, #0x400
        orrlo   r2, r2, #0x16                   /* device, XN */
        orrhs   r2, r2, #0x1000                 /* TEX = 1: normal memory */
        orrhs   r2, r2, #0x02
        str     r2, [r0, r1, lsl #2]
        add     r1, r1, #1
        cmp     r1, #0x1000
        blo     1b
        ldr     r1, =L2 + 1
        add     r2, r0, #PAGES >> 18
        str     r1, [r2]
        mov     r0, #0
        mcr     p15, 0, r0, c2, c0, 2           /* TTBCR */
        ldr     r0, =L1
        mcr     p15, 0, r0, c2, c0, 0           /* TTBR0 */
        ldr     r0, =0x55555555                 /* client of all domains */
        mcr     p15, 0, r0, c3, c0, 0           /* DACR */
        mov     r0, #0
        mcr     p15, 0, r0, c8, c7, 0           /* TLBIALL */
        mrc     p15, 0, r0, c1, c0, 0
        orr     r0, r0, #1
        bic     r0, r0, #2                      /* no alignment faults */
        mcr     p15, 0, r0, c1, c0, 0
        isb
        mov     r0, #0
        mcr     p14, 0, r0, c1, c0, 4           /* DBGOSLAR: unlock */
        mrc     p14, 0, r0, c0, c2, 2           /* DBGDSCRext */
        orr     r0, r0, #0x8000                 /* MDBGen */
        mcr     p14, 0, r0, c0, c2, 2
        isb

        mov     r10, #3                 /* rounds */
round:  adr     r11, blocks
each:   ldr     r9, [r11], #4
        cmp     r9, #0
        beq     code
        /* Name, function that prepares the case, address for the block. */
        .macro  case name, prepare, target
        mov     r0, #\name
        ldr     r1, =\prepare
        ldr     r2, =\target
        bl      run
        .endm
        case    'P', none_mapped, PAGES + 0x100
        case    'E', second_unmapped, PAGES + 0x1000 - 4
        ldr     r0, =mixed              /* the others have to be aligned */
        cmp     r9, r0
        bne     1f
        case    'U', both_mapped, PAGES + 0x1000 - 2
1:
        case    'R', read_only, PAGES + 0x100
        case    'D', nothing, GICD_PRIO
        case    'W', watch, DATA + 0x20c
        case    'C', has_code, DATA + 0x3000
        b       each

code:   bl      changed_code
        bl      changes_itself
        bl      fill_buffer
        subs    r10, r10, #1
        bne     round
        mov     r0, #'Z'
        bl      put
        mov     r0, #'\n'
        bl      put
        b       print

        .align  2
blocks: .word   mixed, several, sizes, 0

/* The blocks: r0 is the address, r1 to r9 hold values. */
        .align  5
mixed:  add     r4, r4, r1
        eor     r5, r5, r4, ror #3
        ldr     r2, [r0]
        add     r6, r6, r2
        ldr     r3, [r0, #4]
        adds    r7, r7, r3
        adc     r8, r8, r2
        str     r6, [r0, #8]
        eor     r1, r1, r6
        str     r7, [r0, #12]
        sub     r9, r9, r8
        bx      lr
        .align  5
several:
        add     r4, r4, r1
        stmia   r0, {r4-r9}
        add     r4, r4, #1
        subs    r3, r3, r4
        ldmia   r0!, {r5, r6, r7}
        adc     r8, r7, r3
        str     r8, [r0]
        bx      lr
        .align  5
sizes:  mul     r2, r4, r1
        str     r2, [r0], #8
        ldrh    r2, [r0]
        add     r5, r5, r2
        ldrsb   r3, [r0, #3]
        eor     r6, r6, r3
        strd    r6, r7, [r0, #8]
        strb    r5, [r0, #1]
        ldrd    r8, r9, [r0, #-8]
        bx      lr

/* Prepare a case. They may use r0 to r3 and r12. */
none_mapped:
        mov     r1, #0
        mov     r2, #0
        b       map
second_unmapped:
        ldr     r1, =FRAMES + RW
        mov     r2, #0
        b       map
both_mapped:
        ldr     r1, =FRAMES + RW
        ldr     r2, =FRAMES + 0x1000 + RW
        b       map
read_only:
        ldr     r1, =FRAMES + RO
        ldr     r2, =FRAMES + 0x1000 + RO
map:    ldr     r0, =L2
        stm     r0, {r1, r2}
        mov     r0, #0
        mcr     p15, 0, r0, c8, c7, 0
        dsb
        isb
nothing:
        bx      lr
watch:  ldr     r0, =DATA + 0x210
        mcr     p14, 0, r0, c0, c0, 6           /* DBGWVR0 */
        ldr     r0, =0x21ff                     /* 4 bytes, both, any mode */
        mcr     p14, 0, r0, c0, c0, 7           /* DBGWCR0 */
        isb
        bx      lr
has_code:                               /* run a return in the page of the data */
        ldr     r0, =DATA + 0x3000
        ldr     r1, =0xe12fff1e
        str     r1, [r0, #0x800]
        mov     r1, #0
        mcr     p15, 0, r1, c7, c5, 0           /* ICIALLU */
        isb
        add     r0, r0, #0x800
        bx      r0

        .ltorg

/* r0 name, r1 prepare, r2 target, r9 block. Keeps r9 to r11. */
run:    push    {r4-r11, lr}
        push    {r0-r2}
        bl      put
        ldr     r0, =blocks
        sub     r0, r11, r0
        lsr     r0, r0, #2
        add     r0, r0, #'0'
        bl      put
        ldr     r0, =aborts
        mov     r1, #0
        mov     r2, #0
        mov     r3, #0
        mov     r4, #0
        stm     r0, {r1-r4}
        str     r1, [r0, #16]
        mov     r12, r9
        ldr     r11, =WARM
1:      ldr     r0, =DATA + 0x20
        bl      values
        push    {r11, r12}
        blx     r12
        pop     {r11, r12}
        subs    r11, r11, #1
        bne     1b
        ldr     r1, [sp, #4]
        push    {r12, lr}
        blx     r1
        pop     {r12, lr}
        /* As in the loop above, so that it is the same code. */
        ldr     r0, [sp, #8]
        bl      values
        push    {r11, r12}
        blx     r12
        add     sp, sp, #8
        bl      sum
        mov     r0, #0
        mcr     p14, 0, r0, c0, c0, 7
        isb
        ldr     r4, =aborts
        mov     r5, #5
1:      ldr     r0, [r4], #4
        bl      hex
        subs    r5, r5, #1
        bne     1b
        mrrc    p15, 0, r0, r1, c14             /* CNTPCT */
        bl      hex
        mov     r0, #'\n'
        bl      put
        add     sp, sp, #12
        pop     {r4-r11, pc}

values: ldr     r1, =0x01020304
        ldr     r2, =0x89abcdef
        ldr     r3, =0x7fffffff
        ldr     r4, =0x13579bdf
        ldr     r5, =0xfedcba98
        ldr     r6, =0x0f0f0f0f
        ldr     r7, =0xfffffff0
        ldr     r8, =0x00ff00ff
        ldr     r9, =0x55aa55aa
        bx      lr

/* Add all registers to the sum. Changes nothing. */
sum:    push    {r0-r12, lr}
        mrs     r3, cpsr
        ldr     r0, =aborts
        ldr     r1, [r0, #16]
        mov     r2, #14
        mov     r12, sp
1:      ldr     r4, [r12], #4
        eor     r1, r4, r1, ror #27
        add     r1, r1, r1, lsl #3
        subs    r2, r2, #1
        bne     1b
        str     r1, [r0, #16]
        msr     cpsr_f, r3
        pop     {r0-r12, pc}

/* Kept until the end, so that the UART has no part in the timer values. */
put:    push    {r1, r2}
        ldr     r12, =written
        ldr     r1, [r12]
        ldr     r2, =text
        strb    r0, [r2, r1]
        add     r1, r1, #1
        str     r1, [r12]
        pop     {r1, r2}
        bx      lr
hex:    push    {r4, r5, lr}
        mov     r4, r0
        mov     r0, #' '
        bl      put
        mov     r5, #8
1:      ror     r4, r4, #28
        and     r0, r4, #15
        cmp     r0, #10
        addlo   r0, r0, #'0'
        addhs   r0, r0, #'a' - 10
        bl      put
        subs    r5, r5, #1
        bne     1b
        pop     {r4, r5, pc}

        .ltorg

/* A compiled block changes a function that is compiled too. */
changed_code:
        push    {r4-r11, lr}
        ldr     r9, =DATA + 0x5000      /* mov r0, #n; bx lr */
        ldr     r1, =0xe12fff1e
        str     r1, [r9, #4]
        ldr     r8, =0xe3a00000 - 1
        mov     r7, #8
        mov     r5, #0
1:      ldr     r6, =WARM
2:      ldr     r0, =DATA + 0x20
        mov     r4, r8
        bl      patch
        subs    r6, r6, #1
        bne     2b
        mov     r0, r9
        mov     r4, r8
        bl      patch
        add     r8, r8, #1
        mov     r0, #0
        mcr     p15, 0, r0, c7, c5, 0
        isb
        ldr     r6, =WARM
3:      blx     r9
        add     r5, r0, r5, ror #31
        subs    r6, r6, #1
        bne     3b
        subs    r7, r7, #1
        bne     1b
        mov     r0, #'S'
        b       result

        .align  5
patch:  add     r4, r4, #1
        str     r4, [r0]
        ldr     r2, [r0, #4]
        add     r5, r5, r2
        eor     r5, r5, r4
        bx      lr
patch_end:

/* A compiled block in memory changes an instruction of its own. */
changes_itself:
        push    {r4-r11, lr}
        ldr     r9, =DATA + 0x7000
        ldr     r0, =patch
        ldr     r1, =patch_end
        mov     r2, r9
1:      ldr     r3, [r0], #4
        str     r3, [r2], #4
        cmp     r0, r1
        blo     1b
        mov     r0, #0
        mcr     p15, 0, r0, c7, c5, 0
        isb
        mov     r5, #0
        mov     r7, #4
2:      ldr     r6, =WARM
3:      ldr     r0, =DATA + 0x20
        mov     r4, r7
        blx     r9
        subs    r6, r6, #1
        bne     3b
        add     r0, r9, #16             /* eor r5, r5, r4 becomes add r5, r5, #n */
        ldr     r4, =0xe2855000 - 1
        add     r4, r4, r7
        blx     r9
        mov     r0, #0
        mcr     p15, 0, r0, c7, c5, 0
        isb
        subs    r7, r7, #1
        bne     2b
        mov     r0, #'I'
result: bl      put
        mov     r0, r5
        bl      hex
        mrrc    p15, 0, r0, r1, c14
        bl      hex
        mov     r0, #'\n'
        bl      put
        pop     {r4-r11, pc}

/* More blocks than a small buffer for generated code holds. */
fill_buffer:
        push    {r4-r11, lr}
        ldr     r4, =BLOCKS
        ldr     r5, =N_BLOCKS
        ldr     r6, =0xe2811001         /* add r1, r1, #1 */
        ldr     r7, =0xeaffffff         /* b to the next instruction */
1:      stmia   r4!, {r6, r7}
        subs    r5, r5, #1
        bne     1b
        ldr     r6, =0xe12fff1e
        str     r6, [r4]
        mov     r0, #0
        mcr     p15, 0, r0, c7, c5, 0
        isb
        mov     r1, #0
        mov     r5, #3
        ldr     r4, =BLOCKS
2:      blx     r4
        subs    r5, r5, #1
        bne     2b
        mov     r5, r1
        mov     r0, #'F'
        b       result

        .align  5
vectors:
        b       bad
        b       bad
        b       bad
        b       bad
        b       abort
        b       bad
        b       bad
        b       bad
bad:    mov     r0, #'!'
        bl      put
print:  ldr     r1, =text
        ldr     r2, =UART
1:      ldr     r0, [r2, #0x14]         /* LSR: room for a character */
        tst     r0, #0x20
        beq     1b
        ldrb    r0, [r1], #1
        cmp     r0, #0
        strne   r0, [r2]
        bne     1b
1:      wfi
        b       1b

/* Note what is seen, remove the cause, try again. */
abort:  sub     lr, lr, #8
        push    {r0-r3, r12, lr}
        bl      sum_abort
        ldr     r0, =aborts
        ldr     r1, [r0]
        add     r1, r1, #1
        str     r1, [r0]
        mrc     p15, 0, r2, c5, c0, 0           /* DFSR */
        str     r2, [r0, #4]
        mrc     p15, 0, r3, c6, c0, 0           /* DFAR */
        str     r3, [r0, #8]
        ldr     lr, [sp, #20]
        str     lr, [r0, #12]
        cmp     r1, #4
        bhi     bad
        ldr     r1, =FRAMES + RW
        ldr     r2, =FRAMES + 0x1000 + RW
        ldr     r0, =L2
        lsr     r3, r3, #12
        cmp     r3, #PAGES >> 12
        streq   r1, [r0]
        ldr     r1, =(PAGES >> 12) + 1
        cmp     r3, r1
        streq   r2, [r0, #4]
        mov     r0, #0
        mcr     p14, 0, r0, c0, c0, 7
        mcr     p15, 0, r0, c8, c7, 0
        dsb
        isb
        pop     {r0-r3, r12, lr}
        movs    pc, lr
sum_abort:                      /* as sum, with SPSR and without lr */
        push    {r0-r12}
        ldr     r0, =aborts
        ldr     r1, [r0, #16]
        mov     r2, #13
        mov     r12, sp
1:      ldr     r4, [r12], #4
        eor     r1, r4, r1, ror #27
        add     r1, r1, r1, lsl #3
        subs    r2, r2, #1
        bne     1b
        mrs     r4, spsr
        eor     r1, r4, r1, ror #27
        str     r1, [r0, #16]
        pop     {r0-r12}
        bx      lr
        .ltorg

        .bss
        .align  2
aborts: .space  20
written: .space 4
text:   .space  65536
