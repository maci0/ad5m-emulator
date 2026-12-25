# Profile of the browser build

What the thread that runs all guest CPUs does in Chromium, and the tools that
measure it. Base: `0bcb546`, `.wasm` 1e292aac.

## Tools

| Command | What it does |
|---|---|
| `wasm/bench/prepare.sh` | Once per computer, about 20 minutes: packages, Chromium, bootloader, a disk with firmware 5.1.9, and the saved machines `.scratch/speed/menu.state` (home screen), `settings.state` and `print.state`. It loads each and stops if it shows another page; `menu.state` made before 2026-12-25 is the settings page |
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

In that series the equal build passed the rule in 1 of 8 rows: wall time on the
settings page, +0.5 % (+0.2 to +0.7). With eight rows a series such a false result is
no surprise. So the CPU of the guest thread and of the whole browser decide, on
two machines, and not one row out of many.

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

The rule: at least 12 rounds, a 95 % interval that leaves out 0, a change larger
than that of the base against itself, and all that on two machines.

The two of a pair share the processor cache, the memory and the clock of the cores.
A change that lives from less memory traffic is therefore measured with `--alone`
at least once, and so are numbers for a release note, since a visitor has one page
open. Never mix the two kinds in one series, and say "pairs" beside the number.

## Baseline, 24 December 2026

The settings page (Move tab, nothing moving) was measured from the first form of
`menu.state`, saved 5 virtual s after a touch on the settings button. That state is
called `settings.state` now, and `menu.state` is the real home screen, which has not
been measured here yet. Numbers of the two are not comparable. `ab.ts` writes the sum
of the saved machine into each run and refuses to mix them.

One run each on ad5m-2 (4 virtual CPUs, Linux 6.12, headless Chromium of
Playwright) with names in the build. Other work ran beside it, so these are
rankings and no measure of a gain: a change is judged with `ab.ts`. The page
runs with `shift=0,sleep=on,catchup=on`, the start from power on in turbo.

| | Settings page | Print | Power on |
|---|---|---|---|
| Virtual time before the samples | 60 s | 40 s | 0 s |
| Virtual time sampled | 20 s | 12 s | 25 s |
| Busy samples | 16,831 | 39,751 | 127,627 |
| Load of the machine | 6 to 8 | 10 | 12 to 20 |
| CPU s per virtual s, with the sampler | 0.90 | 3.11 | 5.68 |

Share of the thread that runs the guests, in %:

| Kind of work | Settings page | Print | Power on |
|---|---|---|---|
| Generated code, optimised | 22.4 | 40.4 | 29.4 |
| Generated code, first tier | 16.8 | 15.9 | 22.2 |
| Find next block | 10.9 | 14.1 | 16.2 |
| Main loop of the CPUs | 7.2 | 5.6 | 10.2 |
| Device access | 16.7 | 6.8 | 4.0 |
| TLB and page walks | 8.0 | 5.5 | 4.7 |
| Other helpers of blocks | 5.1 | 4.5 | 4.4 |
| Interrupts | 5.3 | 2.4 | 1.1 |
| Locks | 4.3 | 2.1 | 1.7 |
| Timers and icount | 2.2 | 1.7 | 1.0 |
| Translate blocks | 0.8 | 0.9 | 3.9 |
| Compile Wasm, on this thread | 0.1 | 0.1 | 0.7 |
| Interpret blocks | 0.0 | 0.0 | 0.4 |

| Guest CPU | Settings page | Print | Power on |
|---|---|---|---|
| A7 cores | 45.3 | 70.9 | 70.3 |
| Mainboard | 16.5 | 6.9 | 2.7 |
| Extruder board | 15.3 | 5.4 | 2.1 |
| Outside of blocks | 22.9 | 16.8 | 24.9 |

"Outside of blocks" is the main loop, and with it exceptions of the boards.
The time after power on is not even: virtual seconds 0 to 7.5 took 58 s, 7.5 to
12.5 took 3.5 s, 12.5 to 15 took 50 s, 15 to 20 took 47 s and 20 to 25 took 18 s.

### Functions above 1 %

Without what they call, in %. A dash is below 1 %.

| Function | Settings page | Print | Power on | Part |
|---|---|---|---|---|
| `helper_lookup_tb_ptr` | 5.2 | 6.4 | 10.5 | cpu-loop |
| `qht_lookup_custom` | 4.3 | 6.5 | 4.4 | cpu-loop |
| `flatview_translate` | 3.2 | 1.2 | - | cpu-loop |
| `tcg_cpu_exec` | 2.6 | 1.4 | 1.3 | cpu-loop |
| `WasmLiftoffFrameSetup`, a stub of V8 | 2.6 | 2.6 | 3.1 | jit-code |
| `n32_tim_sync` | 2.1 | - | - | cpu-loop |
| `tlb_set_page_full` | 1.9 | 1.1 | - | cpu-loop |
| `do_ld4_mmu` | 1.6 | 1.1 | - | jit-code |
| `memory_region_read_with_attrs_accessor` | 1.6 | - | - | cpu-loop |
| `qemu_mutex_lock_impl` | 1.6 | - | - | cpu-loop |
| `subpage_accepts` | 1.6 | - | - | cpu-loop |
| `cpu_tb_exec` | 1.5 | 1.3 | 3.5 | cpu-loop |
| the browser's own code below `cpu_tb_exec` | - | - | 1.7 | jit-code |
| `flatview_read_continue_step` | 1.4 | - | - | cpu-loop |
| `arm_v7m_cpu_do_interrupt` | 1.4 | - | - | cpu-loop |
| `__pthread_mutex_unlock` | 1.2 | - | - | cpu-loop |
| `victim_tlb_hit` | 1.2 | - | - | cpu-loop |
| `v7m_exception_taken` | 1.1 | - | - | cpu-loop |
| `tb_gen_code` | - | - | 1.4 | jit-compile |

One loop of the guest is above 1 %: in the print a fill of memory by 32-bit
words takes 5.7 %. No other block reaches 1 % in any of the three.

### Causes found

- **Timer interrupts of the boards.** On the settings page each board takes
  100,000 a second. Device access, exceptions and locks there are mostly theirs.
- **Subpages.** The timers lie on a page with other devices, so each access is
  dispatched twice. `subpage_read` with all below is 6.2 % of the settings page,
  `subpage_write` 2.7 %. A direct way saves at most about 7 %.
- **Victim TLB.** `victim_tlb_hit()` compares with flags that device pages and
  clean pages carry, so these never hit, and each timer interrupt walks and
  fills again. Found by reading; at most 3 to 4 % of the settings page.
- **Hash table of blocks.** `tb_htable_lookup` with all below is 6.1 % of the
  settings page and 8.6 % of the print: misses of the jump cache.
- **Power on.** Compiling is a small direct cost. Finding the next block is the
  largest single function, and first tier code is a fifth of the time.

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
