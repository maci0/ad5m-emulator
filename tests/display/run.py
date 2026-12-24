#!/usr/bin/env python3
"""Register-level tests of the display, TWI and touch models over qtest.

Usage: tests/display/run.py [QEMU]     default build/native/qemu-system-arm

No guest code runs: registers are programmed directly and virtual time is
stepped, so results do not depend on host speed. Each test starts its own
QEMU; all run in parallel.
"""
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "tests/plant")]
import child
from twin import Twin

QEMU = sys.argv[1] if len(sys.argv) > 1 else ROOT / "build/native/qemu-system-arm"
TIMEOUT = 20
W, H = 800, 480

DRAM = 0x40000000
FB = 0x44000000
DE = 0x5000000
MIX = DE + 0x100000
BLD, VI, UI = MIX + 0x1000, MIX + 0x2000, MIX + 0x3000
LCD = 0x5461000
IOMMU = 0x2010000
TPADC = 0x2009C00
LOGO = 0x448EE000
PWM = 0x2000C00
GICD_PENDING = 0x3021200
FRAME_NS = 928 * 525 * 10**9 // 33_000_000


class Machine:
    def __init__(self, tmp, *args):
        self.tmp = Path(tmp)
        self.args = args
        self.twin = self.tmp / "twin.bin"
        servers = {}
        for name in ("qtest", "qmp"):
            servers[name] = socket.socket(socket.AF_UNIX)
            servers[name].bind(str(self.tmp / name))
            servers[name].listen(1)
            servers[name].settimeout(TIMEOUT)
        self.proc = child.start(
            [QEMU, "-M", f"ad5m,twin={self.twin}", "-display", "none",
             "-serial", "null", "-accel", "qtest",
             "-qtest", f"unix:{self.tmp}/qtest", "-qtest-log", "/dev/null",
             "-qmp", f"unix:{self.tmp}/qmp", *args],
            stdin=subprocess.DEVNULL)
        try:
            files = {}
            for name, srv in servers.items():
                conn, _ = srv.accept()
                conn.settimeout(TIMEOUT)
                files[name] = conn.makefile("rw", newline="\n")
            self.qt, self.qmpf = files["qtest"], files["qmp"]
            self.qmpf.readline()
            self.qmp("qmp_capabilities")
        except BaseException:
            self.close()
            raise

    def close(self):
        child.stop(self.proc, TIMEOUT)

    def cmd(self, line):
        self.qt.write(line + "\n")
        self.qt.flush()
        while True:
            reply = self.qt.readline().split()
            if not reply:
                raise RuntimeError("QEMU closed the qtest connection")
            if reply[0] == "IRQ":
                continue
            assert reply[0] == "OK", (line[:60], reply)
            return reply[1:]

    def qmp(self, command, **args):
        self.qmpf.write(json.dumps({"execute": command, "arguments": args}))
        self.qmpf.flush()
        while True:
            reply = json.loads(self.qmpf.readline())
            if "event" not in reply:
                assert "return" in reply, reply
                return reply["return"]

    def w(self, addr, value):
        self.cmd(f"writel {addr:#x} {value:#x}")

    def r(self, addr):
        return int(self.cmd(f"readl {addr:#x}")[0], 16)

    def put(self, addr, data):
        self.cmd(f"write {addr:#x} {len(data):#x} 0x{data.hex()}")

    def step(self, ns):
        self.cmd(f"clock_step {ns}")

    def frame(self, n=1):
        for _ in range(n):
            self.step(FRAME_NS)

    def screen(self):
        path = self.tmp / "shot.ppm"
        self.qmp("screendump", filename=str(path))
        magic, size, _, pixels = path.read_bytes().split(b"\n", 3)
        assert (magic, size) == (b"P6", b"800 480"), (magic, size)
        return pixels

    def fb_seq(self):
        """Published copy; step 5 ms first."""
        self.step(5_000_000)
        data = self.twin.read_bytes()
        state = struct.unpack_from("<I", data, 12)[0]
        # fb_seq is followed by seven uint32 up to the end of the state.
        src = (ROOT / "qemu/overlay/include/hw/ad5m/twin_state.h").read_text()
        assert "fb_seq;" in src
        return struct.unpack_from("<I", data, state + state_offset("fb_seq"))[0]

    def twin_fb(self):
        data = self.twin.read_bytes()
        off = struct.unpack_from("<I", data, 44)[0]
        return data[off:off + W * H * 4]

    # Panel and mixer as the stock kernel leaves them

    def tcon_on(self):
        self.w(LCD + 0x44, 0xF0000006)
        self.w(LCD + 0x48, (W - 1) << 16 | (H - 1))
        self.w(LCD + 0x4C, (928 - 1) << 16 | (88 - 1))
        self.w(LCD + 0x50, (525 * 2) << 16 | (35 - 1))
        self.w(LCD + 0x08, 0)
        self.w(LCD + 0x40, 1 << 31 | 31 << 4)
        self.w(LCD + 0x00, 1 << 31)

    def mixer_on(self, bg=0xFF000000):
        full = (H - 1) << 16 | (W - 1)
        self.w(MIX + 0x0C, full)
        self.w(BLD + 0x88, bg)
        self.w(BLD + 0x8C, full)
        self.w(BLD + 0x80, 0x0010)      # pipe 0 = VI, pipe 1 = UI
        for i in range(4):
            self.w(BLD + 0x90 + i * 4, 0x03010301)
        self.w(BLD + 0x04, 0xFF000000)
        self.w(BLD + 0x08, full)
        self.w(BLD + 0x18, full)
        self.w(MIX + 0x00, 1)

    def pipes(self, vi, ui):
        self.w(BLD, 1 | vi << 8 | ui << 9)

    def ui_layer(self, base, pitch, w=W, h=H, x=0, y=0, attr=0xFF000001, n=0):
        r = UI + n * 0x20
        self.w(r, attr)
        self.w(r + 4, (h - 1) << 16 | (w - 1))
        self.w(r + 8, y << 16 | x)
        self.w(r + 12, pitch)
        self.w(r + 16, base)
        self.w(UI + 0x88, (H - 1) << 16 | (W - 1))

    def commit(self):
        self.w(MIX + 8, 1)


def state_offset(field):
    """Offset of a uint32 field, from the C declaration (natural alignment)."""
    text = (ROOT / "qemu/overlay/include/hw/ad5m/twin_state.h").read_text()
    body = text.split("typedef struct Ad5mTwinState {")[1].split("}")[0]
    sizes = {"uint32_t": 4, "uint64_t": 8, "int64_t": 8, "float": 4, "double": 8}
    off = 0
    for line in body.splitlines():
        words = line.split(";")[0].split()
        if not words or words[0] not in sizes:
            continue
        size = sizes[words[0]]
        name, _, count = words[1].partition("[")
        off = (off + size - 1) // size * size
        if name == field:
            return off
        off += size * (int(count.rstrip("]")) if count else 1)
    raise KeyError(field)


def rgb(pixels, x, y):
    i = (y * W + x) * 3
    return pixels[i] << 16 | pixels[i + 1] << 8 | pixels[i + 2]


def eq(got, want, what):
    if got != want:
        show = [f"{v:#x}" if isinstance(v, int) else v for v in (got, want)]
        raise AssertionError(f"{what}: got {show[0]}, want {show[1]}")


def pattern(w, h, seed=0):
    return b"".join(
        struct.pack("<I", 0xFF000000 | (x & 0xFF) << 16 | (y & 0xFF) << 8 |
                    (x * 7 + y * 3 + seed & 0xFF))
        for y in range(h) for x in range(w))


def rgb_of(argb):
    out = bytearray(len(argb) // 4 * 3)
    out[0::3], out[1::3], out[2::3] = argb[2::4], argb[1::4], argb[0::4]
    return bytes(out)


def test_argb_commit_and_pan(m):
    a, b = pattern(W, H), pattern(W, H, 99)
    m.put(FB, a + b)
    m.tcon_on()
    m.mixer_on()
    m.pipes(0, 1)
    m.ui_layer(FB, W * 4)
    m.frame(2)
    eq(rgb(m.screen(), 5, 5), 0, "nothing shows before the commit")
    m.commit()
    m.frame(2)
    eq(m.r(MIX + 8), 0, "commit bit clears itself")
    eq(m.screen() == rgb_of(a), True, "first buffer")
    m.w(UI + 16, FB + W * H * 4)
    m.frame(2)
    eq(m.screen() == rgb_of(a), True, "address change waits for commit")
    m.commit()
    m.frame(2)
    eq(m.screen() == rgb_of(b), True, "second buffer after panning")


def test_dirty_rows_and_sequence(m):
    m.tcon_on()
    m.mixer_on()
    m.pipes(0, 1)
    m.ui_layer(FB, W * 4)
    m.put(FB, pattern(W, H))
    m.commit()
    m.frame(3)
    seq = m.fb_seq()
    m.frame(10)
    eq(m.fb_seq(), seq, "idle frames are not composed")
    m.put(FB + 100 * W * 4 + 40, struct.pack("<I", 0xFF123456))
    m.frame(2)
    eq(m.fb_seq(), seq + 1, "one write, one frame")
    eq(rgb(m.screen(), 10, 100), 0x123456, "written pixel")
    eq(struct.unpack_from("<I", m.twin_fb(), (100 * W + 10) * 4)[0],
       0xFF123456, "twin framebuffer")
    m.put(FB + 100 * W * 4 + 40, struct.pack("<I", 0xFF123456))
    m.frame(2)
    eq(m.fb_seq(), seq + 1, "the same pixels again are no new frame")
    # Every KiB of a page counts: the dirty bitmap is finer than the DE's pages.
    for kib in range(8):
        m.put(FB + 0x20000 + kib * 1024, struct.pack("<I", 0xFF654321))
        m.frame(2)
        i = 0x20000 // 4 + kib * 256
        eq(rgb(m.screen(), i % W, i // W), 0x654321, f"write at {kib} KiB")


def test_dram_traffic(m):
    first, size = (FB - DRAM) >> 15, W * H * 4
    m.tcon_on()
    m.mixer_on()
    m.pipes(0, 1)
    m.ui_layer(FB, W * 4)
    m.put(FB, pattern(W, H))
    m.commit()
    twin = Twin(str(m.twin))
    m.frame(4)
    before = twin.dram()
    eq(sorted(before), list(range(first, first + (size + 32767) // 32768)),
       "blocks of the framebuffer")
    m.frame(5)
    eq(twin.dram(), {i: n + 5 for i, n in before.items()},
       "once per frame, also without a change")
    m.w(MIX, 0)
    m.step(3_000_000_000)
    eq(twin.dram(), {}, "none when the mixer is off")


def test_formats(m):
    m.tcon_on()
    m.mixer_on()
    m.pipes(0, 1)
    want = 0x3366CC
    r, g, b = 0x33, 0x66, 0xCC
    p565 = (r >> 3) << 11 | (g >> 2) << 5 | b >> 3
    back = ((0x33 >> 3) * 0x21 >> 2) << 16 | ((g >> 2) * 0x41 >> 4) << 8 | \
        (b >> 3) * 0x21 >> 2
    cases = {
        0: (struct.pack("<I", 0xFF3366CC), want),
        1: (struct.pack("<I", 0xFFCC6633), want),
        2: (struct.pack("<I", 0x3366CCFF), want),
        3: (struct.pack("<I", 0xCC6633FF), want),
        4: (struct.pack("<I", 0x003366CC), want),
        8: (bytes([b, g, r]), want),
        9: (bytes([r, g, b]), want),
        10: (struct.pack("<H", p565), back),
    }
    for fmt, (px, color) in cases.items():
        m.put(FB, px * 64)
        m.ui_layer(FB, 64, w=16, h=1, attr=0xFF000001 | fmt << 8)
        m.commit()
        m.frame(2)
        eq(rgb(m.screen(), 3, 0), color, f"format {fmt}")


def test_position_alpha_and_order(m):
    m.tcon_on()
    m.mixer_on(bg=0xFF0000FF)
    m.pipes(1, 1)
    # VI: opaque green 100x100 at 50,50. UI: half red 100x100 at 100,100.
    m.put(FB, struct.pack("<I", 0xFF00FF00) * 10000)
    m.put(FB + 0x20000, struct.pack("<I", 0x80FF0000) * 10000)
    m.w(VI, 0xFF008001)
    m.w(VI + 4, 99 << 16 | 99)
    m.w(VI + 8, 50 << 16 | 50)
    m.w(VI + 12, 400)
    m.w(VI + 0x18, FB)
    m.w(VI + 0xE8, (H - 1) << 16 | (W - 1))
    m.ui_layer(FB + 0x20000, 400, w=100, h=100, x=100, y=100)
    m.commit()
    m.frame(2)
    s = m.screen()
    eq(rgb(s, 49, 60), 0, "bottom fill colour")
    eq(rgb(s, 60, 60), 0x00FF00, "video layer")
    eq(rgb(s, 120, 120), 0x807F00, "half red over green")
    eq(rgb(s, 180, 180), 0x800000, "half red over the fill colour")
    # Global alpha 0x40 replaces the pixel alpha.
    m.w(UI, 0x40000003)
    m.commit()
    m.frame(2)
    eq(rgb(m.screen(), 180, 180), 0x400000, "global alpha")


def test_scaler(m):
    m.tcon_on()
    m.mixer_on()
    m.pipes(0, 1)
    m.put(FB, b"".join(struct.pack("<I", 0xFF000000 | x // 200 * 80 << 16 |
                                   y // 120 * 80 << 8)
                       for y in range(240) for x in range(400)))
    m.ui_layer(FB, 1600, w=400, h=240)
    m.w(UI + 0x88, 239 << 16 | 399)
    gsu = DE + 0x140000
    m.w(gsu + 0x40, (H - 1) << 16 | (W - 1))
    m.w(gsu + 0x80, 239 << 16 | 399)
    m.w(gsu, 1)
    m.commit()
    m.frame(2)
    s = m.screen()
    eq([rgb(s, x, y) for x, y in ((399, 239), (400, 239), (399, 240),
                                  (799, 479))],
       [0, 0x500000, 0x005000, 0x505000], "2x upscale")


def test_iommu(m):
    ttb, l2 = 0x43000000, 0x43010000
    iova = 0xFE000000
    image = pattern(W, H)
    pages = (len(image) + 4095) // 4096
    # Scatter the pages in reverse order.
    m.w(IOMMU + 0x50, ttb)
    for t in range((pages + 255) // 256):
        m.w(ttb + ((iova >> 20) + t) * 4, l2 + t * 1024 | 1)
    for i in range(pages):
        pa = FB + (pages - 1 - i) * 4096
        m.w(l2 + i * 4, pa | 0xE)
        m.put(pa, image[i * 4096:(i + 1) * 4096])
    m.w(IOMMU + 0x30, 0x7F & ~(1 << 2))
    m.w(IOMMU + 0x100, 0x3FFFF)
    m.w(IOMMU + 0x20, 1)
    m.tcon_on()
    m.mixer_on()
    m.pipes(0, 1)
    m.ui_layer(iova, W * 4)
    m.commit()
    m.frame(2)
    eq(m.screen() == rgb_of(image), True, "scattered pages")
    first = (FB - DRAM) >> 15
    blocks = set(range(first, first + (len(image) + 32767) // 32768))
    eq(set(Twin(str(m.twin)).dram()), blocks, "physical blocks")
    # Swap one page and invalidate.
    m.put(0x42000000, struct.pack("<I", 0xFFABCDEF) * 1024)
    m.w(l2, 0x42000000 | 0xE)
    m.w(IOMMU + 0x98, 1)
    m.frame(2)
    eq(rgb(m.screen(), 0, 0), 0xABCDEF, "remapped page")
    eq(set(Twin(str(m.twin)).dram()), blocks | {(0x42000000 - DRAM) >> 15},
       "block of the remapped page")
    m.w(l2, 0)
    m.w(IOMMU + 0x98, 1)
    m.frame(2)
    eq(m.r(IOMMU + 0x108) >> 17 & 1, 1, "invalid page raises a fault")
    m.w(IOMMU + 0x30, 0x7F)
    m.ui_layer(FB, W * 4)
    m.commit()
    m.frame(2)
    eq(rgb(m.screen(), 1, 0), struct.unpack_from(
        "<I", image, (pages - 1) * 4096 + 4)[0] & 0xFFFFFF, "bypass")


def pending(m, spi):
    irq = spi + 32
    return m.r(GICD_PENDING + irq // 32 * 4) >> irq % 32 & 1


def test_tcon_timing_and_irq(m):
    m.w(LCD + 0x04, 1 << 31)
    m.tcon_on()
    m.step(FRAME_NS - 20_000)
    eq(m.r(LCD + 4) >> 15 & 1, 0, "no vblank before the frame ends")
    eq(m.r(LCD + 0xFC) >> 16 & 0xFFF, 524, "last line")
    m.step(40_000)
    eq(m.r(LCD + 4) >> 15 & 1, 1, "vblank at 67.7 Hz")
    eq(pending(m, 90), 1, "TCON-LCD is SPI 90")
    m.w(LCD + 4, 1 << 31)
    eq(m.r(LCD + 4) & 0xFFFF, 0, "writing 0 clears the flag")
    eq(pending(m, 90), 0, "interrupt drops")
    count = 0
    for _ in range(100):
        m.step(10**7)
        count += m.r(LCD + 4) >> 15 & 1
        m.w(LCD + 4, 1 << 31)
    eq(count in (67, 68), True, f"frames in one second ({count})")
    m.w(LCD + 8, 200 << 16)
    m.w(LCD + 4, 1 << 29)
    m.frame()
    eq(m.r(LCD + 4) >> 13 & 1, 1, "line interrupt flag")
    eq(pending(m, 90), 1, "line interrupt")


def test_backlight_and_buzzer(m):
    def published(name):
        m.step(5_000_000)
        data = m.twin.read_bytes()
        state = struct.unpack_from("<I", data, 12)[0]
        return round(struct.unpack_from("<f", data,
                                        state + state_offset(name))[0], 3)

    def channel(n, pcr, active):
        m.w(PWM + 0x100 + n * 0x20, pcr)
        m.w(PWM + 0x104 + n * 0x20, 479 << 16 | active)
        m.w(PWM + 0x40, m.r(PWM + 0x40) | 1 << n)
        m.w(PWM + 0x80, m.r(PWM + 0x80) | 1 << n)

    eq(published("lcd_backlight"), 0, "off")
    channel(7, 0, 0)            # stock UI: active low, brightness 0
    eq(published("lcd_backlight"), 1, "held high")
    channel(7, 0, 120)
    eq(published("lcd_backlight"), 0.75, "active low")
    channel(7, 1 << 8, 120)
    eq(published("lcd_backlight"), 0.25, "active high")
    eq(published("buzzer_hz"), 0, "silent")
    channel(3, 0, 240)
    eq(published("buzzer_hz"), 0, "another channel")
    channel(6, 0, 240)
    eq(published("buzzer_hz"), 50000, "24 MHz / 480")
    channel(6, 0, 0)
    eq(published("buzzer_hz"), 0, "steady level is silent")


def test_blank_when_off(m):
    m.put(FB, struct.pack("<I", 0xFFFFFFFF) * W * H)
    m.tcon_on()
    m.mixer_on()
    m.pipes(0, 1)
    m.ui_layer(FB, W * 4)
    m.commit()
    m.frame(2)
    eq(rgb(m.screen(), 9, 9), 0xFFFFFF, "on")
    m.w(LCD, 0)
    eq(rgb(m.screen(), 9, 9), 0, "TCON off")
    m.w(LCD, 1 << 31)
    m.frame(2)
    eq(rgb(m.screen(), 9, 9), 0xFFFFFF, "on again")


class Touch:
    """GT911 behind the TWI packet engine, as i2c-sunxi drives it."""

    def __init__(self, m, twi):
        self.m, self.twi = m, twi
        m.w(twi + 0x210, 1 << 12 | 5 << 8)     # 200 kHz
        m.w(twi + 0x204, 1)
        m.w(twi + 0x218, 0)
        m.w(twi + 0x200, 1)

    def finish(self):
        for _ in range(100):
            self.m.step(1_000_000)
            pend = self.m.r(self.twi + 0x214) & 0xF
            if pend & 3:
                self.m.w(self.twi + 0x214, 0xF)
                return pend
        raise AssertionError("TWI transfer did not finish")

    def fifo(self, data):
        for b in data:
            self.m.cmd(f"writeb {self.twi + 0x300:#x} {b:#x}")

    def read(self, reg, n, slave=0x14):
        m = self.m
        m.w(self.twi + 0x208, slave << 9 | 1 << 8)
        m.w(self.twi + 0x20C, 2 << 16 | n)
        self.fifo(struct.pack(">H", reg))
        m.w(self.twi + 0x200, 1 << 31 | 1)
        out = bytearray()
        for _ in range(200):
            m.step(1_000_000)
            for _ in range(m.r(self.twi + 0x21C) >> 16 & 0x3F):
                out.append(int(m.cmd(f"readb {self.twi + 0x304:#x}")[0], 16))
            pend = m.r(self.twi + 0x214)
            if pend & 2:
                m.w(self.twi + 0x214, 0xF)
                m.w(self.twi + 0x21C, 1 << 22 | 1 << 5)
                return None
            if pend & 1 and len(out) == n:
                m.w(self.twi + 0x214, 0xF)
                return bytes(out)
        raise AssertionError(f"read of {reg:#x}: {len(out)} of {n} bytes")

    def write(self, reg, data):
        self.m.w(self.twi + 0x208, 0x14 << 9)
        self.m.w(self.twi + 0x20C, 2 << 16 | len(data))
        self.fifo(struct.pack(">H", reg) + data)
        self.m.w(self.twi + 0x200, 1 << 31 | 1)
        eq(self.finish() & 3, 1, "write completes")

    def report(self):
        """Wait for one report and acknowledge it."""
        for _ in range(10):
            r = self.read(0x814E, 10)
            if r[0] & 0x80:
                self.write(0x814E, b"\0")
                n, x, y = r[0] & 0xF, *struct.unpack_from("<HH", r, 2)
                return (n, x, y) if n else (0,)
            self.m.step(10_000_000)
        return None


def point(m, x, y, down=None):
    ev = [{"type": "abs", "data": {"axis": a, "value": v * 32767 // (s - 1)}}
          for a, v, s in (("x", x, W), ("y", y, H))]
    if down is not None:
        ev.append({"type": "btn", "data": {"button": "left", "down": down}})
    m.qmp("input-send-event", events=ev)


def test_twi_and_gt911(m):
    # The device sits on one of four buses with the same name.
    buses = [Touch(m, 0x2502000 + n * 0x400) for n in range(4)]
    found = [t for t in buses if t.read(0x8140, 6)]
    eq(len(found), 1, "buses with a device at 0x14")
    t = found[0]
    eq(t.read(0x8140, 6)[:4], b"911\0", "product ID")
    eq(t.read(0x8140, 6, slave=0x15), None, "wrong address is not acked")
    cfg = t.read(0x8047, 240)
    eq(struct.unpack_from("<HH", cfg, 1), (W, H), "configured resolution")
    eq(-sum(cfg[:184]) & 0xFF, cfg[184], "configuration checksum")
    eq(t.report(), None, "no report without a touch")
    # A tap shorter than one scan must still show as down and up.
    point(m, 400, 240, True)
    point(m, 400, 240, False)
    n, x, y = t.report()
    eq((n, abs(x - 400) <= 1, abs(y - 240) <= 1), (1, True, True),
       f"touch at {x},{y}")
    eq(t.report(), (0,), "release")
    eq(t.report(), None, "quiet after the release")


def bmp(w, h, data, bits=24):
    return (b"BM" + struct.pack("<IHHI", 54 + len(data), 0, 0, 54) +
            struct.pack("<IiiHHIIiiII", 40, w, h, 1, bits, 0, len(data),
                        0, 0, 0, 0) + data)


def test_boot_logo(m):
    """A 3x2 BMP, bottom-up with padded rows, centred on the screen."""
    def pixel(x, y):
        return m.r(LOGO + (y * W + x) * 4)

    eq([pixel(398 + x, 239) for x in range(3)],
       [0xFF000004, 0xFF000005, 0xFF000006], "top row is stored last")
    eq([pixel(398 + x, 240) for x in range(3)],
       [0xFF030201, 0xFF000002, 0xFF000003], "bottom row")
    eq(pixel(401, 239), 0, "outside")

    good = m.args[1].partition("=")[2]
    data = Path(good).read_bytes()
    bad = Path(m.tmp) / "bad.bmp"
    for what, content in (
            ("truncated", data[:-1]), ("header only", data[:54]),
            ("empty", b""), ("32 bit", bmp(3, 2, bytes(24), 32)),
            ("too wide", bmp(801, 1, bytes(2404))),
            ("height INT_MIN", bmp(3, -2**31, bytes(24))),
            ("offset", data[:10] + b"\xff\xff\xff\xff" + data[14:])):
        bad.write_bytes(content)
        p = subprocess.run(
            [QEMU, "-M", "ad5m", "-display", "none", "-serial", "null",
             "-accel", "qtest", "-global", f"t113-de.boot-logo={bad}"],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=TIMEOUT,
            check=False)
        eq((p.returncode, b"boot logo:" in p.stderr), (1, True), what)


POINTERCAL = (Path(__file__).resolve().parents[2] /
              "tools/rootfs/overlay/opt/tslib-1.12/etc/pointercal")
EXTRA_ARGS = {
    test_boot_logo: ("-global", "t113-de.boot-logo={tmp}/logo.bmp"),
    test_twi_and_gt911: ("-device", "gt911,bus=i2c,address=0x14"),
}


def test_touch_panel_adc(m):
    """As sun4i-ts.c and tslib with our own pointercal read it."""
    cal = [int(n) for n in POINTERCAL.read_text().split()]
    m.w(TPADC + 0x04, 1 << 5)
    m.w(TPADC + 0x10, 0x70112 | 1 << 7 | 1)

    def contact():
        points = []
        for _ in range(60):
            m.step(2_000_000)
            if not pending(m, 62):
                continue
            st = m.r(TPADC + 0x14)
            if st >> 16 & 1:
                x, y = m.r(TPADC + 0x24), m.r(TPADC + 0x24)
                points.append(((cal[0] * x + cal[1] * y + cal[2]) >> 16,
                               (cal[3] * x + cal[4] * y + cal[5]) >> 16))
            m.w(TPADC + 0x14, st)
            if st & 2:
                return points
        return None

    eq(contact(), None, "idle")
    for x, y in ((400, 338), (5, 5), (795, 475)):
        point(m, x, y, True)
        point(m, x, y, False)
        points = contact()
        eq(points is not None and len(points) >= 3, True, "samples in a tap")
        for px, py in points:
            eq(abs(px - x) <= 2 and abs(py - y) <= 2, True,
               f"tap at {x},{y} read as {px},{py}")
    eq(contact(), None, "idle again")


def run(name, fn):
    with tempfile.TemporaryDirectory(prefix="ad5m-display-") as tmp:
        m = None
        try:
            (Path(tmp) / "logo.bmp").write_bytes(bmp(3, 2, bytes(
                [1, 2, 3, 2, 0, 0, 3, 0, 0, 0, 0, 0,
                 4, 0, 0, 5, 0, 0, 6, 0, 0, 0, 0, 0])))
            m = Machine(tmp, *(arg.format(tmp=tmp)
                               for arg in EXTRA_ARGS.get(fn, ())))
            fn(m)
            return name, None
        except Exception:  # noqa: BLE001, one failure must not end the others
            return name, traceback.format_exc(limit=-2)
        finally:
            if m:
                m.close()


def main():
    tests = {k[5:]: v for k, v in globals().items() if k.startswith("test_")}
    with ThreadPoolExecutor(min(4, os.cpu_count() or 1)) as pool:
        results = list(pool.map(lambda kv: run(*kv), tests.items()))
    for name, err in results:
        print(f"{'ok  ' if err is None else 'FAIL'} {name}")
        if err:
            print("     " + err.strip().replace("\n", "\n     "))
    failed = sum(err is not None for _, err in results)
    print(f"{len(results) - failed} of {len(results)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
