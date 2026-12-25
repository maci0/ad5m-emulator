#!/usr/bin/env python3
"""Register-level checks of the T113 models, and a boot check for gate G1.

    python3 tests/soc/test_soc.py [CASE ...]

The register cases drive the machine through qtest, without a guest. The boot
case runs only when these name readable files:
    AD5M_KERNEL     stock uImage, with sunxi.dtb next to it
    AD5M_DISK       raw eMMC image with a root filesystem on partition 6
AD5M_QEMU selects the binary (default: build/native/qemu-system-arm).
"""

import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "tests/plant")]
import child
from twin import Twin

QEMU = os.environ.get("AD5M_QEMU", str(ROOT / "build/native/qemu-system-arm"))
KERNEL = os.environ.get("AD5M_KERNEL", "")
DISK = os.environ.get("AD5M_DISK", "")
BOOT_LIMIT_S = 100

DRAM = 0x40000000
PIO = 0x02000000
CCU = 0x02001000
WDT = 0x020500A0
SID = 0x03006000
DMAC = 0x03002000
HWLOCK = 0x03005000
SMHC0 = 0x04020000
TPADC = 0x02009C00
IOMMU = 0x02010000
EHCI1 = 0x04200010  # operational registers
OHCI1 = 0x04200400
RTC = 0x07090000
UART3 = 0x02500C00
STAGE_UBOOT = 3  # AD5M_STAGE_UBOOT

# A busy disk holds up a mapped twin file and saved machines for many seconds.
if "TMPDIR" not in os.environ and os.access("/dev/shm", os.W_OK):
    tempfile.tempdir = "/dev/shm"


def qmp(path: str, command: str, /, **args: object) -> dict:
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(20)
        sock.connect(path)
        file = sock.makefile("rw")
        file.readline()
        for cmd, arg in (("qmp_capabilities", {}), (command, args)):
            file.write(json.dumps({"execute": cmd, "arguments": arg}) + "\n")
            file.flush()
            while "return" not in (reply := json.loads(file.readline())):
                if "error" in reply:
                    raise AssertionError(reply["error"]["desc"])
        return reply["return"]


def until(ready: Callable[[], bool]) -> None:
    for _ in range(200):
        if ready():
            return
        time.sleep(0.05)
    raise TimeoutError("not within 10 s")


class Qtest:
    """One QEMU under qtest control; virtual time moves only on request."""

    def __init__(self, *args: str, nic: tuple[str, ...] = ("-nic", "none")) -> None:
        self.dir = tempfile.TemporaryDirectory()
        path = f"{self.dir.name}/qtest"
        listener = socket.socket(socket.AF_UNIX)
        listener.bind(path)
        listener.listen(1)
        listener.settimeout(30)
        self.proc = child.start(
            [QEMU, "-M", "ad5m", "-accel", "qtest", "-qtest", f"unix:{path}",
             "-qtest-log", "none",
             "-display", "none", "-monitor", "none", *nic, *args],
            stdin=subprocess.DEVNULL,
        )
        self.sock, _ = listener.accept()
        listener.close()
        self.sock.settimeout(30)
        self.file = self.sock.makefile("rw")

    def close(self) -> None:
        self.file.close()
        self.sock.close()
        child.stop(self.proc, 30)
        self.dir.cleanup()

    def cmd(self, line: str) -> list[str]:
        self.file.write(line + "\n")
        self.file.flush()
        while True:
            reply = self.file.readline().split()
            if not reply:
                raise RuntimeError(f"QEMU went away after {line!r}")
            if reply[0] != "IRQ":
                break
        if reply[0] != "OK":
            raise RuntimeError(f"{line!r}: {reply}")
        return reply[1:]

    def r(self, addr: int) -> int:
        return int(self.cmd(f"readl {addr:#x}")[0], 16)

    def w(self, addr: int, value: int) -> None:
        self.cmd(f"writel {addr:#x} {value:#x}")

    def read(self, addr: int, size: int) -> bytes:
        return bytes.fromhex(self.cmd(f"read {addr:#x} {size:#x}")[0][2:])

    def write(self, addr: int, data: bytes) -> None:
        self.cmd(f"write {addr:#x} {len(data):#x} 0x{data.hex()}")

    def step(self, ns: int) -> None:
        self.cmd(f"clock_step {ns}")


class Registers(unittest.TestCase):
    def start(self, *args: str) -> Qtest:
        q = Qtest(*args)
        self.addCleanup(q.close)
        return q

    def test_byte_access_changes_one_byte(self) -> None:
        q = self.start()
        for reg in (0x03000100, PIO + 0x30):
            q.w(reg, 0x11223344)
            self.assertEqual(int(q.cmd(f"readb {reg + 2:#x}")[0], 16), 0x22)
            self.assertEqual(int(q.cmd(f"readw {reg + 2:#x}")[0], 16), 0x1122)
            q.cmd(f"writeb {reg + 1:#x} 0x55")
            self.assertEqual(q.r(reg), 0x11225544)

    def test_cores_have_4k_pages(self) -> None:
        """With 1K pages a DACR write of the kernel empties the TLB. A saved
        machine names the page size unless it is 1K."""
        with tempfile.TemporaryDirectory() as tmp:
            path, state = f"{tmp}/qmp", Path(tmp, "state")
            self.start("-qmp", f"unix:{path},server=on,wait=off")
            qmp(path, "migrate", uri=f"file:{state}")

            def saved() -> bool:
                status = qmp(path, "query-migrate").get("status")
                self.assertNotEqual(status, "failed")
                return status == "completed"

            until(saved)
            with state.open("rb") as file:
                head = file.read(4096)
        name = b"configuration/target-page-bits"
        self.assertTrue(name in head, "pages of 1K")
        at = head.index(name) + len(name) + 4  # version
        self.assertEqual(int.from_bytes(head[at:at + 4]), 12)

    def test_ehci_list_outside_memory(self) -> None:
        """A list the controller cannot read halts it, not the emulator."""
        nowhere = 0xF0000000
        for name, cmd, reg, base, entry in (
                ("async", 0x21, 0x18, nowhere, 0),
                ("frame list", 0x11, 0x14, nowhere, 0),
                ("periodic QH", 0x11, 0x14, DRAM, nowhere | 2),
                ("periodic siTD", 0x11, 0x14, DRAM, nowhere | 4)):
            with self.subTest(name):
                q = self.start()
                q.write(DRAM, entry.to_bytes(4, "little") * 1024)
                q.w(EHCI1 + reg, base)
                q.w(EHCI1, cmd)
                for _ in range(4):
                    q.step(5_000_000)
                self.assertTrue(q.r(EHCI1 + 4) & (1 << 4), "no system error")
                self.assertFalse(q.r(EHCI1) & 1, "still running")

    def start_with_stick(self, *args: str) -> Qtest:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        stick = Path(tmp.name, "stick")
        stick.write_bytes(bytes(1 << 20))
        return self.start("-global", f"ad5m-usb-stick.image={stick}",
                          "-global", "ad5m-usb-stick.plugged=on", *args)

    def test_ehci_pid_of_a_data_endpoint(self) -> None:
        """A setup or reserved pid on endpoint 1 does not end the emulator."""
        for pid in (2, 3):
            with self.subTest(pid=pid):
                q = self.start_with_stick()
                qh, td = DRAM + 0x1000, DRAM + 0x2000
                words = [1, 1, 0x80 | 3 << 10 | pid << 8 | 8 << 16, DRAM]
                q.write(td, b"".join(w.to_bytes(4, "little") for w in words))
                words = [qh | 2, 512 << 16 | 1 << 15 | 2 << 12 | 1 << 8,
                         1 << 30, 0, td, 1, 0]
                q.write(qh, b"".join(w.to_bytes(4, "little") for w in words))
                q.w(EHCI1 + 0x40, 1)
                q.w(EHCI1 + 0x44, 1 << 12 | 1 << 8)
                q.w(EHCI1 + 0x44, 1 << 12)
                self.assertTrue(q.r(EHCI1 + 0x44) & 1 << 2)
                q.w(EHCI1 + 0x18, qh)
                q.w(EHCI1, 1 | 1 << 5)
                for _ in range(4):
                    q.step(5_000_000)
                self.assertEqual(q.r(td + 8) >> 16, 8)  # nothing moved

    def ehci1_transfer(self, q: Qtest, endpoint: int,
                       *parts: tuple[int, bytes | int]) -> bytes:
        """One transfer of (pid, data to send or size to read); what came in."""
        qh, td, buf = DRAM + 0x1000, DRAM + 0x2000, DRAM + 0x4000
        for i, (pid, data) in enumerate(parts):
            size = data if isinstance(data, int) else len(data)
            if isinstance(data, bytes) and data:
                q.write(buf + 0x1000 * i, data)
            last = i == len(parts) - 1
            words = [1 if last else td + 0x40 * (i + 1), 1,
                     0x80 | 3 << 10 | pid << 8 | size << 16 | i % 2 << 31,
                     buf + 0x1000 * i, 0, 0, 0, 0]
            q.write(td + 0x40 * i, b"".join(w.to_bytes(4, "little") for w in words))
        words = [qh | 2, 64 << 16 | 1 << 15 | (not endpoint) << 14 | 2 << 12 |
                 endpoint << 8, 1 << 30, 0, td, 1, 0]
        q.write(qh, b"".join(w.to_bytes(4, "little") for w in words))
        q.w(EHCI1 + 0x18, qh)
        q.w(EHCI1, 1 | 1 << 5)
        last_td = td + 0x40 * (len(parts) - 1)
        for _ in range(20):
            q.step(1_000_000)
            if not q.r(last_td + 8) & 0x80:
                break
        q.w(EHCI1, 0)
        q.step(1_000_000)
        self.assertEqual(q.r(last_td + 8) & 0xC0, 0)
        i, size = next(((i, d) for i, (_, d) in enumerate(parts)
                        if isinstance(d, int) and d), (0, 0))
        return b"".join(q.r(buf + 0x1000 * i + k).to_bytes(4, "little")
                        for k in range(0, size, 4))[:size]

    def test_stick_class_reset_drops_the_command(self) -> None:
        """Linux sends it after a transport error, then the next command."""
        q = self.start_with_stick()
        q.w(EHCI1 + 0x40, 1)
        q.w(EHCI1 + 0x44, 1 << 12 | 1 << 8)
        q.w(EHCI1 + 0x44, 1 << 12)

        def control(request: str) -> None:
            self.ehci1_transfer(q, 0, (2, bytes.fromhex(request)), (1, b""))

        def command(tag: int, length: int) -> None:  # TEST UNIT READY
            self.ehci1_transfer(q, 2, (0, struct.pack(
                "<IIIBBB16x", 0x43425355, tag, length, 0x80, 0, 6)))

        control("0009010000000000")  # SET_CONFIGURATION 1
        command(1, 512)  # announces data that this command does not have
        control("21ff000000000000")
        command(2, 0)
        status = self.ehci1_transfer(q, 1, (1, 13))
        self.assertEqual(struct.unpack("<III", status[:12]), (0x53425355, 2, 0))

    def test_ohci_isochronous_endpoint_without_direction(self) -> None:
        q = self.start_with_stick()
        hcca, ed, td = DRAM + 0x1000, DRAM + 0x2000, DRAM + 0x3000
        q.write(hcca, ed.to_bytes(4, "little") * 32)
        words = [64 << 16 | 1 << 15 | 1 << 7, 0, td, 0]
        q.write(ed, b"".join(w.to_bytes(4, "little") for w in words))
        offsets = b"".join((0xE000 + 8 * i).to_bytes(2, "little")
                           for i in range(8))
        words = [7 << 24, DRAM + 0x4000, 0, DRAM + 0x4FFF]
        q.write(td, b"".join(w.to_bytes(4, "little") for w in words) + offsets)
        q.w(OHCI1 + 0x18, hcca)
        q.w(OHCI1 + 0x50, 1 << 16)  # power
        q.w(OHCI1 + 0x54, 1 << 4)   # reset, which enables the port
        self.assertTrue(q.r(OHCI1 + 0x54) & 1 << 1)
        q.w(OHCI1 + 0x04, 2 << 6 | 1 << 3 | 1 << 2)
        for _ in range(4):
            q.step(1_000_000)
        self.assertGreater(q.r(OHCI1 + 0x3C) & 0xFFFF, 1)
        self.assertEqual(q.r(ed + 8), td)  # still in the list

    def ohci1_bulk(self, q: Qtest, *lists: list[tuple[int, int, bytes | int]]) -> int:
        """Bulk list with one endpoint per list of (endpoint, pid, data to send
        or size to read), pid 0 setup, 1 out, 2 in. Returns where answers go."""
        words = lambda *w: b"".join(x.to_bytes(4, "little") for x in w)
        self.bulk = getattr(self, "bulk", DRAM + 0x10000) + 0x10000
        for i, tds in enumerate(lists):
            ed, td, buf = (self.bulk + 0x100 * i, self.bulk + 0x1000 * (i + 1),
                           self.bulk + 0x8000 + 0x1000 * i)
            for k, (_, pid, data) in enumerate(tds):
                size = data if isinstance(data, int) else len(data)
                if isinstance(data, bytes) and data:
                    q.write(buf + 0x200 * k, data)
                at = buf + 0x200 * k if size else 0
                q.write(td + 0x20 * k, words(
                    0xF << 28 | 1 << 18 | pid << 19, at, td + 0x20 * (k + 1),
                    at + size - 1 if size else 0))
            q.write(ed, words(64 << 16 | tds[0][0] << 7, td + 0x20 * len(tds),
                              td, ed + 0x100 if i + 1 < len(lists) else 0))
        q.w(OHCI1 + 0x28, self.bulk)
        q.w(OHCI1 + 0x08, 1 << 2)
        # The stick reads its image in the host's time.
        late = time.monotonic() + 10
        while time.monotonic() < late:
            q.step(1_000_000)
            if all(q.r(self.bulk + 0x100 * i + 8) & ~0xF == self.bulk +
                   0x1000 * (i + 1) + 0x20 * len(tds) for i, tds in enumerate(lists)):
                break
            time.sleep(0.001)
        for i, tds in enumerate(lists):
            for k in range(len(tds)):
                self.assertEqual(
                    q.r(self.bulk + 0x1000 * (i + 1) + 0x20 * k) >> 28, 0,
                    f"list {i}, transfer {k}")
        return self.bulk + 0x8000

    def ohci1_start(self, q: Qtest) -> None:
        q.write(DRAM + 0x1000, bytes(256))
        q.w(OHCI1 + 0x18, DRAM + 0x1000)
        q.w(OHCI1 + 0x50, 1 << 16)  # power
        q.w(OHCI1 + 0x54, 1 << 4)   # reset, which enables the port
        self.assertTrue(q.r(OHCI1 + 0x54) & 1 << 1)
        q.w(OHCI1 + 0x04, 2 << 6 | 1 << 5)

    def test_ohci_goes_on_while_a_command_ends(self) -> None:
        """OHCI serves its lists while a packet completes. What comes then must
        not meet the request that has just ended."""
        def command(tag: int, length: int, cdb: bytes) -> list:
            return [(2, 1, struct.pack("<IIIBBB16s", 0x43425355, tag, length,
                                       0x80, 0, len(cdb), cdb))]

        read = bytes([0x28, 0, 0, 0, 0, 0, 0, 0, 1, 0])  # one block
        reset = [(0, 0, bytes.fromhex("21ff000000000000")), (0, 2, 0)]
        status = (1, 2, 13)
        for name, answers, then in (
                ("status and command", [(1, 2, 1024), status], command(2, 0, bytes(6))),
                ("class reset", [(1, 2, 1024)], reset)):
            with self.subTest(name):
                q = self.start_with_stick()
                self.ohci1_start(q)
                self.ohci1_bulk(q, [(0, 0, bytes.fromhex("0009010000000000")), (0, 2, 0)])
                self.ohci1_bulk(q, command(1, 0, bytes(6)))  # clears UNIT ATTENTION
                self.ohci1_bulk(q, [status])
                # Announces more than the block, so that the data packet ends with the command.
                self.ohci1_bulk(q, command(1, 1024, read), answers, then)
                if then is reset:
                    self.ohci1_bulk(q, command(2, 0, bytes(6)))
                at = self.ohci1_bulk(q, [status])
                self.assertEqual(q.r(at), 0x53425355)
                self.assertEqual(q.r(at + 4), 2)

    def saved_and_loaded(self, start: Callable[..., Qtest], use: Callable[[Qtest], None],
                         change: Callable[[bytes], bytes] = bytes) -> Qtest:
        """A machine that `use` has worked with, after a save, which `change` may edit, and a load."""
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(tmp.cleanup)
        a, b, state = (f"{tmp.name}/{n}" for n in ("a", "b", "state"))
        q = start("-qmp", f"unix:{a},server=on,wait=off")
        use(q)
        qmp(a, "migrate", uri=f"file:{state}")
        until(lambda: qmp(a, "query-migrate")["status"] == "completed")
        Path(state).write_bytes(change(Path(state).read_bytes()))
        r = start("-qmp", f"unix:{b},server=on,wait=off", "-incoming", f"file:{state}")
        until(lambda: qmp(b, "query-migrate").get("status") == "completed")
        return r

    def test_saved_state_keeps_the_ohci(self) -> None:
        r = self.saved_and_loaded(self.start_with_stick, self.ohci1_start)
        self.assertEqual(r.r(OHCI1 + 0x04), 2 << 6 | 1 << 5)
        self.assertEqual(r.r(OHCI1 + 0x18), DRAM + 0x1000)
        self.assertTrue(r.r(OHCI1 + 0x54) & 1 << 1)
        for _ in range(20):
            r.step(1_000_000)
        self.assertGreater(r.r(OHCI1 + 0x3C) & 0xFFFF, 1)  # frames go on
        at = self.ohci1_bulk(r, [(0, 0, bytes.fromhex("8006000100001200")),
                                 (0, 2, 18), (0, 1, 0)])
        self.assertEqual(r.r(at + 0x200) & 0xFFFF, 0x0112)  # device descriptor

    def test_saved_state_keeps_a_descriptor_on_its_way(self) -> None:
        def setup(q: Qtest) -> None:
            q.w(EHCI1 + 0x40, 1)
            q.w(EHCI1 + 0x44, 1 << 12 | 1 << 8)
            q.w(EHCI1 + 0x44, 1 << 12)
            self.ehci1_transfer(q, 0, (2, bytes.fromhex("8006000100001200")))

        r = self.saved_and_loaded(self.start_with_stick, setup)
        self.assertEqual(self.ehci1_transfer(r, 0, (1, 18))[:2], b"\x12\x01")

    def test_iommu_counters_are_cleared_at_once(self) -> None:
        """The driver waits for it when its counters are switched on."""
        q = self.start()
        q.w(IOMMU + 0x210, 1)
        self.assertEqual(q.r(IOMMU + 0x210), 0)

    def test_ccu_pll_lock_follows_enable(self) -> None:
        q = self.start()
        lock = 1 << 28
        self.assertTrue(q.r(CCU) & lock)
        q.w(CCU, q.r(CCU) & ~(1 << 31))
        self.assertFalse(q.r(CCU) & lock)

    def test_sid_reads_a_fuse_word(self) -> None:
        q = self.start()
        q.w(SID + 0x40, (4 << 16) | (0xAC << 8) | 2)
        self.assertEqual(q.r(SID + 0x40) & 3, 0)
        self.assertEqual(q.r(SID + 0x60), q.r(SID + 0x204))

    def test_hwspinlock(self) -> None:
        q = self.start()
        lock = HWLOCK + 0x100 + 4 * 5
        self.assertEqual([q.r(lock), q.r(lock)], [0, 1])
        self.assertEqual(q.r(HWLOCK + 0x10), 1 << 5)
        q.w(lock, 0)
        self.assertEqual(q.r(lock), 0)

    def test_rtc_set_time(self) -> None:
        q = self.start("-rtc", "base=2026-01-02T03:04:05,clock=vm")
        self.assertEqual(q.r(RTC + 0x10), 20455 + 1)
        self.assertEqual(q.r(RTC + 0x14), 3 << 16 | 4 << 8 | 5)
        q.w(RTC + 0x10, 100)
        q.w(RTC + 0x14, 23 << 16 | 59 << 8 | 59)
        q.step(2_000_000_000)
        self.assertEqual(q.r(RTC + 0x10), 101)
        self.assertEqual(q.r(RTC + 0x14), 1)

    def test_pio_output_pull_and_edge(self) -> None:
        q = self.start()
        bank = PIO + 0x30  # B
        q.w(bank + 0x00, 0xFFFFFFF1)  # PB0 output
        q.w(bank + 0x10, 1)
        self.assertEqual(q.r(bank + 0x10), 1)
        # PB1 as a both-edge interrupt; the pull-up makes the edge.
        q.w(PIO + 0x220, 4 << 4)
        q.w(bank + 0x00, 0xFFFFFFE1)
        q.w(PIO + 0x234, ~0 & 0xFFFFFFFF)
        q.w(bank + 0x24, 1 << 2)
        self.assertEqual(q.r(PIO + 0x234), 2)
        q.w(PIO + 0x234, 2)
        self.assertEqual(q.r(PIO + 0x234), 0)

    def test_dmac_chain(self) -> None:
        q = self.start()
        src, dst, lli = DRAM + 0x10000, DRAM + 0x20000, DRAM + 0x30000
        data = bytes(range(256)) * 32
        q.write(src, data)
        cfg = 1 | 2 << 9 | (1 | 2 << 9) << 16
        half = len(data) // 2
        words = [cfg, src, dst, half, 8, lli + 0x20, 0, 0,
                 cfg, src + half, dst + half, half, 8, 0xFFFFF800]
        q.write(lli, b"".join(w.to_bytes(4, "little") for w in words))
        q.w(DMAC + 0x00, 4 << 8)
        q.w(DMAC + 0x188, lli)
        q.w(DMAC + 0x180, 1)
        q.step(1)
        self.assertEqual(q.read(dst, len(data)), data)
        self.assertEqual(q.r(DMAC + 0x10), 7 << 8)
        self.assertEqual(q.r(DMAC + 0x30), 0)

    def test_dram_traffic_of_the_dmac(self) -> None:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            q = self.start("-M", f"twin={tmp}/twin")
            twin = Twin(f"{tmp}/twin")
            self.assertEqual(twin.dram(), {})
            # Blocks 8 and 9 to the end of block 20 and one byte of block 21,
            # then the last block of the DRAM to a port of the SRAM.
            memory = 1 | 2 << 9
            lli = DRAM + (5 << 15)
            words = [memory | memory << 16, DRAM + (9 << 15) - 4096,
                     DRAM + (21 << 15) - 8191, 8192, 8, lli + 0x20, 0, 0,
                     memory | (memory | 1 << 8) << 16, DRAM + (4095 << 15),
                     0x00020000, 64, 8, 0xFFFFF800]
            q.write(lli, b"".join(w.to_bytes(4, "little") for w in words))
            self.assertEqual(twin.dram(), {})
            q.w(DMAC + 0x188, lli)
            q.w(DMAC + 0x180, 1)
            q.step(1)
            self.assertEqual(q.r(DMAC + 0x30), 0)
            self.assertEqual(twin.dram(),
                             {5: 2, 8: 1, 9: 1, 20: 1, 21: 1, 4095: 1})
            q.step(500_000_000)
            self.assertEqual(twin.dram(), {5: 1})

    def test_dram_traffic_of_a_usb_host(self) -> None:
        """GET_DESCRIPTOR of 18 bytes, into a buffer over a block border."""
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            stick = Path(tmp, "stick")
            stick.write_bytes(bytes(1 << 20))
            q = self.start("-M", f"twin={tmp}/twin",
                           "-global", f"ad5m-usb-stick.image={stick}",
                           "-global", "ad5m-usb-stick.plugged=on")
            twin = Twin(f"{tmp}/twin")
            qh, tds = DRAM + 0x1000, DRAM + 0x2000
            setup, data = DRAM + (6 << 15), DRAM + (9 << 15) - 8
            q.write(setup, bytes([0x80, 6, 0, 1, 0, 0, 18, 0]))
            active = 0x80 | 3 << 10
            words = [tds + 0x40, 1, active | 2 << 8 | 8 << 16, setup]
            q.write(tds, b"".join(w.to_bytes(4, "little") for w in words))
            words = [1, 1, active | 1 << 8 | 18 << 16 | 1 << 31, data,
                     DRAM + (9 << 15)]
            q.write(tds + 0x40,
                    b"".join(w.to_bytes(4, "little") for w in words))
            words = [qh | 2, 64 << 16 | 1 << 15 | 1 << 14 | 2 << 12, 1 << 30,
                     0, tds, 1, 0]
            q.write(qh, b"".join(w.to_bytes(4, "little") for w in words))
            q.w(EHCI1 + 0x40, 1)  # ports to the EHCI
            q.w(EHCI1 + 0x44, 1 << 12 | 1 << 8)
            q.w(EHCI1 + 0x44, 1 << 12)
            self.assertTrue(q.r(EHCI1 + 0x44) & 1 << 2)  # enabled
            q.w(EHCI1 + 0x18, qh)
            q.w(EHCI1, 1 | 1 << 5)
            for _ in range(20):
                q.step(1_000_000)
            self.assertEqual(q.r(tds + 0x48) & 0xFF, 0)
            self.assertEqual(q.read(data, 2), bytes([18, 1]))
            self.assertEqual(twin.dram(), {6: 1, 8: 1, 9: 1})

    def test_dmac_waits_for_a_request(self) -> None:
        q = self.start()
        lli = DRAM + 0x30000
        words = [1 | (46 | 1 << 8) << 16, DRAM, DRAM + 0x1000, 16, 8,
                 0xFFFFF800]
        q.write(lli, b"".join(w.to_bytes(4, "little") for w in words))
        q.w(DMAC + 0x108, lli)
        q.w(DMAC + 0x100, 1)
        q.step(1)
        self.assertEqual(q.r(DMAC + 0x30), 1)
        self.assertEqual(q.r(DMAC + 0x118), 16)
        q.w(DMAC + 0x100, 0)
        self.assertEqual(q.r(DMAC + 0x30), 0)

    def test_uart_drains_in_virtual_time(self) -> None:
        q = self.start("-serial", "null")
        q.w(UART3 + 0x0C, 0x83)
        q.w(UART3 + 0x00, 16)  # 30 MHz / 16 / 16 = 117187 baud
        q.w(UART3 + 0x0C, 0x03)
        for _ in range(256):
            q.w(UART3, 0x55)
        self.assertEqual(q.r(UART3 + 0x80), 256)
        self.assertEqual(q.r(UART3 + 0x7C) & 2, 0)
        q.step(128 * 85_334)
        self.assertEqual(q.r(UART3 + 0x80), 128)
        q.step(130 * 85_334)
        self.assertEqual(q.r(UART3 + 0x14) & 0x60, 0x60)

    def test_uart_fifo_reset_spares_the_byte_on_the_line(self) -> None:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            q = self.start("-serial", f"file:{tmp}/out")
            q.w(UART3 + 0x0C, 0x83)
            q.w(UART3 + 0x00, 16)
            q.w(UART3 + 0x0C, 0x03)
            for byte in b"Cxy":
                q.w(UART3, byte)
            q.w(UART3 + 0x08, 0x05)  # tcflush() right after write()
            q.step(3 * 85_334)
            self.assertEqual(q.r(UART3 + 0x14) & 0x60, 0x60)
            self.assertEqual(Path(f"{tmp}/out").read_bytes(), b"C")

    def test_saved_state_keeps_the_boot_stage(self) -> None:
        def stage(path: str) -> int:
            return Twin(path).state()["boot_stage"]

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            q = self.start("-M", f"twin={tmp}/a", "-serial", "null",
                           "-qmp", f"unix:{tmp}/qmp,server=on,wait=off")
            q.w(UART3 + 0x0C, 0x83)
            q.w(UART3 + 0x00, 16)
            q.w(UART3 + 0x0C, 0x03)
            for byte in b"U-Boot 20\n":
                q.w(UART3, byte)
            q.step(20_000_000)
            self.assertEqual(stage(f"{tmp}/a"), STAGE_UBOOT)
            qmp(f"{tmp}/qmp", "migrate", uri=f"file:{tmp}/state")
            until(lambda: qmp(f"{tmp}/qmp", "query-migrate")["status"]
                  == "completed")
            r = self.start("-M", f"twin={tmp}/b", "-serial", "null",
                           "-qmp", f"unix:{tmp}/qmp2,server=on,wait=off",
                           "-incoming", f"file:{tmp}/state")
            until(lambda: qmp(f"{tmp}/qmp2", "query-migrate").get("status")
                  == "completed")
            r.step(40_000_000)  # qtest's clock starts at 0 again
            self.assertGreater(Twin(f"{tmp}/b").vtime(), 20_000_000)
            self.assertEqual(stage(f"{tmp}/b"), STAGE_UBOOT)

    def test_finger_down_at_a_save_can_be_lifted(self) -> None:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            q = self.start("-M", f"twin={tmp}/a", "-serial", "null",
                           "-qmp", f"unix:{tmp}/qmp,server=on,wait=off")
            q.w(TPADC + 0x04, 1 << 5)  # MODE_EN
            Twin(f"{tmp}/a").command("TOUCH", 100, 200, 1)
            for _ in range(8):
                q.step(20_000_000)
            self.assertEqual(q.r(TPADC + 0x14) & 3, 1)  # down, not up
            qmp(f"{tmp}/qmp", "migrate", uri=f"file:{tmp}/state")
            until(lambda: qmp(f"{tmp}/qmp", "query-migrate")["status"]
                  == "completed")
            r = self.start("-M", f"twin={tmp}/b", "-serial", "null",
                           "-qmp", f"unix:{tmp}/qmp2,server=on,wait=off",
                           "-incoming", f"file:{tmp}/state")
            until(lambda: qmp(f"{tmp}/qmp2", "query-migrate").get("status")
                  == "completed")
            for _ in range(20):  # qtest's clock starts at 0 again
                r.step(20_000_000)
            self.assertEqual(r.r(TPADC + 0x14) & 3, 1)
            Twin(f"{tmp}/b").command("TOUCH", 100, 200, 0)
            for _ in range(8):
                r.step(20_000_000)
            self.assertEqual(r.r(TPADC + 0x14) & 3, 3)

    def test_unread_uart_loses_bytes_at_line_rate(self) -> None:
        for paced, kept in (("on", False), ("off", True)):
            with self.subTest(line_rate=paced), \
                    tempfile.TemporaryDirectory(
                        ignore_cleanup_errors=True) as tmp:
                path = f"{tmp}/serial"
                q = self.start("-serial", f"unix:{path},server=on,wait=off",
                               "-global", f"t113-uart.line-rate={paced}")
                q.r(UART3 + 0x14)  # answered once the sockets exist
                with socket.socket(socket.AF_UNIX) as peer:
                    peer.connect(path)
                    peer.sendall(bytes(range(200)) + bytes(100))
                    deadline = time.monotonic() + 10
                    while q.r(UART3 + 0x84) < 256 or (
                            paced == "on" and not q.r(UART3 + 0x14) & 2):
                        self.assertLess(time.monotonic(), deadline)
                        time.sleep(0.01)
                    self.assertEqual(q.r(UART3), 0)
                    self.assertEqual(q.r(UART3), 1)
                    q.w(UART3 + 0x08, 0x03)  # the driver does this at open
                    time.sleep(0.2)
                    self.assertEqual(q.r(UART3 + 0x84) > 0, kept)

    def test_watchdog_interrupt_and_key(self) -> None:
        q = self.start()
        q.w(WDT + 0x18, 1)  # no key: ignored
        self.assertEqual(q.r(WDT + 0x18), 0)
        q.w(WDT + 0x14, 0x16AA0002)
        q.w(WDT + 0x18, 0x16AA0011)  # 1 s
        q.step(900_000_000)
        q.w(WDT + 0x10, (0xA57 << 1) | 1)
        q.step(900_000_000)
        self.assertEqual(q.r(WDT + 4), 0)
        q.step(200_000_000)
        self.assertEqual(q.r(WDT + 4), 1)

    def card(self, *args: str) -> tuple[Qtest, Twin, bytes]:
        """A machine with an eMMC in the transfer state, and its sector 1."""
        image = tempfile.NamedTemporaryFile()  # noqa: SIM115 (closed in the cleanup)
        self.addCleanup(image.close)
        image.truncate(4 << 30)
        image.seek(512)
        block = os.urandom(512)
        image.write(block)
        image.flush()
        q = self.start("-drive", "if=sd,index=0,format=raw,file.locking=off,"
                       f"snapshot=on,file={image.name}",
                       "-M", f"twin={image.name}.twin", *args)
        self.addCleanup(os.unlink, f"{image.name}.twin")
        q.w(SMHC0 + 0x00, 0x30)
        self.sd(q, 0, 0, 0)
        for _ in range(5):
            self.sd(q, 1, 0x40FF8080, self.RESP)
            if q.r(SMHC0 + 0x20) >> 31:
                break
            q.step(20_000_000)
        self.assertEqual(q.r(SMHC0 + 0x20) >> 31, 1)
        self.assertEqual(self.sd(q, 2, 0, self.LONG), 4)
        self.sd(q, 3, 1 << 16, self.RESP)
        self.sd(q, 7, 1 << 16, self.RESP)
        return q, Twin(f"{image.name}.twin"), block

    RESP, LONG, DATA = 1 << 6, 1 << 6 | 1 << 7, 1 << 6 | 1 << 9

    def sd(self, q: Qtest, n: int, arg: int, flags: int) -> int:
        """Sends a command; returns the raw interrupts right after it."""
        q.w(SMHC0 + 0x38, 0xFFFFFFFF)
        q.w(SMHC0 + 0x1C, arg)
        q.w(SMHC0 + 0x18, 1 << 31 | flags | n)
        return q.r(SMHC0 + 0x38)

    def test_smhc_reads_the_card(self) -> None:
        q, twin, block = self.card()
        # CMD2 is illegal once the card is selected: no response.
        self.assertEqual(self.sd(q, 2, 0, self.LONG), 0x104)

        desc, buf = DRAM + (3 << 15), DRAM + (7 << 15) - 256
        for i, w in enumerate([1 << 31 | 0xC, 512, buf >> 2, 0]):
            q.w(desc + 4 * i, w)
        q.w(SMHC0 + 0x84, desc >> 2)
        q.w(SMHC0 + 0x14, 512)
        q.w(SMHC0 + 0x80, 0x82)
        self.assertEqual(twin.dram(), {})
        self.assertEqual(self.sd(q, 17, 1, self.DATA), 0xC)
        self.assertEqual(twin.dram(), {3: 1, 6: 1, 7: 1})
        self.assertEqual(q.read(buf, 512), block)
        self.assertEqual(q.r(desc) >> 31, 0)
        # The descriptor is used up: the next read must fail, not hang.
        self.assertTrue(self.sd(q, 17, 1, self.DATA) & 1 << 9)

    def test_smhc_takes_the_time_of_the_bus(self) -> None:
        """128 KiB in each mode of Forge-X's tuning table, to the ns."""
        q, twin, _ = self.card("-M", "emmc=hs200", "-global", "t113-smhc.timing=on")
        desc, size = DRAM + 0x1000, 128 << 10
        q.w(SMHC0 + 0x84, desc >> 2)
        q.w(SMHC0 + 0x14, size)
        q.w(SMHC0 + 0x80, 0x82)
        q.w(SMHC0 + 0x5C, 1 << 31)
        self.sd(q, 6, 3 << 24 | 183 << 16 | 1 << 8, self.RESP)
        gate, periph0_2x = 1 << 31, 2 << 24
        # Module clock of the CCU, HS_TIMING, DDR, clock of the card, mode.
        for reg, timing, ddr, khz, mode in (
            (gate | periph0_2x | 1 << 8 | 11, 2, 0, 25_000, 3),
            (gate | periph0_2x | 11, 1, 0, 50_000, 1),
            (gate | periph0_2x | 5, 2, 0, 100_000, 3),
            (gate | periph0_2x | 3, 2, 0, 150_000, 3),
            (gate | periph0_2x | 5, 1, 1, 50_000, 2),
        ):
            q.w(CCU + 0x830, reg)
            for index, value in (185, timing), (183, 5 if ddr else 1):
                self.sd(q, 6, 3 << 24 | index << 16 | value << 8, self.RESP)
            q.w(SMHC0 + 0x00, 0x30 | ddr << 10)
            q.w(SMHC0 + 0x04, ddr)
            q.w(SMHC0 + 0x0C, 1)
            clocks = 256 * (18 + (512 if ddr else 1024))
            for write in 0, 1:
                for i in range(size // 4096):
                    last = 1 << 2 if i == size // 4096 - 1 else 0
                    for n, word in enumerate((1 << 31 | last, 4096,
                                              (DRAM + (1 << 20)) >> 2,
                                              (desc + 16 * i + 16) >> 2)):
                        q.w(desc + 16 * i + 4 * n, word)
                command = 25 | 1 << 10 if write else 18
                ns = clocks * 10**6 // khz + 100_000 + write * 128 * 32_000
                got = self.sd(q, command, 0, self.DATA | 1 << 12)
                with self.subTest(khz=khz, ddr=ddr, write=write):
                    self.assertEqual(got, 4)
                    q.step(ns - 1)
                    self.assertEqual(q.r(SMHC0 + 0x38), 4)
                    q.step(1)
                    self.assertEqual(q.r(SMHC0 + 0x38), 1 << 14 | 0xC)
            q.step(5_000_000)
            state = twin.state()
            self.assertEqual((state["emmc_khz"], state["emmc_mode"]),
                             (khz, mode))

    def test_a_chip_that_refuses_hs200(self) -> None:
        for chip, error in ("hs200", 0), ("legacy", 1 << 7):
            q, _, _ = self.card("-M", f"emmc={chip}")
            self.sd(q, 6, 3 << 24 | 185 << 16 | 2 << 8, self.RESP)
            self.sd(q, 13, 1 << 16, self.RESP)
            self.assertEqual(q.r(SMHC0 + 0x20) & 1 << 7, error, chip)

    HEAT = "-global", "t113-ths.heat=on"

    def soc_celsius(self, q: Qtest) -> float:
        return (q.r(0x02009400 + 0xC0) - 2800) * -67 / 1000

    def test_the_chip_warms_with_clock_and_load(self) -> None:
        """Without boards nothing sets the room, 0 degrees. Under qtest core 0
        never halts, and core 1 is off until the guest starts it."""
        for args, *warm in ((), 45, 45), (self.HEAT, 19 + 8, 19 + 8 * 1392 / 1008):
            q = self.start(*args)
            for n, celsius in zip((42, 58), warm, strict=True):
                q.w(CCU, 0xF8000000 | (n - 1) << 8)
                q.step(200_000_000_000)
                self.assertAlmostEqual(self.soc_celsius(q), celsius, delta=0.2)

    def test_a_save_from_before_the_heat_model(self) -> None:
        """Without "heat", as up to v1.1.0, the save has no part for it."""
        for saved, loaded, celsius in (self.HEAT, self.HEAT, 27), ((), self.HEAT, 45), ((), (), 45):
            def seen(state: bytes, there: bool = bool(saved)) -> bytes:
                self.assertEqual(b"t113-regs/ths-heat" in state, there)
                return state

            sides = [saved, loaded]
            r = self.saved_and_loaded(lambda *a, sides=sides: self.start(*sides.pop(0), *a),
                                      lambda q: q.step(200_000_000_000), seen)
            self.assertAlmostEqual(self.soc_celsius(r), celsius, delta=0.2)

    def test_the_emmc_offers_hs200(self) -> None:
        """What the stock kernel reads, selects and tunes with. Without the
        option the card offers high speed only and knows no CMD21."""
        for args, kind in ((), 0x03), (("-M", "emmc=hs200"), 0x17):
            q, _, _ = self.card(*args)
            q.w(SMHC0 + 0x00, 0x10)
            q.w(SMHC0 + 0x14, 512)
            self.sd(q, 8, 0, self.DATA)
            words = [q.r(SMHC0 + 0x200) for _ in range(128)]
            self.assertEqual(words[196 // 4] & 0xFF, kind)
            for index, value in (183, 1), (185, 2):
                self.sd(q, 6, 3 << 24 | index << 16 | value << 8, self.RESP)
            q.w(SMHC0 + 0x10, 64)
            q.w(SMHC0 + 0x14, 64)
            status = self.sd(q, 21, 0, self.DATA)
            if kind == 0x17:
                self.assertEqual(status, 4)
                self.assertEqual(q.r(SMHC0 + 0x200), 0x00FF0FFF)
            else:
                self.assertTrue(status & 1 << 8)


class Boot(unittest.TestCase):
    @unittest.skipUnless(KERNEL, "AD5M_KERNEL not set")
    def test_start_script_shows_the_console(self) -> None:
        script = ROOT / "scripts/run-native.sh"
        with child.start(
                [script, "--kernel", KERNEL,
                 "--icount", "shift=1,sleep=off"],
                env=os.environ | {"QEMU": QEMU}, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
            timer = threading.Timer(60, proc.kill)
            timer.start()
            text = b""
            try:
                while b"uart uart3:" not in text:
                    data = proc.stdout.read1()
                    self.assertTrue(data, text[-2000:])
                    text += data
            finally:
                timer.cancel()
                proc.terminate()

    @unittest.skipUnless(KERNEL and DISK, "AD5M_KERNEL and AD5M_DISK not set")
    def test_stock_kernel_reaches_login(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "console"
            log.touch()
            proc = child.start(
                [ROOT / "scripts/run-native.sh", "--kernel", KERNEL,
                 "--disk", DISK, "--log", log,
                 "--icount", "shift=1,sleep=on,align=on"],
                stdin=subprocess.DEVNULL, env={**os.environ, "QEMU": QEMU},
            )
            try:
                end = time.monotonic() + BOOT_LIMIT_S
                while b"login:" not in log.read_bytes():
                    self.assertIsNone(proc.poll(), "QEMU exited")
                    self.assertLess(time.monotonic(), end,
                                    log.read_text(errors="replace")[-2000:])
                    time.sleep(0.5)
                self.assertNotIn(b"kernel BUG", log.read_bytes())
            finally:
                child.stop(proc, 30)


if __name__ == "__main__":
    sys.argv[1:] = [a if "." in a or a.startswith("-") else f"Registers.{a}"
                    for a in sys.argv[1:]]
    unittest.main()
