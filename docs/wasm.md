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

`qemu/patches/01xx` are the patches for this build. They also apply to the
native build, whose code generator they do not touch.

| Patch | Content |
|---|---|
| 0100 | WebAssembly code generator by Kohei Tokunaga, moved to 11.2.0 |
| 0110 | One function per translation block, registers in locals, inline TLB lookup, blocks linked by tail calls, 64 blocks per module |
| 0111 | Coroutines on threads instead of Asyncify, Wasm exceptions for `longjmp` |
| 0112 | `-icount catchup=on`, see below |
| 0113 | A page flush skips MMU modes without entries |
| 0114 | Shared memory for console, pause, clocks and USB stick |
| 0115 | `ad5m-chunk`, a block device served by a JavaScript worker |
| 0116 | HCPTR is loaded as it was saved. Upstream bug: floating point is dead after loading a saved machine, native too |
| 0117 | A DACR write keeps the TLB; the A7 cores keep 4K pages beside the controllers |

## Browser requirements

- Cross-origin isolation, for `SharedArrayBuffer`. `web/public/coi-sw.js`
  provides it on static hosting.
- Wasm tail calls and Wasm exceptions. 64-bit memory is not needed.
- 2 GB of address space for the module.

`missingFeature()` in `web/src/vm/machine.ts` names what is missing. Tested in
Chromium 159 only.

## Use from the page

    const backend = new WasmBackend({
      moduleUrl, ...await ad5mMachine({ disk, eboardBoot }),
    });
    backend.setTurbo(true);     // until klippy is ready
    await backend.start();

- `ad5mMachine()` reads kernel, device tree, logo and controller firmware from
  the disk. `eboardBoot` is the output of `scripts/build-iap.sh`; without it
  the machine has no controller boards.
- `setTurbo(true)` skips all idle time, so virtual time can run ahead of the
  wall clock. With `false` it never does.
- `plugUsb(blob)` and `unplugUsb()` need an image from
  `web/src/disk/usb-stick.ts`.
- `saveState()` returns the compressed machine with all changes to the disk.
  `web/src/vm/state-store.ts` keeps it in OPFS, and `resumeFrom` starts from it.
  It belongs to one build and one disk. It is refused while a stick is plugged.
- `dispose()` settles when the disk is no longer read.

## Clock

The default is `-icount shift=1,sleep=on,catchup=on`: 2 ns per instruction,
shared by all CPUs. Virtual time stays at or behind the wall clock. While it is
behind, idle time is skipped. A slow host slows the printer down and does not
break it: the controllers and Klipper see only virtual time.

`shift=3` also gets klippy ready but takes longer, since Klipper then has a
quarter of the instructions per virtual second.

`n32g455-tim.burst-us=200` is set for the controllers. It bundles their 100 kHz
ticks.

## Tests

All run headless Chromium and need `build/wasm`. Printer images and screens
stay in `.scratch/`.

    bun wasm/bench/fetch.sh              # once: public kernel and initramfs
    bun wasm/test/smoke.ts               # 15 steps, 20 s, no vendor files
    bun wasm/test/ad5m.ts DISK           # progress of a printer boot
    EXTRA=usb,save HOLD=20 LIMIT=420 \
        bun wasm/test/printer.ts DISK 40,344      # gate G7

`printer.ts` asks klippy for its state on the console, so it needs an image
whose root account has no password.

## Measurements

Ryzen 9 9950X, headless Chromium 159, 2026-12-23, build of `ecfaed9`. The host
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

Bundled ticks shorten the way to the UI at `shift=3` from 54 and 60 s to 47 and
40 s (load 11 to 16).

### Where the time goes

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
- Throwing a Wasm exception to leave a block takes 15 % on the home screen and
  7 % while printing. Each return from a controller interrupt and each halt in an
  idle loop does it.
- Reading the wall clock goes through JavaScript: about 6 % and 3 %.

### Size

| File | Bytes | brotli -q 11 |
|---|---|---|
| `qemu-system-arm.wasm` | 5,681,049 | 1,473,017 |
| `qemu-system-arm.js` | 129,588 | 29,184 |
