## Host environment
- QEMU 11.2.0, x86-64

## Emulated environment
- `usb-storage` on an OHCI controller, a guest that queues transfers ahead

## Description
`usb_msd_command_complete()` calls `usb_msd_packet_complete()` first and sets `s->req = NULL` after it. OHCI goes on with its lists inside that call (`ohci_async_complete_packet()` calls `ohci_process_lists()`), so the device can get the next packets while `s->req` still points to the finished request:

- the IN packet for the status is taken for "still in flight" and never completes, because nothing completes that request again
- 11.2.0 as released does not do this, but with the fix from my report about `csw.residue` (#NUMBER) a Bulk-Only Mass Storage Reset calls `usb_msd_handle_reset()`. Then `scsi_req_cancel()` returns at once, since the request is no longer enqueued, and `assert(s->req == NULL)` aborts QEMU

I tried both with qtest on an Arm machine of ours with a `sysbus-ohci` and that fix: a READ(10) of one block that announces 1024 bytes, with the status or the reset queued behind the data. Linux queues neither.

Setting `s->req = NULL` before the packet completes, with `scsi_req_unref(req)` left at the end, fixes both.
