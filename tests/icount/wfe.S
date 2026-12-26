/*
 * For a board of ad5m-mcus: wakes itself once with its own SEV, notes that at
 * 0x20000004, and then counts at 0x20000000 how often it leaves WFE. Nothing
 * on the board sets an event. Assembled as said in tlb.S, with
 * -mcpu=cortex-m4.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .syntax unified
    .thumb
vectors:
    .word   0x20002000
    .word   0x08000001 + (reset - vectors)
reset:
    mov.w   r4, #0x20000000
    movs    r0, #0
    movs    r1, #1
    str     r0, [r4]
    sev
    wfe
    str     r1, [r4, #4]
1:  wfe
    adds    r0, r0, #1
    str     r0, [r4]
    b       1b
