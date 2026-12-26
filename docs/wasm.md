# The browser build

`qemu-system-arm` 11.2.0 with our overlay and patches, compiled to WebAssembly.
The page starts it through `WasmBackend` (`web/src/twin/wasm-backend.ts`).

## Build

    wasm/build.sh          # build/wasm/qemu-system-arm.{js,wasm}
    wasm/build.sh tci      # build/wasm-tci/, QEMU's interpreter, for comparison

Needs docker. `JOBS=N` caps the compiler jobs. `wasm/image.sh` makes the
toolchain image from QEMU's own dockerfile, with the base image pinned by digest
and the zlib and glib archives by SHA-256, and takes two repairs of Emscripten
over. Without the first (pull request 26582, in 5.0.5) a file call of QEMU could
wait for ever. The second (pull request 27501, commit `443f97046197`, in 6.0.7)
ends the wait that a finished thread leaves on its freed memory, which could
take the wake-up of a coroutine placed there. That hang was never seen unforced:
with the coroutine put on such memory and its creator held for 100 ms before the
first wake-up, 6 of 6 loads hung without the repair and 0 of 48 with it. v1.1.0
has neither repair, v1.1.1 the first.
The source is that of the native build (`scripts/qemu-prepare.sh`). The `.js`
and `.wasm` of one build belong together.

The build is repeatable: with the same toolchain image, the same commit gives
the same bytes, whatever the directory and `JOBS`. To check:

    git clone . /some/other/path && (cd /some/other/path && wasm/build.sh)
    cmp build/wasm/qemu-system-arm.wasm /some/other/path/build/wasm/qemu-system-arm.wasm
    cmp build/wasm/qemu-system-arm.js /some/other/path/build/wasm/qemu-system-arm.js

On GitHub's runners the same is `gh workflow run wasm.yml -f commit=SHA`, for a
public commit. The log has the SHA-256 of both files and the versions in the image.

The container sees the source as `/src` and the objects as `/obj`, file names
lose that prefix, and Python hashes with a fixed seed because `decodetree.py`
writes sets in hash order. `wasm/check-paths.sh` ends the build if a path of the
build computer is in either file. A toolchain image built anew gave the same
bytes on 2026-12-25, with the same Debian packages as the one before. They are not
pinned, so a later image can differ. Two paths of that image stay in the
`.wasm`, `/builddeps/target/lib` and `/builddeps/target/share/locale`, next to
QEMU's own defaults below `/usr/local`.

This build leaves out two things that QEMU has by default: the check at each cast
of an object to its type, and the trace points, so `-trace` does nothing in the
browser. `CHECKS=1 wasm/build.sh` keeps them. The native builds, and so the tests in
`tests/` that run one, keep both: a wrong cast is found there, where QEMU stops
with a message. In the browser it would go on with wrong data.

### A build with a profile

`wasm/pgo.sh` records which parts of QEMU run most, as `wasm/profile.profdata`,
with its SHA-256 in `wasm/profile.sha256`. It needs the saved machines of
`wasm/bench/prepare.sh`. In a commit that has the second file `wasm/build.sh`
optimises for the first, across files (LTO). The recording depends on the host's
timing, so two of them are not the same file: for the same bytes the build needs the
same profile. It holds names of QEMU's functions and numbers, nothing of the firmware.

| `PROFILE` | `wasm/profile.sha256` holds a SHA-256 | No such file, or it holds `none` |
|---|---|---|
| not set | `wasm/profile.profdata`. If it is missing or has another sum, the script ends | No profile |
| a path | That file, if it has the sum. Else the script ends | The script ends |
| `none` | No profile | No profile |

`wasm/build.sh tci` has no profile and needs `PROFILE=none` in such a commit. With
another profile than before, `BUILD_DIR` has to be empty. The last line of the log says
what was built. Compare the speed only of builds whose lines say the same:

    .../build/wasm is built WITH the profile SHA256 and LTO, N functions do not fit
    .../build/wasm is built WITHOUT a profile and LTO

A profile of another source never makes the emulator wrong, only slower. A function
whose control flow changed after the recording loses its counts, and the compiler
says so. `wasm/build.sh` counts these functions, without stubs: they have the name of a
real function, so its counts never fit them. A function that changed otherwise keeps
the counts of its old form, and nothing tells. So record again when the patches or the
overlay change, as the last step before a release. The recording and the build need
the same `CHECKS`.

For a release `wasm/profile.sha256` has to exist and to hold the SHA-256 or the word
`none`: `RELEASE=1 wasm/build.sh` ends with an error without it, and at `PROFILE=none`
if it holds a sum.

`RELEASE=1 wasm/build.sh` wants an empty `BUILD_DIR`, and ends with an error and
without output if any function does not fit. The limit is from three profiles, built
with the source of `c8691564`:

| Profile recorded from | Functions that do not fit |
|---|---|
| the same source | 0 |
| `ab81b950`, an earlier state of the same patches (0192 missing, 0220 and 0242 more, four others different) | 11, one of them run 47 million times in the recording |
| a source of 24 December, with the checks at casts | 1,125 |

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
| 0117 | A DACR write keeps the TLB; the A7 cores keep 4K pages beside the controllers, which also needs `minimum_page_bits` of the board (`ad5m.c`) |
| 0118 | An exception return of a controller and a halt in its idle loop leave the block without `longjmp` |
| 0119 | Two blocks that jump to each other, or one that jumps to itself, are one function with a loop |
| 0120 | `catchup=on` can be repeated; the SHA-256 of the machine; restart, see below |
| 0121 | `ad5m-chunk` sends writes to the worker of the page, which stores them; for the stick only if the page asks |
| 0130 | An erase of the eMMC is one request that writes zeros and frees the space, so `fstrim` does not fill the disk file |
| 0131 | The eMMC announces `EN_REL_WR`, so a reliable write is one command. Linux sent the commit block of a journal sector by sector, and a restart in between tore it |
| 0139 | With `catchup=on` the size of the TLB follows virtual time, not the clock of the host, which decided what a guest found in it |
| 0140 | The bit of the N32G455 that says "FP registers in use" is saved. Without it the first interrupt after a load could change them |
| 0141 | With `catchup=on` a save, a load and a pause leave no trace, see below |
| 0142 | A flush of the translated code gives its functions back to the browser, see "Browser requirements" |
| 0143 | The eMMC can offer HS200 (`card-type`) and then answers CMD21, for `-M emmc=hs200`. Without the property it is as before |
| 0144 | With `-icount` each CPU can have a rate of its own, a fraction of the counts per instruction. The CCU sets that of the two Cortex-A7 cores from the clock the guest selects; at 1008 MHz nothing is different |
| 0145 | The eMMC can refuse the switch to HS200 that it offers (`hs200-fails`), for `-M emmc=legacy`. `hs-timing` and `bus-width` say what it was switched to |
| 0150 | Up to eight linked blocks are one function, not only the loops of 0119 |
| 0151 | Such a group also follows an indirect jump to the block it mostly goes to |
| 0152 | After a flush Chromium is told to collect as well, see "Browser requirements" |
| 0155 | Compiled code imports the helpers and calls them directly, not through the function table |
| 0156 | A block or group has one exit to other blocks, not one per jump |
| 0157 | Loads and stores at constant distances from one address, within 64 bytes, share one TLB lookup |
| 0158 | Blocks that seldom miss the TLB are compiled without the calls for a miss. A miss leaves the function, and the interpreter goes on with that access |
| 0164 | The ticks in a burst of TIM4 (`burst-us=200`) are charged, not executed, on both controllers, with 0179 all 20 of a burst and the last one up to its return: `n32g455-tick.c` writes what the handler would leave and takes its instructions off the budget. Before each charge the vector and all code of the handler are compared with what was recognised. A charge never moves the place where instructions are booked. `-global n32g455-soc.tick-skip=off` switches it off |
| 0169 | Only macOS compiles it: a late main loop does not empty the slices, see [native-qemu.md](native-qemu.md) |
| 0179 | A board can name four more instructions of a controller at which its own function runs and may go on elsewhere. The first tick of a burst is charged from there |
| 0186 | The TLBs of the A7 cores for a user and for the kernel of Linux have at least 4096 entries, see [Size of the TLB](#size-of-the-tlb) |
| 0189 | The lead that a CPU gets at its idle loop does not depend on where instructions are booked, so not on the size or filling of the buffer of translated code. A recording of an older build does not match |
| 0190 | The jump cache has 2^14 entries instead of 2^12, 256 KiB per CPU, in this build only |
| 0191 | The buffer of translated code is not cleared at the start. Only what was used once takes memory, and that stays after a flush |
| 0192 | An SEV of an A7 core no longer wakes the controllers from WFE. No known controller firmware uses WFE. Which CPU runs next does not change |
| 0193 | With `catchup=on` a request to the USB stick ends on the virtual clock, see [The USB stick](#the-usb-stick) |
| 0194 | Lookups of code go to a table of their own, not to the TLB. A recording of an older build does not match, see [The TLB after a load](#the-tlb-after-a-load) |
| 0202 | The search in the hash table of blocks compares in place, not through a function pointer |
| 0210 | The 32-bit fill loop of Qt is recognised by its code, and whole rounds are done at once and charged |
| 0211 | The walk through a free list of the SLOB allocator and the delay loop on CNTPCT are done in whole rounds and charged |
| 0212 | In a block compiled without the calls for a miss (0158), a store to the CPU state that a later one overwrites before anything can read it is cut |
| 0215 | A shared TLB lookup (0157) also follows an address made with a subtraction |
| 0216 | Compiled code keeps the address below the CPU state in one local, so each access to it needs two instructions less |
| 0221 | When the display clears its dirty bits, only TLBs that have entries in that range of memory are searched |
| 0222 | A page walk of the short format with both table entries in the TLB, and the fill after it, take a short way |
| 0223 | With `catchup=on` the clock of the host is read again only from a lead of 2 ms on, where it can matter |
| 0224 | A round reads the next deadline once, and goes from one CPU to the next without the lock if nothing is queued |
| 0225 | The 24 MHz counter is calculated with 64-bit numbers |
| 0227 | A pending interrupt that CPSR masks, and a read of the generic counter, take no lock. The last system register looked up is kept |
| 0228 | With `align=on` a slice does not end at the next timer of the host any more, on all systems. Nothing changes with `catchup=on` |
| 0229 | The three dirty bits of a page are tested directly, and only until one is clear |
| 0232 | The loops of 0210 and 0211 look for their code in the table of 0194 |
| 0234 | Untimed loop charges (`guest_fill32`, `guest_loop_walk`, and integer-scaled `guest_loop_delay`) stay active under `cpu-speed=on` (patch 0233) |
| 0240 | That buffer holds no Wasm code. It is written from the code for the interpreter when a block is compiled. At the same buffer address the bytes match as before; keeping addresses below the 0x08000000 (128 MiB) signed LEB128 boundary longer shortens address immediates by 1 byte each and can shift group splits later, with all state digests equal |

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
| Firefox, Playwright's build, headless | 162.0.1 | All three requirements met. Smoke 16/16. Printer with stick, camera, touch, save, reload and resume passes. A stick written through the page and a link opened in a second browser (same state digest) pass. On the page with firmware 5.2.0: start, stick in and out, save, close, continue, stick again, save |
| WebKit, Playwright's build for Linux, headless | 27.2 | All three requirements met. Smoke 16/16. On the page with firmware 5.2.0 the same steps as in Firefox pass, a print too, but see below for a second one; `printer.ts` was not tried |

Playwright's WebKit is not Safari: another system, other limits for memory and
storage. Safari was not tested, nor was a phone or a tablet.

- Isolation comes from the service worker in Firefox and WebKit too.
- Private windows of Firefox and WebKit refuse OPFS, so neither a machine nor
  the changes of its disk are kept there; the page says so and the machine goes on. It starts as elsewhere, with
  or without the Cache API: tried from power on with firmware 5.1.9 in WebKit,
  in Firefox's private mode, and in Firefox with both stores refused.
- A browser set to block all storage gets no service worker, hence no isolation
  and no machine. The page says which feature is missing.
- WebKit never ends an `Atomics.waitAsync` whose timeout is over. The disk
  worker therefore waits without one.
- WebKit slows down after the first print. Its compiled code, for the whole page,
  has a pool of 1 GB and stays at three quarters of it (776 MB). The blocks that
  QEMU compiled before are not given back, not by a flush and not when the
  printer is switched off. After one print with firmware 5.2.0 the printer ran at
  0.07 to 0.36x with the print over, and was not ready 3.5 minutes after it was
  switched off and on. With `JSC_jitMemoryReservationSize=2040109465` in the
  environment of the browser: 0.87 to 1.02x, and ready after 2 minutes. Reloading
  the page helps: the disk is kept, and the firmware offers to go on with a print
  that was cut off. `-accel tcg,tb-size=64` makes it worse, the pool is full after the start.
  Firefox and Chromium do not slow down.
  WebKit keeps the first version of a function that it has optimized until its
  collector has run in every thread of the page, also in one that only sleeps in
  `Atomics.wait()`. Making every thread collect kept the pool at 200 to 320 MB,
  but the disk worker then hung twice inside WebKit's collector in a second
  print. The cause was not found, so the emulator does not do it.
- A flush of the translated code did not free it in any browser before patch
  0142: thunks between the blocks kept 73,480 functions of the first 20 s in the
  function table for good, and a flush left the entries of the table as they
  were. Firefox also has to be told to collect, since it does not see how large
  the functions are: after a flush QEMU makes 8 buffers of 1 GB that nobody uses.
  They take address space only, and 15 to 21 ms. Chromium did not always collect
  by itself, so patch 0152 does the same there; it took 98 ms (one run) at the only
  flush of a start. Whether a phone has that address space was not tried; a refused
  buffer is ignored. Switched off and on several
  times, `machine-4` against a build with the patch: process 1987 against
  1406 MiB in Chromium, 3011 against 1101 MiB in Firefox.
- Firefox warns on its console that the `try` instruction is deprecated in favour
  of `try_table`, and that it reordered microtasks. Neither has an effect today.
  If a browser drops `try`, QEMU has to be linked with
  `-sWASM_LEGACY_EXCEPTIONS=0`; not tried.

Resident memory of the page from power on, one machine (4 processors, rented),
Chromium, 12 runs each (24 of `f0380c0`), MiB, median:

| Build | 25 virtual s | 60 | 120 | Highest | Range of the highest |
|---|---|---|---|---|---|
| `f0380c0`, without 0150 to 0152 | 971 | 1000 | 1019 | 1074 | 1037 to 1086 |
| 0150 and 0151 | 1099 | 1167 | 1184 | 1192 | 1180 to 1199 |
| 0150 to 0152 | 919 | 985 | 1013 | 1013 | 1012 to 1016 |

Speed of Firefox against Chromium: `cost.ts` from the same saved machines at
`shift=0`, 20 virtual seconds, virtual s per wall s:

| State | Firefox | Chromium | Load |
|---|---|---|---|
| Printing | 0.48, 0.47 | 0.52, 0.51 | 9 to 10, runs next to each other |
| Printing | 0.56 | 0.68, 0.66 | 7; 11 to 15 |
| Settings page (Move tab), nothing moving | 0.94, 0.93 | 0.96, 0.93 | 6 to 11 |

One more Firefox run while printing, 0.38 at load 27 to 37, is left out.

## Use from the page

    const backend = new WasmBackend({
      moduleUrl, fastBoot: true, chamberPicture,
      ...await ad5mMachine({ disk, eboardBoot, startTime: new Date() }),
    });
    await backend.start();

- `ad5mMachine()` starts the printer from power on: the boot ROM model reads
  `boot0` from the disk, and U-Boot loads the kernel, the device tree and the
  logo. All published disks have [our boot area](bootchain-own.md). A disk
  without a `boot0` that the ROM takes gets the direct start: QEMU puts the
  kernel, the device tree and the logo into memory itself.
- Every page before 2026-12-25 used the direct start for all disks. A state or
  a link of those keeps it (`direct`), also when the printer restarts, and its
  console has no U-Boot. A new start of the same printer goes through U-Boot.
- The controller firmware comes from the disk too. `eboardBoot` is the output of `scripts/build-iap.sh`; without it
  the machine has no controller boards.
- `fastBoot` skips all idle time until klippy is ready, about 5 virtual seconds
  after both controllers are configured, but for two virtual minutes at most: an
  installer that waits for a click never gets there. Virtual time can then run
  ahead of the wall clock. `setTurbo()` does the same by hand and ends `fastBoot`.
- `chamberPicture()` returns a 640x480 JPEG of at most 614,400 bytes. It is
  called when the guest reads the chamber camera and needs the next picture, at
  most once per virtual second, and not while the machine stands still or repeats
  the run of a link.
- `plugUsb(blob)` and `unplugUsb()` need an image from
  `web/src/disk/usb-stick.ts`.
- `Vm.setUsbImage(image, store)` with a `store` keeps what the guest writes to
  the stick in OPFS, like the disk of the printer. Without one those writes end
  at the unplug. See "The USB stick".
- `saveState()` returns the machine and the moment of its stored disk, see below.
  `web/src/vm/state-store.ts` keeps it in OPFS, compressed, and `resumeFrom`
  starts from it. It belongs to one build and one state of one disk, and the page
  starts that build again if the site still has it. It is refused while a stick
  is plugged. Saves, digests and changes of the port come one after another; a
  stick that is moved during a save waits for `resume()`. So does a restart by
  the printer itself, and a save waits for the end of a restart that runs.
- What the page tells of a saved state (version, moment, recipe, own image) is in
  the note beside it, so a full `localStorage` does not hide a state. A copy
  there is for older pages, whose own states are offered from it. A
  note that cannot be read counts as unknown, not as none: the page says so, and
  no moment of a disk is released for it. A change of the state reaches the other
  tabs through a `BroadcastChannel`.
- `storedMachine()` in `web/src/vm/stored-machine.ts` puts all of this together
  for a disk that lasts.
- `dispose()` settles when the disk is no longer read.

## Files that do not come

Every file of a start is loaded by `web/src/fetch-bytes.ts`: the package, the
recipe, the ranges of the pack, and the `.js`, the `.wasm` and the bootloader of
the emulator. Its limits:

| What | Limit | Reason |
|---|---|---|
| No byte, or nothing after the last one | 15 s | TCP repeats a lost packet after about 1, 2, 4 and 8 s |
| The same while other files come from that server | 45 s | HTTP/2 can send them one after another: at 1 Mbit/s three pieces of 1 MiB take 25 s |
| Pauses before a new try | 1, 2, 4, 8 s | Five tries. A server that never answers is given up after 90 s |
| HTTP 503 with `Retry-After` from this computer | none | The program of `tools/local.ts` still downloads the file. It answers so after 5 s, and HTTP 502 when the download has failed |
| HTTP 404 and 410 | 2 tries | A new deployment reaches all servers of the host a little later |
| The whole file (HTTP 200) instead of a range | Asked for again at once, past the browser's cache | Chromium sends `If-Range` when it has other parts of the file. GitHub Pages gives every file a new ETag at each deployment, and then sends all of it |
| Other HTTP 4xx, except 408 and 429 | 1 try | It would be the same again |

- There is no limit on the whole time. A download that gets further starts to
  count its tries anew, and goes on after its last byte if the server takes a
  range.
- The limit counts ticks, not clock time, so a computer that slept does not
  count as a silent server.
- What has a pinned SHA-256 is checked, and wrong data is loaded again.
- FlashForge's server gets 1.5 s for its first answer: it refuses a page today,
  and the archive has the same bytes.
- A file that fails for good waits for "Try again", and what has come is kept.
  A file of our own site that is gone means a page older than its site, and the
  page offers to load itself again.
- While the machine runs, a missing range of the pack is no error for the guest.
  It stands still, the page says so over the picture, and the disk worker tries
  again every 30 s by itself.
- The files of the emulator are loaded once per page and stay in memory, its
  threads take the script from there, and the disk worker is part of the page.
  So a printer can be started again after the site has changed.

`coi-sw.js` is loaded by the browser, without these limits. If it does not come,
the page says that isolation is missing and to reload.

## An emulator that stands

A thread of QEMU that calls into the page, for a file or for a new thread, can miss
the end of that call and then waits for ever. It is a race in `proxying.c` of
Emscripten 5.0.2 (repaired upstream, PR 26582). There is no error, and neither the
page nor the thread can be woken: only a new load of the emulator helps.

`web/src/twin/standstill.ts` looks every 500 ms, from the moment before QEMU starts
until it ends. Any of these counts as movement: a call for a file, a line of QEMU, a
message of the disk worker, its console, clock, instructions, run state and saves.

- Not counted: a hidden page, a paused machine, and QEMU waiting for the disk
  worker, which can wait for the network or for room. A look counts for 1 s at most,
  so a computer that slept has not been silent.
- Loading and compiling the emulator come before and have no such limit.
- A paused machine has an empty `ctl`. An order that QEMU does not take stays there,
  which tells a standing emulator from a paused one.
- The message goes away when anything moves. A printer in this state cannot be saved.
- "Start again" ends the threads and the disk worker, which finishes its write, closes
  its files and gives the lock back. Then the page is loaded again.

The limit is 30 s. Longest time without movement on a rented computer with 4 cores,
Chrome 157, v1.1.0, firmware 5.2.0, one look being 0.5 s:

| | 4 cores | two browsers on one core |
|---|---|---|
| Fresh start to its first step | 0 | 0.3 and 1.0 s, step after 23 s |
| Until the printer is ready, and saved | 0, ready after 116 s | 0.3 and 1.0 s, ready after 340 s |
| Two starts from the saved state, and 8 s more | 0 | 0.1 to 1.0 s |
| Switched off with its button, 12 s | 0 | not measured |

Firefox, Safari and phones were not measured.

## The disk

What the printer writes is stored in OPFS while it runs, one set of changes per
base disk. A base disk is known by the SHA-256 of its recipe, so a new release
begins new disks and leaves the others with their own pack, see
[Earlier releases](base-pack.md#earlier-releases). An own image is
known by its partition table and the first 4 KiB of each partition, where ext4
counts its uses. The changes do not depend on the QEMU build.

- `ad5m-chunk` sends each write to the disk worker. The write command of the
  card ends when the worker has stored it, because the guest never flushes its
  card. No written data stays in WASM memory. Without OPFS it does, up to
  512 MiB, and ends with the machine.
- `web/src/disk/changes.ts` holds two files: slots of 2 KiB, and an index that
  only grows. Data is written before the index names it, and each checksum
  covers the ones before. A page that ends at any moment therefore leaves the
  disk as it was after some write, with nothing missing before it.
- That holds when the page, the tab or the browser ends. When the computer loses
  its power, the order is up to the browser and the file system of the host: the
  worker flushes both files a second after a write, and the time since then is
  not protected.
- Erased ranges (`fstrim`) are noted, not stored, and read as zeros.
- Saving a machine pins the state of the disk. Slots of a pinned state are not
  written again. "Continue" drops everything after the pin; a normal start uses
  the newest state and leaves the pin alone. A saved machine whose pin is gone
  is refused, and none is saved after the browser deleted the disk.
- A Web Lock lets one tab use a disk. Without room the worker does not answer,
  the machine stands still, and the page offers to try again.
- After a reset the page reads kernel and controller firmware from the changed
  disk. If they are the same, the machine goes on from its reset; if an update
  replaced them, a new one starts in its place.

"Reset to factory state" deletes the directory of the disk and the saved machine
that needs it. The base itself is never written.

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

A run can be repeated: with the same disk, `-seed`, `-rtc base=` and the same
inputs at the same virtual times, memory, registers and devices are the same.
Up to v1.2.0 a run with a USB stick in was an exception, see
[below](#the-usb-stick). What else the host decides, and why no case is known in
which it changes the run, is in a table below. Inputs are taken on a tick of
5 ms and their times are noted, see `web/src/twin/command-ring.ts`. The
pictures of the chamber camera are not noted.
The page switches them on at every start, which changes nothing while the guest
does not read the camera. A run cannot be repeated from the first picture on.

A saved machine that is loaded goes on like one that was not saved, as far as
tested. One case is not excluded, see [below](#the-tlb-after-a-load). Its inputs
since power on are kept with it. A save does not hold the TLBs, and a guest can
notice whether an old entry is still there. So every run empties them every 50 ms
of virtual time, and the page stops a machine for a pause, a save or the state of
a link only there. A native `savevm` stops anywhere: that machine works, but may
go on differently from one that was not saved.
Emptying them costs 7 % more instructions of the host during the start of the
firmware and 2 % at the menu, counted on the native build. Which page the
display showed there is not known.

Two known differences after a load. Neither the official firmware nor Forge-X was
seen to notice them:

- **USB configuration.** QEMU does not save which configuration the guest has
  chosen for a USB device. Until the next reset or replug, camera and stick
  answer GET_CONFIGURATION with 0 instead of 1 and refuse SET_INTERFACE. The
  kernel keeps its own copy, and accepts the refusal for an interface with one
  setting (`usb_set_interface` in `drivers/usb/core/message.c`).
- **DMA controller.** A step that waits its 20 us runs at once after the load, so
  up to 20 us early. The driver sets the controller up at the start of the
  kernel, and no transfer was seen after that.

What the host decides, and why it does not change the run:

| Event | Effect |
|---|---|
| Buffer of translated code full (256 MiB) | It is emptied, and the CPU goes on with the rest of its slice. Up to v1.1.0 that could in rare cases change which CPU runs next, also in a machine saved there, which goes on in its own build. Since patch 0189 it cannot |
| Buffer emptied for a loaded machine | Before the first instruction |
| Place of that buffer in the heap | Differs between equal runs. Blocks hold pointers of variable length, so the buffer is full a few blocks earlier or later. Forced offsets of 1, 3 and 6 MiB: same state. Since patch 0189 the place where the buffer is full has no effect on which CPU runs next |
| Size of the TLB | It gets smaller after 100 ms with little use, on virtual time since patch 0139. Before, on the time of the host: a guest can notice which entries are left, and one shared state of six was not reached again. Patch 0186 gives two modes of the A7 cores 4096 entries: equal within a build, but a recording of an older build can take another course, see [below](#size-of-the-tlb) |
| Several timers due at the same moment | They run in the order in which they were made. Before patch 0141 it was the order in which they were armed, which a load changes |
| Pause between two rounds | The virtual clock stops after the CPUs have. Before patch 0141 it could shorten a slice, and a timer ran one instruction late |
| Division into blocks | At most 40 instructions per block: same state |
| Another thread stops the machine or queues work | Taken between two slices. A probe counted no work queued on a running CPU |
| Kick timer, RCU | On virtual time; no effect with `catchup=on` |
| Block found to do I/O in the middle | Translated again; the CPU goes on in the same slice |
| Atomic access that needs all CPUs stopped | Decided by the guest's instruction, none seen from power on to a print |
| Function table grows, functions are compiled in batches | Inside the running thread, no exit. Both forms of a block count instructions alike |
| Compile fails, table cannot grow | An exception ends the thread. The machine stands still and the page reports it |
| Memory grows | It does not: 2 GiB from the start |

### Size of the TLB

With patch 0186 an entry stays longer in the TLB of the A7 cores. The guest can
notice that where Linux changes a page table and invalidates the entry later. One
such case was followed, in builds of `62e71fd` without and with the patch, from
one saved state. A process forks while another of its threads writes to a page:

| Virtual time, s | CPU | Event |
|---|---|---|
| 379.082364 | 1 | `copy_page_range` (fork) makes the entry of the page read-only |
| 379.082813 | 0 | The program (`firmwareExe`) writes to the page. Without the patch the entry had been pushed out of the TLB: the table walk finds "read-only", Data Abort. With it the old entry is still there and the write goes through |
| 379.088583, with the patch 379.083826 | 1 | `flush_tlb_mm` at the end of `dup_mm` invalidates the entries of the process (TLBIASIDIS) |

Between the first two events neither core invalidated anything. Up to the write
both builds ran the same blocks with the same registers at the same times. The
first difference is the missing fault.

Both orders are allowed. ARM DDI 0406C.d, B3.10.1: "software must perform TLB
maintenance between updating translation table entries that apply in a particular
context and accessing memory locations whose translation is determined by those
entries in that context." B3.10: "A TLB maintenance operation is only guaranteed
to be complete after the execution of a DSB instruction." An entry may also go
earlier, B3.9: "The architecture does not guarantee that an unlocked TLB entry
remains in the TLB."

The larger TLB obeys the invalidation: 0.07 ms after it the next access of CPU 0
walked the table and found "read-only", and its next write faulted. CPU 1 never
had an entry for this page, so its loss of one was not observed. By the source the
operation empties the TLBs of all cores.

### The TLB after a load

The TLB of a loaded machine can differ from that of the run it was saved from.
Both start empty, but two things of the host fill or empty them. The loaded one
translates its code again and looks up its pages for that, which the other one
does not; a buffer of translated code that is full at another moment does the
same later. And the first picture after a load switches the dirty logging of the
display on, which empties the TLBs once. In a trial build without both, no
reading differed.

Measured in v1.2.0 with a build that prints a hash of the TLBs of both A7 cores
at each 50 ms point, before they are emptied (firmware 5.2.0, Chromium). 32
machines were saved between 2 and 43 virtual s and in a print, loaded, and
compared with the run that went on:

- All 63 digests after a load were equal.
- 24 of the 32 had another TLB at one point or more, at most at three in a row
  (150 ms).
- A guest notices a difference only if it uses an entry whose page table has
  changed since. From power on to 24 s into a print that happened 8 times, all
  between 17.10 and 17.25 virtual s: a program writes to a page that has just
  become read-only, as in the table above. The `fork` itself was not traced here.
  Four machines saved at 17.0 to 17.2 s went through these moments with equal TLBs.

For another course, such a write has to fall into an interval in which the TLBs
differ, and they have to differ in the entry of that page. That was not seen and
is not excluded. By the rules quoted above a real core may do either, so neither
course is wrong. They are only not the same.

Patch 0194 and one line in `ad5m.c` take these influences of the host away:

- A lookup of code goes to a table of 1,024 pages per CPU, which is emptied with
  the TLB. Patch 0232 lets the loops of 0210 and 0211 find their code there.
- The dirty logging of the display is on from the start. Its first picture, also
  the first one after a load, switched it on and emptied the TLBs with that.
- A store finds its entry among the victims of the TLB also if the page holds
  translated code.
- The list of pages that a DACR write removes (0117) takes a page once, not at
  each walk.

In builds of v1.2.0 with these changes no reading differed: 20 saves loaded, and
blocks of at most 8 and 32 instructions. An entry in the table of code can be out
of date until the guest empties the TLB, as one in the TLB could, and whether it is
there depends on the host. Of 24 million uses in 50 virtual s none was out of date.

The list of 0117 is part of the state and is filled differently now, so a digest
of an older build differs from the first one on, and a run can take another course.

## The USB stick

`_wasm_bridge_features()` of the module says what a build can do. Builds without
the function can do neither.

| Bit | `BridgeFeature` | Meaning |
|---|---|---|
| 1 | `usbStores` | With the word `usb_stores` set before the plug command, writes go to the worker of the stick |
| 2 | `usbSave` | QEMU can save and load a machine with the stick in. The page does not use it |

- A write command of the guest ends when the worker has stored it. `usb_addr`
  turns 0 after the last write that was accepted, also when the stick is pulled
  during a write. What the guest had only in its own cache is lost, as with a
  real stick.
- With `catchup=on` the machine waits for the image of the stick while the virtual
  clock stands still, and the printer sees the end of the request on that clock
  (patch 0193). So a run with a stick in can be repeated, if the stick has the
  same bytes. Up to v1.2.0 the host decided when the printer got its data, and
  replays differed. One case is as before: if the image is full and QEMU stops,
  the repeated request ends at a time of the host. The page makes no link to a
  state after a stick was plugged in: who opens it does not have the bytes.
- A transfer from or to the stick takes the printer no time, which no real stick
  does. `-global usb-storage.x-request-ns=` and `x-bytes-per-second=` can give it
  one. They are 0 until a real stick has been measured.
- An unplug waits for a worker that found no room, until `retry`.
- Without `usb_stores` QEMU keeps up to 512 MiB of writes until the unplug.
- A machine saved with the stick in has a section `ad5m-usb-stick`. It opens the
  image again before the state of the disk is loaded. `usb_size`, `usb_stores`
  and the worker must be ready before QEMU starts, with the content of the
  moment of the save. The section exists only while the stick is in, and the
  digest leaves it out.

QEMU gives up its drives at a save and before a load. The bridge takes them back
at each resume. Builds up to `509362f8` do not, and stop at the first erase of
the eMMC after a save or a load. A machine saved with one of them goes on in that
build, so with the fault, although a later build loads its state.

## Link to a state

"Copy link to this state" puts into the fragment of the address: the directory
of the QEMU build, the recipe and the firmware version of the disk, the clock at power on, all inputs
with their times, the virtual time of the state, its SHA-256 and the colour of
the filament (`web/src/twin/share-link.ts`). It holds no memory. The page that
opens it starts the printer from the factory state, sends the same inputs at the
same virtual times, and compares the SHA-256. It says whether the states are the
same, or that the emulator ended before the run did, and never leaves the
visitor's own printers changed. Up to a minute after power on without a touch, a
link has about 115 characters.

There is no link, and the page says why, for an own image, a disk that an
earlier run has written to, after a USB stick was plugged in, after the camera
got a picture, and after a restart with another kernel or controller firmware.
Any other restart is an input like the rest. Nor is there one after more than a
day of virtual time or more than 100,000 inputs.

A link names one QEMU build and one disk. The page loads both from their
directories, also those of an earlier release, and says so if the site no longer
has them. Its first byte is a format number, 1 or 2 (next section). Pages before
2026-12-25 refuse 2 as "from another version of this page". The number also stands for what page and
QEMU share: the twin region, the bridge, the disk ring, the arguments and the
files. The page checks it before it loads a machine. `share-link.test.ts` fails
when one of these changes: keep the earlier way for earlier builds, or raise the
number, and earlier links are refused.

## How a printer was started

Five facts beside the files, the clock and the inputs decide a run
(`web/src/vm/power-on.ts`). A link and the note of a saved printer say what that
printer had, not what its release gives by default, and the page starts it so or
refuses it.

| Fact | Link, format 2 | Note of a saved printer | Missing |
|---|---|---|---|
| Started by `boot0` and U-Boot | Bit 0 | `"direct": false` | Direct start |
| Random seed | Bit 1, 32 bytes after the head | `"seed"`, 64 hex digits | No seed |
| eMMC offers HS200 | Bit 2 | `"emmc": "hs200"` | High speed |
| Transfers of the eMMC take time, and the sensor in the processor follows its heat | Bit 3 | `"timed": true` | No time, 45 °C |
| One awake Cortex-A7 core runs at its real speed (2 ns/insn at 1008 MHz) | Bit 4 | `"cpuSpeed": true` | 1 ns/insn |

Format 1 is the link of v1.0.0 and has none of them. A printer without any is
still written like that. In format 2 a byte of flags follows the format number.
A flag that the page does not know makes the link one "from another version of
this page", so a later fact needs no new number. A seed without bit 0 is refused:
a printer with the direct start never has one. Format 2 without a flag is read,
and never written.

A seed adds about 43 characters. Whoever has such a link can work out the keys
that the printer made, and the page says so.

A saved printer whose note has a field or value that the page does not know
stays stored and does not go on there. If a saved printer of an earlier release
cannot go on, a new start in the emulator of that release is one of v1.0.0.

## Random seed of a new printer

A recipe with `"seed": 73720` has a base system that reads random numbers from
that sector at its start, and puts new ones there (`docs/base-pack.md`, "Random
seed"). `web/src/disk/seed.ts` lays the sector over the base disk when the disk
is opened, before the first instruction, so with and without storage in the
browser. What the guest writes to the sector counts from then on.

| Start | Seed |
|---|---|
| New disk, and each start in a window that stores nothing | 32 new bytes of `crypto.getRandomValues` |
| Disk that an earlier run has written to | None from the page. If that run ended before the base system had read its seed, this start waits for the kernel's random numbers |
| Saved printer | That of its power on, from the note beside it: a link made later needs it, and the state can be older than the read |
| Link | That of the link, or none |
| Direct start, recipe without the field, own image | None. The disk stays as it is, byte for byte |

A link is only made for a run from the factory state, so its seed is always that
of its power on. A disk that was switched off and started again has the seed
that the guest wrote, and no link. The seed is in the link and in the note of a
saved printer, and in no log or message.

The page's seed is never written to the stored disk (`data` of
`web/src/disk/changes.ts`). The seed that the guest writes there is replaced in
place at the next start. If a saved printer keeps the earlier moment of the disk,
the earlier seed of the guest stays in its slot, and after the saved printer is
deleted until the slot is used again. The memory of a saved printer can hold the
guest's seed too. The page has no way to export the disk.

## Mode of the eMMC

A QEMU that knows the machine property `emmc` (`docs/running.md`) can start
printers whose eMMC offers HS200. Earlier ones refuse to start with it. So the
`qemu` part of a release in `published-packs.json` says it: `"emmc": "hs200"`.
Missing means off, and any other value is refused. `packs.ts stage --emmc hs200`
writes it. The page builds the argument itself (`web/src/vm/power-on.ts`,
`ad5m.ts`) and passes on no text of an entry or a link.

| Start | Mode |
|---|---|
| New printer, also from an own image, with or without storage in the browser | That of the release whose QEMU runs. The note of its disk keeps it |
| Kept disk without a saved printer | That in the note of the disk. Missing, as in every note up to v1.0.0: none, so the printer keeps the eMMC that it had. None either if the QEMU lacks the mode |
| Kept disk whose note names any other mode, so a newer version of the page made it | The page does not start it and leaves the disk and its note as they are. It says so in the list of the printers. A new printer of the same pack needs the old one deleted, which the page asks about first |
| Switched off and on again in the page | That of the start before |
| Saved printer | That in the note beside it, or none. The mode is also in the name of the state, so a page that does not know the field does not find the state |
| Kept disk in the QEMU of an earlier release, because its saved printer could not go on | That of the earlier release: none up to machine-4 |
| Link | That of the link, or none. If its QEMU does not have the mode, the page refuses the link |

On a page at 127.0.0.1 the link leads to the public page, if that has the
machine and the disk. Else the page says that the link works only on this
computer.

## Transfer times of the eMMC

A QEMU with the properties `t113-smhc.timing` and `t113-ths.heat` (`docs/running.md`,
"Clock settings") can give a transfer its time and let the sensor in the
processor follow its heat. The two go together. The `qemu` part of a release says
that new starts get them: `"timed": true`, written by `packs.ts stage --timed`.
Missing means off.

They belong to the emulator, not to the chip, so a disk that the page keeps has
them from its next start on. The native program notes them beside the disk
instead (`live.ts --timed`): a printer that it made without stays without. A
saved printer and a link have what they were started with, and are refused if
their QEMU does not have it.

`n32g455-tim.burst-us=200` is set for the controllers. It bundles their 100 kHz
ticks.

## Processor speed

A QEMU with the machine property `cpu-speed` (patch 0233, `t113-ccu.c`) runs a
lone awake Cortex-A7 core at 2 ns per instruction at 1008 MHz and both awake
cores at 1 ns each of the shared clock. The option is off by default in QEMU so
v1.2.0 saved states load unchanged; a `t113-regs/cpu-speed` vmstate subsection
refuses loading when saved and running settings differ. The `qemu` part of a
release enables it for new starts and kept disks with `"cpuSpeed": true`,
written by `packs.ts stage --cpu-speed`. Saved printers and links keep what
they were started with, and are refused if their QEMU lacks it.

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

    STATE=FILE bun wasm/test/repeat.ts record DISK OUT.json 5,6,9,14
    STATE=FILE bun wasm/test/repeat.ts replay DISK OUT.json   # goes on from FILE
    node wasm/test/share-page.mjs chromium URL PLAYWRIGHT_CORE
    node wasm/test/saved-build.mjs OLD NEXT ALONE PLAYWRIGHT_CORE

`share-page.mjs` makes a link on the built page and opens it in a second browser
with empty storage. It downloads the firmware package from the public archive.
`saved-build.mjs` saves a printer on the page of one release and opens it on two
pages of the next: one that still has the earlier emulator, where the printer
goes on in it, and one that does not, where it starts from its kept disk.

`EXTRA=camera` compares three pictures of the chamber camera in the guest with
those the page made.

The stored disk is checked by ending the page while the guest writes. `disk.ts`
goes back to a saved machine each time, with `FRESH=1` it lets the guest repair
its own disk, and `RESTART=N` also restarts the printer N times before each end,
while it writes. `install.ts` installs a package from a stick. `disk-page.mjs`
walks through the built page. They need `e2fsprogs` and `sfdisk`.

A whole print, started by touch, so the disk may have a root password. It
passes if the screen says "Printing completed", Klipper's log on the kept disk
has the end of the print and no shutdown, and `compare-motion.ts` accepts the
path. It takes half an hour or more on a busy computer.

    LIMIT=4500 bun wasm/test/print.ts DISK .scratch/print

    bun wasm/test/disk.ts DISK 10
    FRESH=1 LIMIT=300 bun wasm/test/disk.ts DISK 7
    FRESH=1 RESTART=20 LIMIT=1700 bun wasm/test/disk.ts DISK 2
    bun wasm/test/install.ts DISK PACKAGE.tgz
    node wasm/test/disk-page.mjs chromium URL DISK PATH_OF_PLAYWRIGHT_CORE

The stick is checked from a saved machine that shows the list of files, with a
root shell.
Each part takes 10 to 90 s, `many` about three minutes. Needs `dosfstools` and
`mtools`.

    KEEP=.scratch/files.state HOLD=0 bun wasm/test/printer.ts DISK 40,176
    bun wasm/test/stick.ts .scratch/files.state DISK write pull erase plain trim save
    bun wasm/test/stick.ts .scratch/files.state DISK many

`stick-live.mjs` does it on the built page: files that the printer writes are
listed and download whole; an erase after a save; and stick and restart with the
published pack of a version.

    node wasm/test/stick-live.mjs chromium URL DISK PATH_OF_PLAYWRIGHT_CORE write
    node wasm/test/stick-live.mjs chromium URL 5.1.9 PATH_OF_PLAYWRIGHT_CORE restart

Two runs with the same inputs are compared by a digest of the machine:

    bun wasm/test/repeat.ts record DISK RUN.json print
    BROWSER=firefox bun wasm/test/repeat.ts replay DISK RUN.json
    TB=8 bun wasm/test/repeat.ts replay DISK RUN.json

`TB=8` limits the buffer of translated code to 8 MiB, so it is emptied about 30
times per virtual second. A CPU goes on with its slice after that.

Loads and stores that leave a compiled function (patch 0158) are compared
between builds by a small guest: page faults, a device, a watchpoint and pages
with code in them.

    bun wasm/test/leave.ts BUILD CANDIDATE

`tests/icount/repeat.test.ts` runs a small guest while the clock of the host
stands still and while it jumps, with and without a save, and with and without
pauses; `AD5M_QEMU` names the native binary. `bun test --timeout 90000
tests/usb/stick-timing.test.ts` does it for each kind of request to the USB
stick, with an image that answers at once and one that is late.
`tests/disk/run.sh`
runs `ad5m-chunk` on the host against stand-ins that answer late or not at all.

The cost of one virtual second is compared from a saved machine:

    KEEP=.scratch/print.state EXTRA=print LIMIT=1500 \
        bun wasm/test/printer.ts DISK 40,344
    bun wasm/test/cost.ts .scratch/print.state DISK

The start with files that come late, in parts or not at all is tested with
stand-ins for the emulator's files, since the repository does not hold those:
`tests/e2e/picker/start.spec.ts`. The downloader itself runs against a server
that stalls, breaks off, refuses and sends wrong bytes in
`web/src/fetch-bytes.test.ts`.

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

`KEEP` in `printer.ts` saves after its touch, so none of these machines shows the
home screen. A touch at 40,344 opens the settings page with its Move tab, one at
40,176 the list of files. Until 2026-12-25 these rows were named "Home screen".
Both sides of a comparison began from the same page. The page was read from the
saved machines; for the first table below and for patch 0118 it is known only from
the command that made them. Rows of the home screen are in
[Where the time went before that](#where-the-time-went-before-that) and do not
compare with these.

`wasm/test/cost.ts`, build of `ff77387`, each row from one saved machine, 25
virtual seconds. Host seconds are CPU time of the thread that runs all guest
CPUs.

| State | `burst-us` | Host CPU s per virtual s | Virtual s per wall s | Load |
|---|---|---|---|---|
| Settings page (Move tab), nothing moving | 0 | 0.98, 0.91 | 0.90, 0.91 | 14, 10 |
| Settings page (Move tab), nothing moving | 200 | 0.50, 0.56 | 0.95, 0.94 | 12, 11 |
| `Cube-PLA-Test.gx` printing | 0 | 2.43, 2.46, 3.01 | 0.41, 0.40, 0.32 | 12, 15, 19 |
| `Cube-PLA-Test.gx` printing | 200 | 1.75, 2.12, 1.91 | 0.57, 0.46, 0.52 | 11, 18, 14 |

The same with patch 0009 (a block ends at a device access, so the clock is exact
there) and the DRAM traffic of the SoC model: `26623f1` plus the change to 0113,
`.wasm` `a9a9e4ac`, `burst-us=200`, three runs each at load 2 to 3. The host was
less busy than for the table above, so the two do not compare.

| State | Host CPU s per virtual s | Virtual s per wall s |
|---|---|---|
| Settings page (Move tab), nothing moving | 0.40, 0.42, 0.41 | 0.98, 0.98, 0.98 |
| `Cube-PLA-Test.gx` printing | 1.48, 1.47, 1.48 | 0.67, 0.68, 0.67 |

0113 used to let a device access in the middle of a block pass with the clock up
to one block ahead. With that case still in, alternating with the runs above:
settings page 0.41, 0.42, 0.41, printing 1.43, 1.49, 1.50. The exact clock costs
nothing that can be measured.

These rows and the ones above are at `shift=1`. Both shifts on the same build,
alternating, load 2 to 9, one saved machine per shift, 25 virtual seconds:

| State | `shift` | Runs | Host CPU s per virtual s: mean, median, range | Virtual s per wall s: mean, median, range |
|---|---|---|---|---|
| Settings page (Move tab), nothing moving | 0 | 3 | 0.41, 0.42, 0.40 to 0.43 | 0.97, 0.97, 0.96 to 0.97 |
| Settings page (Move tab), nothing moving | 1 | 3 | 0.40, 0.39, 0.38 to 0.44 | 0.98, 0.98, 0.98 to 0.99 |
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
when bursts reached the mainboard only: settings page 1.11 and 1.10 without, 0.96
and 0.78 with; printing 2.86 without (one run), 2.45 and 2.07 with.

### Loops of one and two blocks (0119)

While printing, 78 % of the block entries and 73 % of the guest instructions are
in loops of two blocks, 3 % and 9 % in loops of one. Loops of three to six
blocks have 1.5 % of the entries and are not joined. With 0119 the jump back is a
branch in one Wasm function. Each block still checks the instruction budget and
exit requests, and the branch is taken only while the jump slot of the block
points to its neighbour.

One saved print, `shift=0`, 12 virtual seconds, both builds side by side, four
rounds at load 32 to 42, main of `5770e6e`. Per virtual second, mean and range:

| Build | Host instructions | Cycles | Host CPU s |
|---|---|---|---|
| Without | 16.7 G | 15.6 G, 14.3 to 18.4 | 3.11, 2.87 to 3.63 |
| With 0119 | 14.5 G | 14.5 G, 13.2 to 17.4 | 2.87, 2.65 to 3.44 |

It was faster in each round, by 5 to 11 % of the cycles. Guest registers in Wasm
locals over the back edge gave nothing more (14.8 G instructions, 14.5 G cycles)
and were dropped.

The machine does the same with and without it: `repeat.ts`, recorded without
0119 from power on to 40 s into a print and replayed with it, 10 of 10 digests
equal.

A block that was compiled alone keeps its function. When it later belongs to a
loop, its code is copied into the function of the other block. Each block is
compiled once, so there is at most one function per block with at most two
bodies. In 15 minutes of wall time in a print, 1689 of 123,930 functions were
loops and the module code grew by 1 %. A flush reuses the table entries as
before.

### The print page and its pixel format

While printing, the UI stores the whole 800x480 picture about 52 times per
virtual second, 20 of 22 M pixels, and fills 34 M pixels. Only the fan icon, a tile
of 116x66 pixels, changes that often: about 26 times a second, with two full
passes each time. Order and rate suggest that it is the trigger; it was not
stopped to prove it. Away from the print there were 4 full passes per second;
which page was shown then is not known.

Each pixel was expensive because of the format. The kernel reports 8 bits of
alpha for `/dev/fb0` (`fb0_format = 0` in the stock device tree), so Qt's
`QLinuxFbScreen::setPixelFormat()` takes `Format_ARGB32`, straight alpha. Qt
then converts each line to premultiplied alpha, blends, and converts it back
pixel by pixel in `destStoreARGB32`. For `Format_RGB32` and
`Format_ARGB32_Premultiplied` there is no such pass.

Four builds of our `libQtGui`, which differ in that format and in Qt's NEON code.
Build of `3457b9b` with 0119, `shift=0`, the four side by side, five rounds per
window at load 8 to 20, 20 virtual seconds each. Per virtual second while printing,
median and range:

| Library | Host instructions | Cycles | Host CPU s | Virtual s per wall s |
|---|---|---|---|---|
| ARGB32, as Qt chooses | 14.4 G | 10.1 G, 9.6 to 12.4 | 1.90, 1.79 to 2.32 | 0.52 |
| RGB32 | 10.8 G | 8.8 G, 8.4 to 11.1 | 1.64, 1.57 to 2.10 | 0.60 |
| ARGB32_Premultiplied | 11.1 G | 9.0 G, 8.5 to 11.4 | 1.67, 1.58 to 2.14 | 0.59 |
| RGB32 and NEON | 10.0 G | 8.6 G, 8.3 to 10.9 | 1.61, 1.54 to 2.05 | 0.62 |

Cycles inside the same round, median and range. The second window is 35 s
later:

| Compared | First window | Second window |
|---|---|---|
| RGB32 to ARGB32 | 0.895, 0.845 to 0.901 | 0.912, 0.887 to 0.938 |
| Premultiplied to ARGB32 | 0.898, 0.851 to 0.920 | 0.931, 0.907 to 0.968 |
| RGB32 to premultiplied | 0.987, 0.979 to 0.997 | 0.974, 0.944 to 0.990 |
| RGB32 with NEON to RGB32 | 0.979, 0.976 to 0.980 | 0.991, 0.969 to 1.010 |

In the first window the machine with ARGB32 extrudes 43 mm, the others 41 mm,
so a part of that difference may be the print. In the second all extrude 32 mm.
Each library has one saved machine. The list of files gains about 1 %.

The two A7 cores execute 444 M instructions per virtual second with ARGB32 and
207 M with RGB32 (2.2 s of the print, one run each). Host time falls much less;
why was not examined.

`ARGB32_Premultiplied` was chosen. The rule was set before the measurement:
the faster of the two formats if it leads by more than the spread, else the
premultiplied one. RGB32 took fewer cycles in all 18 rounds (these ten and eight
earlier ones at load 28 to 39), but only by a median of 1 to 3 %, no more than the
range of the ratio, and a difference between the saved machines cannot be
excluded. The premultiplied format defines the fourth byte, which the display
driver uses; with RGB32 it was 255 wherever it was read, but nothing guarantees
that. Against ARGB32 the chosen format takes 7 to 10 % fewer cycles.

The picture stays the same: of 76 pictures taken during a print with each
format, every field occurs pixel for pixel with the original library, except values that one did
not show in that time. The stock driver gives the layer per-pixel alpha
(`alpha_mode = 0`), so the fourth byte counts on the real panel; it is 255 in all
pixels of `/dev/fb0` at each point read.

NEON is not used: it brings 1 to 2 %, and Qt's NEON blend rounds differently.
Its helpers take less than 0.1 % of the samples; most NEON operations become 64-bit
operations inside the blocks.

### Tried and dropped: two 16-bit loads of the instruction counter

While printing with the print page on the display, 13 % of the samples are on
one instruction, 0x24 bytes into four short loops of Qt. There a block loads
`icount_decr` as 32 bits after the previous one stored its low 16 bits. A patch
that loads the halves separately (`a7c9405`, removed again) changed nothing for
the better. Same saved machines, `shift=0`, alternating, load 1 to 5:

| State | Runs per side | Host CPU s per virtual s with the patch: mean, range | Without |
|---|---|---|---|
| `Cube-PLA-Test.gx` printing | 8 | 1.38, 1.32 to 1.46 | 1.36, 1.28 to 1.45 |
| Settings page (Move tab), nothing moving | 3 | 0.41, 0.40 to 0.42 | 0.42, 0.41 to 0.44 |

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
seconds are CPU time of that thread, over 20 virtual seconds. This is the home
screen itself, measured before any touch, not the settings page of the tables
above.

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
