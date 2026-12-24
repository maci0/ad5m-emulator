## Host environment
- QEMU 11.2.0, x86-64

## Emulated environment
- any machine with `sysbus-ohci`; seen on an Arm machine of ours, where it is the companion of a sysbus EHCI

## Description
`hcd-ohci.c` has `vmstate_ohci_state`, but only `hcd-ohci-pci.c` uses it. `ohci_sysbus_class_init()` sets no `dc->vmsd`, so nothing of the controller is in the migration stream. After a load, HcControl, HcHCCA, the list heads and the port state have their reset values, while the driver of the guest takes the controller for running.

Linux 5.4, saved while it probes its USB hosts and loaded again: `usb 2-1: device descriptor read/64, error -110` after 15 s, sometimes twice.

I expected the controller to go on as it was. A `VMStateDescription` with `VMSTATE_STRUCT(ohci, OHCISysBusState, 1, vmstate_ohci_state, OHCIState)` as `dc->vmsd` does that here. For machines that promise migration between versions it changes the stream.

## A related one in hw/usb/bus.c
`vmstate_usb_device` has `setup_buf`, `setup_len`, `setup_index` and `setup_state`, but not `data_buf`. A machine saved between the setup and the data stage of a control read answers the data stage with zeros after the load (tried with GET_DESCRIPTOR on `usb-storage` behind EHCI). A subsection with `data_buf`, needed when `setup_state` is not idle, helps.
