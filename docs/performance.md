# Where the host time goes

Native build of `e41725a`, OTA 5.2.0, both controllers, `-icount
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

Nothing here is built. "At most" is the share of samples that contain the code.
The expected gain is an estimate from reading that code, not a measurement.

| # | Change | At most, idle / print | Expected |
|---|---|---|---|
| 1 | Copy the eight words of a Cortex-M exception frame in one access. Today each word walks the MPU and the memory map | 15 / 9 % | 11 / 6 % |
| 2 | End the translation block at an instruction that was seen to access a device. Today icount leaves the block, looks it up under a lock and starts a one-instruction block each time | 8 / 5 % | 7 / 4 % |
| 3 | NVIC: look only at enabled and pending or active vectors. Today every change scans all of them, up to three times per interrupt | 6 / 4 % | 5 / 3 % |
| 4 | Read the next deadline once per scheduler round, without the lock. Today it is read three times | 6.5 / 6 % | 4 / 3.5 % |
| 5 | Display: clear the dirty bits of a frame in one call | 0.3 / 3 % | 0 / 2 % |
| 6 | Controller timer registers without the global lock. Needs a check of every path that touches the timer from the main thread | 6 / 3 % | 4 / 2 % |

1 to 5 together: about 27 % less time idle and 19 % printing, so 1.4 and 1.2
times faster. 1 and 3 change no timing. 2 and 4 touch the icount code and need
the step timing tests again.

Not understood: why so many block lookups miss the per-CPU cache (6 % idle and
printing). That needs a count before it becomes a proposal.
