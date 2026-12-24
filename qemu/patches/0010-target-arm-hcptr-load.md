## Host environment
- QEMU 11.2.0 (Arch Linux package 11.2.0-1, no patches), x86-64

## Emulated environment
- `qemu-system-arm -M orangepi-pc` (Cortex-A7); also `-M virt,secure=on,virtualization=on` (Cortex-A15)

## Description
After `savevm` and `loadvm` (or a migration) every Advanced SIMD instruction in non-secure EL1/EL0 traps to Hyp. Plain VFP instructions go on working.

`cptr_el2_read()` in `target/arm/helper.c` (line 4300 in 11.2.0, the same on master today):

```c
     * Similarly, if NSACR.NSASEDIS is 1 then HCPTR.TASE behaves as RAO/WI.
...
        if (!FIELD_EX32(env->cp15.nsacr, NSACR, NSASEDIS)) {
            value |= R_HCPTR_TASE_MASK;
```

The `!` contradicts the comment and `cptr_el2_write()`. With NSASEDIS = 0 a guest reads HCPTR.TASE as 1 although it is 0. `CPTR_EL2` has no raw accessors, so the same value goes into the snapshot, and the load stores it through `cptr_el2_write()`. From then on the core sees TASE set.

Needed: EL2, EL3 in AArch32, and a core with `ARM_FEATURE_NEON_TRAPS`.

Without the `!` the guest below goes on after the load on both machines (tested in a build of 11.2.0). Seen in the code only: raw accessors for `CPTR_EL2` would be right as well, since a snapshot taken with NSACR.CP10 = 0 holds TCP10 and TCP11 as ones that were never stored.

## Steps to reproduce
The guest repeats `vadd.f32 q0, q0, q1` and prints `.`; it prints `T` for a trap to Hyp.

```
clang --target=armv7a-none-eabi -mcpu=cortex-a7 -mfpu=neon-vfpv4 -nostdlib -fuse-ld=lld \
  -DHCPTR_VALUE=0 -x assembler-with-cpp -Wl,-Ttext=0x40010000 -o neon.elf neon.S
llvm-objcopy -O binary neon.elf neon.bin
qemu-img create -f qcow2 s.qcow2 64M
qemu-system-arm -M orangepi-pc -display none -kernel neon.bin \
  -drive if=none,id=s,format=qcow2,file=s.qcow2 -serial file:out -monitor stdio
(qemu) stop
(qemu) savevm a
(qemu) loadvm a
(qemu) cont
```

Expected: more dots. Seen: `T`.

<details><summary>neon.S</summary>

```asm
@ Orange Pi PC (Cortex-A7, EL2 + EL3), ELF: starts in secure SVC.
@ Goes to non-secure SVC, allows FP everywhere, then repeats one FP
@ instruction and prints '.'; a trap to Hyp prints 'T', an undef 'U'.
        .syntax unified
        .arch   armv7-a
        .arch_extension virt
        .arch_extension sec
        .fpu    neon-vfpv4
        .arm
        .globl  _start
        .align  5
_start:
        mrc     p15, 0, r0, c0, c0, 5
        ands    r0, r0, #3
        bne     hang
        mrs     r0, cpsr
        and     r0, r0, #0x1f
        cmp     r0, #0x1a               @ already in Hyp (Linux boot)
        beq     hyp
        cps     #0x16                   @ Monitor
        mov     r0, #0xc00
        mcr     p15, 0, r0, c1, c1, 2   @ NSACR: CP10, CP11
        movw    r0, #0x101              @ SCR: NS, HCE
        mcr     p15, 0, r0, c1, c1, 0
        isb
        mov     r0, #0x1da              @ Hyp, A I F masked
        msr     spsr_cxsf, r0
        adr     lr, hyp
        movs    pc, lr
hyp:
        adr     r0, hvec
        mcr     p15, 4, r0, c12, c0, 0  @ HVBAR
        movw    r0, #HCPTR_VALUE
        mcr     p15, 4, r0, c1, c1, 2   @ HCPTR
        isb
        mov     r0, #0x1d3              @ SVC
        msr     spsr_cxsf, r0
        adr     r0, svc
        msr     elr_hyp, r0
        eret
svc:
        adr     r0, svec
        mcr     p15, 0, r0, c12, c0, 0  @ VBAR
        mov     r0, #0xf00000
        mcr     p15, 0, r0, c1, c0, 2   @ CPACR
        isb
        mov     r0, #0x40000000
        vmsr    fpexc, r0
        ldr     r4, =0x01c28000         @ UART0
loop:
        vadd.f32 q0, q0, q1             @ the instruction
        mov     r0, #'.'
        str     r0, [r4]
        ldr     r1, =2000000
1:      subs    r1, r1, #1
        bne     1b
        b       loop
trap:   mov     r0, #'T'
        b       say
und:    mov     r0, #'U'
say:    ldr     r4, =0x01c28000
        str     r0, [r4]
hang:   wfi
        b       hang
        .align  5
hvec:   b       hang
        b       hang
        b       hang
        b       hang
        b       hang
        b       trap                    @ Hyp trap
        b       hang
        b       hang
        .align  5
svec:   b       hang
        b       und
        b       hang
        b       hang
        b       hang
        b       hang
        b       hang
        b       hang
```
</details>
