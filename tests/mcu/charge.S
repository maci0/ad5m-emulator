/*
 * For the case "tick_booking" of test_mcu.py, which holds the assembled bytes:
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
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
    .syntax unified
    .cpu    cortex-m4
    .thumb
    .equ    TIM4, 0x40000800
    .equ    WORK, 80000
    .equ    STATE, 0x20000200       /* [8]: 0, a task is to run */
    .equ    LIMIT, 0x7fffffff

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
    ldr     r0, =WORK / 2
2:  subs    r0, r0, #1
    bne     2b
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
    .space  256                     /* what the search reads past the last one */
