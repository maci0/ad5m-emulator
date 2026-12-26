# Slices and rounds of the thread of the CPUs

One thread runs the two A7 and the two controllers in turn. A round finds the next timer, a slice runs one CPU up to it. Two changes were built and neither is taken. Patch 0188, a fault found on the way, is on its own branch.

## Rejected: a round without work costs less (0177)

Branch `perf/ctl-round-hold`, `f9890f1`, against `62e71fd`. The deadline is computed once instead of three to seven times, empty work lists are looked at without their locks, the global lock is given back once less.

It changes no slice. A hash over each slice (CPU, counters and budget at the entry, instructions, lead and halt state of all CPUs, pending timers of the virtual clock) is equal, native with `catchup=on`: print 1,146,273 slices, home screen 314,890, start 955,709. The browser build was not compared.

CPU time of the thread per virtual second, change against both runs of the base: median and 95 % interval of 12 rounds, fixed before the start, random order in each round, two rented machines.

| | Machine 1 | Base against itself | Machine 2 | Base against itself |
|---|---|---|---|---|
| Chromium, home | -0.7 % (-3.7 to +2.5) | +0.9 % (-2.4 to +4.5) | +0.4 % (-3.4 to +4.1) | +1.7 % (-3.1 to +7.4) |
| Chromium, print | -1.8 % (-5.8 to +1.0) | +0.1 % (-2.5 to +3.3) | -2.8 % (-5.7 to +1.0) | -1.2 % (-3.3 to +1.6) |
| Native, home | -3.1 % (-6.7 to -0.1) | -1.1 % (-8.4 to +7.0) | -4.9 % (-6.6 to -1.4) | +1.1 % (-4.1 to +3.6) |
| Native, print | -2.6 % (-4.1 to +3.1) | +2.7 % (+0.1 to +5.6) | -2.7 % (-3.9 to +1.0) | -0.1 % (-2.9 to +4.6) |

A change counts if its interval is on one side of 0 and its median is larger than the difference of the bases, on both machines. Only the native home screen passes. Nothing is shown in Chromium, so it is closed for the browser. The native rows ran with `catchup=on`, which nobody uses there. Not measured: `sleep=on,align=on`, the clock of the native programs, and a start. One native measurement in that mode follows after patch 0169 and decides whether it is closed for good.

## Rejected: a controller parked in its idle loop is charged without running (0178)

Branch `perf/ctl-slices-hold`, `df53972`. A timer of another CPU ends the slice of a parked controller, and the next one runs a few instructions from the middle of the loop to its head. Their result can be computed.

After 0177 at most 1.0 % of the thread is left to gain at the home screen and 0.5 % in a print. The raw data of these two bounds was lost on 24 December 2026, so they cannot be checked without a new run. That is less than the series above resolve. The first form, native on machine 2, 12 rounds, `catchup=on`, together with the first form of 0177: home -3.4 % (-8.8 to +3.4), print +0.8 % (-5.7 to +4.4). Its Chromium series was stopped unfinished. It was not rebased on the shared charge function of patch 0164.

## Empty rounds

With `sleep=on,align=on` the thread turns without running anything while a timer of the realtime clock is due that only the main loop can run, nearly always `twin_cmd_tick()`: 591,058 rounds in the first 19 virtual seconds of a start, 1.0 of 37 s. Patch 0169 deals with it. With `catchup=on` there is no such time: in Chromium 849 empty rounds beside 793,545 in 13 virtual seconds of a start, never two in a row.

## Rows for the ledger

| Date | Decision owner | Change | Reason | Evidence and verification |
|---|---|---|---|---|
| 2026-12-25 | coordinating session | Rejected for the browser: patch 0177, a round of the thread of the CPUs without work costs less (`f9890f1`) | Expected 1.4 to 1.7 %. Chromium, two machines, 12 rounds: home -0.7 % (-3.7 to +2.5) and +0.4 % (-3.4 to +4.1), print -1.8 % (-5.8 to +1.0) and -2.8 % (-5.7 to +1.0): not shown. Native with `catchup=on`: home -3.1 % (-6.7 to -0.1) and -4.9 % (-6.6 to -1.4), print not shown | Slices equal on 2.4 million, native. Not measured: `sleep=on,align=on`, a start; the browser build was not compared. One native measurement after 0169 is open |
| 2026-12-25 | coordinating session | Rejected: patch 0178, a controller parked in its idle loop is charged without running (`df53972`) | At most 1.0 % at the home screen and 0.5 % in a print, below what the series resolve | Raw data of the bounds lost. First form, native with `catchup=on`, one machine, with 0177: home -3.4 % (-8.8 to +3.4), print +0.8 % (-5.7 to +4.4). Not measured: Chromium to the end, `sleep=on,align=on`, a start, the final form. Patch 0188 came out of it |
