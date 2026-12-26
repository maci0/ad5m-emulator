/*
 * An interrupt is pending when Hyp mode, with HCR.TGE set and HCR.IMO clear,
 * goes to User mode with CPSR.I set. TGE implies IMO and FMO, see
 * arm_hcr_el2_eff_secstate() in target/arm/helper.c, so CPSR.I does not mask it
 * there and it is taken to Hyp mode at once. Prints on UART3 T for taken, W if
 * User mode ran on to its SVC, X for another exception. Started with -kernel:
 * Hyp mode.
 *   arm-none-eabi-as -march=armv7ve -o tge.o tge.S
 *   arm-none-eabi-objcopy -O binary tge.o tge.bin
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    .arch_extension virt
    .equ    GICD, 0x03021000
    .equ    GICC, 0x03022000
start:
    ldr     r4, =0x02500c00         /* UART3 */
    adr     r0, vectors
    mcr     p15, 4, r0, c12, c0, 0  /* HVBAR */
    ldr     r1, =GICD
    ldr     r2, =GICC
    mov     r0, #1
    str     r0, [r1]                /* GICD_CTLR */
    str     r0, [r1, #0x100]        /* GICD_ISENABLER0 */
    mov     r3, #0xff
    str     r3, [r2, #4]            /* GICC_PMR */
    str     r0, [r2]                /* GICC_CTLR */
    mov     r0, #0x02000000         /* interrupt 0 to this core */
    str     r0, [r1, #0xf00]        /* GICD_SGIR */
    mov     r0, #0x08000000         /* TGE alone */
    mcr     p15, 4, r0, c1, c1, 0   /* HCR */
    isb
    adr     r0, user
    msr     elr_hyp, r0
    mov     r0, #0x1d0              /* User mode; A, I and F set */
    msr     spsr_cxsf, r0
    eret
user:
    mov     r1, #1000
1:  subs    r1, r1, #1
    bne     1b
    svc     #0
    b       .
    .balign 32
vectors:
    b       other
    b       other
    b       other
    b       other
    b       other
    b       waited                  /* 0x14: from a lower mode */
    b       taken                   /* 0x18: IRQ */
    b       other
taken:
    mov     r0, #'T'
    b       2f
waited:
    mov     r0, #'W'
    b       2f
other:
    mov     r0, #'X'
2:  str     r0, [r4]
3:  wfi
    b       3b
    .ltorg
