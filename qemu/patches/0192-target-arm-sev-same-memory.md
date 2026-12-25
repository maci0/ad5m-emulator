# An SEV of one chip wakes the CPU of another from WFE

A fault of QEMU 11.2.0, fixed for this board by `0192-target-arm-sev-same-memory.patch`. Not ready for QEMU's tracker, see the end.

## What happens

`HELPER(sev)` in `target/arm/tcg/op_helper.c` sets `event_register` of every CPU of the machine. The printer has two Cortex-A7 cores in the T113 and a Cortex-M4 in each of its two controllers. The three chips share only serial lines, and no event line is modelled. Still an SEV of an A7 core ended the WFE of both controllers. Linux on two cores sends one at each unlock of a spinlock.

Seen with a controller that only waits in WFE, and an A7 core that sends an SEV every 40,000 instructions: after about 1000 of them the controller had left WFE 2101 and 2341 times in two runs. It leaves twice for each, because the register stays set when it wakes a CPU. With the patch: 0 times.

`event_register` is part of a saved machine, so it could also differ there without a reason in the guest.

## Who gets there

No firmware that the project ships or loads. The stock images of both controllers, the same in 3.1.3, 5.0.3, 5.1.2, 5.1.4, 5.1.9 and 5.2.0, the factory boot loader and our own boot loader have neither WFE nor SEV at any halfword. A firmware of one's own with WFE would wait too short.

## The patch

The register is set for the CPU itself and for CPUs whose memory map has the same root. The A7 cores share the system memory; each controller has a map of its own.

Every other CPU is still kicked, as before. In the thread that runs all CPUs in turn this ends the slice of the sender, so which CPU runs next does not change.

A recording of an older build matches as long as no controller uses WFE. A digest of the whole machine can differ, as the register of the controllers is in it.

## Tests

`tests/icount/order.test.ts` on branch `test/smp-order-hold`: "an SEV of a Cortex-A7 core does not wake a controller from WFE" fails without the patch. The other 16 cases pass with and without it.

## Why it is not a report yet

The same memory map stands for "same chip" here. Other boards of QEMU have CPUs with separate maps whose event lines may be connected. A change for QEMU needs a way for the board to say so.
