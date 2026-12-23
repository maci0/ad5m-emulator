/*
 * A USB stick in the front port of the printer.
 *
 * The stick is a removable, empty usb-storage device that exists from the
 * start and is not attached. Plugging it in opens "image" and attaches it;
 * pulling it out detaches it at once, as a hand does, and closes the image.
 * The set of devices never changes, so a saved machine loads either way. One
 * that was saved with the stick in opens "image" again, which must then have
 * the content of that moment.
 *
 * Properties, all usable while the machine runs
 *   image    file name or "json:{...}" block description, opened for writing
 *   plugged  the stick is in the port
 *
 * AD5M_CMD_INPUT with AD5M_IN_USB_STICK does the same as "plugged", and the
 * AD5M_IN_USB_STICK bit of the twin state shows it.
 *
 * On the printer the port is behind a high-speed hub that takes the only root
 * port of USB1; the camera and the Wi-Fi module are on the same hub (boot
 * logs of a printer). QEMU has a full-speed hub only, so the stick is on the
 * root port itself.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/aio.h"
#include "qemu/coroutine.h"
#include "qemu/error-report.h"
#include "qemu/module.h"
#include "qobject/qdict.h"
#include "block/block.h"
#include "hw/core/qdev-properties.h"
#include "hw/core/qdev-properties-system.h"
#include "hw/usb/usb.h"
#include "migration/vmstate.h"
#include "system/block-backend.h"
#include "system/runstate.h"
#include "system/system.h"
#include "hw/ad5m/twin.h"
#include "usb-stick.h"

OBJECT_DECLARE_SIMPLE_TYPE(Ad5mUsbStick, AD5M_USB_STICK)

struct Ad5mUsbStick {
    DeviceState parent_obj;

    USBBus *bus;
    USBDevice *usb;
    BlockBackend *blk;
    Notifier command;
    Notifier machine_done;
    char *image;
    bool plugged;               /* before realize: plug it in at power-on */
};

static void stick_show(Ad5mUsbStick *s)
{
    uint32_t *inputs = &ad5m_twin_state()->inputs;

    *inputs = s->plugged ? *inputs | AD5M_IN_USB_STICK
                         : *inputs & ~AD5M_IN_USB_STICK;
}

static void stick_pull(Ad5mUsbStick *s)
{
    /* Cancels the transfer in progress. */
    if (s->usb->attached) {
        usb_device_detach(s->usb);
    }
    if (blk_bs(s->blk)) {
        blk_remove_bs(s->blk);
    }
    s->plugged = false;
    stick_show(s);
}

static bool stick_open(Ad5mUsbStick *s, Error **errp)
{
    ERRP_GUARD();
    BlockDriverState *bs;
    QDict *options = NULL;

    if (!s->image || !*s->image) {
        error_setg(errp, "ad5m-usb-stick: \"image\" is not set");
        return false;
    }
    if (!g_str_has_prefix(s->image, "json:")) {
        options = qdict_new();
        qdict_put_str(options, "driver", "raw");
    }
    /*
     * -incoming disables the permissions of a drive until a node in it is
     * activated, and the port may have been empty then. The end of a load
     * activates all nodes.
     */
    bs = bdrv_open(s->image, NULL, options, BDRV_O_RDWR | BDRV_O_INACTIVE,
                   errp);
    if (!bs) {
        return false;
    }
    if (blk_insert_bs(s->blk, bs, errp) == 0 &&
        !runstate_check(RUN_STATE_INMIGRATE)) {
        bdrv_activate(bs, errp);
    }
    bdrv_unref(bs);
    if (*errp) {
        return false;
    }
    /*
     * The stick gets its power: "power on" is the first SCSI sense. The disk
     * also learns its size here, which is not in a saved machine.
     */
    device_cold_reset(DEVICE(s->usb));
    return true;
}

static bool stick_plug(Ad5mUsbStick *s, Error **errp)
{
    ERRP_GUARD();

    if (stick_open(s, errp)) {
        usb_device_attach(s->usb, errp);
    }
    if (*errp) {
        stick_pull(s);
        return false;
    }
    s->plugged = true;
    stick_show(s);
    return true;
}

static void stick_command(Notifier *n, void *data)
{
    Ad5mUsbStick *s = container_of(n, Ad5mUsbStick, command);
    const Ad5mCmdRecord *cmd = data;
    Error *err = NULL;

    if (cmd->op == AD5M_CMD_INPUT && (cmd->arg0 & AD5M_IN_USB_STICK) &&
        !object_property_set_bool(OBJECT(s), "plugged", cmd->arg1, &err)) {
        error_report_err(err);
    }
}

static bool stick_state_needed(void *opaque)
{
    return AD5M_USB_STICK(opaque)->plugged;
}

typedef struct StickOpen {
    Ad5mUsbStick *s;
    Coroutine *co;
    Error *err;
} StickOpen;

static void stick_open_bh(void *opaque)
{
    StickOpen *o = opaque;

    stick_open(o->s, &o->err);
    aio_co_wake(o->co);
}

static int stick_post_load(void *opaque, int version_id)
{
    Ad5mUsbStick *s = opaque;
    StickOpen o = { .s = s };

    if (blk_bs(s->blk)) {
        /* It was in before the load. */
    } else if (qemu_in_coroutine()) {
        /* -incoming loads in one, where no image can be opened. */
        o.co = qemu_coroutine_self();
        aio_bh_schedule_oneshot(qemu_get_aio_context(), stick_open_bh, &o);
        qemu_coroutine_yield();
    } else {
        stick_open(s, &o.err);
    }
    if (o.err) {
        error_report_err(o.err);
        return -EINVAL;
    }
    stick_show(s);
    return 0;
}

/*
 * Only while plugged. Loaded before usb-storage and its disk: a new medium
 * changes their state. The digest leaves it out, see migration/savevm.c.
 * Registered after all devices, because the digest covers the numbers of the
 * other sections.
 */
static const VMStateDescription vmstate_stick = {
    .name = TYPE_AD5M_USB_STICK,
    .version_id = 1,
    .minimum_version_id = 1,
    .priority = MIG_PRI_BACKEND,
    .needed = stick_state_needed,
    .post_load = stick_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_BOOL(plugged, Ad5mUsbStick),
        VMSTATE_END_OF_LIST()
    },
};

static void stick_machine_done(Notifier *n, void *data)
{
    vmstate_register(NULL, 0, &vmstate_stick,
                     container_of(n, Ad5mUsbStick, machine_done));
}

static void stick_realize(DeviceState *dev, Error **errp)
{
    Ad5mUsbStick *s = AD5M_USB_STICK(dev);
    BlockDriverState *blank;
    QDict *options;
    USBDevice *usb;
    bool ok;

    if (!s->bus) {
        error_setg(errp, "ad5m-usb-stick: no USB bus");
        return;
    }
    s->blk = blk_new(qemu_get_aio_context(), BLK_PERM_ALL, BLK_PERM_ALL);
    /* An empty drive at this point would make the disk write-protected. */
    options = qdict_new();
    qdict_put_str(options, "driver", "null-co");
    blank = bdrv_open(NULL, NULL, options, BDRV_O_RDWR, errp);
    if (!blank) {
        return;
    }
    blk_insert_bs(s->blk, blank, &error_abort);
    bdrv_unref(blank);
    /*
     * The "drive" property is set by name. The name goes again below:
     * drive_check_orphaned() takes every named backend for a -drive.
     */
    if (!monitor_add_blk(s->blk, "usb-stick", errp)) {
        return;
    }
    usb = USB_DEVICE(qdev_new("usb-storage"));
    object_property_add_child(OBJECT(s), "storage", OBJECT(usb));
    qdev_prop_set_bit(DEVICE(usb), "removable", true);
    /* For the last free port QEMU adds a full-speed hub unless it is named. */
    qdev_prop_set_string(DEVICE(usb), "port", "1");
    ok = qdev_prop_set_drive_err(DEVICE(usb), "drive", s->blk, errp) &&
         usb_realize_and_unref(usb, s->bus, errp);
    monitor_remove_blk(s->blk);
    if (!ok) {
        return;
    }
    s->usb = usb;
    /* Realizing attached it. The machine reset clears the port's trace. */
    usb_device_detach(usb);
    blk_remove_bs(s->blk);
    s->command.notify = stick_command;
    ad5m_twin_add_command_notifier(&s->command);
    s->machine_done.notify = stick_machine_done;
    qemu_add_machine_init_done_notifier(&s->machine_done);
    if (s->plugged) {
        s->plugged = false;
        stick_plug(s, errp);
    }
}

static char *stick_get_image(Object *obj, Error **errp)
{
    return g_strdup(AD5M_USB_STICK(obj)->image ?: "");
}

static void stick_set_image(Object *obj, const char *value, Error **errp)
{
    Ad5mUsbStick *s = AD5M_USB_STICK(obj);

    g_free(s->image);
    s->image = g_strdup(value);
}

static bool stick_get_plugged(Object *obj, Error **errp)
{
    return AD5M_USB_STICK(obj)->plugged;
}

static void stick_set_plugged(Object *obj, bool value, Error **errp)
{
    Ad5mUsbStick *s = AD5M_USB_STICK(obj);

    if (!s->usb) {
        s->plugged = value;
    } else if (value && !s->plugged) {
        stick_plug(s, errp);
    } else if (!value && s->plugged) {
        stick_pull(s);
    }
}

static void stick_finalize(Object *obj)
{
    g_free(AD5M_USB_STICK(obj)->image);
}

static void stick_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);

    /* Attachment and transfers are in the state of usb-storage. */
    dc->realize = stick_realize;
    dc->user_creatable = false;
    object_class_property_add_str(oc, "image", stick_get_image,
                                  stick_set_image);
    object_class_property_add_bool(oc, "plugged", stick_get_plugged,
                                   stick_set_plugged);
}

void ad5m_usb_stick_create(Object *parent, DeviceState *host, Error **errp)
{
    DeviceState *dev = qdev_new(TYPE_AD5M_USB_STICK);
    BusState *bus = QLIST_FIRST(&host->child_bus);

    AD5M_USB_STICK(dev)->bus = bus ? USB_BUS(bus) : NULL;
    object_property_add_child(parent, "usb-stick", OBJECT(dev));
    qdev_realize_and_unref(dev, NULL, errp);
}

static const TypeInfo stick_types[] = {
    {
        .name = TYPE_AD5M_USB_STICK,
        .parent = TYPE_DEVICE,
        .instance_size = sizeof(Ad5mUsbStick),
        .instance_finalize = stick_finalize,
        .class_init = stick_class_init,
    },
};

DEFINE_TYPES(stick_types)
