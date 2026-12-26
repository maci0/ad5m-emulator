# Profile of the browser build

What the thread that runs all guest CPUs does in Chromium, and the tools that
measure it. Base: `0bcb546`, `.wasm` 1e292aac.

## Tools

| Command | What it does |
|---|---|
| `wasm/bench/prepare.sh` | Once per computer, about 20 minutes: packages, Chromium, bootloader, a disk with firmware 5.1.9, and the saved machines `.scratch/speed/menu.state` (home screen), `settings.state` and `print.state`. It loads each and stops if it shows another page, and stops at a `test.img` that is not from the recipe of its tree; `menu.state` made before 2026-12-25 is the settings page. Make the states with the tree that measures: a v1.1.0 tree starts a disk with a boot area without `-kernel`, and a state of an older tree loads there but takes about 35 s of guest thread per virtual second |
| `bun wasm/test/ab.ts BASE BUILD... [menu] [settings] [print] [boot] --rounds 12` | Each build at the same time as the base, and the base again beside itself: medians, range, and the change with its 95 % interval. Goes on after an interruption, `--join FILE...` puts series of several machines together, `--out FILE` adds results for the charts |
| `bun wasm/bench/kinds.ts A [B] --runs 5` | 15 small guest programs, one per kind of work, ns per guest instruction. `--sweep`: n = 1 to 1e11 |
| `wasm/profile.sh` | A build with names beside `build/wasm`: `build/wasm-prof` |
| `bun wasm/test/profile.ts build/wasm-prof [menu\|settings\|print\|boot] --save NAME` | Where the thread is, by guest CPU, kind of work, function and guest block. `--log FILE --callers FUNCTION` reads it again |
| `bun tools/bench/charts.ts` | Charts and tables from `docs/perf/results/*.jsonl` in `build/perf/charts.html` |

`CHROME_ARGS=--no-sandbox` where Chromium cannot make its sandbox.

- **Sampler.** The one of V8 (`--prof`), about 1,000 samples a second of the
  whole stack. It needs no rights and no `perf`. The machines have no hardware
  counters, so cycles, cache misses and instructions of the host are a gap.
- **Names.** Patch 0170 names a generated function `tb_CLUSTER_ADDRESS_FLAGS_INSNS`,
  by the physical address of its first guest instruction, if QEMU is compiled
  with `-DTCG_WASM_NAMES`. Without it the module is the same, byte for byte.
- **Kind of work.** The innermost function of a stack that belongs to a kind
  decides (`KINDS` in `profile.ts`). A lock inside a device access counts as lock.
- **Warm or cold.** Chromium compiles a function quickly first and optimises it
  after many runs. A run right after the page began measures mostly the first
  tier; `--warm 60` measures what a visitor has after a minute.

## Noise

Two runs of the same build differ by about 6 % (standard deviation), also on a
machine that is alone. CPU of the guest thread, base `0bcb546`, Chromium, 20
virtual s after 4, ad5m-perf-9, load at most 1.5 (our own), steal 0 to 1 %:

| | Runs | Mean, s per virtual s | Spread | Least to most |
|---|---|---|---|---|
| Settings page | 20 | 1.134 | 6.4 % | 1.031 to 1.276 |
| Print | 10 | 2.637 | 5.7 % | 2.432 to 2.969 |

It comes from the machine as a whole and lasts for minutes. Runs of separate
browsers one after the other correlate by 0.54 to 0.59 in the print, and two
browsers at the same time by 0.95 (print, base, 12 pairs each, ad5m-perf-9):

| Two runs of the base | Scatter of the runs | Correlation in a pair | Scatter of the ratio |
|---|---|---|---|
| One after the other | 3.4 % | -0.09 | 4.8 % |
| At the same time | 5.4 % | 0.95 | 1.9 % |

So `ab.ts` runs each build at the same time as the base. Two at a time cost 2 %
more CPU each. What it is on the host (a neighbour on the core, the shared cache,
the clock) cannot be seen from inside: there are no hardware counters.

| Suspect | Result (print) |
|---|---|
| Other work of our own | No: as wide on a machine that is alone |
| Waiting for a processor | No: at most 0.05 s in a run |
| Thread pinned to a processor | Not shown: 4.7 % against 4.9 %, two series, 13 runs each |
| Random addresses, seed of V8 | Not shown: 8.1 % with both fixed, 8 runs |
| Moment of V8's change of tier | Not shown: 7.3 % with optimised code only, 5 runs |
| Clock of the guest | No: 5.0 % if fixed, 5.8 % if not, 12 rounds. Fixed now |
| Longer warm time or span | No clear gain, up to 24 and 40 virtual s |
| Huge pages | Open: 3.4 % against 5.8 %, 12 rounds, not repeated |

Repeated with `ab.ts`, the base against itself and against a build of the same
bytes, 12 rounds, so 24 pairs each:

| CPU of the guest thread | Scatter of the runs | Correlation in a pair | Scatter of the ratio | Medians of the two |
|---|---|---|---|---|
| Print | 4.3 % | 0.95 | 1.5 % | +0.1 and -0.5 % |
| Settings page | 4.2 % | 0.79 | 2.8 % | +0.3 and -0.1 % |
| Power on, 30 virtual s | 2.3 % | 0.87 | 1.2 % | -0.2 and -0.6 % |
| Home screen | 7.9 % | 0.91 | 3.3 % | -2.1 and -0.4 % |

The same in Firefox 162, 12 rounds, 24 pairs each:

| CPU of the guest thread | Scatter of the runs | Correlation in a pair | Scatter of the ratio | Medians of the two |
|---|---|---|---|---|
| Print | 14.2 % | 0.99 | 2.0 % | -0.1 and +0.7 % |
| Home screen | 13.0 % | 0.99 | 2.1 % | -1.4 and 0.0 % |

In its first three rounds the machine was slower by about a third, for a reason that is
not known: 3.54 against 2.61 s of CPU per virtual s in the print. The ratios of those
pairs scatter by 2.2 %, those of the other nine rounds by 1.9 %. One run at a time would
have taken such a change of the machine for one of the build.

In the series of the print and the settings page the equal build passed the rule
in 1 of 8 rows: wall time on the settings page, +0.5 % (+0.2 to +0.7). With eight rows a series such a false result is
no surprise. So the CPU of the guest thread and of the whole browser decide, on
two machines, and not one row out of many.

From power on the whole browser of the base against itself left out 0 by a little
(-0.2 %, -1.4 to -0.0), with the same files on both sides. That is why a change has to
be larger than the one of the base against itself, too.

A gain known from runs one at a time comes out the same in pairs (print, 12 rounds,
ad5m-perf-11, the same two builds, mean over rounds with 95 % interval):

| | CPU of the guest thread | CPU of the whole browser |
|---|---|---|
| One at a time | -9.9 % (-12.1 to -7.6) | -10.2 % (-12.5 to -7.9) |
| In pairs | -8.8 % (-9.6 to -8.0) | -9.2 % (-9.9 to -8.4) |

The numbers do not rule out that pairs show a gain of 10 % up to about 1 point too
small. In the same series the base against itself had one pair of 12 at +9.5 %
(median -0.7 %, mean +0.2 %, scatter 3.5 %), so a single pair can still be far off.

How often the rule finds a change on one machine, simulated with the real
statistics (150 series each, normal scatter of 1.9 % in a pair). Real pairs
have outliers and the settings page scatters more, so take these as the least number
of rounds:

| True change | 12 rounds | 16 | 24 | 48 |
|---|---|---|---|---|
| 0 % | 2 % | | | |
| 1 % | 29 % | | 55 % | 79 % |
| 2 % | 80 % | 92 % | 99 % | |
| 3 % | 100 % | | | |

The same for the scatter of the home screen, 3.2 %:

| True change | 12 rounds | 24 | 48 |
|---|---|---|---|
| 0 % | 2 % | | |
| 2 % | 47 % | 67 % | 92 % |
| 3 % | 73 % | 97 % | 100 % |
| 4 % | 96 % | | |
| 5 % | 99 % | 100 % | |

On the home screen single pairs of equal builds were off by up to 8 %, and the base
against itself came out at -2.1 % (-3.9 to +0.6). So below 4 % plan 24 rounds or more
there, or decide in the print.

The rule: at least 12 rounds, a 95 % interval that leaves out 0, a change larger
than that of the base against itself, and all that on two machines.

The two of a pair share the processor cache, the memory and the clock of the cores.
A change that lives from less memory traffic is therefore measured with `--alone`
at least once, and so are numbers for a release note, since a visitor has one page
open. Never mix the two kinds in one series, and say "pairs" beside the number.

## Baseline, 25 December 2026

One machine that did nothing else: ad5m-perf-9 (4 virtual CPUs, no steal), headless
Chromium of Playwright, the base with names in the build. The profiler slows the run
and the machine scatters, so these are rankings and no measure of a gain: a change is
judged with `ab.ts`. The page runs with `shift=0,sleep=on,catchup=on`, the start from
power on in turbo. Two numbers are two runs. They replace the first profiles from
ad5m-2, which ran beside other work and had no home screen.

The home screen is `menu.state` and the settings page (Move tab, nothing moving)
`settings.state`. Until 24 December a file named `menu.state` was the settings page, so
"menu" in older logs means that page. Do not compare numbers of the two. `ab.ts` checks
the page, writes the sum of the saved machine into each run and refuses to mix them.

| | Home screen | Settings page | Print | Power on |
|---|---|---|---|---|
| Virtual time before the samples | 60 s | 60 s | 40 s | 0 s |
| Virtual time sampled | 20 s | 20 s | 12 s | 25 s |
| Busy samples | 13,574 and 15,262 | 14,476 | 22,366 and 23,175 | 105,169 |
| CPU s per virtual s, with the profiler | 0.77 and 0.87 | 0.83 | 2.06 and 2.16 | 4.72 |

The home screen and the settings page have the same ranking, and their shares differ
by about as much as those of two runs of the home screen.

Share of the thread that runs the guests, in %:

| | Home screen | Settings page | Print | Power on |
|---|---|---|---|---|
| Generated code, optimised | 20.4 and 21.3 | 20.7 | 36.4 and 36.6 | 30.4 |
| Generated code, first tier | 13.7 and 15.2 | 13.6 | 14.8 and 14.9 | 18.9 |
| Device access | 18.5 and 18.4 | 19.7 | 9.8 and 9.5 | 4.4 |
| Find next block | 10.0 and 9.9 | 9.5 | 12.8 and 12.4 | 16.5 |
| TLB and page walks | 8.1 and 9.1 | 9.2 | 7.6 and 8.2 | 4.9 |
| Main loop of the CPUs | 7.8 and 7.4 | 7.7 | 5.9 and 5.8 | 11.3 |
| Other helpers of blocks | 6.6 and 4.8 | 4.8 | 3.9 and 3.8 | 4.1 |
| Interrupts | 6.2 and 6.3 | 6.1 | 2.9 and 3.1 | 1.2 |
| Locks | 4.8 and 4.5 | 4.8 | 2.3 and 2.4 | 2.0 |
| Timers and icount | 3.0 and 2.3 | 2.9 | 2.2 and 2.2 | 1.1 |
| Translate blocks | 0.7 and 0.5 | 0.8 | 1.1 and 0.9 | 4.3 |
| Compile Wasm, on this thread | 0.1 and 0.0 | 0.0 | 0.1 and 0.1 | 0.6 |
| Interpret blocks | 0.0 and 0.0 | 0.0 | 0.0 and 0.0 | 0.1 |

| | Home screen | Settings page | Print | Power on |
|---|---|---|---|---|
| A7 cores | 38.6 and 40.3 | 37.6 | 64.6 and 65.2 | 68.5 |
| Mainboard | 18.6 and 18.4 | 19.5 | 9.0 and 8.6 | 3.2 |
| Extruder board | 17.8 and 17.3 | 17.9 | 7.5 and 7.5 | 2.4 |
| Outside of blocks | 25.0 and 24.0 | 25.0 | 18.9 and 18.7 | 25.9 |

"Outside of blocks" is the main loop, and with it exceptions of the boards.
The time after power on is not even: virtual seconds 0 to 7.5 took 36 s, 7.5 to
12.5 took 2.5 s, 12.5 to 15 took 34 s, 15 to 20 took 37 s and 20 to 25 took 11 s.

### Functions above 1 %

Without what they call, in %. A dash is below 1 %.

| | Home screen | Settings page | Print | Power on | Part |
|---|---|---|---|---|---|
| `helper_lookup_tb_ptr` | 5.4 and 4.8 | 4.9 | 6.4 and 5.9 | 11.5 | cpu-loop |
| `qht_lookup_custom` | 3.2 and 3.8 | 3.2 | 5.0 and 5.2 | 3.5 | cpu-loop |
| `flatview_translate` | 3.6 and 3.6 | 3.7 | 1.7 and 1.8 | - | cpu-loop |
| `tcg_cpu_exec` | 3.0 and 2.7 | 2.9 | 1.7 and 1.7 | 1.5 | cpu-loop |
| `n32_tim_sync` | 2.2 and 2.1 | 2.4 | 1.0 and 0.8 | - | cpu-loop |
| `WasmLiftoffFrameSetup`, a stub of V8 | 1.9 and 2.2 | 1.9 | 2.1 and 2.1 | 2.6 | jit-code |
| `tlb_set_page_full` | 2.1 and 2.0 | 2.1 | 1.5 and 1.6 | - | cpu-loop |
| `cpu_tb_exec` | 1.8 and 2.0 | 1.7 | 1.4 and 1.3 | 4.5 | cpu-loop |
| `memory_region_read_with_attrs_accessor` | 1.9 and 1.8 | 2.0 | - | - | cpu-loop |
| `qemu_mutex_lock_impl` | 1.8 and 1.7 | 2.1 | 1.0 and 1.0 | - | cpu-loop |
| `flatview_read_continue_step` | 1.8 and 1.8 | 1.9 | - | - | cpu-loop |
| `arm_v7m_cpu_do_interrupt` | 1.7 and 1.8 | 1.5 | - | - | cpu-loop |
| `do_ld4_mmu` | 1.4 and 1.8 | 1.7 | 1.3 and 1.2 | - | jit-code |
| `subpage_accepts` | 1.6 and 1.7 | 1.5 | - | - | cpu-loop |
| `__pthread_mutex_unlock` | 1.6 and 1.3 | 1.4 | - | - | cpu-loop |
| the C library below `do_ld4_mmu` | 1.5 and below 0.3 | - | - | - | jit-code |
| `v7m_exception_taken` | 1.4 and 1.3 | 1.2 | - | - | cpu-loop |
| `get_phys_addr_nogpc` | 1.0 and 1.2 | 1.0 | 0.9 and 1.0 | - | cpu-loop |
| `victim_tlb_hit` | 0.9 and 1.2 | 1.4 | - | - | cpu-loop |
| `memory_region_dispatch_read` | 1.0 and 0.8 | 1.2 | - | - | cpu-loop |
| `icount_get` | 1.0 and 0.7 | - | - | - | cpu-loop |
| `mmu_lookup1` | 0.8 and 1.0 | 1.1 | - | - | cpu-loop |
| `address_space_translate_internal` | 0.8 and 1.0 | - | - | - | cpu-loop |
| `memory_region_dispatch_write` | - | 1.0 | - | - | cpu-loop |
| `tb_htable_lookup` | - | - | - | 1.1 | cpu-loop |
| the browser's own code below `cpu_tb_exec` | - | - | - | 1.8 | jit-code |
| `tb_gen_code` | - | - | - | 1.5 | jit-compile |

One loop of the guest is above 1 %: in the print a fill of memory by 32-bit
words takes 5.7 % in both runs. No other block reaches 1 % in any of the four.

### Causes found

- **Timer interrupts of the boards.** On the settings page each board takes
  100,000 a second. Device access, exceptions and locks there are mostly theirs.
- **Subpages.** The timers lie on a page with other devices, so each access is
  dispatched twice. On the home screen `subpage_read` with all below is 7.6 and
  6.5 %, `subpage_write` 3.0 and 3.0 %. The dispatch below them is needed in any
  case, so a direct way saves less than that sum.
- **Victim TLB.** `victim_tlb_hit()` compares with flags that device pages and
  clean pages carry, so these never hit, and each timer interrupt walks and
  fills again. Found by reading; `arm_cpu_tlb_fill_align` with all below is 2.3 and
  2.4 % of the home screen.
- **Hash table of blocks.** `tb_htable_lookup` with all below is 5.0 and 5.4 % of
  the home screen and 7.5 and 7.7 % of the print: misses of the jump cache.
- **Power on.** Compiling is a small direct cost. Finding the next block is the
  largest single function, and first tier code is a fifth of the time.

## Small guest programs

The base on ad5m-perf-9, 5 runs, ns per guest instruction. Each program
runs twice and the second time counts, so V8 had time to optimise it (`wasm/bench/kinds.ts`; what each program does is in `kinds.S`). The last column is
from the sweep: how far the longest measured step lies from ten times the step before.

| Program | Median | Range | Longest step against projection |
|---|---|---|---|
| `integer` | 0.61 | 0.61 to 0.61 | +0.3 % |
| `flags` | 1.07 | 1.07 to 1.13 | -0.6 % |
| `memory` | 1.03 | 1.01 to 1.10 | +0.2 % |
| `pages` | 94.15 | 90.21 to 101.95 | +1.1 % |
| `branches` | 6.10 | 6.10 to 6.13 | +0.3 % |
| `calls` | 11.03 | 10.99 to 12.07 | -2.5 % |
| `neon` | 5.56 | 5.55 to 5.75 | -0.5 % |
| `fill` | 1.86 | 1.86 to 2.00 | -3.3 % |
| `double` | 21.78 | 21.20 to 25.65 | -2.8 % |
| `syscall` | 320.76 | 313.65 to 357.52 | -2.2 % |
| `irq` | 211.88 | 209.92 to 238.69 | -6.9 % |
| `device` | 46.13 | 45.60 to 47.72 | +25.7 % |
| `blocks` | 92.00 | 86.54 to 104.66 | +101.0 % |
| `real` | 4.41 | 4.34 to 4.60 | +14.6 % |
| `words` | 0.60 | 0.59 to 0.61 | -18.5 % |

These are means over the instructions of a loop. By the loop, one device access with its
two loop instructions takes 0.14 us, a system call (4 instructions) 1.3 us and an
interrupt (9 instructions) 1.9 us. `device`, `blocks`, `real` and `words` do
not grow evenly, so their projected steps are not to be trusted. `blocks` runs n
different blocks 200 times each: per block it takes twice as long with 100,000 of them
as with 10,000. Why is open. After 60 virtual s of the settings page there were about
24,500 blocks, and 36,800 in the print. The sweep and the 12 runs below are in
`docs/perf/results/measure.jsonl`.

### Combined build of 25 December against the base

`d0e2cf4` (`.wasm` fc8a381f) with patches 0150 to 0152 and 0155 to 0158, and all else
that came after `0bcb546`. 12 runs of each build in turn on ad5m-perf-9, ns per guest
instruction; the change is the median over the pairs with its 95 % interval:

| Program | Base | Combined | Change | Interval |
|---|---|---|---|---|
| `blocks` | 89.75 | 62.11 | -31.0 % | -34.3 to -28.7 % |
| `fill` | 1.88 | 1.39 | -26.1 % | -29.7 to -25.6 % |
| `words` | 0.60 | 0.46 | -23.4 % | -26.2 to -21.0 % |
| `calls` | 11.07 | 9.53 | -14.0 % | -16.7 to -13.7 % |
| `memory` | 1.02 | 0.90 | -12.3 % | -14.8 to -11.8 % |
| `branches` | 6.11 | 5.48 | -10.3 % | -10.7 to -9.9 % |
| `double` | 21.99 | 19.72 | -8.3 % | -11.8 to -7.4 % |
| `real` | 4.35 | 4.12 | -5.1 % | -6.4 to -1.4 % |
| `syscall` | 322.18 | 313.53 | -3.6 % | -6.6 to -1.5 % |
| `irq` | 213.94 | 207.59 | -2.5 % | -4.5 to -1.6 % |
| `device` | 46.50 | 45.83 | -1.4 % | -3.9 to +1.1 % |
| `neon` | 5.55 | 5.51 | -0.6 % | -3.2 to -0.2 % |
| `integer` | 0.61 | 0.61 | -0.4 % | -1.4 to +0.2 % |
| `pages` | 92.81 | 92.71 | -0.1 % | -5.3 to +4.2 % |
| `flags` | 1.07 | 1.07 | +0.2 % | -1.6 to +0.5 % |

One machine, and the base did not run against itself, so changes below about 5 % prove
nothing. No program got slower. Integer work and flags inside one block, page walks,
NEON and device access did not gain; blocks, calls, branches and fills of memory did.

## QOM debugging off and trace points out, in Firefox

25 December 2026, Firefox 162, in pairs, base twice, 24 rounds on the home screen and 12 in the print, fixed before the start. Base: PGO with LTO (0b76784c4031). Candidate: the same with both options (393f8f5b2107). Median change with 95 % interval:

| Point, machine | Guest thread | Whole browser | Wall time | Base against itself, thread |
|---|---|---|---|---|
| Home screen, ad5m-perf-29 | -3.9 % (-4.4 to -3.5) | -3.7 % (-3.9 to -3.3) | -0.2 % (-0.5 to -0.0) | +0.1 % |
| Home screen, ad5m-perf-30 | -4.6 % (-4.9 to -4.4) | -4.3 % (-4.5 to -4.0) | -0.1 % (-0.3 to -0.0) | +0.0 % |
| Print, ad5m-perf-29 | -2.2 % (-2.7 to -1.8) | -2.3 % (-2.8 to -1.7) | -2.2 % (-2.7 to -1.8) | +0.3 % |
| Print, ad5m-perf-30 | -2.2 % (-2.6 to -2.0) | -2.1 % (-2.5 to -1.9) | -2.2 % (-2.6 to -2.0) | +0.1 % |

A control build with the options of the base and a newly taken profile (5b9f7c66594f) shows no gain on the home screen: +0.6 and +0.1 %. The home screen keeps up with real time, so its wall time hardly moves. Not measured in Firefox: the start from power on.

## Profile of v1.2.0, 25 December 2026

Build of 86c924d0 (`.wasm` 4c72cd20) with names (branch `perf/names-final-both-hold`, 5cade9e7, `.wasm` 20bed7dc): without names that tree differs from the chosen build in one byte, a line number. Chromium, each point twice. Home screen and print: ad5m-perf-9, alone, firmware 5.1.9. The printer has the options of a visitor's new one: `emmc=hs200`, `t113-smhc.timing=on`, `t113-ths.heat=on`. Saved machines made with the same tree: home 8149f269ac72, print 53c0ea1e091b. Times as in the baseline: home 20 s after 60, print 12 s after 40, power on 0 to 25 s. The shares are a ranking and no measure of a gain. Power on: ad5m-perf-30, alone, firmware 5.2.0, a disk with the boot area of a visitor (`36e26dbe`), measured by the part jit-code. So its totals do not compare with the other two columns, nor with the baseline, which had no boot loader.

| Share of the guest thread, % | Home screen | Print | Power on |
|---|---|---|---|
| CPU s per virtual s, with the profiler | 0.38 and 0.40 | 1.11 and 1.04 | 2.06 and 2.08 |
| Generated code, optimised | 24.0 and 24.7 | 41.1 and 40.4 | 24.3 and 24.8 |
| Find next block | 19.3 and 18.0 | 17.6 and 17.7 | 19.3 and 19.1 |
| Generated code, first tier | 14.2 and 13.9 | 10.0 and 10.4 | 14.5 and 14.3 |
| Main loop of the CPUs | 8.8 and 9.0 | 6.0 and 6.2 | 8.3 and 8.2 |
| Device access | 7.8 and 8.2 | 5.5 and 5.1 | 3.5 and 3.5 |
| TLB and page walks | 7.0 and 7.0 | 5.5 and 5.0 | 3.5 and 3.6 |
| Timers and icount | 4.7 and 4.9 | 3.2 and 3.5 | 1.3 and 1.4 |
| Other helpers of blocks | 3.8 and 3.6 | 3.8 and 3.7 | 3.2 and 2.8 |
| Locks | 3.4 and 3.2 | 1.6 and 1.8 | 2.0 and 1.9 |
| Interrupts | 3.1 and 2.9 | 2.0 and 2.0 | 0.9 and 0.9 |
| Interpret blocks | 2.5 and 2.6 | 1.7 and 2.3 | 8.4 and 8.7 |
| Translate blocks | 1.2 and 1.7 | 1.6 and 1.5 | 10.0 and 9.7 |
| Compile Wasm, on this thread | 0.1 and 0.1 | 0.2 and 0.2 | 0.8 and 0.9 |

### What is left above 1 %

Functions and blocks without what they call. "Open" means neither tried nor bounded.

| Cost | Home screen | Print | Power on | State |
|---|---|---|---|---|
| `helper_lookup_tb_ptr` | 10.2 and 9.5 | 10.6 and 10.5 | 15.7 and 15.3 | Cache of 2^14 entries is in (0190). Lookup inside the block (0160, with 0161 to 0163): no gain seen on top of 0164. Remembered target per direct jump: not built, estimated bound 2.7 % of the print and 5.4 % of the start, counted before 0190 |
| `qht_lookup_custom`, misses of that cache | 7.7 and 6.8 | 5.8 and 5.9 | 2.8 and 2.9 | 2^15 entries: at most 0.5 points more hits, counted only. Else as above |
| One loop that fills memory by words (`45c7594`), all its groups | 1.9 and 1.9 | 11.1 and 11.5 | - | Dead writes cut out (0159): -3.2 % on one machine, +0.8 % on the other, rejected |
| `WasmLiftoffFrameSetup`, a stub of V8 | 2.9 and 3.1 | 2.4 and 2.2 | 3.0 and 3.1 | V8's own. A page cannot set the budget of its tiers; see the bound below |
| `tcg_cpu_exec`, `cpu_tb_exec`, `rr_cpu_thread_fn` | 3.9 and 4.3 | 3.0 and 3.2 | 2.7 and 2.6 | Tail calls and more inlining, on a build with PGO: no gain at home or in the print. Start: open |
| `tcg_qemu_tb_exec_tci`, the interpreter | 2.3 and 2.3 | 1.5 and 2.0 | 7.4 and 7.6 | Combined operations: below 0.2 % in Chromium |
| `flatview_translate` | 1.5 and 1.9 | 1.2 and 1.2 | 0.5 and 0.5 | Subpages direct (0163): as 0160 |
| `tlb_set_page_full`, `get_phys_addr_nogpc` | 2.8 and 2.9 | 1.7 and 1.6 | 0.8 and 0.8 | 0186 is in. Victim TLB for devices (0162): as 0160 |
| `tcg_flush_jmp_cache` | 1.0 and 0.9 | 0.4 and 0.4 | 0.2 and 0.3 | Flush by a counter (0161): as 0160, but tried with the small cache |
| The host's clock, read by `icount_catchup_lag` | 1.6 and 1.6 | 0.1 and 0.1 | - | Open. Only where the machine keeps up with real time |
| `tcon_tick`, the display | 0.3 and 0.3 | 1.7 and 2.0 | 0.3 and 0.2 | Open |
| `__pthread_mutex_lock` and `unlock` | 1.7 and 1.7 | 1.2 and 1.3 | 1.6 and 1.6 | Open. Each of the two is 1 % or less |
| Guest loop `1cfa9c` | 0.8 and 0.9 | - | 1.9 and 2.0 | Open |
| `setjmp_gen_code`, translating | 0.4 and 0.6 | 0.5 and 0.4 | 3.6 and 3.5 | Open. Keeping the counts over a flush: about 0.3 s of 105 s, calculated |
| `liveness_pass_1`, translating | 0.1 and 0.2 | 0.2 and 0.2 | 1.3 and 1.3 | Open |
| The browser's own code below `cpu_tb_exec` | 0.6 and 0.6 | 0.6 and 0.6 | 3.1 and 3.0 | Open |
| `[unknown]`, addresses without a name, over all callers | 1.5 and 1.5 | 1.2 and 1.1 | 1.4 and 1.4 | Open |
| `[libc.so.6]`, the C library of the browser, over all callers | 1.5 and 1.5 | 0.6 and 0.7 | 1.2 and 1.3 | Open |

So the search is not finished: several rows are open, and the remembered target has only an estimated bound.

**A first start profile does not count.** Its disk on ad5m-perf-9 was made before v1.1.0 and had the first boot area (U-Boot `15353ef6`, `bootdelay=1`). There `__udelay` and `NS16550_putc` took about 18 s of the 93 s. A visitor of v1.2.0 does not have that wait: all of U-Boot is 1.7 and 1.8 % of the start. `prepare.sh` now refuses a disk that is not from the recipe of its tree. The home screen and the print of the table come from saved machines of that old disk too, so without OP-TEE in memory.

**OP-TEE makes no difference that this shows.** The same names build on a disk of today (recipe `8640b12c`, OP-TEE in memory), saved machines made anew, ad5m-perf-25, alone, two runs each, without and with OP-TEE:

| Share of the guest thread, % | Home screen, without | Home screen, with | Print, without | Print, with |
|---|---|---|---|---|
| Generated code, optimised | 24.0 and 24.7 | 23.6 and 23.7 | 41.1 and 40.4 | 41.0 and 40.5 |
| Find next block | 19.3 and 18.0 | 19.1 and 17.8 | 17.6 and 17.7 | 17.2 and 17.6 |
| Generated code, first tier | 14.2 and 13.9 | 11.9 and 13.6 | 10.0 and 10.4 | 9.4 and 10.2 |
| Main loop of the CPUs | 8.8 and 9.0 | 9.3 and 8.8 | 6.0 and 6.2 | 6.4 and 6.4 |
| Device access | 7.8 and 8.2 | 7.9 and 8.6 | 5.5 and 5.1 | 5.3 and 5.4 |
| TLB and page walks | 7.0 and 7.0 | 6.9 and 7.0 | 5.5 and 5.0 | 5.1 and 5.1 |

The other kinds differ by at most 0.7 points. The machine is another one too, so this compares the ranking and not the CPU time: a cost of OP-TEE in the total would not be seen.

Not measured: Firefox (the tool reads V8's sampler only) and WebKit.

## Bound: optimised code earlier

After the settings page run V8 had optimised 4,345 of about 24,500 blocks, after
the print 8,432 of 36,800. The base against itself with a tenth of V8's budget
for B (`--js-flags=--wasm-tiering-budget=1300000`, which no page can set), 5
pairs, 20 virtual s after 4:

| | Load | CPU of the guest thread | Pairs | CPU of the whole browser |
|---|---|---|---|---|
| Settings page | 3.0 to 6.5 | -3.0 % | -7.9 to +1.1 % | +9.4 % |
| Print | 1.9 to 6.0 | -1.6 % | -9.1 to +1.5 % | +4.9 % |

Provisional: 5 pairs beside other work show nothing below about 10 %. If there is
a gain on the guest thread, it is smaller than that, and the compiler threads
cost more. Only a tenth was tried.
