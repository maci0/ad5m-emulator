/*
 * For the cases "tick_booking" and "tick_relock" of test-mcu.ts, whose bytes are
 * in ticks.ts; for the second one with --defsym RELOCK=1:
 *   arm-none-eabi-as -o charge.o charge.S
 *   arm-none-eabi-ld -Ttext=0x08000000 -e 0 -o charge.elf charge.o
 *   arm-none-eabi-objcopy -O binary charge.elf charge.bin
 *
 * It runs on both boards. Every 200 us SysTick wakes the task, which runs WORK insns without a look at
 * the clock and then waits in the idle loop. Just after its start comes a burst
 * of TIM4. So more than 65535 insns follow the ticks in one slice: QEMU has to
 * refill its counter in the middle of the work.
 *
 * The tick and the idle loop are the ones that n32g455-tick.c and
 * n32g455-soc.c describe and look for.
 *
 * With RELOCK the task erases a page of the flash before the work and writes it
 * after it, and locks the flash each time, as a bootloader does. The page gets a
 * copy of the tick, which lies before the one that runs: QEMU finds the other one
 * after each lock. Not in the first round, so that the tick is translated with
 * the hook. In the first ROUNDS the times after both locks go into a sum. The
 * other board works at the same time, so they show whether a lock ended the slice
 * of the CPU.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .syntax unified
    .cpu    cortex-m4
    .thumb
    .equ    TIM4, 0x40000800
    .equ    WORK, 80000
    .equ    STATE, 0x20000200       /* [8]: 0, a task is to run */
    .equ    LIMIT, 0x7fffffff
    .equ    ROUNDS, 1000
    .equ    COPY, 0x08000800
    .equ    TICK, 0x08001000

vectors:
    .word   0x20002000, reset + 1
    .rept   13
    .word   fault + 1
    .endr
    .word   systick + 1
    .rept   30
    .word   fault + 1
    .endr
    .word   tick + 1                /* interrupt 30 */

    .thumb_func
fault:
    b       fault

    .thumb_func
reset:
    cpsid   i
    ldr     r5, =STATE
    movs    r0, #0
    str     r0, [r5, #8]
    str     r0, [r5, #16]
    str     r0, [r5, #20]
    str     r0, [r5, #24]
    .ifdef  RELOCK
    str     r0, [r5, #28]           /* rounds, sum */
    str     r0, [r5, #32]
    str     r0, [r5, #36]
    ldr     r1, =0xe0001000         /* DWT */
    movs    r2, #1
    str     r2, [r1]
    .endif
    ldr     r1, =0x4002101c         /* RCC: TIM4 */
    movs    r0, #4
    str     r0, [r1]
    ldr     r1, =0xe000ed08         /* VTOR, as the stock images set it */
    ldr     r0, =vectors
    str     r0, [r1]
    ldr     r1, =0xe000ed20         /* SysTick below TIM4 */
    ldr     r0, =0x80000000
    str     r0, [r1]
    ldr     r1, =0xe000e100
    ldr     r0, =1 << 30
    str     r0, [r1]
    ldr     r1, =TIM4               /* 10 us of the 8 MHz HSI */
    movs    r0, #79
    str     r0, [r1, #0x2c]
    movs    r0, #1
    str     r0, [r1, #0x0c]
    ldr     r2, =0xe000e010         /* 200 us */
    ldr     r3, =1599
    str     r3, [r2, #4]
    movs    r3, #0
    str     r3, [r2, #8]
    movs    r3, #7
    str     r3, [r2]
    ldr     r3, =2500               /* the timer starts 5 us later */
1:  subs    r3, r3, #1
    bne     1b
    str     r0, [r1]
task:
    cpsie   i
    .ifdef  RELOCK
    ldr     r0, [r5, #36]
    cbz     r0, 2f
    bl      erase
    .endif
2:
    ldr     r0, =WORK / 2
2:  subs    r0, r0, #1
    bne     2b
    .ifdef  RELOCK
    ldr     r0, [r5, #36]
    str     r5, [r5, #36]           /* not the first round */
    cbz     r0, 2f
    bl      write
    .endif
2:
    cpsid   i
    movs    r3, #255
    strb    r3, [r5, #8]
idle:
    bl      irq_poll
    ldrsb.w r3, [r5, #8]
    cmp     r3, #0
    bne     idle
    b       task

    .thumb_func
systick:
    ldr     r0, =STATE
    movs    r1, #0
    strb    r1, [r0, #8]
    bx      lr

    .thumb_func
irq_poll:
    cpsie   i
    nop
    cpsid   i
    bx      lr
    .ltorg

    .ifdef  RELOCK
    .thumb_func
note:
    ldr     r0, =0xe0001004
    ldr     r0, [r0]
    ldr     r3, [r5, #32]
    add     r0, r0, r3, ror #5
    ldr     r3, [r5, #28]
    cmp     r3, #ROUNDS
    it      lo
    strlo   r0, [r5, #32]
    bx      lr

    .thumb_func
unlock:
    ldr     r4, =0x40022000         /* FLASH */
    ldr     r0, =0x45670123
    str     r0, [r4, #4]
    ldr     r0, =0xcdef89ab
    str     r0, [r4, #4]
    ldr     r1, =COPY
    bx      lr

    .thumb_func
erase:
    push    {lr}
    bl      unlock
    movs    r0, #2                  /* PER */
    str     r0, [r4, #0x10]
    str     r1, [r4, #0x14]
    movs    r0, #0x42               /* PER, START */
    str     r0, [r4, #0x10]
    movs    r0, #0x80               /* LOCK */
    str     r0, [r4, #0x10]
    bl      note
    pop     {pc}

    .thumb_func
write:
    push    {lr}
    bl      unlock
    movs    r0, #1                  /* PG */
    str     r0, [r4, #0x10]
    ldr     r2, =TICK
    movs    r3, #(tick_end - tick) / 4
3:  ldr     r0, [r2], #4
    str     r0, [r1], #4
    subs    r3, r3, #1
    bne     3b
    movs    r0, #0x80
    str     r0, [r4, #0x10]
    bl      note
    cmp     r3, #ROUNDS
    itt     lo
    addlo   r3, r3, #1
    strlo   r3, [r5, #28]
    pop     {pc}
    .ltorg
    .org    TICK - 0x08000000
    .endif

    .balign 4
    .thumb_func
tick:
    .hword  0xb508, 0x4812, 0x2101
    bl      status
    .hword  0xb900, 0xbd08, 0x2101, 0x480e
    bl      clear
    .hword  0x4a0e, 0x490e, 0x6813, 0x3301, 0x428b, 0xd804, 0x6013
    .hword  0xe8bd, 0x4008
    b.w     count
    .org    tick + 76
    .word   TIM4, STATE + 16, LIMIT

    .balign 4
    .thumb_func
status:
    .hword  0x6903, 0x8982, 0xea13, 0x0001, 0xb292, 0xd003, 0x420a, 0xbf14
    .hword  0x2001, 0x2000, 0x4770

    .balign 4
    .thumb_func
clear:
    .hword  0x6903, 0xea23, 0x0101, 0x6101, 0x4770

    .balign 4
    .thumb_func
count:
    .hword  0x4b0a, 0x781b, 0xb13b, 0x4a0a, 0x490a, 0x6813, 0x3301, 0x428b
    .hword  0xbf88, 0x4b09, 0x6013, 0x4b09, 0x4909, 0x681a, 0x3201, 0x601a
    .hword  0x681a, 0x428a, 0xbf84, 0x2200, 0x601a, 0x4770
    .word   STATE + 12, STATE + 20, LIMIT, 0, STATE + 24, LIMIT
tick_end:
    .space  256                     /* what the search reads past the last one */
