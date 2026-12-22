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
guest at 450 virtual s) and Klipper 2 %. The hottest code is two loops of
`libQtGui.so.4.8.6`: blending pixels by their alpha value (0x29891c) and filling
with one colour (0x2bf898). The stock UI redraws the print page in software all
the time. In the profile these two pages of code take 13 % of the thread, and
the A7 cores execute about 400 M instructions per virtual second. A backend with
slow generated code feels this first. Leaving the print page may help; not
tried.

## Proposals

"At most" is the share of samples that contain the code. "Estimate" comes from
reading that code. "Measured" is the drop in host instructions of the vCPU
thread per virtual second; CPU time is in the text below.

| # | Change | At most, idle / print | Estimate | Measured |
|---|---|---|---|---|
| 1 | Copy the eight words of a Cortex-M exception frame in one access. Today each word walks the MPU and the memory map | 15 / 9 % | 11 / 6 % | not built |
| 2 | End the translation block at an instruction that was seen to access a device. Today icount leaves the block, looks it up under a lock and starts a one-instruction block each time | 8 / 5 % | 7 / 4 % | not built |
| 3 | NVIC: look only at pending and active vectors (patch 0007) | 6 / 4 % | 5 / 3 % | 5.2 / 2.7 % |
| 4 | Read the next deadline once per scheduler round, without the lock. Today it is read three times | 6.5 / 6 % | 4 / 3.5 % | not built |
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

## Timer bursts

`-global n32g455-tim.burst-us=200` delivers 200 us of the 100 kHz timer
interrupts back to back. Host instructions of the vCPU thread per virtual second
and the share of samples in exception stacking, one run each, with 0007:

| Setting | Idle | Print | Stacking, idle / print |
|---|---|---|---|
| off (default) | 10.1 G | 16.8 G | 17.6 / 10.1 % |
| 200 | 7.8 G | 14.1 G | 12.7 / 7.2 % |
| 200, taking effect on the eboard as well | 4.9 G | 11.1 G | 1.6 / 1.3 % |

With 200 only the mainboard controller has bursts. The eboard firmware sets bit 8
of `TIM4_CTRL2` (source of the external trigger, not in use), and the burst
condition refuses any bit there. The last row is a scratch build that ignores
the bit. Its step timing is not tested.

Proposal 1 is therefore not worth building when both controllers have bursts.
Without bursts it still is. Proposal 2 gains weight: the re-translation is then
in 13.5 % (idle) and 6.9 % (print) of the samples. The browser build already
avoids it in its own way (`0113` on `feat/wasm`).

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
each way. That belongs to proposal 2. On the A7 cores most misses find a slot
emptied by a flush.
