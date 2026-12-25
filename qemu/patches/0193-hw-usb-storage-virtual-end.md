# The end of a request to the USB stick depends on the host

A fault of our own patch `0120-icount-repeatable.patch`, fixed by `0193-hw-usb-storage-virtual-end.patch`. Not a report for QEMU's tracker.

## What happens

With `-icount catchup=on` a run can be repeated: what the guest sees depends on its inputs, not on the host. A run with a USB stick in was an exception, shown in v1.1.0 and in the build of v1.2.0.

The SCSI disk of the stick reads with `blk_aio_preadv()`. The end of such a request is a one-shot bottom half of the main loop (`blk_aio_prwv()` in `block/block-backend.c`). Patch 0120 puts only bottom halves with a reentrancy guard on the virtual clock, and this one has none. So the guest got its data at a virtual time that the host decided. In recordings of the install of Forge-X in the browser the end came 3 ns after the request in the median, and up to 52.5 ms after it.

The eMMC is not affected. It is read within the instruction of the CPU.

## The fix

Only with `catchup=on`, and only in `hw/usb/dev-storage.c`:

- After the stick has given a request to the SCSI disk it waits until the block layer is done. The virtual clock stands still meanwhile.
- What the disk reports in that time, data or the end of the command, is held back and given to the guest by a timer on the virtual clock.

One place covers each kind of request: read, write, flush, FUA, WRITE AND VERIFY, MODE SELECT, UNMAP and WRITE SAME. A request over 128 KiB goes through it once for each buffer, also if a USB packet spans two of them.

`usb-storage.x-request-ns` and `usb-storage.x-bytes-per-second` add a fixed part and the time of the bytes to each transfer. Both are 0, no time, as before. No real stick has been measured yet. Other values were used in the tests only.

An end that is held back is saved with the machine, in the section `usb-storage/end`, which exists only then. With both numbers at 0 that is hardly ever. A state of v1.2.0 loads. A state with that section does not load in v1.2.0.

A cancel, a class reset and a port reset drop the end. After an unplug it finds no packet, and the next plug drops it.

## What it does not cover

- After an error at which QEMU stops the machine, such as a full image (`werror=enospc`, the default), the request is repeated when the machine goes on. That one still ends at a time of the host. If a USB packet spans two buffers and the machine is saved during such a stop, the packet loses its first part. Both as before.
- A command that announces less than the disk gives and reads more than one buffer of 128 KiB can end QEMU with a failed assertion. QEMU without the patch has an assertion there as well. Linux does not send such a command.
- An image that never answers now holds all of QEMU, as one of the eMMC does, and not only the stick.

## Why not elsewhere

- `blk_aio_prwv()`: with a time above 0 a request would be open in the block layer when the machine stops, and the stop waits for it with the virtual clock at rest. The eMMC goes through the same function natively.
- `blk_sync_rw()` in the SCSI disk, as patch 0115 does for the eMMC: covers read and write only, does nothing natively, and a packet over two buffers never ends.

## Tests

`tests/usb/stick-timing.test.ts`: a guest without an operating system sends requests through the EHCI controller and notes when each one ended. The same list runs with an image that answers at once and with one that takes 100 ms of the host's time a request, without and with a time of the stick. The notes have to be equal. The same while the display is drawn, and with a read and a write that the image refuses. Those cases fail without the patch.

With an end held back: a pause, a save, a cancel with each reset, and an unplug, live and after a load, also with a packet that has the end of one buffer and waits for the next. They set a time of the stick, which only this patch has. Each load is of a machine that was saved, loaded, and saved again before it ran.

With `OLD_QEMU` a machine saved by v1.2.0 with an idle stick in is loaded. Without `-icount` the requests end as well. The touches of a visitor during a transfer are in `wasm/test/forge-x.ts` only.
