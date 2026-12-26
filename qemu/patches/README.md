# Patches of QEMU, and reports for its project

Each `.patch` starts with what it changes and why. `scripts/qemu-prepare.sh` applies them in the order of their names.

Beside eight of them stands a `.md` file: the fault as a report for QEMU's tracker, ready to paste. None is posted yet. Below the list are the reports that are not for the tracker, or not yet.

1. Open <https://gitlab.com/qemu-project/qemu/-/issues/new>. It needs a GitLab login.
2. Search the tracker for the fault first: somebody may have reported it since 24 December 2026.
3. Copy the title from the table into "Title" and the whole file into "Description".

Post them in this order. Number 6 names the first: replace `#NUMBER` in it by the number that GitLab gave to that.

| No | Title | Description |
|---|---|---|
| 1 | `hw/usb/dev-storage: guest can abort QEMU with a Bulk-Only Mass Storage Reset after a short command (assertion on csw.residue)` | [0135-hw-usb-storage-class-reset.md](0135-hw-usb-storage-class-reset.md) |
| 2 | `hw/usb/hcd-ehci: guest can abort QEMU with a setup or reserved PID on an endpoint above 0 (assertion in usb_ep_get)` | [0133-hw-usb-pid-of-an-endpoint.md](0133-hw-usb-pid-of-an-endpoint.md) |
| 3 | `hw/usb/hcd-ehci: guest can abort QEMU with a schedule that points outside of memory` | [0132-hw-usb-ehci-dma-error.md](0132-hw-usb-ehci-dma-error.md) |
| 4 | `target/arm: HCPTR.TASE reads as 1 when NSACR.NSASEDIS is 0, NEON traps to Hyp after loadvm` | [0010-target-arm-hcptr-load.md](0010-target-arm-hcptr-load.md) |
| 5 | `hw/usb/hcd-ohci-sysbus: the controller has no VMStateDescription, so it is in reset after migration or loadvm` | [0136-hw-usb-ohci-sysbus-state.md](0136-hw-usb-ohci-sysbus-state.md) (also for 0137) |
| 6 | `hw/usb/dev-storage: with OHCI, a status packet queued behind the data never completes: s->req is cleared only after the packet has completed` | [0138-hw-usb-storage-request-done.md](0138-hw-usb-storage-request-done.md) |
| 7 | `accel/tcg: with -icount the TLB is resized by host time, so record/replay can diverge` | [0139-cputlb-virtual-window.md](0139-cputlb-virtual-window.md) |
| 8 | `target/arm: CONTROL.FPCA of an M-profile CPU without security is lost by migration, the next exception corrupts FP registers` | [0140-target-arm-m-fpca-state.md](0140-target-arm-m-fpca-state.md) |

With the first three a guest can make QEMU abort. Read QEMU's [security process](https://www.qemu.org/contribute/security-process/) first and decide whether to report those privately.

To copy a description in a terminal: `wl-copy < FILE.md`, or `xclip -sel c < FILE.md` with X11.

## A fault of QEMU that is not ready to post

| Patch | Fault | Report |
|---|---|---|
| 0192 | An SEV sets the event register of every CPU, also of one in another chip | [0192-target-arm-sev-same-memory.md](0192-target-arm-sev-same-memory.md) |

## Reports on our own patches

Not for QEMU's tracker.

| Patch | Fault | Report |
|---|---|---|
| 0188 | The idle loop of a controller was charged by its old code when only the function it calls was rewritten | [0188-target-arm-idle-loop-same.md](0188-target-arm-idle-loop-same.md) |
| 0120 | The host decided when a request to the USB stick ended, so a run with a stick in could not be repeated | [0193-hw-usb-storage-virtual-end.md](0193-hw-usb-storage-virtual-end.md) |

## Patches of v1.3.0

One commit each, so one can be taken out by itself unless another needs it. What was tried with them is in [v13-candidate.md](../../docs/perf/v13-candidate.md).

| Patch | What it does | Needs |
|---|---|---|
| 0179 | Four more places where a board can act for its guest. The first and last tick of a TIM4 burst are charged too (`n32g455-tick.c`) | |
| 0192 | An SEV of the T113 does not wake the controllers from WFE. Which CPU runs next stays | |
| 0193 | With `catchup=on` a request to the USB stick ends on the virtual clock, not at a time of the host | |
| 0194 | Lookups of code go to a table of their own, not to the TLB. **Another course than v1.2.0** | One line in `ad5m.c`; with 0210 also 0232 |
| 0202 | The search in the hash table of blocks compares in place, not through a function pointer | |
| 0210 | The 32-bit fill loop of Qt is recognised by its code, and whole rounds are done at once and charged | 0179 in its context |
| 0211 | The walk through a free list of the SLOB allocator and the delay loop on CNTPCT are done in whole rounds and charged | 0210 |
| 0212 | In a block compiled without the calls for a miss (0158), a store to the CPU state that a later one overwrites before anything can read it is cut | |
| 0215 | A shared TLB lookup (0157) also follows an address made with a subtraction | |
| 0216 | Compiled code keeps the address below the CPU state in one local, so each access to it needs two instructions less | 0212 in its text |
| 0221 | When the display clears its dirty bits, only TLBs that have entries in that range of memory are searched | |
| 0222 | A page walk of the short format with both table entries in the TLB, and the fill after it, take a short way | |
| 0223 | With `catchup=on` the clock of the host is read again only from a lead of 2 ms on, where it can matter | |
| 0224 | A round reads the next deadline once, and goes from one CPU to the next without the lock if nothing is queued | |
| 0225 | The 24 MHz counter is calculated with 64-bit numbers | |
| 0227 | A pending interrupt that CPSR masks, and a read of the generic counter, take no lock. The last system register looked up is kept | |
| 0228 | With `align=on` a slice does not end at the next timer of the host any more, on all systems. Nothing changes with `catchup=on` | 0224 |
| 0229 | The three dirty bits of a page are tested directly, and only until one is clear | |
| 0232 | The loops of 0210 and 0211 look for their code in the table of 0194. Without it they hardly ever take their shortcut | 0194, 0210 |
| 0233 | `icount_set_cpu_rates()` gives a CPU two numerators over one denominator; the loop picks between them before each slice by awake peers, keeping patch 0224's lockless shortcut when unchanged. Off by default (`-M ad5m,cpu-speed=on`) | 0144, 0224 |
| 0234 | Untimed `icount_charge_limit(cpu, INT64_MAX)` and `icount_charge()` work under scaled CPU rates (`num != den`). `guest_fill32` (0210), `guest_loop_walk` (0211) and `guest_loop_delay` (0211, integer scale) stay active with `cpu-speed=on`; timed `icount_charge_limit()` still asserts `num == den` | 0164, 0210, 0211, 0233 |
| no patch (0231) | `t113-de.c`, `t113-iommu.c`, `t113-tcon.c`: the display keeps translated pages and its line times, and clears dirty pages in fewer, longer runs | |

## Patches of v1.4.0

| Patch | What it does | Needs |
|---|---|---|
| 0191 | The browser build does not clear the code buffer, so only what was used once takes memory | |
| 0240 | Blocks have no Wasm code in the code buffer. It is written from their TCI code when they are compiled | 0158, 0191, 0212, 0215, 0216 |
| 0260 | Speeds up `guest_loop_delay` (out-of-line run helper, 4-slot instruction/data page caches, exact 24 MHz 3/125 tick math, O(1) estimate, word comparisons) and `guest_fill32` (64-bit opcode matching, `memset`/4x unrolled fills) while keeping `0234` integer scale support | 0210, 0211, 0232, 0234 |
| 0270 | `set_exception_with_syndrome()` leaves TBs normally on ARM SVC (`EXCP_SWI`) instead of throwing a Wasm `siglongjmp` | 0118 |
| 0271 | `icount_notify_aio_contexts()` returns the virtual deadline it already read so `icount_begin_round()` reuses it without re-locking | 0224 |
| 0272 | 4-slot MRU section cache in `address_space_lookup_region()` and single-RCU dirty-range check in `physical_memory_range_includes_clean()` | 0229 |
| 0273 | Exact signed-zero fast path for `float32_mul` and `float64_mul` after ruling out NaN, Inf and subnormals | |
| 0274 | `tlb_reset()` skips clean, initial-size MMU modes | 0141 |
| 0277 | Subpage MMIO resolves plain non-alias, non-IOMMU sections directly from `subpage->sub_section[]` without re-walking `FlatView` | |
| 0278 | `tlb_reset_dirty_range_locked()` checks host range bounds before reading cold `fulltlb` flags | 0221 |
| no patch | `n32g455-tick.c`: writes burst counter updates directly through TLB host pointer; `n32g455.h`/`n32g455-*.c`: exact rational clock scaling for common frequencies; `t113-de.c`/`t113-tcon.c`/`t113-twi.c`: direct dirty-bitmap word scanning and fast-path register updates | |
