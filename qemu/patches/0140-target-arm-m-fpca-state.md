## Host environment
- QEMU 11.2.0 (Arch Linux package 11.2.0-1, no patches), x86-64

## Emulated environment
- `qemu-system-arm -M mps2-an386` (Cortex-M4 with FPU, no security extension)

## Description
After `migrate` or `loadvm` a Cortex-M4 can lose the contents of its FP registers.

`CONTROL.FPCA` says that the running code has used the FPU, so the next exception must stack the FP registers. QEMU keeps the bit in `env->v7m.control[M_REG_S]`, also for a CPU without the security extension. `vmstate_m` in `target/arm/machine.c` saves only `control[M_REG_NS]`; `control[M_REG_S]` is in `cpu/m-security`, which is sent only with `ARM_FEATURE_M_SECURITY`. So for a Cortex-M4 or M7 FPCA is 0 after a load (11.2.0, the same on master today).

The first exception after the load then stacks a basic frame (EXC_RETURN 0xfffffff9 instead of 0xffffffe9), and a handler that uses the FPU changes s0 to s15 and FPSCR of the code that it interrupted.

The guest below sets s0, runs an integer loop of 1500000000 rounds and reads s0. A SysTick handler writes s0. It prints `K` if s0 was kept and `X` if not.

Expected: `K` with and without a migration. Seen: `.K` without, `X` with one during the loop.

A subsection for CPUs without the security extension that holds `control[M_REG_S]` when it is not 0 fixes it. Its name must not begin with `cpu/m/fp`, or the loader takes it for a subsection of that one.

## Steps to reproduce
```
arm-none-eabi-gcc -mcpu=cortex-m4 -nostdlib -Wl,-Ttext=0 -Wl,-e,0 -o fpca.elf fpca.S
q="qemu-system-arm -M mps2-an386 -display none -nic none -monitor stdio -kernel fpca.elf"
rm -f state
{ sleep 0.6; echo "migrate file:state"; sleep 1; echo quit; } | $q -serial file:first.out > /dev/null
{ sleep 10; echo quit; } | $q -serial file:whole.out > /dev/null &
{ sleep 10; echo quit; } | $q -serial file:second.out -incoming file:state > /dev/null
wait
echo "not saved: $(cat whole.out)   saved: $(cat first.out)   loaded: $(cat second.out)"
```
Seen: `not saved: .K   saved: .   loaded: X`

<details><summary>fpca.S</summary>

```asm
@ Sets s0, runs an integer loop, reads s0. SysTick overwrites s0, as a handler
@ may. Prints '.' at the start and then K if s0 was kept, X if not.
        .syntax unified
        .cpu    cortex-m4
        .fpu    fpv4-sp-d16
        .thumb
        .word   0x20010000, start + 1, 0, 0, 0, 0, 0, 0
        .word   0, 0, 0, 0, 0, 0, 0, tick + 1
        .thumb_func
tick:   mov     r0, #0
        vmov    s0, r0
        bx      lr
        .thumb_func
start:  ldr     r0, =0xe000ed88         @ CPACR: FPU on
        ldr     r1, =0x00f00000
        str     r1, [r0]
        dsb
        isb
        ldr     r4, =0x40004000         @ UART0
        mov     r0, #16
        str     r0, [r4, #0x10]
        mov     r0, #1
        str     r0, [r4, #8]
        ldr     r5, =0x12345678
        vmov    s0, r5
        ldr     r0, =0xe000e010         @ SysTick
        ldr     r1, =250000
        str     r1, [r0, #4]
        mov     r1, #7
        str     r1, [r0]
        mov     r0, #'.'
        str     r0, [r4]
        ldr     r1, =1500000000
1:      subs    r1, #1
        bne     1b
        vmov    r0, s0
        cmp     r0, r5
        ite     eq
        moveq   r0, #'K'
        movne   r0, #'X'
        str     r0, [r4]
2:      b       2b
```
</details>
