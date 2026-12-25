# The loop that runs the guest CPUs

What was tried between v1.0.0 and v1.3.0 to make the thread that runs all guest
CPUs cheaper, with what became of it. How it is measured:
[wasm-profile.md](wasm-profile.md). Decisions: [the ledger](../provenance.md).

A change counts if the 95 % interval of the median lies on one side of 0 and the
change is larger than that of the base against itself, on two machines. The base
runs twice in each round, the order is random and the number of rounds is fixed
before the start. The machine does nothing else. Numbers are CPU time per virtual
second, in per cent of the base.

## Taken

| Patch | What | Release |
|---|---|---|
| 0164 | 18 of the 20 ticks in a burst of TIM4 are charged, not executed | v1.1.0 |
| 0188 | The idle loop of a controller is skipped only if its code is the known one. A repair, no gain | v1.2.0 |

0164 (`01be549` against `f0380c0`, 12 rounds, two machines each):

| Point | Browser | Guest thread | Whole browser |
|---|---|---|---|
| Settings page | Chromium | -37.2, -37.1 % | -33.8, -33.7 % |
| Settings page | Firefox | -38.7, -38.1 % | -35.3, -34.9 % |
| Print | Chromium | -17.0, -19.6 % | -16.0, -18.9 % |
| Print | Firefox | -17.2, -17.9 % | -16.6, -17.3 % |
| Home screen | native | -47.2, -47.1 % | -46.9, -46.7 % |
| Print | native | -22.6, -21.7 % | -22.4, -21.6 % |

Native, the last column is the whole process.

## Dropped

| Patch | What | Why |
|---|---|---|
| 0160 to 0163 | Probe of the jump cache inside the block, flush of that cache by a counter, a victim TLB that finds devices, direct access to a subpage | On top of 0164 no gain in the print: Chromium -0.3 % (-4.0 to +5.3) and +1.1 % (+0.3 to +2.5), Firefox +6.1 % (+2.2 to +11.8) |
| 0171 | The exception frame in one access instead of eight | Browser: settings page -1.8 % (-4.3 to -0.3) and print -2.3 % (-4.5 to +2.3), the first with 4.7 % between two equal bases, one machine. Native home screen: -4.4 % on one machine, on the other -2.0 % (-6.4 to +1.9) |
| 0172 | A cheaper rest of the exception entry and exit, vector read and NVIC scan | Not built. At most 1.4 % of the whole browser on the settings page and 0.9 % in the print, if it cost nothing at all |

## The whole burst (0179, for v1.3.0)

0164 still executes the first tick of a burst, because the registers have to be
known, and the last one, because it leaves the handler. With 0179 the board acts
at the first instruction of the handler, where the registers are on the stack,
and can go on at the return. So all 20 are charged.

The state has to stay the same to the bit. Four differences were found on the
way. The cases of `tests/mcu/test-mcu.ts` fail on a build that has the fault:

| Difference | Cause | Case |
|---|---|---|
| The lead of a CPU at its idle loop, from 0.05 virtual s on | QEMU books what has run where the clock is read, and a charged tick does not read it. Since 0189 the lead does not depend on that | Not kept: with 0189 it cannot fail |
| A slice ended early at the lock of the flash | The changed hook dropped the translated code, and that ends the slice | `tick_relock` |
| 20 ticks charged instead of one | Another interrupt came between the entry and the handler and masked the rest | `tick_masked` |
| Ticks charged that would have woken the CPU | `SEVONPEND`. No stock image sets it | `tick_sevonpend` |

v1.2.0 (`.wasm` `4c72cd20`) twice against the same with 0179 (`69ec7005`), 5.2.0,
both from the machine that v1.2.0 saved, loaded and saved again by each side.
20 virtual s after 4, random order, one run at a time, 24 rounds on the home screen
and 12 in the print, fixed beforehand. Medians with the 95 % interval:

| Point | Browser, machine | Whole browser | Guest thread | v1.2.0 against itself, whole browser |
|---|---|---|---|---|
| Home screen | Chromium, perf-1 | -5.8 % (-8.6 to -3.3) | -7.1 % (-9.8 to -4.4) | 0.0 % (-2.0 to +4.2) |
| Home screen | Chromium, perf-19 | -7.5 % (-8.9 to -5.4) | -9.9 % (-10.6 to -6.4) | -0.8 % (-2.2 to +0.1) |
| Home screen | Firefox, perf-20 | -6.8 % (-8.4 to -6.1) | -8.5 % (-9.7 to -7.8) | +1.1 % (-1.1 to +2.8) |
| Home screen | Firefox, perf-21 | -8.1 % (-8.8 to -6.4) | -9.9 % (-10.2 to -8.5) | +0.6 % (-1.3 to +2.3) |
| Print | Chromium, perf-1 | -1.0 % (-3.5 to +1.2) | -1.4 % (-3.8 to +1.3) | +0.8 % (-3.5 to +1.6) |
| Print | Chromium, perf-19 | -2.8 % (-3.7 to -1.8) | -2.8 % (-4.0 to -2.2) | 0.0 % (-1.8 to +1.0) |
| Print | Firefox, perf-20 | -2.6 % (-3.5 to -2.1) | -2.8 % (-3.8 to -2.5) | +0.1 % (-0.6 to +2.6) |
| Print | Firefox, perf-21 | -3.0 % (-4.1 to -2.8) | -3.2 % (-4.0 to -2.9) | -0.2 % (-0.6 to +0.5) |

A gain needs two machines. The home screen has it in both browsers, the print in
Firefox. For the print in Chromium no gain is shown: one of its two machines has 0 in
the interval. The wall time of the print falls by 2.3 and 2.5 % in Firefox and by 0.1
and 0.7 % in Chromium, the first of these with 0 in the interval. The home screen runs
at real time, so its wall time stays.

Round 3 of the print on perf-1 is void, because files were copied to the machine during
it. It was replaced by one more round at the end. With round 3 the result is -1.0 % (-3.5 to
+0.6). Samples, round by round with the base twice in each, without the void round:
[results/cpu-loop.jsonl](results/cpu-loop.jsonl).

## Traps

- Compare digests natively to 60 virtual s before any speed series. A series of
  12 rounds on a faulty build is worth nothing.
- `menu.state` made before 2026-12-25 shows the settings page. The browser rows
  above say what was measured, the older notes say "home screen".
- A machine saved by each side at its own time begins at another place of the
  print, up to 6 mm of filament apart. Let both builds load one machine and save
  it again.
- Two recordings cannot be compared with each other, only a replay with its
  recording, on the disk it was made with.
- A tree copied with `tar` keeps its file times, and ninja can take old objects
  for current. Use an empty build directory after a change of a header.
