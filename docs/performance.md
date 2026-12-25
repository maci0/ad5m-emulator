# Where the host time goes

The profile is from before the changes below. Native build of `e41725a`, OTA 5.2.0, both controllers, `-icount
shift=1,sleep=off`, Ryzen 9 9950X with other work running (load 13 to 25). `perf
record` for 20 s on the thread that runs all guest CPUs, about 20,000 samples
each. Two print samples (480 and 540 virtual s) agree within 3 points. The
browser has other costs per operation, so there the shares differ. The order of
work inside QEMU is the same.

One virtual second costs 0.77 host seconds on the idle home screen and 1.8 while
`Cube-PLA-Test.gx` prints.

| Part | Idle | Print | Idle, host s per virtual s | Print, host s per virtual s |
|---|---|---|---|---|
| Mainboard controller | 24 % | 13 % | 0.19 | 0.24 |
| Eboard controller | 22 % | 12 % | 0.17 | 0.22 |
| Controllers, not told apart | 14 % | 8 % | 0.11 | 0.15 |
| Both A7 cores | 19 % | 44 % | 0.15 | 0.80 |
| Timers and choosing the next CPU | 18 % | 17 % | 0.14 | 0.30 |
| Not attributed | 2 % | 6 % | 0.02 | 0.10 |

The same samples by kind of work:

| Work | Idle | Print |
|---|---|---|
| Translated guest code | 15 % | 29 % |
| Interrupt entry and exit | 25 % | 15 % |
| Device access, with its re-translation under icount | 16 % | 10 % |
| CPU loop and scheduler | 11 % | 9 % |
| Timers and deadlines | 10 % | 9 % |
| Finding the next translation block | 7 % | 7 % |
| TLB and page walks | 6 % | 10 % |
| Global lock outside device access | 6 % | 5 % |
| Other helpers | 4 % | 7 % |
| Translation | 0.5 % | 0.5 % |

Across these rows, `pthread_mutex_lock` and `unlock` take 25 % idle and 17 %
printing. The display takes 0.3 % and 2.4 to 3.5 %, counted under TLB and other
helpers. The main thread and the disk workers use about 0.05 of another core.

Both controller images take a 100 kHz timer interrupt, 200,000 per virtual
second. They cause most of the controller time, and it hardly depends on what
the printer does.

Instructions, of 500 M per virtual second, one reading each:

| CPU | Idle | Print |
|---|---|---|
| A7 cores | 6 % | 83 % |
| Mainboard controller | 92 % | 15 % |
| Eboard controller | 3 % | 2 % |

The controllers' numbers include idle time that is charged without being
executed, so they do not measure work.

While printing, `firmwareExe` uses 41 to 43 % of both A7 cores (`top` in the
guest at 450 virtual s) and Klipper 2 %. The two hottest loops are in
`libQtGui.so.4.8.6`: `destStoreARGB32` (0x29891c), which stores pixels into a
picture with straight alpha, and `qt_memfill32` (0x2bf898), which fills with one
colour. In the profile these two pages of code take 13 % of the thread. A
backend with slow generated code feels this first.

The cost comes from a pixel format, see [the print page](wasm.md#the-print-page-and-its-pixel-format).

## How small a difference can be shown

The same build against itself, in turn, in the print, Chromium, on a rented
machine with nothing else running: 8.2 % less CPU for one side, with the same
sign in 5 of 5 pairs. So five pairs prove nothing below about 10 %. The cause of
the scatter is not known yet. A smaller difference needs the old build twice in
the series, random order, at least 12 rounds, an interval, and two machines.

## What is left in the browser build

Print of `Cube-PLA-Test.gx` with patch 0119 and the premultiplied `libQtGui`,
build of `3457b9b` with 0119, Chromium 159, `shift=0`. One session from a saved
machine without interruption, 15 s of samples of the thread that runs all guest
CPUs at each mark. The speed is that of a second session beside it, without
profiling.

| Wall time | Unoptimised blocks and their entry | Optimised blocks | Host CPU s per virtual s | Virtual s per wall s | Load |
|---|---|---|---|---|---|
| 0.5 min | 26 + 6 % | 23 % | 1.63 | 0.61 | 15 |
| 3 min | 13 + 5 % | 41 % | 1.63 | 0.61 | 20 |
| 6 min | 8 + 4 % | 49 % | 1.73 | 0.57 | 17 |

So a visitor gets about 0.6 virtual seconds per second while printing, on this
host. The share of unoptimised code falls by itself, but the speed did not rise
with it. Whether the later layers cost more or the host slowed down was not
separated. At 10 minutes the print was over; the machine then ran at 0.93.

Chromium compiles each function quickly first and optimises it once it has used
a budget of 13 million, counted roughly in bytes of executed code (V8 15.9,
`wasm_tiering_budget`, `TierupCheck` in `liftoff-compiler.cc`). A run of a block
charges its code size up to the exit and 60, so small blocks wait for thousands of
runs. The budget belongs to the function, so the size of our modules does not
enter into it. A module can ask for optimised code with compilation hints, but
they are experimental and off by default. V8's main branch charges at least 2,500
more per tail call, which will optimise small blocks earlier.

Shares at 6 minutes. The gains are estimates, not measurements:

| Share | What | What could be done | Estimated gain | Risk for repeatability |
|---|---|---|---|---|
| 49 % | Optimised blocks | Better code for the hot blocks; which ones was not examined | unknown | Low if the instruction counts stay |
| 16 % | Finding the next block when it is not linked | Look into the jump cache inside the block; fewer flushes of it. A larger one would help only the 8 to 9 % of A7 lookups that find another address | 5 to 8 % | Low. A stale block would be a wrong result |
| 12 % | Unoptimised blocks and their entry | Nothing, it falls by itself | | |
| 4 % | TLB fills | Fewer flushes, a larger TLB | 1 to 2 % | Low |
| 3 to 4 % | Locks, mostly around device accesses | Fewer lock operations per access | 2 to 3 % | Medium: other threads could act at other moments |
| 3 % | Interrupt entry and exit of the controllers | Copy the exception frame in one access | 1 % | Low |

Real time needs about 40 % less host time. The estimated items add up to about
10 to 15 %, so no further round was started. Firefox was not profiled.

## Proposals

"At most" is the share of samples that contain the code. "Estimate" comes from
reading that code. "Measured" is the drop in host instructions of the vCPU
thread per virtual second; CPU time is in the text below.

| # | Change | At most, idle / print | Estimate | Measured |
|---|---|---|---|---|
| 1 | Copy the eight words of a Cortex-M exception frame in one access. Today each word walks the MPU and the memory map | 15 / 9 % | 11 / 6 % | dropped, see Timer bursts |
| 2 | End the translation block at an instruction that was seen to access a device. Today icount leaves the block, looks it up under a lock and starts a one-instruction block each time (patch 0009) | 8 / 5 % | 7 / 4 % | 16.4 / 10.2 %, with bursts 33.4 / 17.6 % |
| 3 | NVIC: look only at pending and active vectors (patch 0007) | 6 / 4 % | 5 / 3 % | 5.2 / 2.7 % |
| 4 | Read the next deadline once per scheduler round, without the lock. Today it is read three times | 6.5 / 6 % | 4 / 3.5 % | 2.7 / 3.1 %, with bursts 0.5 / -0.4 %. Not merged |
| 5 | Display: skip the second TLB pass of a frame under icount | 0.3 / 3 % | 0 / 1 % | 0.3 / 1.5 % |
| 6 | Controller timer registers without the global lock. Needs a check of every path that touches the timer from the main thread | 6 / 3 % | 4 / 2 % | not built |

Measured in three rounds. In each, the builds ran side by side: 2 to 60 virtual s
(boot), 70 to 115 (idle) and 480 to 595 (print).

| Change | Span | Instructions, each round | CPU time, each round |
|---|---|---|---|
| 3 against the base | boot | 3.1, 3.7, 3.6 % | 4.1, 4.1, 3.8 % |
| | idle | 5.0, 5.2, 5.4 % | 7.5, 4.9, 5.6 % |
| | print | 3.8, 2.6, 1.8 % | 5.4, 2.3, 0.6 % |
| 5 on top of 3 | boot | 0.8, 1.0, 0.3 % | 0.3, 1.1, -0.3 % |
| | idle | 0.6, 0.4, -0.2 % | 0.3, 0.6, -1.3 % |
| | print | 1.3, 0.5, 2.8 % | 2.0, -0.2, 3.8 % |

The CPU time gain of 5 is inside the spread. Its first form, one clear per frame
instead of one per run of pages, was based on a wrong guess: 5,000 dirty frames
had 5,052 runs.

Changes 4 and 2 on `df18521`, three rounds for each burst setting, host load 10
to 20. Drop in instructions, each round:

| Change | Span | `burst-us=0` | `burst-us=200` |
|---|---|---|---|
| 4 against the base | boot | 1.5, 1.5, 1.6 % | 2.2, 1.4, 0.8 % |
| | idle | 2.7, 2.5, 2.8 % | 0.6, 0.3, 0.6 % |
| | print | 3.7, 2.7, 2.8 % | 1.5, -3.1, 0.3 % |
| 2 on top of 4 | boot | 10.1, 11.0, 10.4 % | 15.0, 15.8, 15.6 % |
| | idle | 16.4, 16.5, 16.4 % | 33.1, 33.4, 33.7 % |
| | print | 9.9, 10.1, 10.8 % | 19.5, 16.5, 16.7 % |

4 is not merged: with bursts, one print pair shows more instructions, and the
others gain little. The CPU time of 2 fell by 7 to 20 % without bursts and by 15
to 44 % with them.
0009 alone, one round: boot 11.0 %, idle 16.1 %, print 11.7 % fewer without
bursts, 15.5, 33.1 and 14.2 % with them. In that print pair the CPU time was
3.7 % higher with 0009.


## Timer bursts

`-global n32g455-tim.burst-us=200` delivers 200 us of the 100 kHz timer
interrupts back to back, on both controllers. Host instructions of the vCPU
thread per virtual second on `df18521`, without 0009, three rounds side by side,
host load 10 to 19:

| Span | off (default) | 200 | Fewer, each round |
|---|---|---|---|
| boot | 14.6 G | 9.6 G | 34.8, 34.6, 33.5 % |
| idle | 9.8 G | 4.7 G | 52.1, 52.1, 52.1 % |
| print | 16.1 G | 10.5 G | 35.2, 33.6, 35.1 % |

CPU time fell by 33 to 35 %, 48 to 55 % and 18 to 35 %. An earlier series on
`c780b8e` with the eboard fix gave 32, 51 and 33 %.

The motors keep their step times: with 0 and 200 the edges are at most 352 ns
apart on the extruder (MCU suite), and whole prints with 200 pass
`compare-motion.ts` (ledger).

Of the 20 ticks in such a burst 18 are charged, not executed (patch 0164,
`n32g455-tick.c`): the counters and registers get the values that the handler
would leave, and its instructions come off the budget, so virtual time is the
same. The first tick runs because its registers have to be known, the last one
because it leaves the handler. A burst is also executed further when SysTick or
another interrupt of the same or a higher priority is pending, when a counter of
the handler reaches its limit, at the end of an icount slice, while accesses are
traced and under a debugger. In a print 90 % of the ticks of the eboard and 89 %
of those of the mainboard are charged. The handler is known by its code only.
Before each charge the vector and the code are compared with what was recognised.
`-global n32g455-soc.tick-skip=off` runs every tick.

A charge takes its instructions only from the part of the budget that the CPU
has in hand (`icount_charge()`), never from what follows. So the place where
instructions are booked, and with it the lead that is saved with the machine, is
the same with and without charging. The first version did not keep to that in a
slice of more than 65535 instructions. Such slices occur during the start.

CPU time in the browser per virtual second, `01be549` against `f0380c0`, one run
at a time, 12 rounds in random order with the base twice, medians with the 95 %
interval of the change. The settings page is its Move tab with nothing moving, the
print is `Cube-PLA-Test.gx`:

| Page | Browser, machine | Whole browser: before, after | Change | Base against itself | Guest thread: change |
|---|---|---|---|---|---|
| Settings | Chromium, perf-1 | 0.903, 0.604 s | -33.8 % (-34.2 to -32.1) | -0.9 % (-4.0 to +0.3) | -37.2 % (-37.8 to -35.4) |
| Settings | Chromium, perf-19 | 0.934, 0.637 s | -33.7 % (-36.3 to -30.4) | +4.8 % (-1.7 to +7.0) | -37.1 % (-39.6 to -33.9) |
| Settings | Firefox, perf-20 | 1.138, 0.748 s | -35.3 % (-37.9 to -31.3) | +0.8 % (-2.5 to +3.2) | -38.7 % (-41.2 to -34.9) |
| Settings | Firefox, perf-21 | 1.110, 0.719 s | -34.9 % (-36.3 to -32.8) | -1.7 % (-2.7 to +1.2) | -38.1 % (-39.5 to -36.1) |
| Print | Chromium, perf-1 | 2.270, 1.928 s | -16.0 % (-18.1 to -14.7) | +1.3 % (-1.6 to +3.0) | -17.0 % (-19.0 to -15.7) |
| Print | Chromium, perf-19 | 2.505, 2.070 s | -18.9 % (-20.5 to -14.1) | -0.1 % (-4.9 to +4.0) | -19.6 % (-21.0 to -15.0) |
| Print | Firefox, perf-20 | 3.134, 2.513 s | -16.6 % (-19.6 to -14.9) | +0.8 % (-6.3 to +3.6) | -17.2 % (-20.0 to -15.5) |
| Print | Firefox, perf-21 | 2.975, 2.440 s | -17.3 % (-20.1 to -15.0) | +1.5 % (+0.4 to +3.5) | -17.9 % (-20.4 to -15.5) |

In the print these machines are slower than real time, and the wall time per
virtual second falls by the same share as the thread. On the settings page they
almost keep up with real time, so it falls by 1.5, 2.2, 4.5 and 3.4 % only.

Native, CPU time of the whole process per virtual second, against `f0380c0` twice, 12
rounds, one run at a time. `-icount shift=0,sleep=on,align=on`, `burst-us=200`, start
from the boot chain on the disk, machine loaded from a save, no page attached, builds
of `scripts/build-native.sh` and not the files of the release:

| Page | Machine | Before, after | Change | Base against itself |
|---|---|---|---|---|
| Home screen | ctl-1 | 0.457, 0.244 s | -46.7 % (-49.4 to -44.6) | -1.3 % (-3.9 to +0.5) |
| Home screen | ctl-2 | 0.418, 0.227 s | -46.9 % (-47.5 to -43.7) | -1.2 % (-4.1 to +1.1) |
| Print | ctl-1 | 0.897, 0.715 s | -21.6 % (-23.5 to -18.9) | -2.2 % (-4.6 to +4.3) |
| Print | ctl-2 | 0.874, 0.688 s | -22.4 % (-24.8 to -20.7) | -0.9 % (-2.6 to +2.8) |

The home screen ran at real time in every run, the print too on ctl-2. On ctl-1 the
print ran faster than real time, 1.12 virtual seconds per second before and 1.19
after, to make up time lost by the loading.

The comparison of the code before each charge takes 0.2 % of the native guest
thread on the home screen and at most 0.05 % in a print (call stacks, two
machines). Its share in the browser is not measured.

Proposal 1 is dropped: with bursts, exception stacking is in 1.6 % (idle) and
1.3 % (print) of the samples.

## Misses of the per-CPU block cache

Lookups per virtual second and the share that misses, one run:

| CPU | Lookups, idle / print | Miss: same address, other flags | Miss: empty slot | Miss: other address |
|---|---|---|---|---|
| A7 core 0 | 0.8 / 2.1 M | 1.5 / 4.6 % | 22 / 18 % | 5 / 9 % |
| A7 core 1 | 0.5 / 1.7 M | 0.9 / 3.7 % | 21 / 17 % | 5 / 8 % |
| Mainboard controller | 2.1 / 1.8 M | 25 / 25 % | 0 / 0 % | 0.1 / 1.1 % |
| Eboard controller | 1.4 / 1.5 M | 28 / 28 % | 0 / 0 % | 0 / 0.3 % |

On the controllers the one-instruction block of a device access and the normal
block of the same address push each other out of the slot, half of the misses
each way. Patch 0009 ends this: up to the
home screen (130 virtual s, one run each) repeated accesses fell from 53.0 M to
258 on the mainboard and from 49.5 M to 199 on the eboard, and no slot is lost to
them any more. On the A7 cores most misses find a slot
emptied by a flush.
