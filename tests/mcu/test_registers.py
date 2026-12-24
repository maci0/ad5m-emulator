#!/usr/bin/env python3
"""Register-level checks of the mainboard controller and the plant.

    python3 tests/mcu/test_registers.py [CASE ...]

qtest drives the bus of the mainboard; no guest code runs. MCU_IMAGES names the
directory with the controller images, AD5M_QEMU the binary (default:
build/native/qemu-system-arm).
"""
import json
import os
import random
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "tests/plant")]
import child
from twin import Twin

QEMU = os.environ.get("AD5M_QEMU", str(ROOT / "build/native/qemu-system-arm"))
IMG = Path(os.environ.get(
    "MCU_IMAGES", Path.home() / "Projects/ad5m-decomp-deps/mcu-rebrew"))
PORTB = 0x40010C00
PL_CFG, POD = 0x00, 0x0C
TIM4 = 0x40000800
UART5 = 0x40005000            # load cell board
STS, DAT, BRCF, UCTRL1 = 0x00, 0x04, 0x08, 0x0C
CTRL1, TIM_STS, CCMOD1, CCEN, CNT, PSC, AR, CCDAT1 = (
    0x00, 0x10, 0x18, 0x20, 0x24, 0x28, 0x2C, 0x34)
RCC = 0x40021000
SECOND = 1_000_000_000


class Boards:
    """Both controllers under qtest; virtual time moves only on request."""

    def __init__(self, tmp: str, name: str, *extra: str) -> None:
        base = f"{tmp}/{name}"
        socks = [socket.socketpair() for _ in range(2)]
        fds = [b.fileno() for _, b in socks]
        self.proc = child.start(
            [QEMU, "-M", (f"ad5m-boards,twin={base},"
                          f"eboard-app={IMG}/Eboard-20231012.hex,"
                          f"eboard-boot={IMG}/ad5mpro_eboard_bootloader.bin"),
             "-kernel", str(IMG / "Mainboard-20230831.bin"),
             "-accel", "qtest", "-qtest-log", "none",
             "-chardev", f"socket,id=qt,fd={fds[0]}", "-qtest", "chardev:qt",
             "-chardev", f"socket,id=qm,fd={fds[1]}",
             "-qmp", "chardev:qm",
             "-display", "none", "-serial", "null", "-serial", "null", *extra],
            stdin=subprocess.DEVNULL, pass_fds=fds)
        self.files = []
        for a, b in socks:
            b.close()
            a.settimeout(30)
            self.files.append(a.makefile("rw"))
            a.close()
        self.qt, self.qm = self.files
        self.qm.readline()
        self.qmp("qmp_capabilities")
        self.twin = Twin(base, timeout=30)

    def close(self) -> None:
        child.stop(self.proc, 30)
        for f in self.files:
            f.close()

    def qmp(self, command: str, **args: object) -> dict:
        self.qm.write(json.dumps({"execute": command, "arguments": args}) + "\n")
        self.qm.flush()
        while True:
            reply = json.loads(self.qm.readline())
            if "error" in reply:
                raise AssertionError(reply["error"]["desc"])
            if "return" in reply:
                return reply["return"]

    def cmd(self, line: str) -> list[str]:
        self.qt.write(line + "\n")
        self.qt.flush()
        while True:
            reply = self.qt.readline().split()
            if not reply:
                raise RuntimeError(f"QEMU went away after {line!r}")
            if reply[0] != "IRQ":
                break
        if reply[0] != "OK":
            raise RuntimeError(f"{line!r}: {reply}")
        return reply[1:]

    def w(self, addr: int, value: int) -> None:
        self.cmd(f"writel {addr:#x} {value:#x}")

    def r(self, addr: int) -> int:
        return int(self.cmd(f"readl {addr:#x}")[0], 16)

    def step(self, ns: int) -> None:
        self.cmd(f"clock_step {ns}")

    def migrated(self) -> None:
        for _ in range(200):
            status = self.qmp("query-migrate").get("status")
            if status == "completed":
                return
            if status == "failed":
                raise AssertionError(self.qmp("query-migrate"))
            time.sleep(0.05)
        raise TimeoutError("migration did not complete")


class Case(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(dir=ROOT / ".scratch")
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name

    def boards(self, name: str, *extra: str) -> Boards:
        b = Boards(self.tmp, name, *extra)
        self.addCleanup(b.close)
        return b


class Pwm(Case):
    def pcb_fan_on(self, b: Boards) -> None:
        """PB7 to TIM4 channel 2 with a duty of 3/4."""
        b.w(PORTB + PL_CFG, 0xB4444444)
        b.w(TIM4 + PSC, 0)
        b.w(TIM4 + AR, 999)
        b.w(TIM4 + CCDAT1 + 4, 750)
        b.w(TIM4 + CCMOD1, 0x6000)
        b.w(TIM4 + CCEN, 0x10)
        b.w(TIM4 + CTRL1, 1)
        b.step(3 * SECOND)
        self.assertAlmostEqual(b.twin.state()["fan_pcb"], 0.75, delta=0.01)

    def test_pin_goes_back_to_gpio(self) -> None:
        b = self.boards("a")
        self.pcb_fan_on(b)
        b.w(TIM4 + CTRL1, 0)
        b.step(3 * SECOND)
        self.assertAlmostEqual(b.twin.state()["fan_pcb"], 0, delta=0.01)
        b.w(PORTB + POD, 0x80)
        b.w(PORTB + PL_CFG, 0x34444444)
        b.step(3 * SECOND)
        self.assertAlmostEqual(b.twin.state()["fan_pcb"], 1, delta=0.01)

    def test_switched_off_after_load(self) -> None:
        a = self.boards("a")
        self.pcb_fan_on(a)
        a.qmp("stop")
        a.qmp("migrate", uri=f"file:{self.tmp}/state")
        a.migrated()
        b = self.boards("b", "-incoming", f"file:{self.tmp}/state")
        b.migrated()
        b.qmp("cont")
        b.step(4 * SECOND)      # the clock of qtest starts at 0 again
        self.assertAlmostEqual(b.twin.state()["fan_pcb"], 0.75, delta=0.01)
        b.w(TIM4 + CTRL1, 0)
        b.step(3 * SECOND)
        self.assertAlmostEqual(b.twin.state()["fan_pcb"], 0, delta=0.01)


class Counter(Case):
    def test_count_is_kept_at_72_mhz(self) -> None:
        """No whole number of nanoseconds per count, and the time stands still."""
        b = self.boards("a")
        b.w(RCC + 4, 7 << 18 | 1 << 16 | 4 << 8 | 2)    # 9 x HSE, APB1 / 2
        b.w(RCC, 1 << 24 | 1 << 16 | 0x83)              # PLL, HSE, HSI
        b.w(TIM4 + AR, 999)
        b.w(TIM4 + CTRL1, 1)
        for n in range(20):
            b.w(TIM4 + CNT, n)
            self.assertEqual(b.r(TIM4 + CNT), n)
        b.w(TIM4 + CNT, 500)
        for n in range(20):
            b.w(TIM4 + PSC, 1 + n % 2)
        self.assertEqual(b.r(TIM4 + CNT), 500)
        b.step(1_000_000)       # 24000 counts with a prescaler of 3
        b.w(TIM4 + CTRL1, 0)
        self.assertEqual(b.r(TIM4 + CNT), 500)


    def test_update_flag_comes_on_time(self) -> None:
        """The flag against the plain formula, through changes in mid-period."""
        b = self.boards("a")
        b.w(RCC + 4, 7 << 18 | 1 << 16 | 4 << 8 | 2)
        b.w(RCC, 1 << 24 | 1 << 16 | 0x83)
        hz, rnd = 108_000_000, random.Random(1)     # 9 x 12 MHz
        regs = {PSC: 0, AR: 99, CTRL1: 1}
        for reg, value in regs.items():
            b.w(TIM4 + reg, value)
        b.w(TIM4 + CNT, 0)
        b.w(TIM4 + TIM_STS, 0)
        now = start = updates = 0
        flag = False

        def count() -> int:
            return ((now - start) * hz // SECOND // (regs[PSC] + 1)
                    % (regs[AR] + 1))

        def sync() -> None:
            nonlocal flag, updates
            n = ((now - start) * hz // SECOND
                 // ((regs[PSC] + 1) * (regs[AR] + 1)))
            flag = flag or n > updates
            updates = max(updates, n)

        def restart(cnt: int) -> None:
            nonlocal start, updates
            start = now + -cnt * (regs[PSC] + 1) * SECOND // hz
            updates = 0

        for i in range(400):
            period = (regs[PSC] + 1) * (regs[AR] + 1)
            due = start - -(updates + 1) * period * SECOND // hz
            ns = rnd.choice((due - now - 1, due - now, 1, 700, 3 * period * 14))
            if ns > 0:
                b.step(ns)
                now += ns
            sync()
            self.assertEqual(b.r(TIM4 + TIM_STS) & 1, flag, f"step {i}")
            what = rnd.randrange(6)
            if what < 3:
                b.w(TIM4 + TIM_STS, 0)
                flag = False
            elif what == 3:
                cnt = rnd.randrange(regs[AR] + 1)
                b.w(TIM4 + CNT, cnt)
                restart(cnt)
            else:
                reg = PSC if what == 4 else AR
                value = rnd.randrange(1, 300)
                if value != regs[reg]:
                    cnt = count()
                    b.w(TIM4 + reg, value)
                    regs[reg] = value
                    restart(cnt)


class LoadCell(Case):
    def send(self, b: Boards, data: bytes) -> bytes:
        """Write a request byte by byte, return what came back."""
        b.w(UART5 + BRCF, 0x100)
        b.w(UART5 + UCTRL1, 0x200C)     # UEN, TXEN, RXEN
        got = b""
        for byte in data + bytes(40):
            if byte:
                b.w(UART5 + DAT, byte)
            b.step(1_000_000)
            if b.r(UART5 + STS) & 0x20:
                got += bytes([b.r(UART5 + DAT)])
        return got

    def test_power_cut_drops_half_a_request(self) -> None:
        b = self.boards("a")
        self.assertEqual(self.send(b, b"H2 S0"), b"")
        b.twin.command("RESET")
        b.qmp("query-status")
        b.step(SECOND)
        self.assertIn(b"ok H7", self.send(b, b"H7 S000000"))


if __name__ == "__main__":
    unittest.main()
