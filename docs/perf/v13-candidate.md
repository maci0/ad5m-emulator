# The candidate of v1.3.0

Branch `perf/v13-candidate-hold`: v1.2.0 and `main` with the changes to the
emulator below. Rule for all of them: the machine takes the same course as in
v1.2.0. A patch that breaks it comes out.

## What is in it

No saving is measured on this base yet. The numbers in the last column were
measured by those who made the patches, on older bases, and do not add up.

| Patch | What it does | What it saves |
|---|---|---|
| 0179 | All 20 ticks of a TIM4 burst are charged, not executed; before, 18 | Two runs of the tick handler in each burst, on both controllers |
| 0192 | An SEV of the T113 does not wake the controllers from WFE | Nothing, a repair |
| 0193 | A request to the USB stick ends on the virtual clock, not at a time of the host. Only with `catchup=on` | Nothing, a repair: a run with a stick in can be repeated |
| 0202 | The search in the hash table of blocks compares in place | A call through a pointer for each entry with the same hash |
| 0210 | The 32-bit fill loop of Qt runs in whole rounds | By count, 54 % of the guest instructions of a print and 9.3 % of the processor time in Chromium are in that loop |
| 0211 | The walk through a free list of SLOB and the delay loop on CNTPCT run in whole rounds | Not counted here |
| 0212 | Stores to the CPU state that a later one overwrites unseen are cut | Wasm code and stores |
| 0215 | A shared TLB lookup follows a subtraction too | Lookups; only the form with borrow gains |
| 0216 | One local holds the base of the CPU state | Two Wasm instructions for each access |
| 0221 | A cleared dirty page searches only the TLBs that can hold it | Searches through 22 modes of four CPUs for each run of pages |
| 0222 | A short way for page walks of the short format | Work in each TLB miss of the A7 cores |
| 0223 | The clock of the host is read only from a lead of 2 ms on | A call into JavaScript in each round between 1 and 2 ms |
| 0224 | A round asks for the deadline once and changes CPUs without the lock if nothing is queued | Locks and timer searches in each slice |
| 0225 | The generic timer counts with 64-bit numbers | A 128-bit division for each read; by count, 4 % of the native start |
| 0227 | A masked interrupt and a read of the counter take no lock | Locks while an interrupt waits |
| 0228 | With `align=on` a timer of the host ends no slice, on any system | Empty slices while the main loop is late. Nothing with `catchup=on` |
| 0229 | The question whether a page is clean is asked once | Two of three searches in each fill of the TLB for a writable page |
| Display (0231) | Translated pages and line times are kept, dirty pages are cleared in longer runs, blending has short ways | Page walks and TLB searches in each frame |

0210, 0211 and 0227 are changed against the reviewed text: 0210 and 0211 take the
running pc, 0211 asks whether CNTPCT may be read, 0227 looks at HCR.TGE.

What needs what: [the list of patches](../../qemu/patches/README.md#patches-of-v130).

## Is a run equal to one of v1.2.0?

Both binaries are built from `11ad9934`. What came after it, up to `93c50a4f`, is
documents and the test page `wasm/test/page.ts`. Raw data is not in the repository:
it holds the course of the vendor's firmware. It lies in `~/smp-order` on ad5m-5
and in `~/ctl-regs-cand` on ad5m-perf-20, -21 and -29.

All runs use v1.2.0's disks, made from its packs `4d3977ad` (5.2.0) and `7446ebc9`
(5.1.9).

### Native

Linux, one rented machine with four processors. v1.2.0 `a80f06d3`, candidate
`3e3c3763` (SHA-256 of `qemu-system-arm`). `scripts/port/start.ts` with
`catchup=on`. "Serial" is each byte between the T113 and both controllers with its
virtual time in µs. Raw data: `printer/out/NAME.rec`, `printer/log/NAME.log` and
`printer/cmp2.txt`.

| Case | Compared | Result | Raw data |
|---|---|---|---|
| Start of 5.2.0, home screen, up to 45 s | serial, console text, picture | equal, 34,687 bytes, `51a835a5` | `s52-v120`, `s52-c2` |
| Start of 5.1.9, home screen, up to 45 s | serial, console text, picture | equal, 35,442 bytes, `14aeeca1` | `s19-v120`, `s19-c2` |
| 5.2.0 with a code buffer of 8 MiB, up to 45 s | serial | equal, also to the run with the normal buffer | `t52-v120`, `t52-c2` |
| Saved by v1.2.0 at 40 s, loaded in both, 40 to 60 s | serial | equal, 4,982 bytes, `8d8ab2c0`; up to 45 s also equal to the run that was not saved | `save.v120`, `l-v120`, `l-c2` |
| Print of the first file, 5.2.0, from power on | serial, pieces of plastic, up to "print done" at 848 s | equal, 1,033,709 bytes and 45,022 pieces (`9cfa990e`). The run of v1.2.0 was stopped 29 bytes later | `p-v120`, `p-c2` |

Virtual times. A boot stage is read every 20 ms of the host, so it is known to
some hundredths of a second. The serial bytes are the exact comparison.

| | v1.2.0, 5.2.0 | Candidate, 5.2.0 | v1.2.0, 5.1.9 | Candidate, 5.1.9 |
|---|---|---|---|---|
| Kernel | 0.54 s | 0.54 s | 0.55 s | 0.55 s |
| First picture of the firmware | 13.77 s | 13.78 s | 14.30 s | 14.30 s |
| Klipper has both boards | 22.63 s | 22.64 s | 21.18 s | 21.16 s |
| Home screen stands still from | 31.3 s | 31.3 s | 31.8 s | 31.9 s |

Tests of the candidate on that machine, raw data in `t/cand2/`:

| Test | Result |
|---|---|
| `order.test.ts`, `loops.test.ts` (branch `test/smp-order-hold`, `8cbd657f`) | 17 of 17, 5 of 5 |
| `repeat.test.ts` | 8 of 8 |
| `tests/usb/stick-timing.test.ts` | 29 of 29, also with a machine saved by v1.2.0 |
| `tests/mcu/test_mcu.py` | 51 of 52. `factory_dma_off` needs the factory's boot loader, which is not on that machine; ours lay under its name. `identify_dict.json` is not there either, the answer of v1.2.0 took its place. With the build before 0193 (`779c8c40`) all four `factory_*` cases and those that need the dictionary passed on the project's own computer, with the real files. Not repeated since: 0193 changes only USB storage |
| `registers.test.ts` | 5 of 5 |
| `tests/display/run.py` | 13 of 13 |
| `tests/disk/run.sh` | passes, with gcc |

How often the loops of 0210 and 0211 ran, 5.2.0, build before 0193. Their own counters
were read from outside while it ran. Instructions are rounds times 21, 30 and 28.

| Loop | From power on to 41.5 s | In a print, 712.1 to 730.1 s |
|---|---|---|
| Fill (0210) | 155,592 calls, 5.0 million rounds, 104 million instructions | 2,304,023 calls, 100.7 million rounds, 2,115 million instructions |
| Walk (0211) | 1,847,511 calls, 42.0 million rounds, 1,261 million instructions | 6,975 calls, 79,201 rounds, 2.4 million instructions |
| Delay (0211) | 497,070 calls, 14.3 million rounds, 401 million instructions, all before 3.6 s | none |

So 0210 matters in the print, 0211 only in the start.

### Page

`.wasm` `c832ab0f`, 5,228,231 bytes, `.js` `f5bdca3c`, without a profile. v1.2.0 is
`4c72cd20`. `wasm/test/repeat.ts` records v1.2.0 in Chromium and replays that in the
candidate; a digest covers the whole state of the machine. Raw data:
`rec/NAME.json` and `log/replay-NAME-wasm2-BROWSER-tb*.txt`.

| Case | Chromium | Firefox | Raw data |
|---|---|---|---|
| 5.2.0, saved by v1.2.0 at 40 s, loaded, to 61.65 s | equal | equal | `s52`, perf-29 |
| 5.1.9, the same | equal | equal | `s19`, perf-29 |
| 5.2.0, from power on over the home screen into the print, 414 s | 9 of 9 equal after the first digest | the same | `p52`, `p52-later`, perf-29 |
| 5.1.9, the same | 9 of 9 equal after the first digest | the same | `p19-later`, perf-29 |
| 5.2.0, to the home screen, 30.9 s, code buffer of 8 MiB | 3 of 3 equal after the first digest | the same | `p52-home`, perf-20 and -21 |
| 5.2.0, saved by v1.2.0 in the print, loaded with 8 MiB | 2 of 2 equal, 413.9 to 475.8 s | 2 of 2 equal, 415.2 to 477.2 s | `q52`, perf-20 and -21 |
| 5.2.0, whole install of Forge-X 1.4.2 from a stick, 382 s | 1-3 and 15-19 of 19 equal, disk equal; 4-14 differ (see below) | the same | `rec/w-rec.json`, `out/`, `whole.log`, perf-29 |

The install is compared with a recording of v1.2.0 with 0193 (`w-rec.json`,
`9d7acb91`), not of v1.2.0: there a run with a stick in cannot be repeated. A
recording made with a stick in on an older build does not fit any build with 0193.

In the Forge-X install, digests 1 to 3 (21.0 to 56.3 s) and 15 to 19 (306.85 to
381.8 s) are equal, and the final disk matches (`3,495,284` blocks, `ed1fb208`).
Digests 4 to 14 (78.0 to 275.35 s), taken during the installer boot after
`[57.560]Starting kernel ...` and before `[287.175]Starting kernel ...`, differ
identically in both browsers. Throughout those 11 digests `cpu 3` is 1,648 bytes
(`982c0a72`, unchanged), 16 bytes shorter than its 1,664 bytes at digests 1 to 3
and 15 to 19. That matches the unset event register of 0192 before `cpu 3` takes
an exception on the new boot, though `w-rec.json` has no per-part digests to
confirm every other part directly at digests 4 to 14. Chromium and Firefox wrote
byte-identical `json` and `json.log` files (wall times: 673 s and 863 s).

The first digest, at 0.6 s, differs by 0192, see below. Without 0192 (`f6620835`,
before 0193) all 10 digests were equal, for 5.2.0 in both browsers and for 5.1.9 in
Chromium.

With 8 MiB in Chromium the candidate took 757 s for the last case but one, v1.2.0
749 s beside it on the same machine. That is one pair, so it says nothing about
speed.

### The one difference: 0192

Rule: all digests are equal, but for the event register of a controller before its
first exception. Old recordings are compared from the digest after that.

In v1.2.0 an SEV of an A7 core also set the event register of both controllers.
0192 stops that. A controller sets its own at each entry and return of an
exception (`m_helper.c`), so from its first one on both builds have the same.
Nothing reads the field before: neither the stock firmware nor ours has a WFE.

Shown with two builds for measuring that print the bytes of both controllers'
parts at each digest and the time of the first exception. Their digests are those
of the builds without it, so the printing changed nothing. 5.2.0, Chromium,
before 0193; the final build has the same digest at 0.6 s:

| Controller | First exception, both builds | Event register at 0.6 s, v1.2.0 / candidate | At 14.35 s |
|---|---|---|---|
| `cpu 2` | 1,370 ns | 1 / 1 | 1 / 1 |
| `cpu 3` | 6.501809228 s | 1 / 0 | 1 / 1 |

At 0.6 s `cpu 2` has had its exception and `cpu 3` has not, so only `cpu 3`
differs. The field is saved only when it is set, as 16 bytes. All other 1,648 bytes
of `cpu 3` are equal, and so are all other parts of the machine.

## What is left out

| Patch | Why |
|---|---|
| 0220 | A broadcast TLBI no longer ends the slice, so another CPU runs next: another course |
| 0226 | The same at nearly every SEV |
| 0200, 0201 | They leave out a lookup that can change the TLB. Whether it happens depends on what is compiled, so a loaded machine or a small code buffer can take another course |
| 0203 | A flush of the jump cache by a counter. Reviewed as safe, and it applies. Not on the list of the candidate; nothing measured on this base |
| 0204 | Does not apply since 0190, which changes the same line. Its gain has to be measured again there |
| 0214 | Taken back by its author |
| 0242 | Several chunks in one request: a refused neighbour makes a good read fail, a late one makes the guest wait |
| 0243 | A faster copy of the picture in the page. It saves less than 1 % of the browser |
