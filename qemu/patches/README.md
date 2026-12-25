# Patches of QEMU, and reports for its project

Each `.patch` starts with what it changes and why. `scripts/qemu-prepare.sh` applies them in the order of their names.

Beside eight of them stands a `.md` file: the fault as a report for QEMU's tracker, ready to paste. None is posted yet. Reports on faults of our own patches are listed at the end.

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

## Reports on our own patches

Not for QEMU's tracker.

| Patch | Fault | Report |
|---|---|---|
| 0188 | The idle loop of a controller was charged by its old code when only the function it calls was rewritten | [0188-target-arm-idle-loop-same.md](0188-target-arm-idle-loop-same.md) |
