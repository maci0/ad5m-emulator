## Host environment
- QEMU 11.2.0 (Arch Linux package 11.2.0-1, no patches), x86-64. `hw/usb/hcd-ehci.c` is the same on master on 2026-12-24

## Emulated environment
- `qemu-system-x86_64 -M pc -device usb-ehci` with any USB device plugged into it

## Description
A guest kernel aborts QEMU with one transfer descriptor (qTD) in the asynchronous schedule: the queue head names an endpoint above 0, and the PID code of the qTD is 2 (SETUP) or 3 (reserved):

`../qemu-11.2.0/hw/usb/core.c:770: usb_ep_get: Assertion `pid == USB_TOKEN_IN || pid == USB_TOKEN_OUT' failed.`

`ehci_get_pid()` returns USB_TOKEN_SETUP for 2 and 0 for 3. `ehci_execute()` passes that to `usb_ep_get()`, which takes only IN and OUT for endpoints above 0.

It is the same assertion as in #303, #1510 and #2548 (CVE-2024-8354), which were fixed in the callers in hcd-ohci.c and hcd-uhci.c. The caller in hcd-ehci.c has no such check. #4930 is about the one left in `ohci_service_iso_td()`.

I expected the queue to be halted or ignored, and QEMU to go on.

## Steps to reproduce
No guest is needed. The first four commands give the controller its BAR, the next nine write a qTD at 0x102000 and a queue head for address 0, endpoint 1 at 0x101000, the rest resets the port and starts the schedule:

```sh
ehci() { # $1: token of the qTD
  (for l in 'outl 0xcf8 0x80002010' 'outl 0xcfc 0xe0000000' 'outl 0xcf8 0x80002004' 'outl 0xcfc 0x6' \
            'writel 0x102000 0x1' 'writel 0x102004 0x1' "writel 0x102008 $1" 'writel 0x10200c 0x103000' \
            'writel 0x101000 0x101002' 'writel 0x101004 0x200a100' 'writel 0x101008 0x40000000' \
            'writel 0x101010 0x102000' 'writel 0x101014 0x1' \
            'writel 0xe0000060 0x1' 'writel 0xe0000064 0x1100' 'writel 0xe0000064 0x1000' \
            'writel 0xe0000038 0x101000' 'writel 0xe0000020 0x21' \
            'clock_step 5000000' 'clock_step 5000000' 'clock_step 5000000'
   do echo "$l"; sleep 0.2; done) |
  timeout 20 qemu-system-x86_64 -M pc -device usb-ehci,addr=4 -device usb-storage,drive=d \
    -drive if=none,id=d,file=null-co://,format=raw -display none -accel qtest -qtest stdio -qtest-log none
}
ehci 0x80e80   # SETUP: aborts
ehci 0x80f80   # reserved PID: aborts
ehci 0x80d80   # IN: goes on, for comparison (ends after 20 s)
```

## Possible fix
With this in `ehci_execute()`, before `ehci_verify_pid()`, both cases go on here. `ehci_execute()` returns -1 for the other bad descriptors too:

```c
    /* usb_ep_get() takes only IN and OUT for these. */
    endp = get_field(p->queue->qh.epchar, QH_EPCHAR_EP);
    if (endp && get_field(p->qtd.token, QTD_TOKEN_PID) > 1) {
        ehci_trace_guest_bug(p->queue->ehci,
                             "setup or reserved pid on an endpoint above 0");
        return -1;
    }
```
