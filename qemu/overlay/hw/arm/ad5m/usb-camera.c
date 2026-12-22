/*
 * The chamber camera: a USB Video Class 1.00 device that sends MJPEG pictures
 * supplied by the host.
 *
 * The printer has "U0AS01A-0" (ab20:1276), bound by uvcvideo (boot logs of a
 * printer). firmwareExe asks for MJPG, 640x480, 15 pictures per second
 * (InputCamera::setCameraFrameFormat(), setCameraCaptureFps()), so that is the
 * only size here. Differences from the real camera:
 *   - The video endpoint is bulk. An isochronous one, which the real camera
 *     probably has, keeps the 1 kHz frame timer of the EHCI model busy even
 *     when there is no new picture. Here a transfer waits for the picture.
 *   - No picture controls, no extension units, no other sizes.
 *   - It is on USB0. On the printer it is on the high-speed hub of USB1; QEMU
 *     has a full-speed hub only.
 *
 * Properties, usable while the machine runs
 *   frame      write only: name of a JPEG file, read at once
 *   streaming  read only: the guest is capturing
 *   wanted     read only: the next picture is due and not there yet
 *   attached   the plug is in
 *   max-rate   pictures per second of virtual time, at most; 1 if not set
 *
 * The guest sets the pace: a picture is due one interval of virtual time
 * after the one before. The interval is what the driver committed, or
 * 1/max-rate if that is longer. A picture is sent once. If the host has none,
 * the stream waits, and select() in the guest times out and tries again.
 *
 * Requests and descriptors: USB Device Class Definition for Video Devices
 * 1.0, and the BSP driver drivers/media/usb/uvc.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qapi/error.h"
#include "qemu/bswap.h"
#include "qemu/module.h"
#include "qemu/timer.h"
#include "hw/core/qdev-properties.h"
#include "hw/usb/usb.h"
#include "migration/vmstate.h"
#include "qapi/visitor.h"
#include "../../usb/desc.h"
#include "usb-camera.h"
#include "usb-camera-jpeg.h"

OBJECT_DECLARE_SIMPLE_TYPE(Ad5mUsbCamera, AD5M_USB_CAMERA)

#define USB_CLASS_VIDEO 0x0e

#define WIDTH           640
#define HEIGHT          480
#define MAX_FRAME       (WIDTH * HEIGHT * 2)
/* One transfer of the Linux driver: UVC_MAX_PACKETS of 512 bytes. */
#define MAX_PAYLOAD     (32 * 512)

#define IF_CONTROL      0
#define IF_STREAMING    1
#define EP_VIDEO        1

/* Entity numbers. The first two are those of the real camera. */
#define ID_CAMERA       1
#define ID_PROCESSING   2
#define ID_OUTPUT       5

/* Class requests and the selectors of the streaming interface */
#define SET_CUR         0x01
#define GET_CUR         0x81
#define GET_MIN         0x82
#define GET_MAX         0x83
#define GET_LEN         0x85
#define GET_INFO        0x86
#define GET_DEF         0x87
#define VS_PROBE        1
#define VS_COMMIT       2
#define PROBE_LEN       26

/* Payload header */
#define HEADER_LEN      2
#define HEADER_FID      0x01
#define HEADER_EOF      0x02
#define HEADER_EOH      0x80

#define U16(x)          ((x) & 0xff), (((x) >> 8) & 0xff)
#define U32(x)          U16(x), U16((x) >> 16)

/* Picture intervals in units of 100 ns: 30, 20, 15, 10 and 5 per second */
static const uint32_t intervals[] = {
    333333, 500000, 666666, 1000000, 2000000,
};
#define DEFAULT_INTERVAL 666666

struct Ad5mUsbCamera {
    USBDevice parent_obj;

    QEMUTimer *timer;           /* next picture */
    USBPacket *packet;          /* waits for data */

    uint8_t *host;              /* newest picture, NULL once it is sent */
    uint32_t host_len;
    uint8_t *tx;                /* picture on its way, NULL between two */
    uint32_t tx_len;
    uint32_t tx_pos;
    uint32_t payload_left;      /* header included */
    uint32_t payload_len;
    uint32_t interval;          /* committed */
    uint32_t probe_interval;
    int64_t due_ns;             /* of the next picture */
    uint32_t max_rate;
    bool streaming;
    bool end_short;             /* a zero-length packet ends the payload */
    uint8_t fid;
};

enum {
    STR_PRODUCT = 1,
};

static const USBDescStrings camera_strings = {
    [STR_PRODUCT] = "U0AS01A-0",
};

static const uint8_t vc_header[] = {
    13, USB_DT_CS_INTERFACE, 0x01,
    U16(0x0100),                /* bcdUVC */
    U16(13 + 18 + 11 + 9),      /* wTotalLength */
    U32(48000000),              /* dwClockFrequency, not used */
    1, IF_STREAMING,
};

static const uint8_t vc_camera[] = {
    18, USB_DT_CS_INTERFACE, 0x02,
    ID_CAMERA, U16(0x0201), 0, 0,
    U16(0), U16(0), U16(0),     /* focal lengths */
    3, 0, 0, 0,                 /* bmControls */
};

static const uint8_t vc_processing[] = {
    11, USB_DT_CS_INTERFACE, 0x05,
    ID_PROCESSING, ID_CAMERA, U16(0),
    2, 0, 0,                    /* bmControls */
    0,
};

static const uint8_t vc_output[] = {
    9, USB_DT_CS_INTERFACE, 0x03,
    ID_OUTPUT, U16(0x0101), 0, ID_PROCESSING, 0,
};

#define FRAME_LEN       (26 + 4 * 5)

static const uint8_t vs_header[] = {
    14, USB_DT_CS_INTERFACE, 0x01,
    1,                          /* formats */
    U16(14 + 11 + FRAME_LEN + 6),
    USB_DIR_IN | EP_VIDEO,
    0, ID_OUTPUT, 0, 0, 0, 1, 0,
};

static const uint8_t vs_format[] = {
    11, USB_DT_CS_INTERFACE, 0x06,
    1, 1, 0, 1, 0, 0, 0, 0,
};

static const uint8_t vs_frame[] = {
    FRAME_LEN, USB_DT_CS_INTERFACE, 0x07,
    1, 0, U16(WIDTH), U16(HEIGHT),
    U32(MAX_FRAME * 8 * 5), U32(MAX_FRAME * 8 * 30),
    U32(MAX_FRAME), U32(DEFAULT_INTERVAL),
    5, U32(333333), U32(500000), U32(666666), U32(1000000), U32(2000000),
};
QEMU_BUILD_BUG_ON(sizeof(vs_frame) != FRAME_LEN);
QEMU_BUILD_BUG_ON(ARRAY_SIZE(intervals) != 5);

static const uint8_t vs_color[] = {
    6, USB_DT_CS_INTERFACE, 0x0d,
    1, 1, 4,                    /* BT.709, BT.709, SMPTE 170M: JFIF */
};

static const USBDescIface camera_ifaces[] = {
    {
        .bInterfaceNumber = IF_CONTROL,
        .bInterfaceClass = USB_CLASS_VIDEO,
        .bInterfaceSubClass = 1,
        .ndesc = 4,
        .descs = (USBDescOther[]) {
            { .data = vc_header },
            { .data = vc_camera },
            { .data = vc_processing },
            { .data = vc_output },
        },
    }, {
        .bInterfaceNumber = IF_STREAMING,
        .bInterfaceClass = USB_CLASS_VIDEO,
        .bInterfaceSubClass = 2,
        .ndesc = 4,
        .descs = (USBDescOther[]) {
            { .data = vs_header },
            { .data = vs_format },
            { .data = vs_frame },
            { .data = vs_color },
        },
        .bNumEndpoints = 1,
        .eps = (USBDescEndpoint[]) {
            {
                .bEndpointAddress = USB_DIR_IN | EP_VIDEO,
                .bmAttributes = USB_ENDPOINT_XFER_BULK,
                .wMaxPacketSize = 512,
            },
        },
    },
};

static const USBDescDevice camera_device = {
    .bcdUSB = 0x0200,
    .bDeviceClass = 0xef,       /* interface association */
    .bDeviceSubClass = 2,
    .bDeviceProtocol = 1,
    .bMaxPacketSize0 = 64,
    .bNumConfigurations = 1,
    .confs = (USBDescConfig[]) {
        {
            .bNumInterfaces = 2,
            .bConfigurationValue = 1,
            .bmAttributes = USB_CFG_ATT_ONE,
            .bMaxPower = 250,
            .nif_groups = 1,
            .if_groups = &(const USBDescIfaceAssoc) {
                .bFirstInterface = IF_CONTROL,
                .bInterfaceCount = 2,
                .bFunctionClass = USB_CLASS_VIDEO,
                .bFunctionSubClass = 3,
                .nif = ARRAY_SIZE(camera_ifaces),
                .ifs = camera_ifaces,
            },
        },
    },
};

static const USBDesc camera_desc = {
    .id = {
        .idVendor = 0xab20,
        .idProduct = 0x1276,
        .bcdDevice = 0x0100,    /* guess */
        .iProduct = STR_PRODUCT,
    },
    .high = &camera_device,
    .str = camera_strings,
};

static bool camera_due(Ad5mUsbCamera *s)
{
    /* Unplugged, it keeps the stream until the reset at the next attach. */
    return s->streaming && USB_DEVICE(s)->attached &&
           qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) >= s->due_ns;
}

static bool camera_wanted(Ad5mUsbCamera *s)
{
    return !s->host && camera_due(s);
}

/* Begin the next picture if it is there and due. */
static bool camera_begin(Ad5mUsbCamera *s)
{
    int64_t now = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
    int64_t interval = MAX(s->interval * 100LL,
                           NANOSECONDS_PER_SECOND / s->max_rate);

    if (!s->streaming || !s->host) {
        return false;
    }
    if (!camera_due(s)) {
        timer_mod(s->timer, s->due_ns);
        return false;
    }
    s->tx = g_steal_pointer(&s->host);
    s->tx_len = s->host_len;
    s->host_len = 0;
    s->tx_pos = 0;
    s->fid ^= HEADER_FID;
    /* A small delay of the host does not lower the rate. */
    s->due_ns = now - s->due_ns < interval ? s->due_ns + interval
                                           : now + interval;
    return true;
}

static void camera_end(Ad5mUsbCamera *s)
{
    g_clear_pointer(&s->tx, g_free);
    s->tx_len = 0;
    s->tx_pos = 0;
    s->payload_left = 0;
}

/* Put what is there into p. False: nothing to send now. */
static bool camera_fill(Ad5mUsbCamera *s, USBPacket *p)
{
    size_t room = usb_packet_size(p);
    uint32_t n;

    if (s->end_short) {
        s->end_short = false;
        return true;
    }
    if (!s->tx && !camera_begin(s)) {
        return false;
    }
    if (!s->payload_left) {
        uint32_t left = s->tx_len - s->tx_pos;
        uint8_t header[HEADER_LEN] = { HEADER_LEN, HEADER_EOH | s->fid };

        if (room < HEADER_LEN) {
            p->status = USB_RET_BABBLE;
            return true;
        }
        s->payload_len = MIN(HEADER_LEN + left, MAX_PAYLOAD);
        s->payload_left = s->payload_len - HEADER_LEN;
        if (s->payload_left == left) {
            header[1] |= HEADER_EOF;
        }
        usb_packet_copy(p, header, HEADER_LEN);
        room -= HEADER_LEN;
    }
    n = MIN(room, s->payload_left);
    usb_packet_copy(p, s->tx + s->tx_pos, n);
    s->tx_pos += n;
    s->payload_left -= n;
    /* The driver takes a short transfer or a full payload as the end. */
    s->end_short = !s->payload_left && n == room &&
                   s->payload_len < MAX_PAYLOAD;
    if (s->tx_pos == s->tx_len) {
        camera_end(s);
    }
    return true;
}

static void camera_kick(void *opaque)
{
    Ad5mUsbCamera *s = opaque;
    USBPacket *p = s->packet;

    if (p) {
        p->status = USB_RET_SUCCESS;
        if (camera_fill(s, p)) {
            s->packet = NULL;
            /* Runs the queued packets too, through camera_data(). */
            usb_packet_complete(USB_DEVICE(s), p);
        } else {
            p->status = USB_RET_ASYNC;
        }
    }
}

static void camera_stop(Ad5mUsbCamera *s)
{
    s->streaming = false;
    s->end_short = false;
    timer_del(s->timer);
    camera_end(s);
    g_clear_pointer(&s->host, g_free);
    s->host_len = 0;
}

static void camera_start(Ad5mUsbCamera *s)
{
    camera_stop(s);
    s->interval = s->probe_interval;
    s->streaming = true;
    s->due_ns = qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL);
}

static void camera_data(USBDevice *dev, USBPacket *p)
{
    Ad5mUsbCamera *s = AD5M_USB_CAMERA(dev);

    if (p->pid != USB_TOKEN_IN || p->ep->nr != EP_VIDEO) {
        p->status = USB_RET_STALL;
    } else if (!camera_fill(s, p)) {
        s->packet = p;
        p->status = USB_RET_ASYNC;
    }
}

static void camera_cancel(USBDevice *dev, USBPacket *p)
{
    Ad5mUsbCamera *s = AD5M_USB_CAMERA(dev);

    if (s->packet == p) {
        s->packet = NULL;
    }
}

static void camera_probe(uint8_t *data, uint32_t interval)
{
    memset(data, 0, PROBE_LEN);
    data[2] = 1;                                /* bFormatIndex */
    data[3] = 1;                                /* bFrameIndex */
    stl_le_p(data + 4, interval);
    stl_le_p(data + 18, MAX_FRAME);
    stl_le_p(data + 22, MAX_PAYLOAD);
}

/* The fastest rate that is not above the one asked for. */
static uint32_t camera_interval(uint32_t want)
{
    int i = 0;

    while (i < ARRAY_SIZE(intervals) - 1 && intervals[i] < want) {
        i++;
    }
    return intervals[i];
}

static bool camera_stream_control(Ad5mUsbCamera *s, USBPacket *p, int request,
                                  int selector, int length, uint8_t *data)
{
    uint8_t reply[PROBE_LEN];
    int len = PROBE_LEN;

    if (selector != VS_PROBE && selector != VS_COMMIT) {
        return false;
    }
    if (request == (ClassInterfaceOutRequest | SET_CUR)) {
        if (length < 8) {
            return false;
        }
        s->probe_interval = camera_interval(ldl_le_p(data + 4));
        if (selector == VS_COMMIT) {
            camera_start(s);
        }
        return true;
    }
    switch (request) {
    case ClassInterfaceRequest | GET_CUR:
        camera_probe(reply, selector == VS_COMMIT ? s->interval
                                                  : s->probe_interval);
        break;
    case ClassInterfaceRequest | GET_MIN:
        camera_probe(reply, intervals[0]);
        break;
    case ClassInterfaceRequest | GET_MAX:
        camera_probe(reply, intervals[ARRAY_SIZE(intervals) - 1]);
        break;
    case ClassInterfaceRequest | GET_DEF:
        camera_probe(reply, DEFAULT_INTERVAL);
        break;
    case ClassInterfaceRequest | GET_LEN:
        stw_le_p(reply, PROBE_LEN);
        len = 2;
        break;
    case ClassInterfaceRequest | GET_INFO:
        reply[0] = 3;                           /* GET and SET */
        len = 1;
        break;
    default:
        return false;
    }
    p->actual_length = MIN(len, length);
    memcpy(data, reply, p->actual_length);
    return true;
}

static void camera_control(USBDevice *dev, USBPacket *p, int request,
                           int value, int index, int length, uint8_t *data)
{
    Ad5mUsbCamera *s = AD5M_USB_CAMERA(dev);

    if (usb_desc_handle_control(dev, p, request, value, index, length,
                                data) >= 0) {
        return;
    }
    if (request == (EndpointOutRequest | USB_REQ_CLEAR_FEATURE) &&
        index == (USB_DIR_IN | EP_VIDEO)) {
        /* How uvc_video_stop_streaming() ends a stream on a bulk endpoint. */
        camera_stop(s);
        return;
    }
    if (index == IF_STREAMING &&
        camera_stream_control(s, p, request, value >> 8, length, data)) {
        return;
    }
    p->status = USB_RET_STALL;
}

static void camera_set_interface(USBDevice *dev, int iface, int old, int new)
{
    if (iface == IF_STREAMING) {
        camera_stop(AD5M_USB_CAMERA(dev));
    }
}

static void camera_reset(USBDevice *dev)
{
    Ad5mUsbCamera *s = AD5M_USB_CAMERA(dev);

    camera_stop(s);
    s->interval = DEFAULT_INTERVAL;
    s->probe_interval = DEFAULT_INTERVAL;
    s->fid = 0;
}

static bool camera_show(Ad5mUsbCamera *s, const void *jpeg, size_t len,
                        Error **errp)
{
    unsigned w, h;

    if (len > MAX_FRAME) {
        error_setg(errp, "ad5m-usb-camera: picture of %zu bytes, limit %d",
                   len, MAX_FRAME);
        return false;
    }
    if (!ad5m_jpeg_size(jpeg, len, &w, &h)) {
        error_setg(errp, "ad5m-usb-camera: not a complete JPEG file");
        return false;
    }
    if (w != WIDTH || h != HEIGHT) {
        error_setg(errp, "ad5m-usb-camera: picture is %ux%u, not %dx%d",
                   w, h, WIDTH, HEIGHT);
        return false;
    }
    if (!s->streaming) {
        return true;
    }
    g_free(s->host);
    s->host = g_memdup2(jpeg, len);
    s->host_len = len;
    camera_kick(s);
    return true;
}

static Ad5mUsbCamera *camera_get(void)
{
    return AD5M_USB_CAMERA(object_resolve_path("/machine/usb-camera", NULL));
}

bool ad5m_usb_camera_frame(const void *jpeg, size_t len, Error **errp)
{
    return camera_show(camera_get(), jpeg, len, errp);
}

bool ad5m_usb_camera_wanted(void)
{
    return camera_wanted(camera_get());
}

static void camera_set_frame(Object *obj, const char *value, Error **errp)
{
    g_autofree char *data = NULL;
    g_autoptr(GError) err = NULL;
    gsize len;

    if (!g_file_get_contents(value, &data, &len, &err)) {
        error_setg(errp, "ad5m-usb-camera: %s", err->message);
        return;
    }
    camera_show(AD5M_USB_CAMERA(obj), data, len, errp);
}

static bool camera_get_streaming(Object *obj, Error **errp)
{
    return AD5M_USB_CAMERA(obj)->streaming;
}

static bool camera_get_wanted(Object *obj, Error **errp)
{
    return camera_wanted(AD5M_USB_CAMERA(obj));
}

static void camera_get_rate(Object *obj, Visitor *v, const char *name,
                            void *opaque, Error **errp)
{
    visit_type_uint32(v, name, &AD5M_USB_CAMERA(obj)->max_rate, errp);
}

static void camera_set_rate(Object *obj, Visitor *v, const char *name,
                            void *opaque, Error **errp)
{
    uint32_t rate;

    if (!visit_type_uint32(v, name, &rate, errp)) {
        return;
    }
    if (rate < 1 || rate > 30) {
        error_setg(errp, "ad5m-usb-camera: max-rate must be 1 to 30");
        return;
    }
    AD5M_USB_CAMERA(obj)->max_rate = rate;
}

static void camera_realize(USBDevice *dev, Error **errp)
{
    usb_desc_init(dev);
}

static void camera_init(Object *obj)
{
    Ad5mUsbCamera *s = AD5M_USB_CAMERA(obj);

    s->timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, camera_kick, s);
    s->interval = DEFAULT_INTERVAL;
    s->probe_interval = DEFAULT_INTERVAL;
    s->max_rate = 1;
}

static void camera_finalize(Object *obj)
{
    Ad5mUsbCamera *s = AD5M_USB_CAMERA(obj);

    timer_free(s->timer);
    g_free(s->host);
    g_free(s->tx);
}

static int camera_pre_load(void *opaque)
{
    Ad5mUsbCamera *s = opaque;

    /* The buffers are allocated again. */
    g_clear_pointer(&s->host, g_free);
    g_clear_pointer(&s->tx, g_free);
    s->host_len = 0;
    s->tx_len = 0;
    return 0;
}

static int camera_post_load(void *opaque, int version_id)
{
    Ad5mUsbCamera *s = opaque;

    if (s->host_len > MAX_FRAME || s->tx_len > MAX_FRAME ||
        s->tx_pos > s->tx_len || s->payload_left > s->tx_len - s->tx_pos) {
        return -EINVAL;
    }
    /* A zero-length buffer comes back as an allocation. */
    if (!s->host_len) {
        g_clear_pointer(&s->host, g_free);
    }
    if (!s->tx_len) {
        g_clear_pointer(&s->tx, g_free);
    }
    return 0;
}

/* The host controller submits a waiting packet again after loading. */
static const VMStateDescription vmstate_camera = {
    .name = TYPE_AD5M_USB_CAMERA,
    .version_id = 1,
    .minimum_version_id = 1,
    .pre_load = camera_pre_load,
    .post_load = camera_post_load,
    .fields = (const VMStateField[]) {
        VMSTATE_USB_DEVICE(parent_obj, Ad5mUsbCamera),
        VMSTATE_TIMER_PTR(timer, Ad5mUsbCamera),
        VMSTATE_UINT32(host_len, Ad5mUsbCamera),
        VMSTATE_VBUFFER_ALLOC_UINT32(host, Ad5mUsbCamera, 0, NULL, host_len),
        VMSTATE_UINT32(tx_len, Ad5mUsbCamera),
        VMSTATE_VBUFFER_ALLOC_UINT32(tx, Ad5mUsbCamera, 0, NULL, tx_len),
        VMSTATE_UINT32(tx_pos, Ad5mUsbCamera),
        VMSTATE_UINT32(payload_left, Ad5mUsbCamera),
        VMSTATE_UINT32(payload_len, Ad5mUsbCamera),
        VMSTATE_UINT32(interval, Ad5mUsbCamera),
        VMSTATE_UINT32(probe_interval, Ad5mUsbCamera),
        VMSTATE_INT64(due_ns, Ad5mUsbCamera),
        VMSTATE_BOOL(streaming, Ad5mUsbCamera),
        VMSTATE_BOOL(end_short, Ad5mUsbCamera),
        VMSTATE_UINT8(fid, Ad5mUsbCamera),
        VMSTATE_END_OF_LIST()
    },
};

static void camera_class_init(ObjectClass *oc, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(oc);
    USBDeviceClass *uc = USB_DEVICE_CLASS(oc);

    dc->vmsd = &vmstate_camera;
    dc->user_creatable = false;
    uc->product_desc = "AD5M chamber camera";
    uc->usb_desc = &camera_desc;
    uc->attached_settable = true;
    uc->realize = camera_realize;
    uc->handle_attach = usb_desc_attach;
    uc->handle_reset = camera_reset;
    uc->handle_control = camera_control;
    uc->handle_data = camera_data;
    uc->cancel_packet = camera_cancel;
    uc->set_interface = camera_set_interface;
    object_class_property_add_str(oc, "frame", NULL, camera_set_frame);
    object_class_property_add_bool(oc, "streaming", camera_get_streaming,
                                   NULL);
    object_class_property_add_bool(oc, "wanted", camera_get_wanted, NULL);
    object_class_property_add(oc, "max-rate", "uint32", NULL,
                              camera_get_rate, camera_set_rate, NULL, NULL);
}

void ad5m_usb_camera_create(Object *parent, DeviceState *host, Error **errp)
{
    DeviceState *dev = qdev_new(TYPE_AD5M_USB_CAMERA);

    object_property_add_child(parent, "usb-camera", OBJECT(dev));
    /* For the last free port QEMU adds a full-speed hub unless it is named. */
    qdev_prop_set_string(dev, "port", "1");
    usb_realize_and_unref(USB_DEVICE(dev),
                          USB_BUS(QLIST_FIRST(&host->child_bus)), errp);
}

static const TypeInfo camera_types[] = {
    {
        .name = TYPE_AD5M_USB_CAMERA,
        .parent = TYPE_USB_DEVICE,
        .instance_size = sizeof(Ad5mUsbCamera),
        .instance_init = camera_init,
        .instance_finalize = camera_finalize,
        .class_init = camera_class_init,
    },
};

DEFINE_TYPES(camera_types)
