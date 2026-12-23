#!/usr/bin/env python3
"""Register-level checks of the JPEG encoder in the T113 video engine.

    uv run --with pillow tests/soc/test_ve.py [CASE ...]

No guest and no vendor files: the test writes the file header through the
put-bits port as the vendor library does, and decodes the result with Pillow.
AD5M_QEMU selects the binary (default: build/native/qemu-system-arm).
"""

import io
import random
import struct
import sys
import tempfile
import time
import unittest

from PIL import Image, ImageChops, ImageStat
from test_soc import DRAM, Qtest, qmp, until

VE = 0x01C0E000
IOMMU = 0x02010000
DE = 0x05000000  # 4 MiB of registers
GIC_PENDING = 0x03021200
SPI = 66

DONE, FULL, MB_OVERTIME, OVERTIME = 1, 2, 4, 8
PUT_READY = 1 << 9
IDLE = 7 << 9
ENCODE_NS = 2_000_000

SRC = DRAM + 0x0100_0000
OUT = DRAM + 0x0200_0000
TABLES = DRAM + 0x0300_0000

# ITU-T T.81: figure A.6, tables K.1 and K.2 in raster order, K.3 to K.6.
ZIGZAG = sorted(
    range(64),
    key=lambda i: (
        i // 8 + i % 8,
        i // 8 if (i // 8 + i % 8) % 2 else i % 8,
    ),
)
LUMA = bytes.fromhex(
    "100b0a10182833" "3d" "0c0c0e131a3a3c37" "0e0d10182839" "4538"
    "0e11161d3357503e" "1216253844" "6d674d" "1823374051" "68715c"
    "31404e5767797865" "485c5f6270" "646763"
)
CHROMA = bytes.fromhex(
    "1112182f63636363" "12151a4263636363" "181a386363636363"
    "2f42636363636363" + "63" * 32
)
DC_LUMA = "00010501010101010100000000000000" "000102030405060708090a0b"
DC_CHROMA = "00030101010101010101010000000000" "000102030405060708090a0b"
AC_LUMA = (
    "0002010303020403050504040000017d"
    "01020300041105122131410613516107227114328191a1082342b1c11552d1f0"
    "2433627282090a161718191a25262728292a3435363738393a43444546474849"
    "4a535455565758595a636465666768696a737475767778797a83848586878889"
    "8a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5"
    "c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8"
    "f9fa"
)
AC_CHROMA = (
    "00020102040403040705040400010277"
    "0001020311040521310612415107617113223281081442" "91a1b1c109233352f0"
    "156272d10a162434e125f11718191a262728292a35363738393a434445464748"
    "494a535455565758595a636465666768696a737475767778797a828384858687"
    "88898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3"
    "c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8"
    "f9fa"
)


def quant(base: bytes, quality: int) -> list[int]:
    scale = 200 - 2 * quality if quality >= 50 else 5000 // quality
    return [min(max((q * scale + 50) // 100, 1), 255) for q in base]


def header(width: int, height: int, tables: list[list[int]]) -> bytes:
    def segment(marker: int, body: bytes) -> bytes:
        return struct.pack(">BBH", 0xFF, marker, len(body) + 2) + body

    out = b"\xff\xd8"
    for i, table in enumerate(tables):
        out += segment(0xDB, bytes([i, *(table[z] for z in ZIGZAG)]))
    out += segment(0xC0, struct.pack(">BHHB", 8, height, width, 3) +
                   bytes.fromhex("012200" "021101" "031101"))
    for index, codes in ((0, DC_LUMA), (0x10, AC_LUMA), (1, DC_CHROMA),
                         (0x11, AC_CHROMA)):
        out += segment(0xC4, bytes([index]) + bytes.fromhex(codes))
    return out + segment(0xDA, bytes.fromhex("03" "0100" "0211" "0311"
                                             "003f00"))


def picture(width: int, height: int, seed: int = 1) -> Image.Image:
    """Gradients, hard edges, flat areas and a noisy corner."""
    rnd = random.Random(seed)
    image = Image.merge("RGB", (
        Image.linear_gradient("L").resize((width, height)),
        Image.radial_gradient("L").resize((width, height)),
        Image.linear_gradient("L").rotate(90).resize((width, height)),
    ))
    image.paste((255, 255, 255), (0, 0, width // 3, height // 3))
    image.paste((0, 0, 0), (width // 8, height // 8, width // 4, height // 4))
    side = min(width, height) // 4 & ~1
    noise = Image.frombytes("RGB", (side, side), rnd.randbytes(side**2 * 3))
    image.paste(noise, (width - side, height - side))
    return image


def nv12(image: Image.Image) -> bytes:
    y, cb, cr = image.convert("YCbCr").split()
    half = (image.width // 2, image.height // 2)
    pair = [c.resize(half, Image.Resampling.BOX).tobytes() for c in (cb, cr)]
    chroma = bytearray(2 * len(pair[0]))
    chroma[::2], chroma[1::2] = pair
    return y.tobytes() + bytes(chroma)


def xrgb(image: Image.Image) -> bytes:
    return image.tobytes("raw", "BGRX")


XRGB, NV12 = 0x80000000, 0
FORMATS = {"xrgb": (XRGB, xrgb), "nv12": (NV12, nv12)}


class VideoEngine(unittest.TestCase):
    def start(self, *args: str) -> Qtest:
        q = Qtest(*args)
        self.addCleanup(q.close)
        return q

    def setup_engine(self, q: Qtest, width: int, height: int, *,
                     luma: int = SRC, out: int = OUT, room: int = 0x5E000,
                     quality: int = 90, head: bool = True,
                     fmt: int = XRGB) -> None:
        """The register writes of the vendor library for one picture."""
        mbs = (width // 16, height // 16)
        tables = [quant(LUMA, quality), quant(CHROMA, quality)]
        for offset, value in (
            (0x000, 0x000200C0), (0xB18, 0x00010000),
            (0xA00, mbs[0] << 16 | mbs[1]), (0xA04, mbs[0] << 16),
            (0xA14, mbs[0]), (0xA2C, mbs[1] << 16 | mbs[0]),
            (0xA08, fmt), (0xA78, luma), (0xA7C, luma + width * height),
            (0xB14, 0xF), (0xB1C, 0x207), (0xB88, 0), (0xB80, out),
            (0xB84, out + room - 1), (0xB8C, room * 8), (0xB04, 0x80000000),
        ):
            q.w(VE + offset, value)
        if head:
            for byte in header(width, height, tables):
                q.w(VE + 0xB20, byte)
                q.w(VE + 0xB18, 0x00010801)
        q.w(VE + 0xB04, 0xC0000000 | 1024 // tables[1][0] << 16 |
            1024 // tables[0][0])
        q.w(VE + 0xBE0, 0)
        for value in tables[0] + tables[1]:
            q.w(VE + 0xBE4, value // 2 << 16 | min(65536 // value + 1, 65535))

    def encode(self, q: Qtest) -> int:
        """Starts, checks the timing, returns the status."""
        q.w(VE + 0xB18, 0x00010008)
        self.assertEqual(q.r(VE + 0xB1C), PUT_READY)
        self.assertEqual(q.r(VE + 4) & IDLE, 0)
        self.assertFalse(self.irq(q))
        q.step(ENCODE_NS)
        self.assertEqual(q.r(VE + 4) & IDLE, IDLE)
        self.assertTrue(self.irq(q))
        status = q.r(VE + 0xB1C) & ~PUT_READY
        q.w(VE + 0xB14, q.r(VE + 0xB14) & ~7)  # the driver's acknowledge
        self.assertFalse(self.irq(q))
        q.w(VE + 0xB1C, status)
        self.assertEqual(q.r(VE + 0xB1C), PUT_READY)
        return status

    @staticmethod
    def irq(q: Qtest) -> bool:
        line = 32 + SPI
        return bool(q.r(GIC_PENDING + line // 32 * 4) >> line % 32 & 1)

    def jpeg(self, q: Qtest, out: int = OUT) -> bytes:
        bits = q.r(VE + 0xB90)
        self.assertEqual(bits % 8, 0)
        return q.read(out, bits // 8) + b"\xff\xd9"

    def assert_like(self, data: bytes, image: Image.Image,
                    limit: float) -> None:
        """Mean squared error of the luma no more than "limit" times that of
        Pillow's encoder with the same tables, and likewise for the chroma."""
        got = Image.open(io.BytesIO(data))
        self.assertEqual((got.size, got.format), (image.size, "JPEG"))
        got.draft("YCbCr", image.size)
        reference = io.BytesIO()
        image.save(reference, "JPEG", qtables=got.quantization,
                   subsampling="4:2:0")
        best = Image.open(reference)
        best.draft("YCbCr", image.size)
        want = image.convert("YCbCr")

        def error(other: Image.Image) -> list[float]:
            diff = ImageChops.difference(want, other.convert("YCbCr"))
            return [v * v for v in ImageStat.Stat(diff).rms]

        for ours, theirs in zip(error(got), error(best), strict=True):
            self.assertLessEqual(ours, theirs * limit + 0.1)

    def test_version_reads_as_the_real_chip(self) -> None:
        q = self.start()
        q.w(VE + 0xF0, 0)
        self.assertEqual([q.r(VE + o) for o in (0xF0, 0xE0, 0xE4)],
                         [0x16670040, 0x13010, 0x10210])

    def test_picture_decodes(self) -> None:
        q = self.start()
        for name, (fmt, convert) in FORMATS.items():
            for width, height, quality in ((800, 480, 90), (80, 64, 50),
                                           (64, 80, 100), (16, 16, 10)):
                with self.subTest(name, size=(width, height), q=quality):
                    image = picture(width, height)
                    q.write(SRC, convert(image))
                    self.setup_engine(q, width, height, quality=quality,
                                      fmt=fmt)
                    self.assertEqual(self.encode(q), DONE)
                    self.assert_like(self.jpeg(q), image, 1.1)

    def test_wrong_colours_are_noticed(self) -> None:
        q = self.start()
        image = picture(80, 64)
        q.write(SRC, image.tobytes("raw", "RGBX"))
        self.setup_engine(q, 80, 64)
        self.assertEqual(self.encode(q), DONE)
        with self.assertRaises(AssertionError):
            self.assert_like(self.jpeg(q), image, 1.1)

    def test_wrong_table_is_noticed(self) -> None:
        """The comparison above can fail."""
        q = self.start()
        image = picture(80, 64)
        q.write(SRC, xrgb(image))
        self.setup_engine(q, 80, 64)
        q.w(VE + 0xBE0, 0)
        for _ in range(3):
            q.w(VE + 0xBE4, 1 << 16 | 65536 // 9)
        self.assertEqual(self.encode(q), DONE)
        with self.assertRaises(AssertionError):
            self.assert_like(self.jpeg(q), image, 1.1)

    def test_two_runs_give_the_same_bytes(self) -> None:
        def run() -> bytes:
            q = self.start()
            q.write(SRC, xrgb(picture(320, 240, seed=7)))
            self.setup_engine(q, 320, 240)
            self.assertEqual(self.encode(q), DONE)
            return self.jpeg(q)

        self.assertEqual(run(), run())

    def test_output_full(self) -> None:
        q = self.start()
        image = picture(320, 240)
        q.write(SRC, xrgb(image))
        for room in (3000, 5000, 9000):
            with self.subTest(room=room):
                q.write(OUT, b"\xa5" * 0x10000)
                self.setup_engine(q, 320, 240, room=room)
                self.assertEqual(self.encode(q), FULL)
                self.assertEqual(q.read(OUT + room, 0x10000 - room),
                                 b"\xa5" * (0x10000 - room))
        # Too small for any picture of this size: nothing is written.
        q.write(OUT, b"\xa5" * 0x1000)
        self.setup_engine(q, 320, 240, room=1199, head=False)
        self.assertEqual(self.encode(q), FULL)
        self.assertEqual(q.read(OUT, 0x1000), b"\xa5" * 0x1000)
        # An end below the start leaves no room, for a header byte either.
        q.w(VE + 0xB84, OUT - 1)
        q.w(VE + 0xB18, 0x00010801)
        self.assertEqual(q.r(VE + 0xB1C), PUT_READY | FULL)

    def test_sizes_at_the_limits(self) -> None:
        q = self.start()
        self.setup_engine(q, 4096, 4096, room=0x200000, head=False)
        self.assertEqual(self.encode(q), DONE)
        for offset, value in (
            (0xA00, 0x01010001), (0xA00, 0x00010101), (0xA00, 0),
            (0xA00, 0xFFFFFFFF), (0xA08, 0x90000000), (0xA2C, 0x00040005),
            (0xA04, 0), (0xA78, 0xFFFFE000), (0xA08, 1),
        ):
            with self.subTest(offset=hex(offset), value=hex(value)):
                self.setup_engine(q, 64, 64, head=False)
                q.w(VE + offset, value)
                if offset == 0xA00:
                    q.w(VE + 0xA2C, (value & 0x7FF) << 16 | value >> 16)
                    q.w(VE + 0xA04, 0x3FF0000)
                    q.w(VE + 0xA14, 0xFFF)
                self.assertEqual(self.encode(q), OVERTIME)
        for offset, value in ((0xA14, 0), (0xA78, 0xFFFFF800),
                              (0xA7C, 0xFFFFFC00)):
            with self.subTest("nv12", offset=hex(offset), value=hex(value)):
                self.setup_engine(q, 64, 64, head=False, fmt=NV12)
                q.w(VE + offset, value)
                self.assertEqual(self.encode(q), OVERTIME)

    def test_start_needs_the_encoder_on(self) -> None:
        q = self.start()
        self.setup_engine(q, 64, 64, head=False)
        q.w(VE, 0)
        q.w(VE + 0xB18, 0x00010008)
        q.step(2 * ENCODE_NS)
        self.assertEqual(q.r(VE + 0xB1C), PUT_READY)

    def test_through_the_iommu(self) -> None:
        q = self.start()
        width, height, room = 80, 64, 0x3000
        image = picture(width, height)
        source = xrgb(image)
        pages = -(-len(source) // 4096)
        # IOVA 0: the picture, its pages in reverse. IOVA 1 MiB: the output.
        for i in range(pages):
            page = SRC + (pages - 1 - i) * 4096
            q.write(page, source[i * 4096:(i + 1) * 4096])
            q.w(TABLES + 0x4000 + i * 4, page | 0xE)
        for i in range(room // 4096):
            q.w(TABLES + 0x4400 + i * 4, (OUT + i * 4096) | 0xE)
        q.w(TABLES, (TABLES + 0x4000) | 1)
        q.w(TABLES + 4, (TABLES + 0x4400) | 1)
        q.w(IOMMU + 0x50, TABLES)
        q.w(IOMMU + 0x30, 0)
        q.w(IOMMU + 0x20, 1)
        window = {"luma": 0, "out": 1 << 20, "room": room}

        self.setup_engine(q, width, height, **window)
        self.assertEqual(self.encode(q), DONE)
        self.assert_like(self.jpeg(q), image, 1.1)

        def unmap(entry: int) -> int:
            old = q.r(entry)
            q.w(entry, 0)
            q.w(IOMMU + 0x80, 0xFFFFFFFF)
            return old

        with self.subTest("a page of the picture is not mapped"):
            old = unmap(TABLES + 0x4004)
            self.setup_engine(q, width, height, **window)
            self.assertEqual(self.encode(q), MB_OVERTIME)
            q.w(TABLES + 0x4004, old)
        with self.subTest("the output is not mapped"):
            unmap(TABLES + 4)
            self.setup_engine(q, width, height, **window, head=False)
            self.assertEqual(self.encode(q), FULL)

    def test_device_registers_are_not_memory(self) -> None:
        """The engine must not reach itself or another device by DMA."""
        q = self.start()
        q.write(SRC, xrgb(picture(64, 64)))
        for device in (VE, DE):
            with self.subTest(device=hex(device)):
                self.setup_engine(q, 64, 64, luma=device, head=False)
                self.assertEqual(self.encode(q), MB_OVERTIME)
                self.setup_engine(q, 64, 64, out=device, head=False)
                self.assertEqual(self.encode(q), FULL)

    def test_saved_in_the_middle(self) -> None:
        image = picture(80, 64)
        with tempfile.TemporaryDirectory() as d:
            a = self.start("-qmp", f"unix:{d}/a,server=on,wait=off")
            a.write(SRC, xrgb(image))
            self.setup_engine(a, 80, 64)
            a.w(VE + 0xB18, 0x00010008)
            a.step(ENCODE_NS // 2)
            qmp(f"{d}/a", "migrate", uri=f"file:{d}/state")
            until(lambda: qmp(f"{d}/a", "query-migrate").get("status")
                  == "completed")
            b = self.start("-qmp", f"unix:{d}/b,server=on,wait=off",
                           "-incoming", f"file:{d}/state")
            until(lambda: qmp(f"{d}/b", "query-status")["status"]
                  != "inmigrate")
            self.assertEqual(b.r(VE + 0xB1C), PUT_READY)
            b.step(ENCODE_NS)
            self.assertEqual(b.r(VE + 0xB1C), PUT_READY | DONE)
            self.assertTrue(self.irq(b))
            self.assert_like(self.jpeg(b), image, 1.1)

    def test_reset(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            q = self.start("-qmp", f"unix:{d}/q,server=on,wait=off")
            self.setup_engine(q, 64, 64, head=False)
            q.w(VE + 0xB18, 0x00010008)
            qmp(f"{d}/q", "system_reset")
            until(lambda: q.r(VE) == 0)
            q.step(2 * ENCODE_NS)
            self.assertEqual(q.r(VE + 0xB1C), PUT_READY)
            self.assertEqual(q.r(VE + 4) & IDLE, IDLE)
            self.assertEqual(q.r(VE + 0xF0), 0x16670040)
            self.assertFalse(self.irq(q))

    def test_random_registers(self) -> None:
        """Bounded in number and time; every start ends."""
        q = self.start()
        rnd = random.Random(0x5EED)
        q.write(SRC, rnd.randbytes(0x20000))
        known = [0x000, 0x004, 0xA00, 0xA04, 0xA08, 0xA14, 0xA2C, 0xA78,
                 0xA7C, 0xB04, 0xB14, 0xB18, 0xB1C, 0xB20, 0xB80, 0xB84,
                 0xB88, 0xB8C, 0xB90, 0xBE0, 0xBE4]
        good = [0, 1, 0xF, 0xFF, 0xC0, SRC, OUT, OUT + 0xFFFF, VE, IOMMU,
                0x80000000, 0x00010008, 0x00010801, 0x00012001, 0x00010101,
                0x00040004, 0xFFFFFFFF]
        ends = dict.fromkeys((DONE, FULL, MB_OVERTIME, OVERTIME), 0)
        end = time.monotonic() + 40
        for _ in range(400):
            self.assertLess(time.monotonic(), end, "too slow")
            self.setup_engine(q, 16 * rnd.randint(1, 6),
                              16 * rnd.randint(1, 6), head=False,
                              fmt=rnd.choice((XRGB, NV12)))
            for _ in range(rnd.choice((0, 1, 1, 2, 4, 16))):
                offset = (rnd.choice(known) if rnd.random() < 0.9
                          else rnd.randrange(0, 0x2000, 4))
                value = (rnd.choice(good) if rnd.random() < 0.6
                         else rnd.getrandbits(32))
                q.w(VE + offset, value)
                q.r(VE + offset)
            q.step(ENCODE_NS)
            q.w(VE, 0xC0)
            q.w(VE + 0xB1C, 0xF)
            q.w(VE + 0xB18, 0x00010008)
            q.step(ENCODE_NS)
            self.assertEqual(q.r(VE + 4) & IDLE, IDLE)
            ends[q.r(VE + 0xB1C) & 0xF] += 1
        self.assertTrue(all(ends.values()), ends)


if __name__ == "__main__":
    sys.argv[1:] = [a if "." in a or a.startswith("-") else f"VideoEngine.{a}"
                    for a in sys.argv[1:]]
    unittest.main()
