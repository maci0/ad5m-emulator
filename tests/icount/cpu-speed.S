/*
 * Bare ARMv7-A guest for tests/icount/cpu-speed.test.ts.
 * Loaded at 0x40000000 with MODE stored at 0x40000004 (see entry below).
 * Prints 8-hex-digit words separated by spaces on UART3 (0x02500c00).
 *
 * Modes:
 *   0  core 0 alone (core 1 off), 40,000,001 insns at reset clock
 *   1  core 0 runs 40,000,001 insns while core 1 sleeps in WFI
 *   2  core 0 runs 40,000,001 insns while core 1 sleeps in WFE
 *   3  both cores run 40,000,001 insns in lockstep start; print c0, c1 ticks
 *   4  core 0 runs 40,000,001 insns, core 1 runs 20,000,001 then WFI; print c0, c1
 *   5  core 0 alone at 1008, 1344, 1104, 1008 MHz; print 4 tick counts
 *   6  10,000 SGI ping-pong wake-ups with CNTPCT monotonicity check;
 *      print elapsed ticks, backwards count, c0 loop rounds, c1 loop rounds
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
    .syntax unified

    .equ    PLL_CPUX,   0x02001000
    .equ    UART3,      0x02500c00
    .equ    GICD_BASE,  0x03021000
    .equ    GICC_BASE,  0x03022000
    .equ    GICD_CTLR,  0x000
    .equ    GICD_ISEN0, 0x100
    .equ    GICD_SGIR,  0xf00
    .equ    GICC_CTLR,  0x000
    .equ    GICC_PMR,   0x004
    .equ    GICC_IAR,   0x00c
    .equ    GICC_EOIR,  0x010

    .equ    SHM,        0x40001000
    .equ    OFF_READY,  0x00
    .equ    OFF_GO,     0x04
    .equ    OFF_DONE,   0x08
    .equ    OFF_C1T,    0x0c
    .equ    OFF_LAST_L, 0x10
    .equ    OFF_LAST_H, 0x14
    .equ    OFF_BACK,   0x18

    .equ    LOOPS,      20000000    /* 40,000,001 insns with subs + bne */
    .equ    HALF,       10000000    /* 20,000,001 insns */
    .equ    SPIN,       200000
    .equ    WARM_WORK,  500         /* work insns after waking peer */
    .equ    PINGS,      10000
    .equ    PSCI_ON,    0x84000003

_start:
    b       entry
mode:
    .word   0

entry:
    cpsid   if
    ldr     r9, =UART3
    ldr     r10, =SHM
    ldr     r11, mode
    cmp     r11, #0
    beq     mode_alone
    cmp     r11, #5
    beq     mode_clocks
    cmp     r11, #6
    beq     mode_ping_c0

    /* Start core 1 via PSCI CPU_ON */
    ldr     r0, =PSCI_ON
    mov     r1, #1
    adr     r2, core1_entry
    mov     r3, #0
    smc     #0

    /* Wait until core 1 reports ready */
1:  ldr     r0, [r10, #OFF_READY]
    cmp     r0, #1
    bne     1b

    cmp     r11, #3
    beq     mode_both_c0
    cmp     r11, #4
    beq     mode_both_c0

    /* Modes 1 and 2: spin briefly so core 1 enters WFI/WFE */
    ldr     r2, =SPIN
2:  subs    r2, r2, #1
    bne     2b

mode_alone:
    ldr     r2, =LOOPS
    bl      run_loop
    bl      put_hex
    b       halt

mode_both_c0:
    mov     r0, #1
    str     r0, [r10, #OFF_GO]
    dsb     sy
    ldr     r2, =LOOPS
    bl      run_loop
    bl      put_hex
3:  ldr     r0, [r10, #OFF_DONE]
    cmp     r0, #1
    bne     3b
    ldr     r0, [r10, #OFF_C1T]
    bl      put_hex
    b       halt

mode_clocks:
    ldr     r8, =PLL_CPUX
    adr     r7, mults
1:  ldrb    r0, [r7], #1
    cmp     r0, #0
    beq     halt
    ldr     r1, [r8]
    sub     r0, r0, #1
    bfi     r1, r0, #8, #8
    str     r1, [r8]
    ldr     r2, =LOOPS
    bl      run_loop
    bl      put_hex
    b       1b

mode_ping_c0:
    /* Init GIC distributor and CPU0 interface */
    ldr     r4, =GICD_BASE
    mov     r0, #1
    str     r0, [r4, #GICD_CTLR]
    ldr     r0, =0xffff
    str     r0, [r4, #GICD_ISEN0]
    ldr     r5, =GICC_BASE
    mov     r0, #0xf0
    str     r0, [r5, #GICC_PMR]
    mov     r0, #1
    str     r0, [r5, #GICC_CTLR]
    dsb     sy

    /* Init shared state */
    mov     r0, #0
    str     r0, [r10, #OFF_LAST_L]
    str     r0, [r10, #OFF_LAST_H]
    str     r0, [r10, #OFF_BACK]

    /* Start core 1 via PSCI CPU_ON */
    ldr     r0, =PSCI_ON
    mov     r1, #1
    adr     r2, core1_entry
    mov     r3, #0
    smc     #0

1:  ldr     r0, [r10, #OFF_READY]
    cmp     r0, #1
    bne     1b

    /* Record start CNTPCT in r6:r7 and shared last */
    isb
    mrrc    p15, 0, r6, r7, c14
    str     r6, [r10, #OFF_LAST_L]
    str     r7, [r10, #OFF_LAST_H]
    dsb     sy

    ldr     r8, =PINGS
    ldr     r4, =GICD_BASE
    ldr     r5, =GICC_BASE
    ldr     r11, =(2 << 16)         /* SGI 0 -> core 1 */
2:
    /* Wake core 1 */
    str     r11, [r4, #GICD_SGIR]
    dsb     sy
    /* Fixed busy work inside core 0's slice after waking core 1 */
    ldr     r2, =WARM_WORK
3:  subs    r2, r2, #1
    bne     3b
    /* Wait for SGI 0 back from core 1 */
4:  wfi
    ldr     r0, [r5, #GICC_IAR]
    ubfx    r1, r0, #0, #10
    ldr     r2, =0x3ff
    cmp     r1, r2
    beq     4b
    str     r0, [r5, #GICC_EOIR]
    bl      check_mono
    subs    r8, r8, #1
    bne     2b

    isb
    mrrc    p15, 0, r0, r1, c14
    sub     r0, r0, r6
    bl      put_hex                 /* elapsed ticks */
    ldr     r0, [r10, #OFF_BACK]
    bl      put_hex                 /* backwards count */
    ldr     r0, =PINGS
    bl      put_hex                 /* c0 pings */
    ldr     r0, [r10, #OFF_C1T]
    bl      put_hex                 /* c1 pings */
    b       halt

core1_entry:
    cpsid   if
    ldr     r10, =SHM
    ldr     r11, mode
    cmp     r11, #1
    beq     c1_wfi
    cmp     r11, #2
    beq     c1_wfe
    cmp     r11, #6
    beq     c1_ping

    /* Modes 3 and 4 */
    mov     r0, #1
    str     r0, [r10, #OFF_READY]
    dsb     sy
1:  ldr     r0, [r10, #OFF_GO]
    cmp     r0, #1
    bne     1b
    cmp     r11, #4
    ldreq   r2, =HALF
    ldrne   r2, =LOOPS
    bl      run_loop
    str     r0, [r10, #OFF_C1T]
    mov     r0, #1
    str     r0, [r10, #OFF_DONE]
    dsb     sy
    b       halt

c1_wfi:
    mov     r0, #1
    str     r0, [r10, #OFF_READY]
    dsb     sy
1:  wfi
    b       1b

c1_wfe:
    mov     r0, #1
    str     r0, [r10, #OFF_READY]
    dsb     sy
1:  wfe
    b       1b

c1_ping:
    ldr     r4, =GICD_BASE
    ldr     r0, =0xffff
    str     r0, [r4, #GICD_ISEN0]
    ldr     r5, =GICC_BASE
    mov     r0, #0xf0
    str     r0, [r5, #GICC_PMR]
    mov     r0, #1
    str     r0, [r5, #GICC_CTLR]
    dsb     sy
    mov     r0, #1
    str     r0, [r10, #OFF_READY]
    dsb     sy

    ldr     r8, =PINGS
    mov     r9, #0
    ldr     r11, =(1 << 16)         /* SGI 0 -> core 0 */
1:
2:  wfi
    ldr     r0, [r5, #GICC_IAR]
    ubfx    r1, r0, #0, #10
    ldr     r2, =0x3ff
    cmp     r1, r2
    beq     2b
    str     r0, [r5, #GICC_EOIR]
    bl      check_mono
    add     r9, r9, #1
    str     r9, [r10, #OFF_C1T]
    /* Fixed busy work before replying */
    ldr     r2, =WARM_WORK
3:  subs    r2, r2, #1
    bne     3b
    str     r11, [r4, #GICD_SGIR]
    dsb     sy
    subs    r8, r8, #1
    bne     1b
    b       halt

/* Check CNTPCT >= [r10+OFF_LAST], update it; increment OFF_BACK if smaller. */
check_mono:
    isb
    mrrc    p15, 0, r0, r1, c14
    ldr     r2, [r10, #OFF_LAST_L]
    ldr     r3, [r10, #OFF_LAST_H]
    cmp     r1, r3
    cmpeq   r0, r2
    bhs     1f
    ldr     r2, [r10, #OFF_BACK]
    add     r2, r2, #1
    str     r2, [r10, #OFF_BACK]
1:  str     r0, [r10, #OFF_LAST_L]
    str     r1, [r10, #OFF_LAST_H]
    dsb     sy
    bx      lr

/* Run (2*r2 + 1) instructions timed by CNTPCT; return ticks in r0. */
run_loop:
    isb
    mrrc    p15, 0, r0, r1, c14
1:  subs    r2, r2, #1
    bne     1b
    isb
    mrrc    p15, 0, r2, r3, c14
    sub     r0, r2, r0
    bx      lr

/* Print r0 as 8 lowercase hex digits and a space on UART3 (r9). */
put_hex:
    mov     r3, #8
1:  ror     r0, r0, #28
    and     r1, r0, #15
    cmp     r1, #10
    addlo   r1, r1, #'0'
    addhs   r1, r1, #'a' - 10
    str     r1, [r9]
    subs    r3, r3, #1
    bne     1b
    mov     r1, #' '
    str     r1, [r9]
    bx      lr

halt:
    wfi
    b       halt

    .ltorg
mults:
    .byte   42, 56, 46, 42, 0
