## Host environment
- QEMU 11.2.0 (Arch Linux package 11.2.0-1, no patches), x86-64. The lines for this request are the same on master on 2026-12-24

## Emulated environment
- `qemu-system-x86_64 -M pc -device usb-ehci -device usb-storage`, any guest that can drive the USB controller

## Description
A command that moves less data than its CBW announces ends with a residue in `s->csw`. If the guest then sends the class request Bulk-Only Mass Storage Reset instead of reading the status, the next CBW aborts QEMU:

`../qemu-11.2.0/hw/usb/dev-storage.c:445: usb_msd_handle_data: Assertion `le32_to_cpu(s->csw.residue) == 0' failed.`

`usb_msd_handle_control()` only sets `s->mode = USB_MSDM_CBW` for this request. `s->csw` stays. A request still in flight stays in `s->req` too, and the next CBW overwrites that pointer (seen in the code, not reproduced). Linux sends this reset in the error recovery of usb-storage.

I expected the reset to drop the command. Calling `usb_msd_handle_reset(dev)` there, as for a port reset, does that; with it the same transfers on an Arm machine of ours no longer abort.

## Steps to reproduce
No guest is needed. `bash r.sh` aborts, `bash r.sh noreset` leaves the reset out and goes on:

```sh
# td TOKEN BUFFER ENDPOINT CONTROL: one qTD at 0x102000 and a queue head, then run the schedule
td() { for l in "writel 0x102000 1" "writel 0x102004 1" "writel 0x102008 $1" "writel 0x10200c $2" \
  'writel 0x101000 0x101002' "writel 0x101004 $((0x200a000 | $3 << 8 | $4 << 14))" 'writel 0x101008 0x40000000' 'writel 0x10100c 0' \
  'writel 0x101010 0x102000' 'writel 0x101014 1' 'writel 0x101018 0' \
  'writel 0xe0000038 0x101000' 'writel 0xe0000020 0x21' 'clock_step 5000000' 'clock_step 5000000' 'writel 0xe0000020 0x1' 'clock_step 5000000'
  do echo "$l"; sleep 0.05; done; }
cbw() { echo 'write 0x103000 31 0x5553424301000000000200008000060000000000000000000000000000000000'; }
(for l in 'outl 0xcf8 0x80002010' 'outl 0xcfc 0xe0000000' 'outl 0xcf8 0x80002004' 'outl 0xcfc 0x6' \
  'writel 0xe0000060 1' 'writel 0xe0000064 0x1100' 'writel 0xe0000064 0x1000' \
  'writel 0x104000 0x00010900' 'writel 0x104004 0' 'writel 0x105000 0x0000ff21' 'writel 0x105004 0'; do echo "$l"; sleep 0.05; done
 td 0x80e80 0x104000 0 1; td 0x80000d80 0x106000 0 1      # SET_CONFIGURATION 1
 cbw; td 0x1f0c80 0x103000 2 0                            # TEST UNIT READY that announces 512 bytes
 [ "$1" = noreset ] || { td 0x80e80 0x105000 0 1; td 0x80000d80 0x106000 0 1; }  # Bulk-Only Mass Storage Reset
 cbw; td 0x1f0c80 0x103000 2 0; sleep 1) |
timeout 25 qemu-system-x86_64 -M pc -device usb-ehci,addr=4 -device usb-storage,drive=d -drive if=none,id=d,file=null-co://,format=raw \
  -display none -accel qtest -qtest stdio -qtest-log none 2>&1 | grep -v "^OK"
echo "exit ${PIPESTATUS[*]}"
```
