## Host environment
- QEMU 11.2.0 (Arch Linux package 11.2.0-1, no patches), x86-64

## Emulated environment
- `qemu-system-arm -M virt -cpu cortex-a15 -icount shift=0,rr=record` and `rr=replay`

## Description
`tlb_mmu_resize_locked()` in `accel/tcg/cputlb.c` shrinks the software TLB when little of it was used for 100 ms. The time comes from `get_clock_realtime()` (lines 302, 352, 483, 654 and 664 in 11.2.0, the same on master today), which is the clock of the host also with `-icount`, and is not in the replay log.

The size decides which old entries are evicted. A guest that changes a page table entry sees until its TLB flush whether the old entry was still there. So with `-icount`, and with record/replay, the run depends on the speed of the host.

The guest below prints `K` (kept) or `E` (evicted). The architecture allows both, but a replay should print what the recording printed. To make the outcome certain, a preloaded `gettimeofday()` stands still in the recording and jumps by 1 s per call in the replay.

Expected: `K` in both. Seen: `K` in the recording, `E` in the replay. With `-icount shift=0,sleep=off` instead of `rr=` the two clocks give `K` and `E` as well.

Taking the time for this window from the instruction counter while icount is in use fixes it. In our tree that is done for a mode of icount of our own only, and there the same guest prints `E` each time.

## Steps to reproduce
```
arm-none-eabi-gcc -march=armv7ve -nostdlib -Wl,-Ttext=0x41000000 -Wl,-e,start -o tlb.elf tlb.S
cc -shared -fPIC -O2 -o hostclock.so hostclock.c
run() {
  LD_PRELOAD=$PWD/hostclock.so HOST_STEP=$1 timeout 20 qemu-system-arm -M virt -cpu cortex-a15 \
    -display none -monitor none -nic none -serial file:$2.out \
    -icount shift=0,rr=$2,rrfile=tlb.rr -device loader,file=tlb.elf,cpu-num=0
}
run 0 record; run 1 replay
cat record.out; echo; cat replay.out
```

<details><summary>tlb.S</summary>

```asm
/*
 * -M virt. Prints K if a stale TLB entry is still there, E if it was evicted.
 * Makes the TLB of QEMU large, uses little of it for 300 ms of virtual time,
 * changes a page table entry without a flush, then reads 15 pages that share
 * its place in a TLB of up to 128 entries.
 */
    .arm
    .equ    L1, 0x42000000
    .equ    L2, 0x42010000
    .equ    PAGES, 0x10000000       /* 8 MiB of 4 KiB pages */
    .equ    OLD, 0x43000000
    .equ    NEW, 0x43001000
start:                              /* loaded at 0x41000000 */
    ldr     r0, =L1                 /* all of memory as it is, in sections */
    ldr     r1, =0xc02
    mov     r2, #0
1:  str     r1, [r0, r2, lsl #2]
    add     r1, r1, #0x100000
    add     r2, r2, #1
    cmp     r2, #4096
    bne     1b
    add     r0, r0, #0x400          /* PAGES >> 20 << 2 */
    ldr     r1, =L2 + 1
    mov     r2, #8
2:  str     r1, [r0], #4
    add     r1, r1, #0x400
    subs    r2, r2, #1
    bne     2b
    ldr     r0, =L2                 /* each page shows OLD */
    ldr     r1, =OLD + 0x32
    mov     r2, #2048
3:  str     r1, [r0], #4
    subs    r2, r2, #1
    bne     3b
    ldr     r0, =OLD
    mov     r1, #'K'
    str     r1, [r0]
    ldr     r0, =NEW
    mov     r1, #'E'
    str     r1, [r0]
    mov     r0, #0
    mcr     p15, 0, r0, c2, c0, 2   /* TTBCR */
    ldr     r0, =L1
    mcr     p15, 0, r0, c2, c0, 0   /* TTBR0 */
    mov     r0, #1
    mcr     p15, 0, r0, c3, c0, 0   /* DACR: client of domain 0 */
    mcr     p15, 0, r0, c8, c7, 0
    mrc     p15, 0, r0, c1, c0, 0
    orr     r0, r0, #1
    mcr     p15, 0, r0, c1, c0, 0
    isb

    mov     r4, #8                  /* use all pages, flush, 8 times */
4:  ldr     r0, =PAGES
    mov     r1, #2048
5:  ldr     r2, [r0]
    add     r0, r0, #4096
    subs    r1, r1, #1
    bne     5b
    mcr     p15, 0, r1, c8, c7, 0
    subs    r4, r4, #1
    bne     4b

    mov     r4, #30                 /* 10 ms with few pages, flush, 30 times */
6:  ldr     r1, =5000000
7:  subs    r1, r1, #1
    bne     7b
    mcr     p15, 0, r1, c8, c7, 0
    subs    r4, r4, #1
    bne     6b

    ldr     r0, =PAGES
    ldr     r2, [r0]
    ldr     r3, =L2
    ldr     r1, =NEW + 0x32
    str     r1, [r3]
    dsb
    mov     r1, #15
    mov     r3, r0
8:  add     r3, r3, #0x80000        /* 128 pages */
    ldr     r2, [r3]
    subs    r1, r1, #1
    bne     8b
    ldr     r2, [r0]
    ldr     r4, =0x09000000         /* PL011 */
    str     r2, [r4]
9:  wfi
    b       9b
    .ltorg
```
</details>

<details><summary>hostclock.c</summary>

```c
#include <stdatomic.h>
#include <stdlib.h>
#include <sys/time.h>

int gettimeofday(struct timeval *restrict tv, void *restrict tz)
{
    static atomic_long calls;
    const char *step = getenv("HOST_STEP");

    tv->tv_sec = 1798084800 + atomic_fetch_add(&calls, 1) *
                 (step ? atol(step) : 0);
    tv->tv_usec = 0;
    return 0;
}
```
</details>
