# The browser build

`qemu-system-arm` 11.2.0 with our overlay and patches, compiled to WebAssembly.
The page starts it through `WasmBackend` (`web/src/twin/wasm-backend.ts`).

## Build

    wasm/build.sh          # build/wasm/qemu-system-arm.{js,wasm}
    wasm/build.sh tci      # build/wasm-tci/, QEMU's interpreter, for comparison

Needs docker. `JOBS=N` caps the compiler jobs. `wasm/image.sh` makes the
toolchain image from QEMU's own dockerfile, with the base image pinned by digest
and the zlib and glib archives by SHA-256. The source is that of the native
build (`scripts/qemu-prepare.sh`). The `.js` and `.wasm` of one build belong
together.

The build is repeatable: with the same toolchain image, the same commit gives
the same bytes, whatever the directory and `JOBS`. To check:

    git clone . /some/other/path && (cd /some/other/path && wasm/build.sh)
    cmp build/wasm/qemu-system-arm.wasm /some/other/path/build/wasm/qemu-system-arm.wasm
    cmp build/wasm/qemu-system-arm.js /some/other/path/build/wasm/qemu-system-arm.js

The container sees the source as `/src` and the objects as `/obj`, file names
lose that prefix, and Python hashes with a fixed seed because `decodetree.py`
writes sets in hash order. `wasm/check-paths.sh` ends the build if a path of the
build computer is in either file. A toolchain image built anew was not compared:
its Debian packages are not pinned. Two paths of that image stay in the
`.wasm`, `/builddeps/target/lib` and `/builddeps/target/share/locale`, next to
QEMU's own defaults below `/usr/local`.

`qemu/patches/01xx` are the patches for this build. They also apply to the
native build, whose code generator they do not touch. 0010 is needed for loading a
saved machine: without it floating point is dead afterwards, native too.

| Patch | Content |
|---|---|
| 0100 | WebAssembly code generator by Kohei Tokunaga, moved to 11.2.0 |
| 0110 | One function per translation block, registers in locals, inline TLB lookup, blocks linked by tail calls, 64 blocks per module |
| 0111 | Coroutines on threads instead of Asyncify, Wasm exceptions for `longjmp` |
| 0112 | `-icount catchup=on`, see below |
| 0113 | A page flush skips MMU modes without entries |
| 0114 | Shared memory for console, pause, clocks, USB stick and camera |
| 0115 | `ad5m-chunk`, a block device served by a JavaScript worker |
| 0117 | A DACR write keeps the TLB; the A7 cores keep 4K pages beside the controllers |
| 0118 | An exception return of a controller and a halt in its idle loop leave the block without `longjmp` |

## Browser requirements

- Cross-origin isolation, for `SharedArrayBuffer`. `web/public/coi-sw.js`
  provides it on static hosting.
- Wasm tail calls and Wasm exceptions. 64-bit memory is not needed.
- 2 GB of address space for the module.

`missingFeature()` in `web/src/vm/machine.ts` names what is missing, and the page
says so before it offers a download.

| Browser | Version | Result |
|---|---|---|
| Chromium, headless | 159 | All tests |
| Firefox, Playwright's build, headless | 162.0.1 | All three requirements met. Smoke 16/16. Printer with stick, camera, touch, save, reload and resume passes |
| WebKit, Playwright's build for Linux, headless | 27.2 | All three requirements met. Smoke 16/16. The page starts the printer from power on; `printer.ts` was not tried |

Playwright's WebKit is not Safari: another system, other limits for memory and
storage. Safari was not tested, nor was a phone or a tablet.

- Isolation comes from the service worker in Firefox and WebKit too.
- Private windows of Firefox and WebKit refuse OPFS, so a machine cannot be saved
  there; the page says so and the machine goes on. It starts as elsewhere, with
  or without the Cache API: tried from power on with firmware 5.1.9 in WebKit,
  in Firefox's private mode, and in Firefox with both stores refused.
- A browser set to block all storage gets no service worker, hence no isolation
  and no live machine. The page says which feature is missing.
- WebKit never ends an `Atomics.waitAsync` whose timeout is over. The disk
  worker therefore waits without one.
- Firefox warns on its console that the `try` instruction is deprecated in favour
  of `try_table`, and that it reordered microtasks. Neither has an effect today.
  If a browser drops `try`, QEMU has to be linked with
  `-sWASM_LEGACY_EXCEPTIONS=0`; not tried.

Speed of Firefox against Chromium: `cost.ts` from the same saved machines at
`shift=0`, 20 virtual seconds, virtual s per wall s:

| State | Firefox | Chromium | Load |
|---|---|---|---|
| Printing | 0.48, 0.47 | 0.52, 0.51 | 9 to 10, runs next to each other |
| Printing | 0.56 | 0.68, 0.66 | 7; 11 to 15 |
| Home screen | 0.94, 0.93 | 0.96, 0.93 | 6 to 11 |

One more Firefox run while printing, 0.38 at load 27 to 37, is left out.

## Use from the page

    const backend = new WasmBackend({
      moduleUrl, fastBoot: true, chamberPicture,
      ...await ad5mMachine({ disk, eboardBoot }),
    });
    await backend.start();

- `ad5mMachine()` reads kernel, device tree, logo and controller firmware from
  the disk. `eboardBoot` is the output of `scripts/build-iap.sh`; without it
  the machine has no controller boards.
- `fastBoot` skips all idle time until klippy is ready, about 5 virtual seconds
  after both controllers are configured. Virtual time can then run ahead of the
  wall clock. `setTurbo()` does the same by hand and ends `fastBoot`.
- `chamberPicture()` returns a 640x480 JPEG of at most 614,400 bytes. It is
  called when the guest reads the chamber camera and needs the next picture.
- `plugUsb(blob)` and `unplugUsb()` need an image from
  `web/src/disk/usb-stick.ts`.
- `saveState()` returns the compressed machine with all changes to the disk.
  `web/src/vm/state-store.ts` keeps it in OPFS, and `resumeFrom` starts from it.
  It belongs to one build and one disk. It is refused while a stick is plugged.
- `dispose()` settles when the disk is no longer read.

## Clock

The default is `-icount shift=0,sleep=on,catchup=on`: 1 ns per instruction,
shared by all CPUs. Virtual time stays at or behind the wall clock. While it is
behind, idle time is skipped. A slow host slows the printer down and does not
break it: the controllers and Klipper see only virtual time.

At `shift=1` the chamber light stays off after the start: Klipper gets half the
instructions per virtual second and is not ready when the UI sends its only
command for the light, see [running.md](running.md). `shift=3` also gets klippy
ready but takes longer.

A saved machine belongs to its `shift`.

`n32g455-tim.burst-us=200` is set for the controllers. It bundles their 100 kHz
ticks.

## Tests

All run headless Chromium and need `build/wasm`. Printer images and screens
stay in `.scratch/`. `BROWSER=firefox` or `BROWSER=webkit` before `smoke.ts`,
`printer.ts` or `cost.ts` takes Playwright's build instead: Firefox from
`tests/e2e`, WebKit in Playwright's container.

    cd tests/e2e && bun install &&
        PLAYWRIGHT_BROWSERS_PATH=0 bunx playwright install firefox

`wasm/test/site.mjs` checks the built page in one of these browsers: isolation,
and the sentence for a browser that lacks a feature. It needs a page built with
`VITE_MACHINE=./qemu/` on a server that sends no isolation headers.

    bun wasm/bench/fetch.sh              # once: public kernel and initramfs
    bun wasm/test/smoke.ts               # 16 steps, 20 s, no vendor files
    bun wasm/test/ad5m.ts DISK           # progress of a printer boot
    EXTRA=usb,save HOLD=20 LIMIT=420 \
        bun wasm/test/printer.ts DISK 40,344      # gate G7

`printer.ts` asks klippy for its state on the console, so it needs an image
whose root account has no password.

`EXTRA=camera` compares three pictures of the chamber camera in the guest with
those the page made.

The cost of one virtual second is compared from a saved machine:

    KEEP=.scratch/print.state EXTRA=print LIMIT=1500 \
        bun wasm/test/printer.ts DISK 40,344
    bun wasm/test/cost.ts .scratch/print.state DISK

## Measurements

Ryzen 9 9950X, headless Chromium 159, 2026-12-23, build of `ecfaed9` unless a
section names another. The host
always had other work; its load is given.

### Against the native build and the original generator

Public image, no vendor files: Linux 6.18 on `-M orangepi-pc` with one CPU, then
fixed work in the shell (`wasm/bench/S99bench`). Every build gets
`-icount shift=3,sleep=off`. Seconds from the start; two runs where two values
are given.

    bun wasm/bench/native.ts -icount shift=3,sleep=off
    bun wasm/bench/browser.ts build/wasm -icount shift=3,sleep=off

| Build | Shell reached | Work done | Load |
|---|---|---|---|
| Native | 3.3, 3.3 | 5.1, 5.0 | 13 |
| This build | 9.2, 8.3 | 15.2, 14.3 | 11 to 17 |
| Patch 0100 alone (`CONSOLE=stdio`) | 57.0, 46.3 | 89.6, 74.6 | 11 to 16 |
| Interpreter (`CONSOLE=stdio`, `LIMIT=560`) | 130 | 186 | 14, a compiler beside it |

### The printer

OTA 5.1.9, both controllers, default clock, `setTurbo(true)` until klippy is
ready (`printer.ts`, one run, load 35 falling to 20):

| Event | Wall s | Virtual s |
|---|---|---|
| Login prompt | 17 | 5 |
| UI draws | 37 | 17 |
| Klipper configured both boards | 108 | 31 |
| klippy ready | 122 | 34 |
| Saved machine loaded and running | 0.8 | |

### Cost of a virtual second

`wasm/test/cost.ts`, build of `ff77387`, each row from one saved machine, 25
virtual seconds. Host seconds are CPU time of the thread that runs all guest
CPUs.

| State | `burst-us` | Host CPU s per virtual s | Virtual s per wall s | Load |
|---|---|---|---|---|
| Home screen | 0 | 0.98, 0.91 | 0.90, 0.91 | 14, 10 |
| Home screen | 200 | 0.50, 0.56 | 0.95, 0.94 | 12, 11 |
| `Cube-PLA-Test.gx` printing | 0 | 2.43, 2.46, 3.01 | 0.41, 0.40, 0.32 | 12, 15, 19 |
| `Cube-PLA-Test.gx` printing | 200 | 1.75, 2.12, 1.91 | 0.57, 0.46, 0.52 | 11, 18, 14 |

The same with patch 0009 (a block ends at a device access, so the clock is exact
there) and the DRAM traffic of the SoC model: `26623f1` plus the change to 0113,
`.wasm` `a9a9e4ac`, `burst-us=200`, three runs each at load 2 to 3. The host was
less busy than for the table above, so the two do not compare.

| State | Host CPU s per virtual s | Virtual s per wall s |
|---|---|---|
| Home screen | 0.40, 0.42, 0.41 | 0.98, 0.98, 0.98 |
| `Cube-PLA-Test.gx` printing | 1.48, 1.47, 1.48 | 0.67, 0.68, 0.67 |

0113 used to let a device access in the middle of a block pass with the clock up
to one block ahead. With that case still in, alternating with the runs above:
home screen 0.41, 0.42, 0.41, printing 1.43, 1.49, 1.50. The exact clock costs
nothing that can be measured.

These rows and the ones above are at `shift=1`. Both shifts on the same build,
alternating, load 2 to 9, one saved machine per shift, 25 virtual seconds:

| State | `shift` | Runs | Host CPU s per virtual s: mean, median, range | Virtual s per wall s: mean, median, range |
|---|---|---|---|---|
| Home screen | 0 | 3 | 0.41, 0.42, 0.40 to 0.43 | 0.97, 0.97, 0.96 to 0.97 |
| Home screen | 1 | 3 | 0.40, 0.39, 0.38 to 0.44 | 0.98, 0.98, 0.98 to 0.99 |
| `Cube-PLA-Test.gx` printing | 0 | 8 | 1.53, 1.45, 1.32 to 1.92 | 0.66, 0.69, 0.52 to 0.75 |
| `Cube-PLA-Test.gx` printing | 1 | 8 | 1.49, 1.46, 1.41 to 1.67 | 0.67, 0.68, 0.60 to 0.71 |

The two printing states are in the same layer (z 1.40 mm) but not at the same
point: 101 mm of filament are used at `shift=0` and 107 mm at `shift=1`, and the
25 s take 51 and 48 mm more. The load moves single runs by more than the shift.

Start with idle time skipped, two runs each, seconds of wall time:

| `shift` | First picture | Both boards | Klippy ready | Chamber light, virtual time |
|---|---|---|---|---|
| 0 | 4.3, 3.6 | 75.6, 72.8 | 84.8, 81.1 | on by itself at 28.4 and 28.5 s |
| 1 | 3.3, 3.3 | 70.3, 70.8 | 82.8, 83.6 | stays off |

Patch 0118 and fewer clock reads, measured the same way one main merge earlier,
when bursts reached the mainboard only: home screen 1.11 and 1.10 without, 0.96
and 0.78 with; printing 2.86 without (one run), 2.45 and 2.07 with.

### Tried and dropped: two 16-bit loads of the instruction counter

While printing with the print page on the display, 13 % of the samples are on
one instruction, 0x24 bytes into four short loops of Qt. There a block loads
`icount_decr` as 32 bits after the previous one stored its low 16 bits. A patch
that loads the halves separately (`a7c9405`, removed again) changed nothing for
the better. Same saved machines, `shift=0`, alternating, load 1 to 5:

| State | Runs per side | Host CPU s per virtual s with the patch: mean, range | Without |
|---|---|---|---|
| `Cube-PLA-Test.gx` printing | 8 | 1.38, 1.32 to 1.46 | 1.36, 1.28 to 1.45 |
| Home screen | 3 | 0.41, 0.40 to 0.42 | 0.42, 0.41 to 0.44 |

`ls_bad_status2.stli_other`, the count of loads blocked by a store, did not fall
while printing: 28 M per virtual second with the patch, 18 and 25 M without (one
run each, 15 s). Without the patch 5 % of these events are at 0x24, far too few
for 13 % of the time. The event does detect the pattern: in a C loop with the
same accesses it fires once per block and costs 7 cycles. All of them together
are at most about 2 % of the cycles while printing. What the CPU waits for at
0x24 is not known. The native build was not measured with the patch.

### Where the time went before that

Build of `ecfaed9`, bursts on the mainboard only, no patch 0118.
`EXTRA=cost,print PERF=1` with a build that names functions and blocks. `perf`
for 15 s on the thread that runs all guest CPUs, about 15,000 samples each. Host
seconds are CPU time of that thread, over 20 virtual seconds.

| | Home screen | `Cube-PLA-Test.gx`, 21 % |
|---|---|---|
| Host CPU s per virtual s | 0.95 to 1.12 (three runs) | 2.75 (one run) |
| Virtual s per wall s | 0.87 to 0.94 | 0.36 |
| A7 cores | 31 % | 55 % |
| Controllers, code and helpers | 25 % | 13 % |
| Controllers, interrupt entry and exit | 12 % | 6 % |
| Timers and clocks | 11 % | 7 % |
| CPU loop, scheduler, not told apart | 19 % | 17 % |
| Translation | 2 % | 2 % |
| Generated code of all CPUs | 24 % | about 43 % |

Homing and heating are cheaper than printing: 1.1 to 1.3 host seconds.

- Two loops of `libQtGui`, the ones of [performance.md](performance.md), take
  14 % of the thread while printing.
- Throwing a Wasm exception to leave a block took 15 % on the home screen and
  7 % while printing. Patch 0118 ended that.
- Reading the wall clock goes through JavaScript: about 6 % and 3 %. Patch 0112
  now reads it only when virtual time may have caught up.

### Size

| File | Bytes | brotli -q 11 |
|---|---|---|
| `qemu-system-arm.wasm` | 5,675,638 | 1,477,906 |
| `qemu-system-arm.js` | 129,798 | 29,242 |
