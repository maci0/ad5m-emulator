# Compiled code of the browser build

What patches 0155 to 0159 and 0190 tried in the code that QEMU generates as
WebAssembly, and what is left above 1 % in v1.2.0. The tools and the noise are in
[wasm-profile.md](wasm-profile.md). A change counts if its interval is on one side of 0
and it is larger than the base against itself, on two machines. A
number with "pairs" comes from two browsers at the same time, "alone" from one.

## What is left above 1 %

Build `86c924d0` (`.wasm` 4c72cd20) with names, Chromium, one machine alone, two runs a
point, 25 December 2026. Home screen and print: ad5m-perf-9, firmware 5.1.9. Start: 25
virtual s from power on, ad5m-perf-30, firmware 5.2.0 on the disk that a visitor of
v1.2.0 gets. The stacks of the first two are those of "Profile of v1.2.0" in
`wasm-profile.md` on branch `perf/measure-hold` (ceeb9a0f), which this tree does not have
yet; the shares were computed again from them. Its start is not used here, see
[The old boot area](#the-old-boot-area). Share of the
thread that runs all guest CPUs, without what a function calls. A dash is
below 0.3 %. The shares are a ranking: they do not say what a change would gain.

| Cost | Home screen | Print | Start |
|---|---|---|---|
| `helper_lookup_tb_ptr`, next block after a computed jump or across a page | 10.2 and 9.5 | 10.6 and 10.5 | 15.7 and 15.3 |
| `qht_lookup_custom`, the hash table behind it | 7.7 and 6.8 | 5.8 and 5.9 | 2.8 and 2.9 |
| Loop of the guest that fills memory by words | 1.9 and 1.9 | 11.0 and 11.3 | - |
| `tcg_cpu_exec` | 1.7 and 2.1 | 1.5 and 1.5 | 1.5 and 1.5 |
| `cpu_tb_exec` | 0.9 and 1.0 | 0.8 and 1.0 | 0.7 and 0.7 |
| `rr_cpu_thread_fn` | 1.3 and 1.2 | 0.7 and 0.7 | 0.4 and 0.4 |
| `tcg_qemu_tb_exec_tci`, the interpreter | 2.3 and 2.3 | 1.5 and 2.0 | 7.4 and 7.6 |
| `WasmLiftoffFrameSetup`, a stub of V8 | 2.9 and 3.1 | 2.4 and 2.2 | 3.0 and 3.1 |
| Code of the browser, all callers | 3.5 and 3.7 | 1.4 and 1.4 | 4.5 and 4.5 |
| C library of the browser, all callers | 1.5 and 1.5 | 0.6 and 0.7 | 1.2 and 1.3 |
| Samples without a name | 1.5 and 1.5 | 1.2 and 1.1 | 1.4 and 1.4 |
| `tlb_set_page_full` | 1.7 and 1.9 | 1.0 and 0.8 | 0.5 and 0.5 |
| `get_phys_addr_nogpc` | 1.1 and 1.0 | 0.7 and 0.8 | 0.3 and 0.3 |
| `flatview_translate` | 1.5 and 1.9 | 1.2 and 1.2 | 0.5 and 0.5 |
| `tcg_flush_jmp_cache` | 1.0 and 0.9 | 0.4 and 0.4 | - |
| `tcon_tick`, the display | 0.3 and 0.3 | 1.7 and 2.0 | - |
| `__pthread_mutex_lock` | 1.0 and 1.0 | 0.7 and 0.8 | 0.8 and 0.9 |
| `__pthread_mutex_unlock` | 0.7 and 0.7 | 0.5 and 0.5 | 0.7 and 0.7 |
| `setjmp_gen_code`, translating | 0.4 and 0.6 | 0.5 and 0.4 | 3.6 and 3.5 |
| `liveness_pass_1`, translating | - | - | 1.3 and 1.3 |
| Loop of the guest at `1cfa9c` | 0.3 and 0.4 | - | 1.9 and 2.0 |

All other compiled blocks are below 1 % each. Together, compiled code is 38 % of
the home screen, 51 % of the print and 39 % of the start.

### State of each

"Bound" is the most that a change could gain, before its own cost. The changes are
of the guest thread, median with 95 % interval.

| Cost | Tried, and what it gave | Open for v1.3.0 |
|---|---|---|
| Next block: `helper_lookup_tb_ptr` | 0190, 2^14 entries: start alone -1.9 % (-2.6 to -1.5), print no change shown; in v1.2.0. 0160, lookup inside the block (measured with 0161 to 0163): home screen alone -12.3 and -9.0 % on the base of 24 December, no gain seen on top of 0164; the print was not measured | A remembered target for each direct jump across a page. Bound 2.7 % of the print, 1.0 % of the settings page, 5.4 % of the start, from estimated costs and counted before 0190, the start with the old boot area: count again first. 0160 in the print |
| Next block: `qht_lookup_custom` | Its misses are those of the jump cache. 2^13 entries: not shown. 2^15 entries or sets of two: counted only, at most 0.7 points more hits than 2^14 | As above |
| Loop that fills memory | 0157 looks its page up once for a run of stores. 0159, dead writes cut out: print -3.2 % (-4.1 to -1.8) on one machine, +0.8 % (-0.5 to +1.6) on the other, rejected, difference not explained | Nobody has bounded an operation that fills a run of memory at once |
| `tcg_cpu_exec`, `cpu_tb_exec`, `rr_cpu_thread_fn` | On a build with a profile of the compiler: tail calls 0.0 % at home and +0.4 % in the print, more inlining +0.3 and 0.0 %, not shown or slower | A build with a profile, see [build.md on its branch](#not-in-this-tree) |
| Interpreter | 17 combined operations: below 0.2 % in Chromium. 0158 sends a block there after a TLB miss: about 0.7 % of the print, estimated | Start: every cause is bounded, see [below](#the-start-interpreter-and-translation) |
| `WasmLiftoffFrameSetup` | Called at each entry of a function of V8's first tier, whatever the function holds. 0150 and 0151 made fewer functions. A tenth of V8's budget for that tier, which no page can set: -3.0 and -1.6 % with intervals across 0 | Nothing a page can do is known |
| Code of the browser | By caller: the clock of the host, 1.6 % of the home screen; entry of compiled code 0.6 % (start 3.4 %), in the start V8 compiling a function when it is first entered; `longjmp` 0.2 to 0.4 % | The clock, read by `icount_catchup_lag` |
| C library of the browser | By caller: main loop 0.6 % and timed waits 0.5 % of the home screen. Small fills as plain stores: +0.4 % (-0.7 to +0.8), one machine, not shown | Nothing above 1 % by itself |
| Samples without a name | Half of them right below `tcg_cpu_exec` | Not known what they are |
| `tlb_set_page_full`, `get_phys_addr_nogpc` | 0186, larger TLBs: whole browser, pairs, print -7.8 and -5.9 %, home screen -3.9 and -4.1 %, start -8.8 % twice; in v1.2.0. 0162, victim TLB for devices: with 0160, no gain seen on top of 0164 | Nothing planned |
| `flatview_translate` | 0163, subpages reached directly: with 0160, no gain seen on top of 0164 | Print not measured |
| `tcg_flush_jmp_cache` | 0161, flush by a counter: with 0160, with the small cache | Again with 2^14 entries |
| `tcon_tick` | Nothing | Not bounded |
| Mutexes | At most 1 % each | Nothing planned |
| `setjmp_gen_code`, `liveness_pass_1` | Counts kept over a flush of the buffer: 0.3 s of 105 s, calculated, not built | Start: bounded by cause, see [below](#the-start-interpreter-and-translation). New code, 8 %, needs a faster translator |
| U-Boot, all of it, with all below | Its waits sleep since v1.1.0. 1.7 and 1.8 % of the start, 0.9 and 1.0 s of CPU | With `f80e824d`, for v1.3.0, 0.7 s. Nothing above 0.3 s in one function |
| Loop at `1cfa9c` | Nothing | Not looked at |

So this part is not finished. Without a trial or a bound are:
filling memory at once, the clock of the host, `tcon_tick`, the loop at `1cfa9c`
and the samples without a name. For the remembered target there is an
estimate only.

The profile is of Chromium. Firefox and WebKit have none.

### The start: interpreter and translation

Counted on ad5m-perf-30 in the first 25 virtual s of a visitor's start (disk as above), with
counters in a trial build that is not kept. Without them the same tree gives `4c72cd20`. Two
runs agree within 0.1 %. The shares are of the guest thread: counted operations times the
interpreter's own 7.6 % (5.4 ns an operation), or time measured around each translation times
the 10.5 % of the profile. They are upper bounds, because a block that is not interpreted
runs compiled, and compiling it costs too.

| Why a block is interpreted | Operations | At most | What it would take |
|---|---|---|---|
| Its first 100 runs, compiled later | 51.0 % | 3.9 % | Another threshold, see below |
| Never reaches 100 runs | 18.8 % | 1.4 % | A faster interpreter; combined operations gave below 0.2 % |
| Has 100 runs, waits for the others of its module | 15.7 % | 1.2 % | Smaller modules, see below |
| Was compiled inside a group and is entered from elsewhere, its count starts again | 8.5 % | 0.6 % | Below 1 % |
| Left compiled code at a TLB miss (0158) | 5.6 % | 0.4 % | Below 1 % |
| Cut to a number of instructions at the end of a time slice | 0.4 % | 0.03 % | - |
| Refused by the compiler | none | 0 | - |

| Why a block is translated | Blocks | At most |
|---|---|---|
| New | 308,000 | 8.0 % |
| New, cut to a number of instructions | 22,000 | 1.0 % |
| Again after the flush of the full buffer, once at about 10 virtual s | 67,600 | 1.6 % |
| Known code at another address | 1,200 | 0.02 % |
| Again after an invalidation, with the same code | none | 0 |

9,584 blocks were invalidated. None of them came back with the same code.

**Compiling costs 4.6 %.** 3.4 % is V8 compiling a function when it is first entered, 1.2 % is
making the modules. With `--no-wasm-lazy-compilation` the first falls to 0.05 % and the second
rises to 2.9 %, one run. So this is the browser's code at the entry of a block, open until now.

**The threshold is near its best.** Compiling costs about 61 us a function, 100 interpreted runs
22 to 33 us. A lower threshold compiles more functions that do not pay. 400 and 1000 gave no time, on the old
boot area. The counts give no reason to repeat that.

**So is the size of the modules.** A module costs 0.39 ms to make, and its members wait 1,800 runs
for it, also 0.39 ms. Smaller modules move the cost from one to the other.

**The flush costs at most about 4 %.** With `tb-size=512` there is none: 18 % fewer operations in the
interpreter (1.4 %), 18 % fewer blocks to translate (1.7 %), 18 % fewer functions to compile (0.8 %). One run,
counts only, no speed. The price is memory. An older trial with 512 MiB showed no gain, but beside other work, on
the old boot area and before 0150. In pairs a larger buffer
saves 3 %, see below.

### A larger buffer

Counted on ad5m-perf-30 with `86c924d0`, disk 5.2.0 with the boot area of v1.2.0, one run a size. The home
screen shows at 36 virtual s, with 385 MiB of code. At 100 virtual s it is 408 MiB. The default holds 256 MiB,
has one flush at about 16 virtual s and is full again after about 100. With 448 and 512 MiB there is none in 100
virtual s, so 448 was measured.

`tb-size=448` against the default, one build, power on to 40 virtual s, 12 rounds in pairs, base twice:

| | ad5m-perf-30 | Base against itself | ad5m-perf-3 | Base against itself |
|---|---|---|---|---|
| Guest thread | -2.9 % (-3.8 to -2.6) | +0.1 % | -3.0 % (-3.2 to -2.7) | +0.1 % |
| Whole browser | -3.4 % (-4.1 to -2.8) | +0.0 % | -3.3 % (-3.7 to -2.7) | -0.1 % |
| Wall time | -2.9 % (-3.8 to -2.6), 2.1 s | +0.3 % | -2.9 % (-3.3 to -2.6), 2.3 s | -0.0 % |
| Highest resident memory, largest process | 954 to 1238 MB | | 956 to 1241 MB | |

It holds on both, and costs 284 MB. One listing of the mappings at 40 virtual s, 256 against 448 MiB: 210 MiB more
in the memory of QEMU, 192 of them the buffer, about 30 MiB more code of V8 and about 30 MiB more in its small
mappings. Before the first flush only the buffer differs. So the rest is kept for blocks that are still in use
and does not come from the size of the buffer.

### A buffer that is not cleared

Emscripten's `mmap` writes zeros over the whole buffer, so all of it is resident before the first block is in it.
QEMU needs no zeros there: a flush clears nothing either. Patch 0191 (trial, branch `perf/v13-buffer-hold`) leaves
them out. On ad5m-perf-30, buffer of 256 MiB, in pairs with `4c72cd20`:

| | Default | 0191 | Difference |
|---|---|---|---|
| Start of the emulator to "running", 24 rounds | 0.54 s | 0.40 s | -0.13 s (-0.16 to -0.12); base against itself +0.00 s |
| Resident memory at "running", 24 rounds | 562 MiB | 434 MiB | -132 MiB (-139 to -126) |
| At 1, 4 and 8 virtual s, 3 rounds | 658, 766, 784 MiB | 455, 662, 726 MiB | |
| From 12 virtual s on, 3 rounds | 829 to 851 MiB | 832 to 851 MiB | none |

The highest memory of a start stays, and 0.13 s of a start of more than a minute is not seen. Not taken by itself. It
is worth another look if the buffer no longer fills up, as with Wasm only for hot blocks. One machine, Chromium;
equal states were not tested.

### Memory and small devices

A device without the memory for a larger buffer is the risk: the page asks the browser for the same 2 GB as before, so it cannot see
the shortage, and cannot catch a tab that the browser ends.

### The old boot area

The first profile of the start, and most series of the start, used a `test.img` with the
first boot area: U-Boot `15353ef6`, `bootdelay=1`, no OP-TEE. A visitor's disk of v1.2.0
has U-Boot `003bbf9d`, `bootdelay=0`, which sleeps while the UART is busy. Both were built again from
their sources (`86895489`, `584fc1be`) with the same bytes. In the profile of the old one every address
of a relocated block, 115 in one run and 90 in the other, starts an instruction of that build.

| 25 virtual s from power on, with the profiler | CPU | U-Boot, with all below | `__udelay` | Wait for the UART |
|---|---|---|---|---|
| Old area, 5.1.9, ad5m-perf-9 | 92.8 and 93.2 s | 19.0 and 19.3 s | 13.9 and 14.8 s | 4.5 and 3.9 s |
| v1.2.0, 5.2.0, ad5m-perf-30 | 52.1 and 52.6 s | 0.9 and 1.0 s | 0.1 and 0.2 s | 0.05 and 0.05 s |
| `f80e824d`, else the same, one run | 50.3 s | 0.7 s | 0.00 s | 0.05 s |
| `f80e824d` with `bootdelay=0`, one run | 52.2 s | 0.8 s | 0.00 s | 0.06 s |

The first two rows differ in firmware and machine too, so only the columns of U-Boot
compare. In the third row the kernel starts 3 virtual s later, so less of it is in the 25 s.
The loop at the UART is `NS16550_putc` in the old build and `NS16550_wait` since.
The first of the two runs of v1.2.0 had a copy of 2 MB beside it, the second had nothing.

Each series of the start below compared its builds on one file, so the direction stands,
but the percentages belong to the old start, a fifth of which was U-Boot. The old area was
read from the disks behind 0190 (ad5m-perf-5, -25, -27) and the start in pairs of 0155 to 0158
(ad5m-perf-5; the disk of -26 had the same sum). It was not read for the earlier series alone on
ad5m-perf-25 and for 0159.

## In v1.2.0

### 0155 to 0158: less code for each block

| Patch | Change |
|---|---|
| 0155 | Helpers are imports of the module, not entries of a table |
| 0156 | One exit to other blocks for each function |
| 0157 | One TLB lookup for up to 64 bytes at constant distances from one address |
| 0158 | A block that seldom misses the TLB is compiled without the calls for a miss. On a miss it returns, and the interpreter ends the block |

First 8 virtual seconds of a start, V8's log, one run each: machine code of the first
tier 86.9 to 53.9 MB, of the second 13.1 to 5.8 MB; per block 1,874 to 1,130 and
1,316 to 732 bytes.

Speed, 12 rounds, each row one machine, guest thread / whole browser. The first
seven rows are on `f0380c0` with 0150 and 0151, the others on `01be549` with 0150 to
0152:

| | Guest thread | Base against itself | Whole browser |
|---|---|---|---|
| Print, alone, ad5m-perf-5 | -5.8 % (-6.8 to -4.6) | -0.5 % | -8.8 % |
| Print, alone, ad5m-perf-25 | -5.4 % (-10.4 to -3.1) | -3.4 % | -7.8 % |
| Settings page, alone, ad5m-perf-26 | -8.3 % (-11.9 to -3.5) | +0.1 % | -11.6 % |
| Settings page, alone, ad5m-perf-27 | -3.7 % (-12.5 to -0.0), just | +0.4 % | -6.8 % |
| Print, Firefox, alone, ad5m-perf-26 | -9.3 % (-12.6 to -4.5) | +1.9 % | -9.2 % |
| Print, Firefox, alone, ad5m-perf-27 | -6.4 % (-10.4 to -5.2) | -0.0 % | -6.4 % |
| Settings page, Firefox, alone, ad5m-perf-26 / -27 | -3.5 % (-8.6 to +2.3), not shown / -2.7 % (-5.4 to -1.8) | +0.0 / +2.4 % | -3.2 / -2.8 % |
| Home screen, pairs, ad5m-perf-5 | -5.6 % (-6.8 to -4.0) | -0.0 % | -11.9 % |
| Home screen, pairs, ad5m-perf-26 | -6.2 % (-7.0 to -4.6) | +1.3 % | -11.9 % |
| Home screen, Firefox, pairs, ad5m-perf-5 | -4.0 % (-4.8 to -3.6) | +0.7 % | -3.9 % |
| Home screen, Firefox, pairs, ad5m-perf-26 | -4.3 % (-5.2 to -4.0) | +0.3 % | -4.1 % |
| Start, pairs, ad5m-perf-5 | -1.5 % (-1.8 to -0.8) | -0.3 % | -5.5 % |
| Start, pairs, ad5m-perf-26 | -2.1 % (-2.8 to -1.6) | +0.0 % | -5.8 % |

An earlier series of the start, alone, held on one machine only (-1.7 and +0.2 %).
An earlier series of the settings page, alone, on a base without 0150 and 0151, also held
on one machine only (-7.1 and -2.7 %). Step by step in the print on ad5m-perf-5 and -13,
0155 gives the largest single part (-2.8 and -2.9 %, the second not shown), 0158 -1.3 and
-2.1 % (the second not shown); 0156 and 0157 show nothing each by itself. Without both of them the print is slower:
all four against 0155 and a shorter 0158, pairs, -4.1 and -3.4 %.

### 0190: a larger jump cache

Counted with 0150 to 0158, share of all searches that the cache answers:

| Entries | Print | Settings page | Start |
|---|---|---|---|
| 2^12 | 82.4 % | 83.9 % | 90.7 % |
| 2^13 | 84.6 % | 85.5 % | 92.9 % |
| 2^14 | 87.9 % | 87.0 % | 96.3 % |
| 2^15 | 88.4 % | 87.2 % | 96.4 % |
| 2^11 sets of two | 87.6 % | 87.5 % | 97.0 % |

Start: alone -1.9 % (-2.6 to -1.5) in 24 rounds, pairs -1.9 and -1.5 %. Print: -0.5 % (-1.5 to
+1.3) and -0.1 % (-1.0 to +1.2), not shown. 2^13 entries: not shown anywhere.

## Rejected

| What | Why |
|---|---|
| 0159, writes to registers that a later one covers cut out | Print -3.2 % on ad5m-perf-13, +0.8 % on ad5m-perf-27. Home screen and start: not shown on either |
| Budget check in two halves | Two series, +0.2 and +0.4 %, one machine each, and 2 % more code |
| Exit that compares the slot, helpers with fewer checks (0155 to 0158 with "direct" and "low") | Not better than 0155 to 0158 in any series; 4 % less code |
| One imported function for all jumps | `branches` of `kinds.ts` 16.4 instead of 6.7 ns per instruction, one run beside other work: V8 cannot inline it |
| A load or store as a function of the module | First tier 39.0 instead of 15.0 ns for eight loads |
| Mask and table of the TLB in locals | With the reload that it needs after a miss, 224 bytes a load in the first tier and 144 optimised; with 0155 alone 192 and 136 |
| Helper arguments without the stack of TCG | 0.5 % of the code size |

## For the next version

1. The flush in the start: 448 MiB saves 3 % and costs 284 MB ([above](#a-larger-buffer)). Writing Wasm
   only for blocks that reach the threshold might avoid the flush without more memory: 57 % of the
   buffer was Wasm when it was counted.
2. The remembered target: count again with 0190. It must be forgotten wherever the
   jump cache is cleared, and flags and `cs_base` of the target must be compared or
   proven constant.
3. Filling memory at once: bound it with the loop of the print.
4. The clock of the host on the home screen, `tcon_tick` in the print.

## Not in this tree

`build.md` and the patches 0159 to 0163 are on branches: `perf/build-hold`, and
the patch files in the raw data of the campaign. Samples of the series above are
in [results/jit-code.jsonl](results/jit-code.jsonl), except for the start
with 0190 alone, whose log stayed on ad5m-perf-5.
