# The two controller boards in the profile of v1.2.0

Share of the emulation of the mainboard and the eboard in the thread that runs
all guest CPUs. Build `86c924d0` (`.wasm` `4c72cd20`), firmware 5.1.9, started
as a visitor's new printer (`emmc=hs200`, `t113-smhc.timing=on`,
`t113-ths.heat=on`), `shift=0,sleep=on,catchup=on`, 25 December 2026.

One rented computer with nothing else on it. Browser: Chromium, 3 runs a point,
20 virtual seconds after 60 of warm-up, a build with names (patch 0170).
Native: 6 runs, 12 virtual seconds after 15, `perf` with call stacks. Medians in
percent of the thread. They are shares, not speeds.

| Share | Home, browser | Home, native | Settings, browser | Settings, native | Print, browser | Print, native |
|---|---|---|---|---|---|---|
| Both boards | 18.7 | 28.5 | 20.3 | 27.3 | 11.5 | 15.3 |
| Exception entry and exit | 5.5 | 9.6 | 6.3 | 9.5 | 3.8 | 5.6 |
| Dispatch of device accesses | 2.9 | 5.4 | 3.2 | 4.8 | 1.8 | 2.8 |
| Device models | 2.7 | 4.1 | 3.4 | 3.8 | 1.6 | 1.9 |
| Finding the next block | 1.8 | 2.2 | 1.8 | 2.5 | 1.0 | 1.3 |
| Own code of the blocks | 2.1 | 2.2 | 2.3 | 2.1 | 1.6 | 1.2 |
| Refill of the TLB | 1.4 | 1.6 | 1.2 | 1.6 | 0.4 | 0.6 |
| Lock | 0.7 | 2.0 | 0.8 | 2.0 | 0.4 | 1.0 |
| Not assigned: main loop | 22.5 | 21.0 | 22.5 | 21.1 | 16.3 | 17.0 |
| Not assigned: interpreted blocks | 3.6 | | 3.0 | | 2.2 | |

Two parts lie across these rows. The handlers of TIM4 with their accesses, but
without their exceptions, take 8.5 and 13.9 % on the home screen (browser,
native), 9.0 and 13.0 % on the settings page, 3.1 and 4.4 % in the print.
`n32_tick_skip()` takes 1.2 and 2.1, 1.5 and 1.9, 0.4 and 0.7 %.

## What is above 1 %

| Part | State |
|---|---|
| First and last tick of a burst of TIM4, which still run (patch 0164 charges the other 18) | Open |
| `n32_tick_skip()` | Open. Native, about two thirds of it are writes to the memory of the board through `address_space_stl_le()`, a tenth is the comparison of the code. Direct writes could save at most 1.4 % of the native home screen, and would have to keep translated code and saved machines exact |
| Exception frame in one access (0171) | Tried, not accepted: native home screen -4.4 and -2.0 %, the second computer does not hold |
| Rest of exception entry and exit (0172) | Not built. Upper limit 1.4 % of the browser on the settings page, 0.9 % in the print |
| Accesses without the TIM4 handlers | Tried, not accepted: 0162 and 0163, below. Only dispatch in the native print is above 1 % (1.3) |
| Next block without the TIM4 handlers, 0.8 to 1.5 % | 0157 and 0190 are in the build, for all CPUs. Nothing for the boards alone |
| Own code without the TIM4 handlers, 0.7 to 1.6 % | Idle loop 0.6 to 1.0 %, not built. The step handler was tried and not accepted |

## Registers one by one

Accesses of both boards in a virtual second, counted natively on `263e5fc`:

| Register | Settings page | Print |
|---|---|---|
| TIM4 | 80,100 | 87,500 |
| SysTick, writes | 2,200 | 43,800 |
| Cycle counter | 900 | 28,300 |
| GPIO outputs | 200 | 31,300 |
| USART | 780 | 9,500 |
| ADC | 900 | 900 |

Without TIM4 no register reaches 1 % of the thread. The largest are the GPIO
outputs (0.95 %) and the writes to SysTick (0.85 %), both in the native print.
A direct read of any of them is not worth a second path.

## Patches 0162 and 0163

Devices in the victim TLB, and an access to a device that shares its page
without a second translation. Native CPU time against `62e71fd`, each build
alone, 12 rounds, the base twice:

| Computer | Point | Change | Base against itself |
|---|---|---|---|
| 1 | Settings page | -6.0 % (-10.4 to +3.8) | +4.0 % (+0.0 to +8.6) |
| 1 | Print | -3.3 % (-5.5 to +0.3) | +0.3 % (-2.7 to +2.4) |
| 2 | Settings page | -6.1 % (-10.2 to -0.9) | -4.4 % (-10.1 to -3.0) |
| 2 | Print | -6.0 % (-8.6 to -1.7) | -0.1 % (-3.5 to +6.6) |

Not accepted: a gain has to hold on two computers. With 0160 and 0161 the print
in Chromium changed by -0.3 % (-4.0 to +5.3) and +1.1 % (+0.3 to +2.5), in
Firefox, on one computer, by +6.1 % (+2.2 to +11.8).

## Limits

One computer and Chromium only. The main loop and the interpreted blocks cannot
be given to a CPU, so the boards cost more than the first row. In the browser a
function holds up to eight blocks and counts for its first one.
