#!/usr/bin/env python3
"""Boot ROM, DRAM controller and full boot tests.

    python3 tests/bootchain/test_bootchain.py [CASE ...]

The ROM cases use a small test boot0 (probe.S) and no vendor file. The full
boot runs only when these name readable files:
    AD5M_DISK   raw eMMC image from tools/image, never written
    AD5M_AREA   boot area directory from tools/bootchain/build.sh
AD5M_OWN_AREA does the same for the one from tools/bootchain/own/build.sh,
which needs AD5M_DISK, mcopy and Pillow too.
AD5M_TMP is a disk-backed directory for the reboot case, which clones the image.
AD5M_BOOT_LIMIT is the time limit of the full boot in seconds (default 300).
AD5M_QEMU selects the binary (default: build/native/qemu-system-arm).
"""

import os
import re
import signal
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools/bootchain"))

from boot import Screen, copy_with_files, make_overlay
from bootarea import STAMP, check_boot0, word_sum
from machine import QEMU_IO, Machine

DISK = os.environ.get("AD5M_DISK", "")
AREA = os.environ.get("AD5M_AREA", "")
OWN_AREA = os.environ.get("AD5M_OWN_AREA", "")

SRAM = 0x20000
COPIES = (16 * 512, 256 * 512)
P1_OFFSET = 73728 * 512
# Init script for the root file system: one reboot after the login prompt.
REBOOT_ONCE = """#!/bin/sh
[ -e /etc/rebooted ] && exit 0
touch /etc/rebooted
(sleep 5; reboot) &
"""
ENTRY = 0x60

# probe.S, assembled
PROBE = struct.pack(
    "<66I",
    *(
        0xEE105FB0,
        0xE2055003,
        0xE59F40EC,
        0xE3A06802,
        0xE28F00B8,
        0xEB00001E,
        0xE1A00005,
        0xEB000021,
        0xE28F00AD,
        0xEB00001A,
        0xE5960028,
        0xEB00001D,
        0xE28F00A5,
        0xEB000016,
        0xE10F0000,
        0xEB000019,
        0xE28F009C,
        0xEB000012,
        0xEE110F10,
        0xEB000015,
        0xE28F0094,
        0xEB00000E,
        0xEE110F11,
        0xEB000011,
        0xE28F008A,
        0xEB00000A,
        0xE3550000,
        0x1A000006,
        0xE24F0078,
        0xE59F1084,
        0xE5810000,
        0xE59F1080,
        0xE5910000,
        0xE3800002,
        0xE5810000,
        0xE320F003,
        0xEAFFFFFD,
        0xE4D01001,
        0xE3510000,
        0x012FFF1E,
        0xE5841000,
        0xEAFFFFFA,
        0xE3A02008,
        0xE1A01E20,
        0xE351000A,
        0xB2811030,
        0xA2811057,
        0xE5841000,
        0xE1A00200,
        0xE2522001,
        0x1AFFFFF7,
        0xE12FFF1E,
        0x20555043,
        0x656D2000,
        0x20616964,
        0x70632000,
        0x00207273,
        0x74637320,
        0x0020726C,
        0x72637320,
        0x65200020,
        0x0A0D646E,
        0x00000000,
        0x02500C00,
        0x070005C8,
        0x09010000,
    ),
)


def egon(size: int = 0x2000) -> bytes:
    """A test boot0 with a correct header."""
    img = bytearray(size)
    struct.pack_into("<I8s", img, 0, 0xEA000000 | (ENTRY - 8) // 4, b"eGON.BT0")
    struct.pack_into("<II", img, 0x0C, STAMP, size)
    img[ENTRY : ENTRY + len(PROBE)] = PROBE
    struct.pack_into("<I", img, 0x0C, word_sum(img))
    check_boot0(bytes(img))
    return bytes(img)


def broken(img: bytes, offset: int, value: int) -> bytes:
    b = bytearray(img)
    b[offset] ^= value
    return bytes(b)


class RomCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)

    def machine(self, *copies: bytes) -> Machine:
        disk = self.dir / "disk.img"
        with disk.open("wb") as f:
            f.truncate(16 << 20)
            for offset, data in zip(COPIES, copies):
                f.seek(offset)
                f.write(data)
        return Machine(self.dir / "out", disk, drive_format="raw", snapshot=True)

    def check_fel(self, m: Machine, *reasons: str) -> None:
        """Both copies refused: CPU 0 waits in the ROM's download mode."""
        m.qmp("query-status")
        for _ in range(100):
            pc = m.regs()[15]
            if 0x20 <= pc < 0x2C:
                break
        self.assertTrue(0x20 <= pc < 0x2C, hex(pc))
        self.assertEqual(m.text(), "")
        for offset, why in zip(COPIES, reasons):
            self.assertIn(f"boot0 at eMMC offset 0x{offset:x}: {why}", m.errors())

    def test_first_copy(self) -> None:
        """Handover state: header media code, secure SVC, MMU and caches off."""
        with self.machine(egon(), egon()) as m:
            m.wait(r"CPU 00000001 .* end", 20)
            for cpu in (0, 1):
                line = re.search(
                    rf"CPU {cpu:08x} media (\w+) cpsr (\w+) "
                    r"sctlr (\w+) scr (\w+) end",
                    m.text(),
                )
                assert line, m.text()
                media, cpsr, sctlr, scr = (int(x, 16) for x in line.groups())
                self.assertEqual(media, 0)
                self.assertEqual(cpsr & 0xDF, 0xD3)
                self.assertEqual(sctlr & 0x1005, 0)
                self.assertEqual(scr & 1, 0)
            self.assertEqual(m.errors(), "")

    def test_second_copy(self) -> None:
        with self.machine(broken(egon(), 0x100, 1), egon()) as m:
            m.wait(r"CPU 00000000 media 00000010 ", 20)
            self.assertIn("offset 0x2000: bad checksum", m.errors())

    def test_refused(self) -> None:
        with self.machine(broken(egon(), 4, 1), broken(egon(), 0x0C, 1)) as m:
            self.check_fel(m, "no eGON header", "bad checksum")

    def test_bad_length(self) -> None:
        with self.machine(broken(egon(), 0x10, 1), broken(egon(), 0x12, 0xFF)) as m:
            self.check_fel(m, "bad length", "bad length")

    def test_reset_starts_again(self) -> None:
        """The ROM reads the eMMC again after a machine reset."""
        with self.machine(egon(), b"") as m:
            m.wait(r"CPU 00000001 .* end", 20)
            m.qmp("system_reset")
            m.wait(r"(?s)CPU 00000001 .* end.*CPU 00000001 .* end", 20)

    def test_empty_disk(self) -> None:
        with self.machine() as m:
            self.check_fel(m, "no eGON header", "no eGON header")


class DramCase(unittest.TestCase):
    def test_training_status(self) -> None:
        """Without a guest: initialization, self refresh and the size field."""
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "soc"))
        from test_soc import Qtest

        q = Qtest()
        self.addCleanup(q.close)
        com, ctl = 0x03102000, 0x03103000

        def rd(addr: int) -> int:
            return int(q.cmd(f"readl 0x{addr:x}")[0], 16)

        self.assertEqual(rd(ctl + 0x10), 0)
        self.assertEqual(rd(ctl + 0x18), 0)
        q.cmd(f"writel 0x{ctl:x} 0x1f3")
        self.assertEqual(rd(ctl + 0x10), 1)
        self.assertEqual(rd(ctl) & 1, 0)
        self.assertEqual(rd(ctl + 0x18), 1)
        q.cmd(f"writel 0x{ctl + 4:x} 1")
        self.assertEqual(rd(ctl + 0x18), 3)
        q.cmd(f"writel 0x{com:x} 0x4308c4")
        self.assertEqual(rd(com), 0x4308C4)


class ResetCase(unittest.TestCase):
    def test_soft_reset(self) -> None:
        """The watchdog register that U-Boot's reset_cpu() writes."""
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "soc"))
        from test_soc import Qtest

        q = Qtest()
        self.addCleanup(q.close)
        srst, mark = 0x020500A8, 0x03102000
        q.cmd(f"writel 0x{mark:x} 0x5a")
        q.cmd(f"writel 0x{srst:x} 1")
        self.assertEqual(int(q.cmd(f"readl 0x{mark:x}")[0], 16), 0x5A)
        q.cmd(f"writel 0x{srst:x} 0x16aa0001")
        for _ in range(50):
            if int(q.cmd(f"readl 0x{mark:x}")[0], 16) == 0:
                return
            time.sleep(0.1)
        self.fail("no reset")


# Init scripts for the root file system. halt -f asks for no clean end, so the
# kernel's call of SYSTEM_OFF is all that is left. The watchdog driver starts
# with 16 s; nobody feeds it after the one write.
POWER_OFF = "#!/bin/sh\n(sleep 5; sync; poweroff -f) &\n"
WATCHDOG_ONCE = """#!/bin/sh
[ -e /etc/rebooted ] && exit 0
touch /etc/rebooted
sync
(sleep 5; echo WATCHDOG > /dev/console; echo 1 > /dev/watchdog) &
"""


def reboot_disk(tmp: Path, area: Path, script: str = REBOOT_ONCE) -> Path:
    """An overlay whose root file system runs the script after login."""
    image = copy_with_files(
        Path(DISK), tmp / "disk.img", {"/etc/init.d/S99reboot": script}
    )
    make_overlay(image, area, tmp / "disk.qcow2")
    return tmp / "disk.qcow2"


@unittest.skipUnless(
    os.access(DISK, os.R_OK) and os.access(AREA, os.R_OK),
    "AD5M_DISK and AD5M_AREA not set",
)
class FullBoot(unittest.TestCase):
    """Power on to login with the stock software, no -kernel and no -dtb."""

    LIMIT = float(os.environ.get("AD5M_BOOT_LIMIT", "300"))
    STAGES = (
        r"HELLO! BOOT0 is starting",
        r"dram size =128",
        r"Loading boot-pkg Succeed\(index=0\)",
        r"OP-TEE version: 53fe17e2",
        r"U-Boot 2018\.05",
        r"DRAM: +128 MiB",
        r"bmp_name=bootlogo\.bmp",
        r"Loading Environment from SUNXI_FLASH\.\.\. OK",
        r"Hit any key to stop autoboot",
        r"Verifying Checksum \.\.\. OK",
        r"Starting kernel",
        r"login:",
    )

    def boot(self, spoil: int | None, stages: tuple[str, ...]) -> str:
        """Check the stages in order; spoil breaks the boot0 at that offset."""
        with tempfile.TemporaryDirectory() as tmp:
            disk = Path(tmp) / "disk.qcow2"
            make_overlay(Path(DISK), Path(AREA), disk)
            if spoil is not None:
                subprocess.run(
                    [QEMU_IO, "-c", f"write -P 0 {spoil + 0x100} 512", disk],
                    check=True,
                    timeout=30,
                    stdout=subprocess.DEVNULL,
                )
            with Machine(Path(tmp) / "out", disk) as m:
                end = time.monotonic() + self.LIMIT
                for stage in stages:
                    m.wait(stage, max(end - time.monotonic(), 0))
                text, errors = m.text(), m.errors()
        at = -1
        for stage in stages:
            found = re.compile(stage).search(text, at + 1)
            self.assertIsNotNone(found, f"{stage!r} out of order")
            at = found.start() if found else at
        return errors

    def test_reset_to_login(self) -> None:
        self.assertEqual(self.boot(None, self.STAGES), "")

    def test_second_boot0(self) -> None:
        # boot0 prints the copy it came from, out of the header's media byte.
        stages = (*self.STAGES[:2], r"Succeed\(index=1\)", *self.STAGES[3:5])
        errors = self.boot(COPIES[0], stages)
        self.assertIn("offset 0x2000: bad checksum", errors)

    def test_reboot_from_linux(self) -> None:
        """Login, reboot through OP-TEE's SYSTEM_RESET, login again."""
        with tempfile.TemporaryDirectory(dir=os.environ.get("AD5M_TMP")) as tmp:
            disk = reboot_disk(Path(tmp), Path(AREA))
            # The kernel's own watchdog driver could restart too. This turns
            # that watchdog off, so only OP-TEE's path is left.
            extra = ("-action", "watchdog=none")
            with Machine(Path(tmp) / "out", disk, extra=extra) as m:
                m.wait(r"login:", self.LIMIT)
                m.wait(r"(?s)login:.*Restarting system", 120)
                m.wait(r"(?s)Restarting system.*HELLO! BOOT0 is starting", 60)
                self.assertNotIn("recovering journal", m.text())
                m.wait(r"(?s)Restarting system.*OP-TEE version.*login:", self.LIMIT)


@unittest.skipUnless(
    os.access(DISK, os.R_OK) and os.access(OWN_AREA, os.R_OK),
    "AD5M_DISK and AD5M_OWN_AREA not set",
)
class OwnBoot(unittest.TestCase):
    """The published loader and U-Boot with the stock kernel, tree and logo.

    With an area of build.sh --optee, OP-TEE has to run and to answer PSCI:
    QEMU does that only for a loader with the mark "ad5m-qemu-fw".
    """

    LIMIT = FullBoot.LIMIT

    def setUp(self) -> None:
        area = (Path(OWN_AREA) / "boot-area.bin").read_bytes()
        self.optee = b"ad5m-qemu-fw" not in area
        self.first = r"emulator loader\nstarting " + (
            r"OP-TEE\n(?s:.*)OP-TEE version(?s:.*)U-Boot 2018"
            if self.optee
            else r"U-Boot"
        )

    def test_power_on_to_login(self) -> None:
        """U-Boot shows bootlogo.bmp of p1, both cores start, no kernel BUG."""
        from PIL import Image, ImageChops

        with tempfile.TemporaryDirectory() as tmp:
            disk = Path(tmp) / "disk.qcow2"
            make_overlay(Path(DISK), Path(OWN_AREA), disk)
            bmp = Path(tmp) / "logo.bmp"
            subprocess.run(
                ["mcopy", "-i", f"{DISK}@@{P1_OFFSET}", "::bootlogo.bmp", bmp],
                check=True,
                timeout=30,
            )
            twin = Path(tmp) / "twin"
            with Machine(Path(tmp) / "out", disk, f"twin={twin}", keys=True) as m:
                # The kernel follows the logo at once: look at the prompt.
                m.type("x")
                m.wait(self.first, self.LIMIT)
                m.wait(r"stop autoboot: .*\n(?s:.*)=> ", self.LIMIT)
                logo = Image.open(bmp).convert("RGB")
                # Not screendump: the QEMU of a release is built without it.
                screen = Screen(twin)
                end = time.monotonic() + self.LIMIT
                while True:
                    at = bytes(screen.mem[screen.fb : screen.fb + 800 * 480 * 4])
                    shot = Image.frombuffer("RGB", (800, 480), at, "raw", "BGRX")
                    if not ImageChops.difference(shot, logo).getbbox():
                        break
                    self.assertLess(time.monotonic(), end, "no logo")
                    time.sleep(0.1)
                m.type("boot\r")
                m.wait(r"Booting using the fdt blob at 0x4486", self.LIMIT)
                m.wait(r"Starting kernel.*(?s:.*)login:", self.LIMIT)
                self.assertNotRegex(m.text(), r"BUG:|cannot set|failed to come online")
                # QEMU says that it waits for the keys.
                self.assertRegex(m.errors(), r"\A(.*waiting for connection.*\n)?\Z")

    def stopped(self, keys: str, then: str) -> None:
        """Type before the first instruction, and go on by hand."""
        with tempfile.TemporaryDirectory() as tmp:
            disk = Path(tmp) / "disk.qcow2"
            make_overlay(Path(DISK), Path(OWN_AREA), disk)
            with Machine(Path(tmp) / "out", disk, keys=True) as m:
                m.type(keys)
                m.wait(r"stop autoboot: .*\n(?s:.*)=> ", self.LIMIT)
                self.assertNotIn("Starting kernel", m.text())
                m.type(then + "printenv bootdelay\r")
                m.wait(r"\nbootdelay=0", 60)
                m.type("boot\r")
                m.wait(r"Starting kernel.*(?s:.*)login:", self.LIMIT)

    def test_early_enter(self) -> None:
        self.stopped("\r", "")

    def test_early_letter(self) -> None:
        """One s: the vendor's code waited here for two more."""
        self.stopped("s", "")

    def test_reboot(self) -> None:
        """SYSTEM_RESET: the loader and Linux start again."""
        with tempfile.TemporaryDirectory(dir=os.environ.get("AD5M_TMP")) as tmp:
            disk = reboot_disk(Path(tmp), Path(OWN_AREA))
            extra = ("-action", "watchdog=none")
            with Machine(Path(tmp) / "out", disk, extra=extra) as m:
                m.wait(r"(?s)login:.*Restarting system", self.LIMIT)
                again = r"(?s)Restarting system.*" + self.first + r".*login:"
                m.wait(again, self.LIMIT)

    def test_watchdog(self) -> None:
        with tempfile.TemporaryDirectory(dir=os.environ.get("AD5M_TMP")) as tmp:
            disk = reboot_disk(Path(tmp), Path(OWN_AREA), WATCHDOG_ONCE)
            with Machine(Path(tmp) / "out", disk) as m:
                m.wait(r"(?s)login:.*WATCHDOG", self.LIMIT)
                m.wait(r"(?s)WATCHDOG.*" + self.first + r".*login:", self.LIMIT)

    def test_power_off(self) -> None:
        """QEMU ends. OP-TEE has no SYSTEM_OFF, as on the printer: it returns."""
        with tempfile.TemporaryDirectory(dir=os.environ.get("AD5M_TMP")) as tmp:
            disk = reboot_disk(Path(tmp), Path(OWN_AREA), POWER_OFF)
            with Machine(Path(tmp) / "out", disk) as m:
                m.wait(r"(?s)login:.*Power down", self.LIMIT)
                if self.optee:
                    time.sleep(3)
                    self.assertIsNone(m.proc.poll())
                    self.assertNotIn("Kernel panic", m.text())
                else:
                    self.assertEqual(m.proc.wait(30), 0)


if __name__ == "__main__":
    # unittest goes on with the next case after the SystemExit of machine.py.
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    unittest.main(verbosity=2)
