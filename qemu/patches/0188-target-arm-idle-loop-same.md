# The idle loop of a controller is charged although its code has changed

A fault of our own patch `0002-target-arm-idle-loop.patch`, fixed by `0188-target-arm-idle-loop-same.patch`. Not a report for QEMU's tracker.

## What happens

A controller without work spins in `run_tasks()` of Klipper's `sched.c` and calls `irq_poll()`. The board finds this loop in the flash, and `HELPER(idle_loop)` at its first instruction halts the CPU or charges whole rounds without running them.

The call of the helper is part of the translated block. A write to the flash drops the blocks of the pages that it covers. If only `irq_poll()` is rewritten, on another page, the block at the head of the loop stays, and the rounds of the old code are charged. The new function runs only for the rest of a slice.

Seen with a new `irq_poll()` that counts its calls: 234,098,976 instructions charged and 198,834 calls in 283,260,989 clocks. With the fix 0 charged and 2,288,772 calls in 35,638,544 clocks.

## Who gets there

Tested with the stock `run.sh` of 5.1.9 and its `NationsCommand` and `IAPCommand`, native, our boot loader, without the fix. Both controllers idled with the stock images, the machine was restarted in the same QEMU, and the images written differed only in `irq_poll()` and the code it jumps to:

- The restart drops nothing: rounds were charged again without a new translation.
- The erase does, also for bytes that stay the same. `NationsCommand` erases all 512 KiB. Our boot loader erases 160 KiB from `0x08010000`, which covers the loop of the eboard. So the new code ran, with 0 instructions charged on both.
- A save made while the fault was forced and loaded in a new QEMU: 0 charged. A new process has no old blocks.

Read, not run: the package of Forge-X 1.4.2 has no controller image, and its scripts call the same `run.sh`.

Open: a write of single pages with a shell in the guest and a flasher of one's own gets there. How the factory boot loader erases was not tested; the page does not use it.

Not covered by the fix: the old block stays and the new image has its loop at another address. Then that loop is compared, not the code of the old block.

## Tests

`tests/mcu/test-mcu.ts idle_new_code idle_debugger`: the ROM loader changes only the pages of `irq_poll()` and writes them back; a debugger does the same in the running board. Both fail without the patch.

With the stock images nothing changes: a hash over each slice (CPU, counters and budget at the entry, instructions, lead and halt state of all CPUs, pending timers of the virtual clock) is equal with and without the patch, native with `catchup=on`, over 18 virtual seconds of a print, 14 of the home screen and the first 13 of a start, 2.4 million slices.
