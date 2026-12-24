## Host environment
- QEMU 11.2.0 (Arch Linux package 11.2.0-1, no patches), x86-64. `hw/usb/hcd-ehci.c` is the same on master on 2026-12-23

## Emulated environment
- `qemu-system-x86_64 -M pc -device usb-ehci`; also `qemu-system-arm -M orangepi-pc`, which has the controller on board

## Description
A guest kernel aborts QEMU when it starts one of the two schedules with a pointer to an address without memory:

- ASYNCLISTADDR is such an address:
  `ERROR:../qemu-11.2.0/hw/usb/hcd-ehci.c:2257:ehci_advance_async_state: code should not be reached`
- the periodic frame list is in memory, but its entries point to a queue head (QH) or a siTD at such an address:
  `ERROR:../qemu-11.2.0/hw/usb/hcd-ehci.c:2307:ehci_advance_periodic_state: code should not be reached`

In the asynchronous case `ehci_advance_async_state()` sets the state EST_WAITLISTHEAD and calls `ehci_advance_state()`. There `ehci_state_waitlisthead()` calls `get_dwords()`, whose DMA read fails. `get_dwords()` raises USBSTS_HSE, clears USBCMD_RUNSTOP and returns false, and `ehci_state_waitlisthead()` returns 0 without a change of state. At the next run `ehci_advance_async_state()` finds EST_WAITLISTHEAD, which is neither EST_INACTIVE nor EST_ACTIVE, and reaches `g_assert_not_reached()`. From reading the code, the periodic case is the same with EST_FETCHQH and EST_FETCHSITD.

I expected a host system error (USBSTS bit 4) and a halted controller. PERIODICLISTBASE outside of memory gives that, and an iTD outside of memory does not abort either.

## Steps to reproduce
No guest is needed. The first four commands give the controller its BAR. Each call of `ehci` aborts:

```sh
ehci() {
  (for l in 'outl 0xcf8 0x80002010' 'outl 0xcfc 0xe0000000' 'outl 0xcf8 0x80002004' 'outl 0xcfc 0x6' "$@" \
            'clock_step 5000000' 'clock_step 5000000' 'clock_step 5000000' 'clock_step 5000000'
   do echo "$l"; sleep 0.2; done) |
  qemu-system-x86_64 -M pc -device usb-ehci,addr=4 -display none -accel qtest -qtest stdio -qtest-log none
}
# Asynchronous list at 0xf0000000
ehci 'writel 0xe0000038 0xf0000000' 'writel 0xe0000020 0x21'
# Frame list at 1 MiB, each entry a queue head at 0xf2f2f2e0
ehci 'memset 0x100000 4096 0xf2' 'writel 0xe0000034 0x100000' 'writel 0xe0000020 0x11'
```

## Possible fix
With this at the end of `ehci_advance_state()` all these cases go on here:

```c
    /* A descriptor could not be read; get_dwords() has stopped the HC. */
    if (ehci_get_state(ehci, async) != EST_INACTIVE) {
        ehci_set_state(ehci, async, EST_ACTIVE);
    }
```
