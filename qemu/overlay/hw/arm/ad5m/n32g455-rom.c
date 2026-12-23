/*
 * N32G455 boot ROM: the serial protocol only.
 *
 * No dump of the ROM is available. This model answers on USART1 in its place
 * while the core is stopped, as far as the stock flasher NationsCommand asks.
 * Frames and status codes come from that flasher: ISPCommand.cpp in
 * ad5m-decomp, lab/tools-rebrew/nationscommand.
 *
 *   request  aa 55 CMD1 CMD2 LEN16 PARAM32 DATA[LEN] XOR
 *   reply    aa 55 CMD1 CMD2 LEN16 DATA[LEN] CR1 CR2 XOR
 *   10 chip information    30 erase pages    31 program    32 check CRC
 *   50 reset
 *
 * CR1 is a0 for success and b0 for an error. Guessed: the version and the IDs
 * in the information reply, the reply to an unknown command, and that a bad
 * checksum gets no reply. Erase and program take no time beyond the bytes on
 * the wire. Not modelled: baud rate detection, CAN and USB, read and write
 * protection, the jump command.
 *
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
#include "qemu/osdep.h"
#include "qemu/bswap.h"
#include "qemu/log.h"
#include "qemu/module.h"
#include "qemu/units.h"
#include "hw/core/qdev-properties.h"
#include "migration/vmstate.h"
#include "n32g455.h"

#define PAGE_SIZE       0x800
#define HEAD_LEN        10
#define DATA_SKIP       16      /* 16 zero bytes precede the data of 31, 32 */
#define INFO_LEN        31
#define BYTE_NS         (10 * NANOSECONDS_PER_SECOND / 115200)

enum {
    CMD_INFO = 0x10,
    CMD_ERASE = 0x30,
    CMD_PROGRAM = 0x31,
    CMD_CHECK = 0x32,
    CMD_RESET = 0x50,
};

enum {
    OK = 0xa000,
    ERR = 0xb000,
    ERR_RANGE = 0xb034,
    ERR_ALIGN = 0xb035,
    ERR_LENGTH = 0xb036,
    ERR_PROGRAM = 0xb037,
    ERR_CRC = 0xb038,
};

/* CRC-32/MPEG-2 over little-endian words, as the CRC unit computes it. */
static uint32_t rom_crc(const uint8_t *p, uint32_t len)
{
    uint32_t crc = UINT32_MAX;
    int bit;

    for (; len >= 4; p += 4, len -= 4) {
        crc ^= ldl_le_p(p);
        for (bit = 0; bit < 32; bit++) {
            crc = crc << 1 ^ (crc >> 31 ? 0x04c11db7 : 0);
        }
    }
    return crc;
}

static bool rom_in_flash(uint32_t addr, uint32_t len)
{
    return addr >= N32_FLASH_BASE && len <= N32_FLASH_SIZE &&
           addr - N32_FLASH_BASE <= N32_FLASH_SIZE - len;
}

static uint32_t rom_erase(uint8_t *flash, uint32_t first, uint32_t count)
{
    if (first + count > N32_FLASH_SIZE / PAGE_SIZE) {
        return ERR_RANGE;
    }
    memset(flash + first * PAGE_SIZE, 0xff, count * PAGE_SIZE);
    return OK;
}

static uint32_t rom_program(uint8_t *flash, uint32_t addr, const uint8_t *data,
                            uint32_t len)
{
    uint32_t i;

    if (len < DATA_SKIP + 4 || (len - DATA_SKIP - 4) % 16) {
        return ERR_LENGTH;
    }
    data += DATA_SKIP;
    len -= DATA_SKIP + 4;
    if (addr % 16) {
        return ERR_ALIGN;
    }
    if (!rom_in_flash(addr, len)) {
        return ERR_RANGE;
    }
    if (rom_crc(data, len) != ldl_le_p(data + len)) {
        return ERR_CRC;
    }
    flash += addr - N32_FLASH_BASE;
    for (i = 0; i < len; i++) {
        /* Programming only clears bits. */
        flash[i] &= data[i];
        if (flash[i] != data[i]) {
            return ERR_PROGRAM;
        }
    }
    return OK;
}

static uint32_t rom_check(const uint8_t *flash, uint32_t crc,
                          const uint8_t *data, uint32_t len)
{
    uint32_t addr, size;

    if (len != DATA_SKIP + 8) {
        return ERR_LENGTH;
    }
    addr = ldl_le_p(data + DATA_SKIP);
    size = ldl_le_p(data + DATA_SKIP + 4);
    if (addr % 16) {
        return ERR_ALIGN;
    }
    if (size % 16 || size < PAGE_SIZE) {
        return ERR_LENGTH;
    }
    if (!rom_in_flash(addr, size)) {
        return ERR_RANGE;
    }
    return rom_crc(flash + addr - N32_FLASH_BASE, size) == crc ? OK : ERR_CRC;
}

/* Drops the code that was translated from the old contents. */
static void rom_flash_changed(N32RomState *s, uint32_t offset, uint32_t len)
{
    if (len) {
        memory_region_flush_rom_device(s->flash, offset, len);
    }
}

static void rom_execute(N32RomState *s, uint32_t len)
{
    uint8_t *flash = memory_region_get_ram_ptr(s->flash);
    const uint8_t *data = s->in + HEAD_LEN;
    uint32_t param = ldl_le_p(s->in + 6);
    uint32_t status = ERR, n = 0;
    uint8_t xor = 0;
    int i;

    memset(s->out, 0, sizeof(s->out));
    switch (s->in[2]) {
    case CMD_INFO:
        n = INFO_LEN;
        s->out[6 + 1] = 0x10;           /* guessed: V1.0; IDs read as 0 */
        status = OK;
        break;
    case CMD_ERASE:
        status = rom_erase(flash, param & 0xffff, param >> 16);
        if (status == OK) {
            rom_flash_changed(s, (param & 0xffff) * PAGE_SIZE,
                              (param >> 16) * PAGE_SIZE);
        }
        break;
    case CMD_PROGRAM:
        status = rom_program(flash, param, data, len);
        if (status == OK || status == ERR_PROGRAM) {
            rom_flash_changed(s, param - N32_FLASH_BASE, len - DATA_SKIP - 4);
        }
        break;
    case CMD_CHECK:
        status = rom_check(flash, param, data, len);
        break;
    case CMD_RESET:
        s->reset_after = true;
        status = OK;
        break;
    default:
        qemu_log_mask(LOG_UNIMP, "n32-rom: command 0x%x\n", s->in[2]);
        break;
    }
    memcpy(s->out, s->in, 4);
    stw_le_p(s->out + 4, n);
    stw_be_p(s->out + 6 + n, status);
    for (i = 0; i < 8 + n; i++) {
        xor ^= s->out[i];
    }
    s->out[8 + n] = xor;
    s->out_len = 9 + n;
    timer_mod(s->timer, qemu_clock_get_ns(QEMU_CLOCK_VIRTUAL) +
                        (HEAD_LEN + len + 1 + s->out_len) * BYTE_NS);
}

static void rom_reply(void *opaque)
{
    N32RomState *s = opaque;

    qemu_chr_fe_write_all(&s->usart->chr, s->out, s->out_len);
    if (s->reset_after) {
        s->reset_after = false;
        s->reset(s->reset_opaque);
    }
}

void n32_rom_receive(N32RomState *s, const uint8_t *buf, int size)
{
    uint32_t len;
    uint8_t xor;
    int i, j;

    for (i = 0; i < size; i++) {
        s->in[s->in_len++] = buf[i];
        if ((s->in_len == 1 && s->in[0] != 0xaa) ||
            (s->in_len == 2 && s->in[1] != 0x55)) {
            s->in_len = 0;
            continue;
        }
        if (s->in_len < HEAD_LEN) {
            continue;
        }
        len = lduw_le_p(s->in + 4);
        if (HEAD_LEN + len + 1 > sizeof(s->in)) {
            s->in_len = 0;
            continue;
        }
        if (s->in_len < HEAD_LEN + len + 1) {
            continue;
        }
        for (xor = 0, j = 0; j < s->in_len; j++) {
            xor ^= s->in[j];
        }
        s->in_len = 0;
        if (!xor) {
            rom_execute(s, len);
        }
    }
}

void n32_rom_run(N32RomState *s, bool on)
{
    s->active = on;
    s->in_len = 0;
    s->reset_after = false;
    timer_del(s->timer);
}

static void n32_rom_init(Object *obj)
{
    N32RomState *s = N32_ROM(obj);

    s->timer = timer_new_ns(QEMU_CLOCK_VIRTUAL, rom_reply, s);
}

static void n32_rom_finalize(Object *obj)
{
    timer_free(N32_ROM(obj)->timer);
}

static void n32_rom_reset(DeviceState *dev)
{
    n32_rom_run(N32_ROM(dev), false);
}

static const VMStateDescription n32_rom_vmstate = {
    .name = TYPE_N32_ROM,
    .version_id = 1,
    .minimum_version_id = 1,
    .fields = (const VMStateField[]) {
        VMSTATE_TIMER_PTR(timer, N32RomState),
        VMSTATE_BOOL(active, N32RomState),
        VMSTATE_BOOL(reset_after, N32RomState),
        VMSTATE_UINT32(in_len, N32RomState),
        VMSTATE_UINT32(out_len, N32RomState),
        VMSTATE_UINT8_ARRAY(in, N32RomState, N32_ROM_BUF),
        VMSTATE_UINT8_ARRAY(out, N32RomState, 64),
        VMSTATE_END_OF_LIST()
    }
};

static void n32_rom_class_init(ObjectClass *klass, const void *data)
{
    DeviceClass *dc = DEVICE_CLASS(klass);

    dc->vmsd = &n32_rom_vmstate;
    dc->user_creatable = false;
    device_class_set_legacy_reset(dc, n32_rom_reset);
}

static const TypeInfo n32_rom_info = {
    .name = TYPE_N32_ROM,
    .parent = TYPE_SYS_BUS_DEVICE,
    .instance_size = sizeof(N32RomState),
    .instance_init = n32_rom_init,
    .instance_finalize = n32_rom_finalize,
    .class_init = n32_rom_class_init,
};

static void n32_rom_register(void)
{
    type_register_static(&n32_rom_info);
}

type_init(n32_rom_register)
