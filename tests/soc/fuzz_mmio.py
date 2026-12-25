#!/usr/bin/env python3
"""Writes hostile values into the device registers of the machine.

    tests/soc/fuzz_mmio.py [--seconds N] [--seed N] [DEVICE ...]

A guest may write what it likes: QEMU has to stay alive and to answer. Each
round takes one device and one seed. It fills a window of RAM with pointers
into itself and small numbers, and mixes writes of such values to any register
with jobs that a driver could start, in which some values are replaced. The
time runs in between, the host shows pictures to the camera and pulls and plugs
the USB devices, and in the middle the machine is saved and loaded in a new
process. Best with a QEMU built with --enable-asan --enable-ubsan. The seed
of a failed round is printed; it gives the same accesses again.

AD5M_QEMU selects the binary (default: build/native/qemu-system-arm).
"""

import argparse
import contextlib
import os
import random
import sys
import tempfile
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path

from test_soc import DRAM, Qtest, qmp, until

Job = Callable[[random.Random, int], Iterator[tuple[int, int]]]
SMALL = (0, 1, 2, 3, 4, 7, 8, 15, 16, 31, 32, 63, 64, 255, 256, 511, 512, 4095, 4096)
EDGE = (0x7FFFFFFF, 0x80000000, 0xFFFFFFFF, 0xFFFFFFFC, 0xFFFFF000, 0x00010001)
STEP = -1  # in a job: let so many ns pass
HOST = -2  # in a job: do that one of the HOST_ACTIONS
LIMIT = float(os.environ.get("FUZZ_LIMIT", "15"))  # for one access or step


@dataclass(frozen=True)
class Machine:
    window: int
    length: int
    ram_end: int
    args: Callable[[str], list[str]]
    nic: str


@dataclass(frozen=True)
class Device:
    base: int
    length: int
    job: Job | None = None
    machine: str = "ad5m"
    partners: tuple[str, ...] = ()


def ad5m_args(tmp: str) -> list[str]:
    stick = Path(tmp, "stick")
    if not stick.exists():
        stick.write_bytes(bytes(1 << 20))
    return ["-M", "emmc=hs200",
            "-drive", "if=sd,index=0,driver=null-co,read-zeroes=on,size=4294967296",
            "-global", f"ad5m-usb-stick.image={stick}",
            "-global", "ad5m-usb-stick.plugged=on",
            "-global", "ad5m-usb-camera.max-rate=30"]


def boards_args(tmp: str) -> list[str]:
    """Two applications that would loop; under qtest no core runs."""
    image = Path(tmp, "loop.bin")
    if not image.exists():
        image.write_bytes(b"".join(v.to_bytes(4, "little") for v in (
            0x20002000, 0x08008009, 0xE7FEE7FE, 0xE7FEE7FE)) + bytes(1024))
    return ["-M", f"ad5m-boards,eboard-app={image}", "-kernel", str(image)]


MACHINES = {
    "ad5m": Machine(DRAM + 0x0100_0000, 0x10000, DRAM + (128 << 20), ad5m_args,
                    "user,restrict=on,model=emac"),
    "boards": Machine(0x2000_4000, 0x4000, 0x2002_4000, boards_args, "none"),
}


def ve_job(rng: random.Random, win: int) -> Iterator[tuple[int, int]]:
    """A picture for the JPEG encoder, see setup_engine() in test_ve.py."""
    w, h = rng.choice(((1, 1), (4, 3), (40, 30), (50, 2)))
    yield from ((0x000, 0xC0), (0xA00, w << 16 | h), (0xA04, w << 16), (0xA14, w),
                (0xA2C, h << 16 | w), (0xA08, rng.choice((0, 16 << 27))),
                (0xA78, win), (0xA7C, win + 0x4000), (0xB14, 0xF), (0xB1C, 0x207),
                (0xB88, 0), (0xB80, win + 0x100000), (0xB84, win + 0x15FFFF),
                (0xB8C, 0x5E000 * 8), (0xB90, rng.choice((0, 8, 4096 * 8 - 3))),
                (0xB04, rng.choice((0, 0x40000000, 0x47FF07FF))), (0xBE0, 0))
    for _ in range(128 if rng.random() < 0.3 else 4):
        yield 0xBE4, rng.choice((0xFFFF, 0x1FFFF, 0x7FFF, 0xFFFF0001, 0x00100800))
    yield from ((0xB20, 0xFFFFFFFF), (0xB18, 0x10001 | rng.randrange(33) << 8),
                (0xB18, 0x10008), (STEP, 2_000_000))


def de_job(rng: random.Random, _win: int) -> Iterator[tuple[int, int]]:
    """Two layers with an optional scaler. The rest is the blender."""
    size = 479 << 16 | 799
    # The panel timing, so that a frame comes every 16 ms.
    tcon = 0x05461000 - 0x05100000
    yield from ((tcon + 0x44, 0xF0000006), (tcon + 0x4C, 1055 << 16 | 45),
                (tcon + 0x50, 1050 << 16 | 22), (tcon + 0x40, 1 << 31 | 0x100),
                (tcon, 1 << 31))
    yield from ((0x0, 1), (0x1000, 0x301), (0x1080, 0x10), (0x1084, rng.randrange(4)),
                (0x108C, size), (0x1088, 0xFF000000))
    for pipe in range(2):
        yield 0x1008 + pipe * 0x10, size
        yield 0x100C + pipe * 0x10, rng.choice((0, 5 << 16 | 7))
        yield 0x1090 + pipe * 4, rng.choice((0x03010301, 0x01010101, 0x02020202))
    for base, stride, addr, win, attr in ((0x2000, 0x30, 0x18, 0xE8, 1 << 15),
                                          (0x3000, 0x20, 0x10, 0x88, 0)):
        for n in range(rng.randrange(3)):
            at = base + n * stride
            w, h = rng.choice(((800, 480), (1, 1), (33, 7), (400, 240)))
            pitch = rng.choice((w * 4, w * 4 + 2, 0, 1))
            yield at + 4, h - 1 << 16 | w - 1
            yield at + 8, rng.choice((0, 3 << 16 | 2, 0xFFFBFFFD))
            yield at + 12, pitch
            yield at + addr, DRAM + rng.choice((0, 2, 0x1000, 0x100FFE))
            yield at, (1 | attr | rng.randrange(32) << 8 | rng.randrange(4) << 1 |
                       rng.randrange(4) << 16 | rng.getrandbits(8) << 24 |
                       (rng.random() < 0.1) << 4)
        yield base + win, size
    for scaler in (0x20000, 0x40000):
        yield scaler + 0x80, rng.choice((size, 239 << 16 | 399, 0, 8191 << 16 | 8191))
        yield scaler + 0x40, rng.choice((size, 0, 239 << 16 | 399))
        yield scaler, rng.choice((0, 0, 1))
    yield from ((0x8, 1), (STEP, 40_000_000))


def smhc_job(rng: random.Random, win: int) -> Iterator[tuple[int, int]]:
    """Brings the eMMC to the transfer state, then moves blocks."""
    def cmd(n: int, arg: int, flags: int) -> Iterator[tuple[int, int]]:
        yield from ((0x38, 0xFFFFFFFF), (0x1C, arg), (0x18, 1 << 31 | flags | n))

    yield 0x0, 0x30
    if rng.random() < 0.5:
        yield from cmd(0, 0, 0)
        for _ in range(3):
            yield from cmd(1, 0x40FF8080, 0x40)
            yield STEP, 20_000_000
        yield from cmd(2, 0, 0xC0)
        yield from cmd(3, 1 << 16, 0x40)
        yield from cmd(7, 1 << 16, 0x40)
        if rng.random() < 0.5:  # 4 lines, HS200: CMD21 is legal
            yield from cmd(6, 3 << 24 | 183 << 16 | 1 << 8, 0x40)
            yield from cmd(6, 3 << 24 | 185 << 16 | 2 << 8, 0x40)
    count = rng.choice((512, 1024, 4096, 0x10000))
    for i, v in enumerate((1 << 31 | 0x8, 512, win + 0x2000 >> 2, win + 16 >> 2,
                           1 << 31 | 0x4, 0x1000, win + 0x3000 >> 2, win >> 2)):
        yield win - 0x04020000 + 4 * i, v
    yield from ((0x84, win >> 2), (0x10, 512), (0x14, count), (0x58, 0xFFFF),
                (0x80, rng.choice((0x82, 0))))
    n = rng.choice((17, 18, 24, 25, 8, 6, 21, 35, 36, 38, 23, 12, 13, 56))
    write = 1 << 10 if n in (24, 25, 56) else 0
    data = 1 << 9 if n in (17, 18, 24, 25, 8, 21, 56) else 0
    yield from cmd(n, rng.choice((0, 8, 0x7FFFFF, 0x3AF0100)),
                   0x40 | write | data | rng.choice((0, 1 << 12)))
    for _ in range(4):
        yield 0x200, 0x55AA55AA


def emac_job(rng: random.Random, win: int) -> Iterator[tuple[int, int]]:
    """Sends an ARP request that the network answers into two descriptors."""
    mem = win - 0x04500000
    frame = (b"\xff" * 6 + bytes((2, 0, 0, 0, 0, 1)) + b"\x08\x06\0\1\x08\0\6\4\0\1" +
             bytes((2, 0, 0, 0, 0, 1, 10, 0, 2, 15)) + bytes(6) + bytes((10, 0, 2, 2)) +
             bytes(22))
    for i in range(0, 64, 4):
        yield mem + 0x1000 + i, int.from_bytes(frame[i:i + 4], "little")
    parts = rng.choice(((64,), (20, 44), (1, 2, 61)))
    at = win + 0x1000
    for i, size in enumerate(parts):
        first, last = i == 0, i == len(parts) - 1
        for k, v in enumerate((1 << 31, size | first << 29 | last << 30 | 3 << 27 | 1 << 31,
                               at, win + 0x100 + 16 * (i + 1))):
            yield mem + 0x100 + 16 * i + 4 * k, v
        at += size
    yield mem + 0x100 + 16 * len(parts), 0
    for i in range(4):
        size = rng.choice((0, 1, 40, 1536, 2047))
        for k, v in enumerate((1 << 31, size, win + 0x2000 + 0x800 * i,
                               win + 0x200 + 16 * ((i + 1) % 4))):
            yield mem + 0x200 + 16 * i + 4 * k, v
    yield from ((0x38, rng.choice((1, 0, 0x100, 0x200, 0x10, 0x10000))),
                (0x50, 1 << 31 | 0x0100), (0x54, 2), (0x34, win + 0x200),
                (0x20, win + 0x100), (0x24, 1 << 31), (0x28, 3 << 30), (0x10, 1 << 31),
                (0x4C, rng.getrandbits(16)),
                (0x48, 1 | rng.randrange(32) << 4 | rng.randrange(2) << 1),
                (0x14, 3 << 30), (STEP, 1_000_000))


CAMERA = "/machine/usb-camera"
STICK = "/machine/usb-stick"
PULL_CAMERA, PLUG_CAMERA, PULL_STICK, PLUG_STICK, PICTURE = range(5)
HOST_ACTIONS = ((CAMERA, "attached", False), (CAMERA, "attached", True),
                (STICK, "plugged", False), (STICK, "plugged", True),
                (CAMERA, "frame", ""))
HOST_OF = {"ehci0": (PULL_CAMERA, PLUG_CAMERA, PICTURE), "ehci1": (PULL_STICK, PLUG_STICK),
           "ohci0": (PULL_CAMERA, PLUG_CAMERA), "ohci1": (PULL_STICK, PLUG_STICK)}


def picture(rng: random.Random) -> bytes:
    """What the camera takes for a JPEG file, see picture() in test_camera.py."""
    size = rng.choice((23, 24, 511, 512, 16382, 16383, 40000, 614400, 614401))
    head = bytes.fromhex("ffd8 ffc0 000b 08 01e0 0280 01 011100 ffda 0002")
    return head + bytes(size - len(head) - 2) + b"\xff\xd9"


def usb_job(base: int, bulk: tuple[tuple[int, int], ...], host: tuple[int, int]) -> Job:
    """Control transfers, and data over the endpoints of the device."""
    def job(rng: random.Random, win: int) -> Iterator[tuple[int, int]]:
        mem = win - base
        qh, td = win + 0x8000, win + 0x8100
        yield from ((0x50, 1), (0x54, 0x1100), (0x54, 0x1000), (0x10, 0))
        yield HOST, host[1]
        capture = host[1] == PLUG_CAMERA and rng.random() < 0.5
        for turn in range(rng.randrange(3, 9) if capture else rng.randrange(1, 5)):
            endpoint, pid, size = 0, 2, 8
            request = None
            if capture and turn < 2:  # SET_CONFIGURATION, then VS_COMMIT
                request = ((0x0900, 1, 0, 0), (0x0121, 0x200, 1, 26))[turn]
            elif capture:
                endpoint, pid = 1, 1
                size = rng.choice((0, 1, 2, 511, 512, 0x4000))
                if rng.random() < 0.7:
                    yield HOST, PICTURE
            elif rng.random() < 0.4:
                endpoint, pid = rng.choice(bulk)
                size = 31 if pid == 0 else rng.choice((13, 36, 512, 0x4000))
                # A command block of the mass storage class: READ(10) and others
                for i, v in enumerate((0x43425355, 1, rng.choice((0, 512, 4096, 36)),
                                       rng.choice((0x0A000080, 0x0A000000)) |
                                       rng.choice((0, 6)) << 24,
                                       rng.choice((0x28, 0x2A, 0x12, 0x25, 0, 0x1A, 0x5A)),
                                       rng.choice((0, 0x7FFFFFFF)), 1 << 16, 0)):
                    yield mem + 0x9000 + 4 * i, v
            if endpoint == 0:
                request, value, index, length = request or rng.choice((
                    (0x0900, 1, 0, 0), (0x0680, 0x100, 0, 18), (0x0680, 0x200, 0, 255),
                    (0x0680, 0x301, 0x409, 255), (0x0A81, 0, 0, 1), (0x0B01, 0, 1, 0),
                    (0x0121, 0x100, 1, 26), (0x0121, 0x200, 1, 26), (0x81A1, 0x100, 1, 26),
                    (0x83A1, 0x100, 1, 48), (0x86A1, 0x200, 1, 1), (0xFEA1, 0, 0, 1),
                    (0xFF21, 0, 0, 0), (0x0102, 0, 0x81, 0), (0x0500, 1, 0, 0)))
                yield mem + 0x9000, value << 16 | request
                yield mem + 0x9004, length << 16 | index
            toggle = 1 << 14 if endpoint == 0 else 0
            chain = ((pid, size, win + 0x9000),) if endpoint else (
                (2, 8, win + 0x9000), (rng.choice((0, 1)), rng.choice((0, 26, 255)),
                                       win + 0xA000), (1, 0, 0))
            for i, (p, n, buf) in enumerate(chain):
                last = i == len(chain) - 1
                for k, v in enumerate((1 if last else td + 0x40 * (i + 1), 1,
                                       0x80 | 3 << 10 | p << 8 | n << 16 | (i % 2) << 31,
                                       buf, *(win + 0xB000 + 0x1000 * j for j in range(4)))):
                    yield mem + 0x8100 + 0x40 * i + 4 * k, v
            for k, v in enumerate((qh | 2, 64 << 16 | 1 << 15 | toggle | 2 << 12 |
                                   endpoint << 8, 1 << 30, 0, td, 1, 0)):
                yield mem + 0x8000 + 4 * k, v
            yield from ((0x28, qh), (0x10, 0x21))
            if rng.random() < 0.1:
                yield STEP, rng.choice((1, 200_000))
                yield HOST, host[0]
            yield from ((STEP, rng.choice((3_000_000, 80_000_000))), (0x10, 0))
    return job


def fixed(*writes: tuple[int, int]) -> Job:
    """Writes of (offset, value); values below 0 are offsets into the window."""
    def job(_rng: random.Random, win: int) -> Iterator[tuple[int, int]]:
        for offset, v in writes:
            yield offset, win - v if v < 0 else v
    return job


def ohci_job(rng: random.Random, win: int) -> Iterator[tuple[int, int]]:
    """The table of interrupt lists and one endpoint, also isochronous."""
    mem, iso = win - 0x04200400, rng.randrange(2)
    for i in range(32):
        yield mem + 4 * i, win + 0x1000
    direction, size = rng.randrange(4), rng.choice((8, 64, 0x400))
    for i, v in enumerate((size << 16 | iso << 15 | direction << 11 | rng.randrange(3) << 7,
                           0, win + 0x2000, 0)):
        yield mem + 0x1000 + 4 * i, v
    td = [7 << 24 if iso else rng.randrange(3) << 19 | 7 << 21, win + 0x3000, 0, win + 0x3FFF]
    td += [0xE000 + size * i | 0xE000 + size * (i + 1) << 16 for i in range(0, 8, 2)]
    for i, v in enumerate(td):
        yield mem + 0x2000 + 4 * i, v
    yield from ((0x18, win), (0x20, win + 0x1000), (0x28, win + 0x1000), (0x50, 1 << 16),
                (0x54, 1 << 4), (0x4, 0xBC), (0x8, 6), (STEP, 3_000_000))


def n32_dma_job(rng: random.Random, win: int) -> Iterator[tuple[int, int]]:
    """A channel for a USART in each direction, and the ADC."""
    clocks = 0x40021000 - 0x40020000
    yield from ((clocks + 0x14, 0xFFFFFFFF), (clocks + 0x18, 0xFFFFFFFF),
                (clocks + 0x1C, 0xFFFFFFFF))
    for uart in (0x13800, 0x4400, 0x4800):
        yield uart - 0x20000, 0
        yield uart - 0x20000 + 0x14, 0xC0
        yield uart - 0x20000 + 0x08, 0x10
        yield uart - 0x20000 + 0x0C, 0x200C
    for ch in range(8):
        at = 0x8 + 0x14 * ch
        yield at, 0
        yield at + 4, rng.choice((1, 16, 0xFFFF))
        yield at + 8, 0x40000000 + rng.choice((0x13804, 0x4404, 0x4804, 0x2084C))
        yield at + 12, win + rng.choice((0, 1, 0x20000 - 0x4000 - 2))
        yield at, 1 | rng.getrandbits(14) & ~0
    yield STEP, 5_000_000


def n32_job(*writes: tuple[int, int]) -> Callable[[int], Job]:
    def make(base: int) -> Job:
        def job(_rng: random.Random, _win: int) -> Iterator[tuple[int, int]]:
            for offset in (0x14, 0x18, 0x1C):
                yield 0x40021000 - base + offset, 0xFFFFFFFF
            yield from writes
        return job
    return make


TIMER = n32_job((0x28, 0), (0x2C, 1), (0x34, 1), (0x18, 0x68), (0x20, 1), (0x0C, 1),
                (0x00, 1), (STEP, 1_000_000))
USART = n32_job((0x08, 0x10), (0x0C, 0x20AC), (0x04, 0x55), (0x04, 0xAA), (STEP, 1_000_000))
FLASH = n32_job((0x04, 0x45670123), (0x04, 0xCDEF89AB), (0x10, 2), (0x14, 0x08010000),
                (0x10, 0x42), (0x10, 1))
ADC = n32_job((0x08, 1), (0x34, 5), (0x08, 0x500001), (STEP, 1_000_000))

DEVICES = {
    "ve": Device(0x01C0E000, 0xC00, ve_job),
    "de": Device(0x05100000, 0x4000, de_job, partners=("scaler", "tcon")),
    "scaler": Device(0x05120000, 0x100),
    "tcon": Device(0x05461000, 0x100, fixed((0x40, 1 << 31 | 0x10), (0, 1 << 31)),
                   partners=("de",)),
    "iommu": Device(0x02010000, 0x200, fixed((0x50, -0x4000), (0x20, 1), (0x198, 1),
                                             (0x198, 0x101)), partners=("ve", "de")),
    "dmac": Device(0x03002000, 0x500, fixed((0x108, -4), (0x100, 1))),
    "smhc0": Device(0x04020000, 0x200, smhc_job),
    "smhc2": Device(0x04022000, 0x200, fixed((0x18, 0x80002251), (0x80, 0x82))),
    "emac": Device(0x04500000, 0x100, emac_job),
    "ehci0": Device(0x04101000, 0x100, usb_job(0x04101000, ((1, 1), (2, 1), (1, 0)),
                                                (PULL_CAMERA, PLUG_CAMERA))),
    "ehci1": Device(0x04200000, 0x100, usb_job(0x04200000, ((2, 0), (1, 1)),
                                                (PULL_STICK, PLUG_STICK))),
    "schedule": Device(0x04200000, 0x100, fixed(
        (0x24, -4096), (0x28, -4098), (0x50, 1), (0x54, 0x1101), (0x54, 0x1001),
        (0x10, 0x31))),
    "ohci0": Device(0x04101400, 0x100, fixed(
        (0x18, -4096), (0x20, -4096), (0x28, -4096), (0x4, 0xBF), (0x8, 6))),
    "ohci1": Device(0x04200400, 0x100, ohci_job),
    "otg": Device(0x04100000, 0x800),
    "twi3": Device(0x02502C00, 0x400, fixed((0x200, 0x80000001))),
    "spi0": Device(0x04025000, 0x400, fixed((0x4, 0x83), (0x8, 1 << 31))),
    "tpadc": Device(0x02009C00, 0x30, fixed((0x4, 0x20))),
    "pio": Device(0x02000000, 0x400),
    "pwm": Device(0x02000C00, 0x200),
    "ccu": Device(0x02001000, 0x1000),
    "timer": Device(0x02050000, 0x100),
    "rtc": Device(0x07090000, 0x200),
    "uart3": Device(0x02500C00, 0x100),
    "ce": Device(0x03040000, 0x200),
    "sid": Device(0x03006000, 0x200),
    "n32-dma": Device(0x40020000, 0x600, n32_dma_job, "boards", ("n32-usart1", "n32-adc")),
    "n32-usart1": Device(0x40013800, 0x20, USART(0x40013800), "boards"),
    "n32-usart2": Device(0x40004400, 0x20, USART(0x40004400), "boards"),
    "n32-tim1": Device(0x40012C00, 0x70, TIMER(0x40012C00), "boards"),
    "n32-tim2": Device(0x40000000, 0x70, TIMER(0x40000000), "boards"),
    "n32-tim6": Device(0x40001000, 0x70, TIMER(0x40001000), "boards"),
    "n32-adc": Device(0x40020800, 0x60, ADC(0x40020800), "boards", ("n32-dma",)),
    "n32-flash": Device(0x40022000, 0x30, FLASH(0x40022000), "boards"),
    "n32-rcc": Device(0x40021000, 0x40, None, "boards", ("n32-usart1", "n32-tim2")),
    "n32-gpio": Device(0x40010000, 0x2800, TIMER(0x40010000), "boards"),
    "n32-spi": Device(0x40013000, 0x20, USART(0x40013000), "boards"),
    "n32-bkp": Device(0x40006C00, 0x800, None, "boards"),
    "n32-iwdg": Device(0x40003000, 0x20, n32_job((0, 0x5555), (4, 0), (8, 5), (0, 0xCCCC),
                                                 (STEP, 1_000_000))(0x40003000), "boards"),
    "n32-core": Device(0xE000E000, 0x1000, None, "boards"),
}


def value(rng: random.Random, m: Machine) -> int:
    kind = rng.randrange(8)
    if kind < 3:
        return m.window + rng.randrange(0, m.length, 4 if kind else 16)
    if kind == 3:
        return rng.choice(SMALL)
    if kind == 4:
        return rng.choice(EDGE)
    if kind == 5:  # two sizes in one word
        return rng.choice(SMALL) << 16 | rng.choice(SMALL)
    if kind == 6 and rng.random() < 0.5:  # an active USB transfer descriptor
        return rng.choice((0, 8, 18, 512, 0x4000)) << 16 | rng.randrange(3) << 8 | 0x8C80
    if kind == 6:  # end of RAM, registers, nothing
        return rng.choice((m.ram_end - 4, 0x02010000, 0x0, 0xF0000000))
    return rng.getrandbits(32)


def fill(q: Qtest, rng: random.Random, m: Machine) -> None:
    data = b"".join(value(rng, m).to_bytes(4, "little") for _ in range(1024))
    q.write(m.window, data * (m.length // len(data)))


def act(rng: random.Random, path: str, n: int, log: list[str]) -> None:
    """One thing that the person at the machine or the page does."""
    owner, name, v = HOST_ACTIONS[n]
    if n == PICTURE:
        data = picture(rng)
        v = f"{path}.jpg"
        Path(v).write_bytes(data)
        log.append(f"picture of {len(data)} bytes")
    else:
        log.append(f"{owner} {name} = {v}")
    with contextlib.suppress(AssertionError):  # it may refuse
        qmp(path, "qom-set", path=owner, property=name, value=v)


def poke(q: Qtest, rng: random.Random, name: str, log: list[str], path: str) -> None:
    dev = DEVICES[name]
    m = MACHINES[dev.machine]

    def write(addr: int, v: int) -> None:
        log.append(f"{addr:#x} = {v:#x}")
        q.w(addr, v)

    if dev.job and rng.random() < 0.05:
        broken = rng.choice((0, 0.02, 0.1))  # part of the values
        for offset, v in dev.job(rng, m.window):
            if offset == STEP:
                q.step(v)
            elif offset == HOST:
                act(rng, path, v, log)
            else:
                write(dev.base + offset,
                      value(rng, m) if rng.random() < broken else v & 0xFFFFFFFF)
    elif name in HOST_OF and rng.random() < 0.02:
        act(rng, path, rng.choice(HOST_OF[name]), log)
    elif rng.random() < 0.15:
        q.r(dev.base + rng.randrange(0, dev.length, 4))
    else:
        write(dev.base + rng.randrange(0, dev.length, 4), value(rng, m))


def save_and_load(q: Qtest, tmp: str, n: int, m: Machine) -> Qtest:
    """The machine goes on in a new process."""
    state = f"file:{tmp}/state{n}"
    qmp(f"{tmp}/qmp{n}", "migrate", uri=state)

    def done(path: str) -> bool:
        status = qmp(path, "query-migrate").get("status")
        if status == "failed":
            raise RuntimeError("a machine of this state does not load")
        return status == "completed"

    until(lambda: done(f"{tmp}/qmp{n}"))
    r = start(tmp, n + 1, m.nic, *m.args(tmp), "-incoming", "defer")
    # The clock of qtest is not saved. Devices count on time that goes forward.
    r.cmd(f"clock_set {int(q.cmd("clock_step 1")[0])}")
    qmp(f"{tmp}/qmp{n + 1}", "migrate-incoming", uri=state)
    until(lambda: done(f"{tmp}/qmp{n + 1}"))
    q.close()
    return r


def start(tmp: str, n: int, nic: str, *args: str) -> Qtest:
    q = Qtest("-serial", "null", "-qmp", f"unix:{tmp}/qmp{n},server=on,wait=off", *args,
              nic=("-nic", nic))
    q.sock.settimeout(LIMIT)
    return q


def run_round(name: str, seed: int, steps: int, log: list[str]) -> None:
    rng = random.Random(f"{name} {seed}")
    names = (name, name, name, *DEVICES[name].partners)
    m = MACHINES[DEVICES[name].machine]
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        n = 0
        q = start(tmp, n, m.nic, *m.args(tmp))
        try:
            for i in range(steps):
                if i % 200 == 0:
                    fill(q, rng, m)
                poke(q, rng, rng.choice(names), log, f"{tmp}/qmp{n}")
                if rng.random() < 0.1:
                    q.step(rng.choice((1, 1000, 1_000_000, 20_000_000)))
                if i == steps // 2:
                    log.append("save and load")
                    q = save_and_load(q, tmp, n, m)
                    n += 1
            log.append("reset")
            qmp(f"{tmp}/qmp{n}", "system_reset")
            q.step(1_000_000)
            q.r(m.window)
        except BaseException:
            with contextlib.suppress(Exception):
                q.proc.kill()
            raise
        finally:
            with contextlib.suppress(Exception):
                q.close()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--seconds", type=float, default=50)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--steps", type=int, default=600)
    ap.add_argument("--rounds", type=int, default=0, help="0: until the time is over")
    ap.add_argument("device", nargs="*", metavar="DEVICE")
    opts = ap.parse_args()
    if unknown := set(opts.device) - DEVICES.keys():
        ap.error(f"unknown device {' '.join(sorted(unknown))}")
    end = time.monotonic() + opts.seconds
    failed = rounds = 0
    seed = opts.seed
    while time.monotonic() < end and (not opts.rounds or seed < opts.seed + opts.rounds):
        for name in opts.device or DEVICES:
            log: list[str] = []
            rounds += 1
            try:
                run_round(name, seed, opts.steps, log)
            except (RuntimeError, OSError, AssertionError, ValueError) as e:
                failed += 1
                print(f"FAIL {name} --seed {seed}: {type(e).__name__}: {e}")
                print("  " + "\n  ".join(log[-6:]), flush=True)
        seed += 1
    print(f"{rounds} rounds, {failed} failed")
    return failed != 0


if __name__ == "__main__":
    sys.exit(main())
