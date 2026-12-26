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

The ticks of such a burst are charged, not executed (patches 0164 and 0179,
`n32g455-tick.c`): the counters and registers get the values that the handler
would leave, and its instructions come off the budget, so virtual time is the
same. All 20 are charged, the last one up to the return of the handler. A burst
is executed when SysTick or another interrupt of the same or a higher priority
is pending, when interrupts are masked or `SEVONPEND` is set, when a counter of
the handler reaches its limit, at the end of an icount slice, while accesses are
traced and under a debugger. From a start through a whole print, 901
virtual s, 99.6 % of the ticks of the mainboard and 98.8 % of those of the eboard
are charged. The handler is known by its code only. Before each charge the vector
and the code are compared with what was recognised.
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
thread on the settings page and at most 0.05 % in a print (call stacks, two
machines). Its share in the browser is not measured.

Proposal 1 is dropped: with bursts, exception stacking is in 1.6 % (idle) and
1.3 % (print) of the samples.

## v1.0.0 against v1.1.0 in the browser

CPU time per virtual second of the whole browser with everything that differs
between the versions, 12 rounds in random order, one run at a time, v1.0.0 twice in
each round, 20 virtual s after 4 for warming up, medians with the 95 % interval.
Each version runs with its own page sources and QEMU, from a machine that it saved
itself in the same way. v1.1.0 runs with `emmc=hs200`. Both have the disk of v1.1.0,
so the packs of v1.0.0 are not in this. The home screen was saved before any touch.
The print is at layer z 1.20 in both, the filament 2 to 3 mm apart:

| Page | Browser, machine | v1.0.0, v1.1.0 | Change | v1.0.0 against itself | Guest thread: change | Wall time: change |
|---|---|---|---|---|---|---|
| Home screen | Chromium, perf-20 | 1.022, 0.683 s | -33.1 % (-34.8 to -30.1) | -2.0 % (-5.3 to +4.4) | -36.4 % (-37.8 to -33.6) | -4.3 % (-4.9 to -3.0) |
| Home screen | Chromium, perf-21 | 0.873, 0.604 s | -30.1 % (-32.4 to -29.5) | -0.2 % (-2.9 to +2.9) | -33.6 % (-35.4 to -32.9) | -1.1 % (-1.4 to -0.6) |
| Home screen | Firefox, perf-20 | 1.136, 0.754 s | -34.6 % (-36.7 to -30.6) | -1.1 % (-4.3 to +4.8) | -37.3 % (-39.3 to -33.7) | -5.5 % (-6.5 to -3.8) |
| Home screen | Firefox, perf-21 | 1.074, 0.713 s | -33.8 % (-34.8 to -32.9) | -0.4 % (-2.6 to +1.6) | -37.1 % (-38.0 to -35.9) | -4.0 % (-4.6 to -3.3) |
| Print | Chromium, perf-19 | 2.424, 2.001 s | -18.4 % (-22.2 to -14.6) | +3.3 % (-0.5 to +5.9) | -19.4 % (-22.7 to -15.5) | -19.3 % (-22.7 to -15.5) |
| Print | Chromium, perf-20 | 2.324, 1.967 s | -15.2 % (-19.1 to -11.7) | -1.0 % (-2.7 to +0.8) | -16.4 % (-20.2 to -13.0) | -16.4 % (-20.1 to -13.0) |
| Print | Firefox, perf-1 | 3.032, 2.520 s | -15.5 % (-19.9 to -12.5) | +1.6 % (-3.4 to +8.1) | -16.1 % (-20.3 to -13.1) | -16.0 % (-20.3 to -13.1) |
| Print | Firefox, perf-19 | 2.781, 2.305 s | -17.7 % (-19.2 to -16.5) | +0.7 % (-4.1 to +3.8) | -18.1 % (-19.6 to -17.1) | -18.0 % (-19.5 to -17.0) |

The home screen runs at almost real time in both versions, so its wall time hardly
changes. The print is slower than real time on all these machines.

## v1.0.0 against v1.1.0 on Linux

CPU time per virtual second of the whole QEMU process, 12 rounds in random order,
one run at a time, v1.0.0 twice in each round, medians with the 95 % interval of
the median over the rounds. v1.0.0 is the published program with the parts that it
downloads. v1.1.0 has the published QEMU in a program built from `78f430d`, before
the release. Each run is a first start without options on a new printer, firmware
5.2.0, no page open, so HS200 and the other build options of v1.1.0 are in the
difference. Three rented computers of the same kind, 4 processors of an "Intel Xeon
Processor", 4 rounds on each:

| Page | Computer | v1.0.0, v1.1.0 | Change | v1.0.0 against itself | Rounds |
|---|---|---|---|---|---|
| Home screen | all | 0.447, 0.202 s | -55.2 % (-57.2 to -53.1) | -7.2 % (-12.1 to +2.1) | 12 |
| Home screen | nat-2 | 0.471, 0.197 s | -55.6 % (-64.5 to -45.2) | -9.6 % (-13.5 to +9.9) | 4 |
| Home screen | nat-3 | 0.438, 0.191 s | -56.3 % (-57.8 to -53.3) | -1.2 % (-6.0 to +4.4) | 4 |
| Home screen | nat-4 | 0.428, 0.216 s | -53.9 % (-55.6 to -47.7) | -15.9 % (-26.5 to +4.3) | 4 |
| Print | all | 0.896, 0.647 s | -26.6 % (-29.1 to -24.8) | +0.4 % (-2.1 to +4.8) | 8 |
| Print, all rounds | all | 0.905, 0.669 s | -26.6 % (-28.8 to -22.9) | 0.0 % (-3.1 to +1.5) | 12 |
| Print, all rounds | nat-2 | 0.943, 0.683 s | -23.5 % (-40.7 to -14.6) | -1.0 % (-4.0 to +2.0) | 4 |
| Print, all rounds | nat-3 | 0.885, 0.632 s | -27.1 % (-33.1 to -24.8) | +0.2 % (-2.1 to +4.8) | 4 |
| Print, all rounds | nat-4 | 0.910, 0.704 s | -27.1 % (-29.1 to -15.0) | -3.7 % (-21.4 to +8.2) | 4 |

With 4 rounds the interval is the lowest and the highest round. The home screen is
idle, from 90 to 150 s after it first stands still: before that both versions run
faster than real time to make up for the start. The print is the first file of the
printer, from 100 to 250 mm of filament. In four of its rounds a run of v1.0.0 was
more than 2 % off real time; the row with 8 rounds leaves them out, as fixed
beforehand. v1.1.0 kept real time in all of them. At the home screen v1.0.0 differs
from itself by up to 27 % in a round, so the change there is about half, not a
number to the percent. No comparison of this kind was made on macOS, which v1.0.0
did not have, or on Windows.

## v1.1.0 against v1.2.0 in the browser

CPU time per virtual second of the whole browser with everything that differs
between the versions, 12 rounds in random order, one run at a time, v1.1.0 twice in
each round, 20 virtual s after 4 for warming up, medians with the 95 % interval.
Each version runs with its own page sources and QEMU, from a machine that it saved
itself with the same steps on that computer. Both have the 5.2.0 disk of v1.1.0 and
`emmc=hs200`. A new printer of v1.2.0 also has the transfer times of the eMMC and
the heat of the processor; the column "without" is v1.2.0 with neither. The home
screen was saved before any touch:

| Page | Browser, machine | v1.1.0, v1.2.0 | Change | Change without | v1.1.0 against itself | Guest thread: change | Wall time: change |
|---|---|---|---|---|---|---|---|
| Home screen | Chromium, perf-1 | 0.626, 0.493 s | -21.0 % (-23.3 to -19.1) | -22.4 % (-24.0 to -19.8) | +1.3 % (-1.9 to +3.4) | -23.7 % (-26.0 to -22.2) | -2.7 % (-2.9 to -2.4) |
| Home screen | Chromium, perf-19 | 0.596, 0.474 s | -20.3 % (-21.5 to -18.1) | -23.5 % (-25.0 to -20.6) | -1.7 % (-4.3 to +0.4) | -23.4 % (-24.7 to -21.2) | -1.3 % (-1.7 to -1.2) |
| Home screen | Firefox, perf-20 | 0.667, 0.580 s | -12.6 % (-15.0 to -11.6) | -14.4 % (-16.8 to -12.2) | -0.1 % (-3.4 to +3.0) | -15.5 % (-18.2 to -14.3) | -2.3 % (-2.5 to -2.0) |
| Home screen | Firefox, perf-21 | 0.577, 0.502 s | -13.2 % (-14.0 to -12.6) | -12.9 % (-13.7 to -12.1) | 0.0 % (-1.0 to +1.4) | -17.1 % (-17.9 to -16.4) | -1.7 % (-1.8 to -1.4) |
| Print | Chromium, perf-1 | 1.891, 1.314 s | -30.6 % (-32.2 to -28.6) | -31.8 % (-33.5 to -31.1) | -1.3 % (-2.3 to +1.3) | -31.3 % (-33.1 to -29.6) | -29.6 % (-31.3 to -27.4) |
| Print | Chromium, perf-19 | 1.826, 1.292 s | -28.6 % (-30.1 to -27.6) | -30.6 % (-32.2 to -28.7) | -1.9 % (-2.3 to +2.2) | -29.4 % (-30.7 to -28.6) | -27.0 % (-27.6 to -26.0) |
| Print | Firefox, perf-20 | 2.106, 1.581 s | -25.5 % (-26.2 to -23.4) | -24.3 % (-26.6 to -22.2) | -1.4 % (-3.4 to +0.6) | -26.8 % (-27.9 to -25.2) | -26.8 % (-27.9 to -25.2) |
| Print | Firefox, perf-21 | 1.830, 1.439 s | -22.2 % (-23.0 to -21.0) | -23.3 % (-23.8 to -23.0) | +0.3 % (-0.4 to +1.4) | -24.2 % (-25.0 to -23.0) | -23.8 % (-24.4 to -22.6) |

The home screen runs at almost real time in both versions, so its wall time hardly
changes. The print is slower than real time on all these machines.

Resident memory of the largest process of the browser at the end of the span is lower:
in the print by 3.8 and 4.3 % in Chromium and by 1.6 and 2.5 % in Firefox, on the
home screen by 2.1 and 2.3 % in Chromium. On the home screen in Firefox no change is
shown on both machines (-0.6 and -0.3 %, the second from -0.5 to +0.1).

The spans are equal in time, not in work. In the print on perf-19 both versions print
the same part, to about 1 mm of filament. On perf-1, perf-20 and perf-21 v1.2.0
begins 3, 4 and 6 mm later and prints 41, 40 and 38 mm in its span, v1.1.0 43, 43 and
42. v1.2.0 without the transfer times begins within 3.5 mm in the print and 2 s at the
home screen of v1.1.0, and its gain is about the same. The two forms of v1.2.0 were not
compared as a pair of their own, so this shows no cost of the transfer times. The start
is not in the numbers: with them it takes 3.5 to 4 s of the printer's time longer.

A second series of 12 rounds shows what the shift is worth. v1.2.0 ran from its own
machine and from one saved where v1.1.0 begins, to 0.4 mm on perf-1 and 0.1 mm on
perf-21. Whole browser, print, against v1.1.0:

| Browser, machine | From its own place | From the place of v1.1.0 | The place alone | v1.1.0 against itself |
|---|---|---|---|---|
| Chromium, perf-1 | -30.4 % (-33.3 to -29.4) | -28.6 % (-30.3 to -27.4) | +2.6 % (+1.9 to +5.7) | +3.5 % (+1.3 to +6.6) |
| Firefox, perf-21 | -22.1 % (-22.5 to -20.8) | -23.5 % (-24.2 to -23.0) | -2.1 % (-2.8 to -0.9) | +1.2 % (-0.2 to +2.1) |

The gain stands from the same place. The place is worth about 2 % of the processor time,
with opposite signs on the two machines, so the first table is neither too good nor too
bad as a whole. perf-20 was not repeated.

## v1.2.0 against v1.3.0 in the browser

CPU time per virtual second of the whole browser in the print, 20 virtual s after 4
for warming up, random order, one run at a time, v1.2.0 (`4c72cd20`) twice in each
round, against the final v1.3.0 PGO+LTO build (`231de6a6`) with and without
`cpu-speed=on`, medians over rounds. All sides start at the same filament mark on
each computer (`105` to `110` mm):

| Page | Browser, machine | Rounds | v1.2.0, v1.3.0 | Change | Change without `cpu-speed` | v1.2.0 against itself | Guest thread: change | Wall time: change |
|---|---|---:|---|---|---|---|---|---|
| Print | Chromium, perf-19 | 12 | 1.078, 0.955 s | -12.1 % (-12.5 to -10.9) | -16.0 % (-16.4 to -15.4) | +0.3 % (-0.2 to +0.9) | -13.2 % (-13.7 to -11.9) | +0.3 % (+0.2 to +0.9) |
| Print | Chromium, perf-30 | 12 | 1.128, 0.980 s | -12.5 % (-13.1 to -11.7) | -15.1 % (-16.1 to -14.3) | -0.2 % (-0.6 to +0.4) | -13.5 % (-14.2 to -12.9) | -1.8 % (-2.3 to -1.6) |
| Print | Firefox, perf-29 | 10 | 1.416, 1.224 s | -14.5 % | -17.6 % | +0.0 % | -15.2 % | -9.4 % |
| Print | Firefox, perf-3 | 10 | 1.375, 1.182 s | -14.2 % | -18.2 % | +0.9 % | -14.8 % | -6.7 % |

The Firefox series stopped after 10 of 12 rounds when the rented machines were
returned. The home screen and the start were not measured on the final build
`231de6a6`. On the pre-`cpu-speed` PGO+LTO build (`72471fe8`, 4 machines, 24 rounds
home, 12 rounds start), whole-browser CPU fell by 15.2 and 14.9 % on the home screen
in Chromium and 15.7 and 14.8 % in Firefox, and wall time of the start fell by 14.4
and 14.7 % in Chromium and 15.8 and 14.5 % in Firefox. Separately, stopping redraws
of the 3D scene while the printer stands still cut whole-browser CPU on the idle home
screen by 26.2 % in Chromium and 32.1 % in Firefox (6 paired rounds on one machine).
Phones, WebKit, 5.1.9 and native speed were not measured.

## v1.3.0 against v1.4.0 in the browser

CPU time per virtual second of the whole browser, 12 rounds in random order, one
run at a time, v1.3.0 (`231de6a6`) twice in each round, against the v1.4.0 PGO+LTO
build (`0a809df4`) with `emmc=hs200,timed,cpu-speed` on the neutral 5.1.9 disk
and saved states from `wasm/bench/prepare.sh` (`menu.state` `71901fc0`, `print.state`
`6a1115b6`), 20 virtual s after 4 for warming up on the home screen and print, and
35 virtual s from power on for the start, medians with the 95 % interval on one
rented computer per series:

| Page | Browser | v1.3.0, v1.4.0 (whole browser) | Change | v1.3.0 against itself | Guest thread: change | Wall time: change | Resident memory |
|---|---|---|---|---|---|---|---|
| Start | Chromium | 2.152, 1.938 s | -10.9 % (-13.2 to -6.5) | -3.0 % (-4.8 to +3.7) | -10.8 % (-12.4 to -6.9) | -10.6 % (-12.3 to -6.7) | 915 to 914 MB (-0.1 %) |
| Print | Chromium | 1.356, 1.335 s | -5.7 % (-8.4 to -1.9) | +5.1 % (+1.5 to +7.0) | -6.5 % (-8.9 to -2.5) | -5.0 % (-6.2 to -1.6) | 1094 to 904 MB (-17.4 %) |
| Home screen | Chromium | 0.509, 0.498 s | -2.6 % (-6.9 to -0.2) | +3.4 % (-5.9 to +5.5) | -3.9 % (-8.5 to -1.5) | -0.4 % (-0.8 to -0.1) | 1017 to 792 MB (-22.0 %) |
| Print | Firefox 162 | 3.986, 3.866 s | -1.7 % (-7.3 to -0.1) | +0.5 % (-4.1 to +4.3) | -2.0 % (-7.7 to -0.5) | -3.2 % (-7.4 to +1.8) | 1204 to 1010 MB (-16.1 %) |
| Home screen | Firefox 162 | 0.577, 0.540 s | -5.9 % (-8.6 to -3.6) | -3.2 % (-7.6 to +10.7) | -7.5 % (-9.9 to -4.9) | -1.2 % (-1.3 to -0.7) | 1061 to 834 MB (-21.4 %) |

Patch 0240 (with 0191) defers Wasm code generation until a block becomes hot,
cutting resident memory by 190 to 227 MB on the home screen and during a print in
both browsers. Patches 0260, 0270 to 0274, 0277 and 0278, together with the
per-device fast paths in `qemu/overlay/hw/arm/ad5m/`, account for the remaining CPU
and start-time gains. Not measured: a second computer per series, Firefox start,
5.2.0, phones, WebKit and native speed.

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
