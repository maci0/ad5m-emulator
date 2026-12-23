#!/usr/bin/env python3
"""Register, descriptor and PHY tests of the T113 Ethernet model.

    python3 tests/soc/test_emac.py [CASE ...]

qtest drives the registers, a pair of datagram sockets is the network. No guest
runs. AD5M_QEMU selects the binary (default: build/native/qemu-system-arm).
AD5M_FUZZ_SEEDS is the number of seeds of the fuzz case (default 4) and
AD5M_FUZZ_FIRST the first one (default 1).
"""

import os
import random
import socket
import tempfile
import time
import unittest
import zlib
from pathlib import Path

from test_soc import DRAM, QEMU, Qtest, Twin, qmp, until

EMAC = 0x04500000
CTL1, STA, EN = EMAC + 0x04, EMAC + 0x08, EMAC + 0x0C
TX0, TX1, TX_LIST = EMAC + 0x10, EMAC + 0x14, EMAC + 0x20
RX0, RX1, RX_LIST = EMAC + 0x24, EMAC + 0x28, EMAC + 0x34
FILTER, HASH0, HASH1 = EMAC + 0x38, EMAC + 0x40, EMAC + 0x44
MII_CMD, MII_DATA = EMAC + 0x48, EMAC + 0x4C
ADDR_HI, ADDR_LO = EMAC + 0x50, EMAC + 0x54
TX_CUR, RX_CUR = EMAC + 0xB4, EMAC + 0xC4
# SPI 46 is interrupt 78 of the GIC.
GIC_PENDING, GIC_BIT = 0x03021000 + 0x208, 1 << 14

ENABLE, DMA_ON, START = 1 << 31, 1 << 30, 1 << 31
OWN, FIRST, LAST, INT = 1 << 31, 1 << 29, 1 << 30, 1 << 31
CHECKSUM = 3 << 27
INT_TX, INT_TX_UA, INT_RX, INT_RX_UA = 1, 1 << 2, 1 << 8, 1 << 9
RX_FIRST, RX_LAST, RX_NO_BUF, RX_ERROR = 1 << 9, 1 << 8, 1 << 14, 1 << 15

MAC = bytes.fromhex("02ad5e000001")
PEER = bytes.fromhex("02ad5e0000fe")
RING, BUFS = DRAM + 0x10000, DRAM + 0x100000


class Net(Qtest):
    """The machine with its port on a datagram socket."""

    def __init__(self, *args: str) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        ours, theirs = f"{self.tmp.name}/a", f"{self.tmp.name}/b"
        self.wire = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        self.wire.bind(ours)
        self.wire.settimeout(10)
        net = f"dgram,id=n,local.type=unix,local.path={theirs},"
        net += f"remote.type=unix,remote.path={ours}"
        super().__init__(
            *args,
            nic=("-netdev", net, "-net", "nic,model=emac,netdev=n"),
        )
        try:
            self.r(STA)  # an answer means that the network exists
            self.wire.connect(theirs)
        except BaseException:
            self.close()
            raise

    def close(self) -> None:
        super().close()
        self.wire.close()
        self.tmp.cleanup()

    def desc(self, addr: int, *words: int) -> None:
        self.write(addr, b"".join(w.to_bytes(4, "little") for w in words))

    def mdio(self, phy: int, reg: int, value: int | None = None) -> int:
        cmd = phy << 12 | reg << 4 | 1
        if value is not None:
            self.w(MII_DATA, value)
            cmd |= 2
        self.w(MII_CMD, cmd)
        assert not self.r(MII_CMD) & 1
        return self.r(MII_DATA)

    def pending(self) -> bool:
        return bool(self.r(GIC_PENDING) & GIC_BIT)

    def rx_on(self, sizes: list[int], ctl: int = 0) -> None:
        """A receive ring whose last descriptor points to the first."""
        for i, size in enumerate(sizes):
            nxt = RING + 16 * ((i + 1) % len(sizes))
            self.desc(RING + 16 * i, OWN, size | ctl, BUFS + 0x1000 * i, nxt)
        self.w(ADDR_HI, int.from_bytes(MAC[4:], "little"))
        self.w(ADDR_LO, int.from_bytes(MAC[:4], "little"))
        self.w(RX_LIST, RING)
        self.w(RX1, DMA_ON)
        self.w(RX0, ENABLE)

    def until(self, reg: int, mask: int) -> int:
        """Frames arrive through the main loop, so wait a moment for them."""
        end = time.monotonic() + 10
        while not (value := self.r(reg)) & mask:
            if time.monotonic() > end:
                raise AssertionError(f"{reg:#x}: {value:#x}, never {mask:#x}")
            time.sleep(0.005)
        return value

    def tx_on(self) -> None:
        self.w(TX_LIST, RING)
        self.w(TX0, ENABLE)
        self.w(TX1, DMA_ON | START)


def frame(size: int, to: bytes = MAC) -> bytes:
    return (to + PEER + b"\x88\xb5" + bytes(i & 0xFF for i in range(size)))[:size]


class Emac(unittest.TestCase):
    def start(self, *args: str) -> Net:
        q = Net(*args)
        self.addCleanup(q.close)
        return q

    def test_reset_values_and_soft_reset(self) -> None:
        q = self.start()
        self.assertEqual(q.r(CTL1), 0x08000000)
        self.assertEqual(q.r(ADDR_LO), 0xFFFFFFFF)
        for reg in (FILTER, HASH0, TX0, EN):
            q.w(reg, 0x10)
        q.w(CTL1, 1)
        self.assertEqual(q.r(CTL1), 0x08000000)
        for reg in (FILTER, HASH0, TX0, EN):
            self.assertEqual(q.r(reg), 0)

    def test_mdio_finds_one_phy_with_link(self) -> None:
        q = self.start()
        ids = [q.mdio(a, 2) for a in range(32)]
        self.assertEqual([a for a, i in enumerate(ids) if i != 0xFFFF], [1])
        self.assertNotIn(ids[1], (0, 0xFFFF))
        self.assertEqual(q.mdio(1, 1) & 0x24, 0x24)
        self.assertEqual(q.mdio(1, 5) & 0x1E0, 0x1E0)
        q.mdio(1, 0, 1 << 11)  # power down
        self.assertEqual(q.mdio(1, 1) & 0x24, 0)
        q.mdio(1, 0, 1 << 15)
        self.assertEqual(q.mdio(1, 0), 0x3100)
        self.assertEqual(q.mdio(1, 1) & 4, 4)

    def test_no_link_without_a_network_that_names_the_port(self) -> None:
        # The second machine has the network QEMU makes on its own.
        for nic in (("-nic", "none"), ()):
            with self.subTest(nic=nic):
                q = Qtest(nic=nic)
                self.addCleanup(q.close)
                q.w(MII_CMD, 1 << 12 | 2 << 4 | 1)
                self.assertNotIn(q.r(MII_DATA), (0, 0xFFFF))
                q.w(MII_CMD, 1 << 12 | 1 << 4 | 1)
                self.assertEqual(q.r(MII_DATA) & 0x24, 0)

    def test_transmit_two_parts(self) -> None:
        q = self.start()
        data = frame(300)
        q.write(BUFS, data)
        q.desc(RING, OWN, FIRST | 100, BUFS, RING + 16)
        q.desc(RING + 16, OWN, LAST | INT | 200, BUFS + 100, RING + 32)
        q.w(EN, INT_TX)
        q.tx_on()
        self.assertEqual(q.wire.recv(4096), data)
        self.assertEqual(q.r(RING) | q.r(RING + 16), 0)
        self.assertEqual(q.r(STA), INT_TX | INT_TX_UA)
        self.assertEqual(q.r(TX_CUR), RING + 32)
        self.assertTrue(q.pending())
        q.w(STA, INT_TX | INT_TX_UA)
        self.assertEqual(q.r(STA), 0)
        self.assertFalse(q.pending())

    def test_transmit_waits_for_the_rest_of_a_frame(self) -> None:
        q = self.start()
        data = frame(300)
        q.write(BUFS, data)
        q.desc(RING, OWN, FIRST | 100, BUFS, RING + 16)
        q.desc(RING + 16, 0, 0, 0, 0)
        q.tx_on()
        q.desc(RING + 16, OWN, LAST | 200, BUFS + 100, RING + 32)
        q.w(TX1, DMA_ON | START)
        self.assertEqual(q.wire.recv(4096), data)

    def test_transmit_fills_up_short_frames(self) -> None:
        q = self.start()
        q.write(BUFS, frame(20))
        for i, size in enumerate((0, 20)):
            q.desc(RING + 16 * i, OWN, FIRST | LAST | size, BUFS, RING + 16 * i + 16)
        q.tx_on()
        self.assertEqual(q.wire.recv(4096), bytes(60))
        self.assertEqual(q.wire.recv(4096), frame(20) + bytes(40))

    def test_transmit_checksum(self) -> None:
        q = self.start()
        ip = bytearray.fromhex("4500002000010000401100000a00020f0a000202")
        udp = bytes.fromhex("04d20035000c0000") + b"ping"
        q.write(BUFS, PEER + MAC + b"\x08\x00" + ip + udp)
        q.desc(RING, OWN, FIRST | LAST | CHECKSUM | 46, BUFS, RING + 16)
        q.tx_on()
        sent = q.wire.recv(4096)

        def total(data: bytes) -> int:
            value = sum(
                int.from_bytes(data[i : i + 2], "big") for i in range(0, len(data), 2)
            )
            while value >> 16:
                value = (value & 0xFFFF) + (value >> 16)
            return value

        self.assertEqual(total(sent[14:34]), 0xFFFF)
        pseudo = sent[26:34] + b"\x00\x11\x00\x0c"
        self.assertEqual(total(pseudo + sent[34:46]), 0xFFFF)

    def test_transmit_refuses_bad_descriptors(self) -> None:
        q = self.start()
        good = frame(60)
        q.write(BUFS, good)
        # Too long in three parts, then a buffer in device memory.
        for i, flags in enumerate((FIRST, 0, LAST)):
            q.desc(RING + 16 * i, OWN, flags | 2047, BUFS, RING + 16 * (i + 1))
        q.desc(RING + 48, OWN, FIRST | LAST | 64, EMAC, RING + 64)
        q.desc(RING + 64, OWN, FIRST | LAST | 60, BUFS, RING + 80)
        q.tx_on()
        self.assertEqual(q.wire.recv(4096), good)
        self.assertEqual(q.r(RING + 32), RX_ERROR | RX_NO_BUF)
        self.assertEqual(q.r(RING + 48), RX_ERROR | RX_NO_BUF)
        self.assertEqual(q.r(RING + 64), 0)

    def test_chains_without_an_end(self) -> None:
        """A cycle beside the start, and descriptors nobody can close."""
        q = self.start()
        q.desc(RING, 0, 0, 0, RING + 16)
        q.desc(RING + 16, 0, 0, 0, RING + 16)
        q.w(RX_LIST, RING)
        q.w(RX1, DMA_ON)
        q.w(RX0, ENABLE)
        q.wire.send(frame(60, b"\xff" * 6))
        q.until(STA, INT_RX_UA)
        for start in (0, EMAC, 0xFFFFFFF0, 0x06000000):
            q.w(TX_LIST, start)
            q.w(TX0, ENABLE)
            q.w(TX1, DMA_ON | START)
            q.r(TX_CUR)
        # Zero length, all owned, each pointing to itself after a refill.
        q.desc(RING, OWN, 0, BUFS, RING)
        q.w(TX_LIST, RING)
        q.w(TX1, DMA_ON | START)
        self.assertEqual(q.r(RING), 0)

    def test_receive(self) -> None:
        q = self.start()
        q.w(EN, INT_RX)
        q.rx_on([2047, 2047])
        data = frame(300)
        q.wire.send(data)
        q.until(STA, INT_RX)
        self.assertTrue(q.pending())
        self.assertEqual(q.r(RING), 304 << 16 | RX_FIRST | RX_LAST)
        fcs = zlib.crc32(data).to_bytes(4, "little")
        self.assertEqual(q.read(BUFS, 304), data + fcs)
        self.assertEqual(q.r(RX_CUR), RING + 16)
        q.w(STA, INT_RX)
        self.assertFalse(q.pending())
        # A short frame is filled up to 60 bytes.
        q.wire.send(frame(20))
        q.until(STA, INT_RX)
        self.assertEqual(q.r(RING + 16), 64 << 16 | RX_FIRST | RX_LAST)
        self.assertEqual(q.read(BUFS + 0x1000, 60), frame(20) + bytes(40))

    def test_dram_traffic(self) -> None:
        ring, bufs = (RING - DRAM) >> 15, (BUFS - DRAM) >> 15
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            q = self.start("-M", f"twin={tmp}/twin")
            twin = Twin(f"{tmp}/twin")
            q.desc(RING, OWN, FIRST | 100, BUFS, RING + 16)
            q.desc(RING + 16, OWN, LAST | 200, BUFS + 0x7F80, 0)
            q.tx_on()
            q.wire.recv(4096)
            # The third descriptor, at address 0 below the DRAM, is no traffic.
            self.assertEqual(twin.dram(), {ring: 2, bufs: 2, bufs + 1: 1})
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            q = self.start("-M", f"twin={tmp}/twin")
            twin = Twin(f"{tmp}/twin")
            q.rx_on([2047, 2047])
            q.wire.send(frame(300))
            q.until(STA, INT_RX)
            self.assertEqual(twin.dram(), {ring: 1, bufs: 1})

    def test_receive_in_parts_and_cut(self) -> None:
        q = self.start()
        q.rx_on([128, 128, 128])
        data = frame(196)
        q.wire.send(data)
        q.until(STA, INT_RX)
        self.assertEqual(q.r(RING), RX_FIRST)
        self.assertEqual(q.r(RING + 16), 200 << 16 | RX_LAST)
        self.assertEqual(q.read(BUFS, 128) + q.read(BUFS + 0x1000, 68), data)
        q.w(STA, INT_RX)
        q.wire.send(data)  # one descriptor left
        q.until(STA, INT_RX)
        self.assertEqual(
            q.r(RING + 32),
            128 << 16 | RX_FIRST | RX_LAST | RX_NO_BUF | RX_ERROR,
        )

    def test_receive_keeps_frames_until_there_is_room(self) -> None:
        q = self.start()
        q.rx_on([2047])
        for size in (60, 61, 62):
            q.wire.send(frame(size))
        for size in (60, 61, 62):
            q.until(STA, INT_RX)
            q.until(STA, INT_RX_UA) if size < 62 else None
            self.assertEqual(q.r(RING) >> 16, size + 4)
            q.w(STA, INT_RX | INT_RX_UA)
            q.desc(RING, OWN)
            q.w(EN, INT_RX)

    def test_filter(self) -> None:
        q = self.start()
        q.rx_on([2047] * 16)
        group, other = bytes.fromhex("01005e0000fb"), bytes.fromhex("02ad5e0000aa")
        everyone = b"\xff" * 6

        def count(to: bytes) -> int:
            """1 when the frame arrives; a marker frame proves it is done."""
            before = q.r(RX_CUR)
            q.wire.send(frame(60, to))
            old = q.r(FILTER)
            time.sleep(0.05)
            q.w(FILTER, old)
            return (q.r(RX_CUR) - before) // 16 % 16

        self.assertEqual(
            [count(a) for a in (MAC, other, group, everyone)], [1, 0, 0, 1]
        )
        q.w(FILTER, 1 << 16 | 1 << 17)
        self.assertEqual([count(a) for a in (group, everyone)], [1, 0])
        q.w(FILTER, 1 << 9)
        self.assertEqual(count(group), 0)
        # bitrev32(crc32_le(~0, addr)) >> 26, as the driver computes it
        bit = int(f"{zlib.crc32(group):032b}"[::-1], 2) >> 26
        q.w(HASH0 if bit & 32 else HASH1, 1 << (bit & 31))
        self.assertEqual(count(group), 1)
        q.w(FILTER, 1 << 31)
        self.assertEqual(count(other), 1)

    def test_state_survives_migration(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = f"{tmp}/state"
            q = self.start("-qmp", f"unix:{tmp}/qmp,server=on,wait=off")
            q.write(BUFS, frame(300))
            q.desc(RING, OWN, FIRST | 100, BUFS, RING + 16)
            q.tx_on()  # half a frame is inside the controller now
            q.w(FILTER, 1 << 16)
            q.mdio(1, 4, 0x61)
            qmp(f"{tmp}/qmp", "migrate", uri=f"file:{state}")
            until(lambda: qmp(f"{tmp}/qmp", "query-migrate")["status"]
                  == "completed")
            r = self.start("-incoming", f"file:{state}")
            until(lambda: r.r(FILTER) == 1 << 16)
            self.assertEqual(r.mdio(1, 4), 0x61)
            r.desc(RING + 16, OWN, LAST | 200, BUFS + 100, RING + 32)
            r.w(TX1, DMA_ON | START)
            # QEMU announces the machine with RARP frames first.
            while (got := r.wire.recv(4096))[12:14] == b"\x80\x35":
                pass
            self.assertEqual(got, frame(300))


class Fuzz(unittest.TestCase):
    """Random registers, descriptors and frames. Every step has to end."""

    STEPS = 40_000
    STEP_LIMIT_S = 5

    def run_seed(self, seed: int) -> float:
        rng = random.Random(seed)
        q = Net()
        q.wire.setblocking(False)
        worst = 0.0
        sent = closed = 0
        try:
            spots = [RING + 16 * i for i in range(8)]
            odd = [0, 3, EMAC, EMAC + 0x14, 0x06000000, 0x47FFFFF8, 0xFFFFFFFC]

            def place() -> int:
                if rng.random() < 0.9:
                    return rng.choice(spots)
                return rng.choice([*odd, rng.getrandbits(32)])

            for _ in range(self.STEPS):
                begin = time.monotonic()
                kind = rng.random()
                if kind < 0.35:
                    status = OWN if rng.random() < 0.8 else rng.getrandbits(32)
                    ctl = rng.getrandbits(32)
                    if rng.random() < 0.6:
                        ctl &= ~0x7FF | rng.choice((0, 0x3F, 0x1FF))
                    if rng.random() < 0.5:
                        ctl |= FIRST | LAST
                    buf = place() if rng.random() < 0.3 else BUFS
                    q.desc(rng.choice(spots), status, ctl, buf, place())
                elif kind < 0.55:
                    q.w(rng.choice((TX1, RX1)), DMA_ON | START)
                    q.w(rng.choice((TX0, RX0)), ENABLE)
                elif kind < 0.65:
                    q.w(rng.choice((TX_LIST, RX_LIST)), place())
                    q.w(FILTER, 1 << 31)
                elif kind < 0.7:
                    q.w(FILTER, 1 << 31)
                elif kind < 0.85:
                    try:
                        size = rng.choice((1, 5, 60, 1514, 2044, 2045, 9000))
                        q.wire.send(rng.randbytes(size))
                    except BlockingIOError:
                        pass
                elif kind < 0.93:
                    offset = 4 * rng.randrange(0x110 // 4)
                    q.w(EMAC + offset, rng.getrandbits(32))
                else:
                    closed += bool(q.r(rng.choice(spots)) & RX_LAST)
                    q.r(EMAC + 4 * rng.randrange(0x10000 // 4))
                try:
                    while q.wire.recv(65536):
                        sent += 1
                except BlockingIOError:
                    pass
                worst = max(worst, time.monotonic() - begin)
            q.w(CTL1, 1)
            self.assertEqual(q.r(CTL1), 0x08000000)
            self.assertIsNone(q.proc.poll())

            self.assertGreater(min(sent, closed), 50, "the DMA paths did not run")
        finally:
            q.close()
        return worst

    def test_random_steps(self) -> None:
        first = int(os.environ.get("AD5M_FUZZ_FIRST", "1"))
        for seed in range(first, first + int(os.environ.get("AD5M_FUZZ_SEEDS", "4"))):
            with self.subTest(seed=seed):
                self.assertLess(self.run_seed(seed), self.STEP_LIMIT_S)


if __name__ == "__main__":
    assert Path(QEMU).is_file(), f"{QEMU} not found: run scripts/build-native.sh"
    unittest.main(verbosity=2)
