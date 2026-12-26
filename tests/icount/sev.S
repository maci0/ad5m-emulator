/*
 * For the Cortex-A7 core of ad5m-mcus: an SEV every 40,000 instructions.
 * Assembled as said in tlb.S.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .arm
1:  ldr     r1, =20000
2:  subs    r1, r1, #1
    bne     2b
    sev
    b       1b
    .ltorg
