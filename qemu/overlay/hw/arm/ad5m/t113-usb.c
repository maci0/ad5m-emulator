/*
 * Allwinner T113-S3 USB: two host ports, each an EHCI with an OHCI companion.
 *
 * The OTG controller and the PHYs are register stubs: registers latch, no
 * gadget works and the OTG interrupt never fires.
 *
 * Layout: stock DTS, nodes ehci0-controller to ohci1-controller, and BSP
 * drivers/usb/host/sunxi_hci.h. The regions, interrupts and properties are
 * listed in t113-soc.c.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/module.h"
#include "hw/core/irq.h"
#include "hw/core/qdev-properties.h"
#include "hw/ad5m/twin.h"
#include "hw/usb/hcd-ehci.h"
#include "hw/usb/hcd-ohci.h"
#include "system/address-spaces.h"
#include "t113.h"

#define USB_HOSTS       2
#define HOST_OHCI       0x400
#define HOST_PHY        0x800
#define HOST_SIZE       0x1000

#define TYPE_T113_EHCI "t113-ehci"
#define TYPE_T113_USB "t113-usb"
OBJECT_DECLARE_SIMPLE_TYPE(T113UsbState, T113_USB)

struct T113UsbState {
    SysBusDevice parent_obj;

    MemoryRegion *dma_mr;
    MemoryRegion host[USB_HOSTS];
    EHCISysBusState ehci[USB_HOSTS];
    OHCISysBusState ohci[USB_HOSTS];
    T113RegsState phy[USB_HOSTS];
    T113RegsState otg;
    qemu_irq irq[1 + 2 * USB_HOSTS];    /* OTG, then EHCI and OHCI per port */
};

static void usb_host_irq(void *opaque, int n, int level)
{
    qemu_set_irq(T113_USB(opaque)->irq[n], level);
}

static void usb_count_dma(dma_addr_t addr, dma_addr_t len)
{
    ad5m_twin_dram_touch(addr, len);
}

static void usb_realize(DeviceState *dev, Error **errp)
{
    T113UsbState *s = T113_USB(dev);
    SysBusDevice *sbd = SYS_BUS_DEVICE(dev);
    int i;

    /* QEMU's host controllers always use system memory. */
    if (s->dma_mr && s->dma_mr != get_system_memory()) {
        error_setg(errp, "t113-usb: \"dma-memory\" must be system memory");
        return;
    }

    usb_dma_done = usb_count_dma;

    qdev_prop_set_string(DEVICE(&s->otg), "name", "usb-otg");
    qdev_prop_set_uint32(DEVICE(&s->otg), "size", 0x1000);
    if (!sysbus_realize(SYS_BUS_DEVICE(&s->otg), errp)) {
        return;
    }
    sysbus_init_mmio(sbd, &s->otg.iomem);

    for (i = 0; i < USB_HOSTS; i++) {
        SysBusDevice *ehci = SYS_BUS_DEVICE(&s->ehci[i]);
        SysBusDevice *ohci = SYS_BUS_DEVICE(&s->ohci[i]);
        SysBusDevice *phy = SYS_BUS_DEVICE(&s->phy[i]);

        memory_region_init(&s->host[i], OBJECT(dev), "t113-usb-host",
                           HOST_SIZE);

        qdev_prop_set_bit(DEVICE(ehci), "companion-enable", true);
        if (!sysbus_realize(ehci, errp)) {
            return;
        }
        memory_region_add_subregion(&s->host[i], 0,
                                    sysbus_mmio_get_region(ehci, 0));

        qdev_prop_set_string(DEVICE(ohci), "masterbus",
                             BUS(&s->ehci[i].ehci.bus)->name);
        qdev_prop_set_uint32(DEVICE(ohci), "num-ports", 1);
        if (!sysbus_realize(ohci, errp)) {
            return;
        }
        memory_region_add_subregion_overlap(&s->host[i], HOST_OHCI,
                                            sysbus_mmio_get_region(ohci, 0),
                                            1);

        qdev_prop_set_string(DEVICE(phy), "name", "usb-phy");
        qdev_prop_set_uint32(DEVICE(phy), "size", HOST_SIZE - HOST_PHY);
        if (!sysbus_realize(phy, errp)) {
            return;
        }
        memory_region_add_subregion_overlap(&s->host[i], HOST_PHY,
                                            sysbus_mmio_get_region(phy, 0),
                                            1);

        sysbus_init_mmio(sbd, &s->host[i]);
        sysbus_connect_irq(ehci, 0, qdev_get_gpio_in_named(dev, "host-irq",
                                                           1 + 2 * i));
        sysbus_connect_irq(ohci, 0, qdev_get_gpio_in_named(dev, "host-irq",
                                                           2 + 2 * i));
    }
}

static void usb_init(Object *obj)
{
    T113UsbState *s = T113_USB(obj);
    int i;

    for (i = 0; i < ARRAY_SIZE(s->irq); i++) {
        sysbus_init_irq(SYS_BUS_DEVICE(obj), &s->irq[i]);
    }
    qdev_init_gpio_in_named(DEVICE(obj), usb_host_irq, "host-irq",
                            ARRAY_SIZE(s->irq));
    object_initialize_child(obj, "otg", &s->otg, TYPE_T113_REGS);
    for (i = 0; i < USB_HOSTS; i++) {
        object_initialize_child(obj, "ehci[*]", &s->ehci[i],
                                TYPE_T113_EHCI);
        object_initialize_child(obj, "ohci[*]", &s->ohci[i],
                                TYPE_SYSBUS_OHCI);
        object_initialize_child(obj, "phy[*]", &s->phy[i], TYPE_T113_REGS);
    }
}

static const Property usb_properties[] = {
    DEFINE_PROP_LINK("dma-memory", T113UsbState, dma_mr, TYPE_MEMORY_REGION,
                     MemoryRegion *),
};

static void usb_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);

    /* No state of its own: the children migrate themselves. */
    dc->realize = usb_realize;
    device_class_set_props(dc, usb_properties);
}

static void t113_ehci_class_init(ObjectClass *oc, const void *data)
{
    SysBusEHCIClass *sec = SYS_BUS_EHCI_CLASS(oc);

    sec->capsbase = 0x0;
    sec->opregbase = 0x10;
    /* "hub 3-0:1.0: 1 port detected" in the boot log of a printer. */
    sec->portnr = 1;
}

static const TypeInfo t113_usb_types[] = {
    {
        .name = TYPE_T113_EHCI,
        .parent = TYPE_SYS_BUS_EHCI,
        .class_init = t113_ehci_class_init,
    },
    {
        .name = TYPE_T113_USB,
        .parent = TYPE_SYS_BUS_DEVICE,
        .instance_size = sizeof(T113UsbState),
        .instance_init = usb_init,
        .class_init = usb_class_init,
    },
};

DEFINE_TYPES(t113_usb_types)
