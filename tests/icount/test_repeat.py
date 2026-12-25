#!/usr/bin/env python3
"""With -icount catchup=on neither the host nor a save nor a pause may show.

Small guests without inputs run twice under different conditions and must end
alike. QEMU selects the binary (default: build/native/qemu-system-arm). Needs a
C compiler.
SPDX-License-Identifier: GPL-2.0-or-later
"""

import json
import os
import socket
import struct
import subprocess
import tempfile
import time
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any

import guests

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
QEMU = os.environ.get("QEMU", str(ROOT / "build/native/qemu-system-arm"))
LIMIT_S = 60
# Two boards of lead.S: the clocks of a period less one, and the ticks
PERIOD = 79999
TICKS = 30


def wait(what: str, ok: Callable[[], object]) -> None:
    end = time.monotonic() + LIMIT_S
    while not ok():
        if time.monotonic() > end:
            raise AssertionError(f"{what}: not within {LIMIT_S} s")
        time.sleep(0.02)


class Machine:
    """A QEMU that runs a guest which writes to the serial line `out`."""

    def __init__(
        self, tmp: Path, name: str, *args: str, board: str = "ad5m", **env: str
    ) -> None:
        self.memory = tmp / f"{name}.mem"
        self.out = tmp / f"{name}.out"
        self.path = tmp / f"{name}.qmp"
        self.errors = (tmp / f"{name}.err").open("w+")
        self.run = subprocess.Popen(
            [QEMU, "-M", board, "-display", "none", "-monitor", "none",
             "-nic", "none", "-serial", f"file:{self.out}",
             "-name", "test,debug-threads=on",
             "-icount", "shift=0,sleep=on,catchup=on",
             "-qmp", f"unix:{self.path},server=on,wait=off", *args],
            env={**os.environ, **env}, stderr=self.errors,
        )
        self.link = socket.socket(socket.AF_UNIX)
        self.link.settimeout(LIMIT_S)
        try:
            wait("QMP", self.connect)
        except BaseException:
            self.end()
            raise
        self.lines = self.link.makefile("r")
        self.lines.readline()
        self.ask("qmp_capabilities")

    def connect(self) -> bool:
        if self.run.poll() is not None:
            self.errors.seek(0)
            raise AssertionError(f"QEMU ended: {self.errors.read()}")
        try:
            self.link.connect(str(self.path))
        except (FileNotFoundError, ConnectionRefusedError):
            return False
        return True

    def ask(self, command: str, **arguments: object) -> Any:
        self.link.sendall(json.dumps(
            {"execute": command, "arguments": arguments}).encode())
        while True:
            answer = json.loads(self.lines.readline())
            if "error" in answer:
                raise AssertionError(answer["error"])
            if "return" in answer:
                return answer["return"]

    def words(self, board: str, address: int, count: int) -> list[int]:
        cpu = next(c["cpu-index"] for c in self.ask("query-cpus-fast")
                   if board in c["qom-path"])
        self.ask("memsave", val=address, size=count * 4,
                 filename=str(self.memory), **{"cpu-index": cpu})
        return list(struct.unpack(f"<{count}I", self.memory.read_bytes()))

    def ticks(self) -> int:
        """That both boards of lead.S have had."""
        return min(self.words(board, 0x20000000, 1)[0]
                   for board in ("mainboard", "eboard"))

    def late(self) -> dict[str, list[int]]:
        """By how many clocks each tick of lead.S was late."""
        wait("the ticks", lambda: self.ticks() == TICKS)
        return {board: [PERIOD - left for left in
                        self.words(board, 0x20000200, TICKS)]
                for board in ("mainboard", "eboard")}

    def save(self, path: Path) -> str:
        self.ask("stop")
        self.ask("migrate", uri=f"file:{path}")
        wait("the save", lambda: self.ask("query-migrate").get("status")
             == "completed")
        return f"file:{path}"

    def text(self) -> str:
        return self.out.read_text() if self.out.exists() else ""

    def end(self) -> None:
        self.run.kill()
        self.run.wait(10)
        self.link.close()
        self.errors.close()


class Repeat(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def start(self, name: str, *args: str, **env: str) -> Machine:
        machine = Machine(self.tmp, name, *args, **env)
        self.addCleanup(machine.end)
        return machine

    def boards(self, name: str, mainboard: bytes, eboard: bytes,
               *args: str) -> Machine:
        """Both boards with lead.S, and a core that keeps them from being alone.

        The program of the eboard is in the place of its bootloader.
        """
        none = self.file("none", bytes(64))
        return self.start(
            name, "-kernel", self.file("mainboard", mainboard),
            "-bios", self.file("eboard", eboard),
            "-global", "n32g455-soc.idle-skip=on", *args,
            board=f"ad5m-mcus,busy-cores=1,eboard-app={none}")

    def file(self, name: str, data: bytes) -> str:
        (self.tmp / name).write_bytes(data)
        return str(self.tmp / name)

    def preload(self, source: str) -> str:
        lib = self.tmp / f"{source}.so"
        subprocess.run(
            [os.environ.get("CC", "cc"), "-shared", "-fPIC", "-O2",
             "-o", lib, HERE / source],
            check=True, timeout=60,
        )
        return str(lib)

    def letters(self, name: str, guest: bytes) -> list[str]:
        """The clock of the host stands still, and jumps by a second a look."""
        lib = self.preload("hostclock.c")
        load = f"loader,file={self.file(name, guest)}," \
            "addr=0x41000000,cpu-num=0"
        runs = [self.start(f"{name}{step}", "-device", load,
                           LD_PRELOAD=lib, HOST_STEP=step)
                for step in ("0", "1")]
        wait("both answers", lambda: all(run.text() for run in runs))
        return [run.text() for run in runs]

    def test_the_clock_of_the_host(self) -> None:
        self.assertEqual(self.letters("secure", guests.TLB), ["E", "E"])

    def test_the_clock_of_the_host_nonsecure(self) -> None:
        """Linux runs in this state, with a TLB of at least 4096 entries."""
        guest = guests.NONSECURE + guests.TLB
        self.assertEqual(self.letters("nonsecure", guest), ["K", "K"])

    def test_a_save(self) -> None:
        load = f"loader,file={self.file('save', guests.SAVE)}," \
            "addr=0x41000000,cpu-num=0"
        whole = self.start("whole", "-device", load)
        first = self.start("first", "-device", load)
        wait("the dot", lambda: first.text() == ".")
        first.ask("stop")
        self.assertEqual(first.text(), ".", "saved too late")
        state = first.save(self.tmp / "state")
        second = self.start("second", "-incoming", state)
        wait("the load", lambda: second.ask("query-status")["status"]
             != "inmigrate")
        second.ask("cont")
        wait("both answers", lambda: len(whole.text()) == 2 and second.text())
        self.assertEqual(second.text(), whole.text()[1:],
                         "saved and loaded, not saved")

    def test_pauses(self) -> None:
        """They come when the vCPU thread has just given up the lock."""
        lib = self.preload("slowunlock.c")
        guest = self.file("pause", guests.PAUSE)
        whole = self.start("whole", "-kernel", guest)
        paused = self.start("paused", "-kernel", guest,
                            LD_PRELOAD=lib, UNLOCK_US="60")
        count = 0
        while len(paused.text()) < 9 and count < 1500:
            paused.ask("stop")
            paused.ask("cont")
            count += 1
        wait("both checksums", lambda: all(
            len(run.text()) == 9 for run in (whole, paused)))
        self.assertEqual(paused.text(), whole.text(), f"{count} pauses")
        self.assertGreater(count, 100)

    def test_a_full_code_buffer(self) -> None:
        """It is emptied between the last look at the clock and the idle loop."""
        guest = (guests.lead(PERIOD, 100, 10, TICKS, b"\x21\x68" * 30000),
                 guests.lead(PERIOD, 5000, 14500, TICKS, b""))
        runs = {size: self.boards(f"buffer{size}", *guest,
                                  "-accel", f"tcg,tb-size={size}")
                for size in (64, 1)}
        late = {size: run.late() for size, run in runs.items()}
        jit = runs[1].ask("x-query-jit")["human-readable-text"]
        flushes = next(line.split()[-1] for line in jit.splitlines()
                       if line.startswith("TB flush count"))
        self.assertGreater(int(flushes), TICKS, "the buffer was not full")
        self.assertEqual(late[1], late[64])

    def test_the_first_access_after_a_load(self) -> None:
        """A device is read where the 16 bit counter of insns runs out.

        A machine that has not run it yet has the insns around it in one block.
        """
        nops = b"\x00\xbf" * 200
        for after in (4120, 4150, 4180):
            with self.subTest(after=after):
                self.compare_loaded(f"-{after}", (
                    guests.lead(PERIOD, 36640, 5, TICKS,
                                nops + b"\x3b\x68" + nops),
                    guests.lead(PERIOD, 200, after, TICKS, b"")))

    def compare_loaded(self, name: str, guest: tuple[bytes, bytes]) -> None:
        whole = self.boards(f"whole{name}", *guest)
        wait("some ticks", lambda: whole.ticks() >= 8)
        state = whole.save(self.tmp / f"state{name}")
        self.assertLess(whole.ticks(), TICKS - 4, "saved too late")
        loaded = self.boards(f"loaded{name}", *guest, "-incoming", state)
        wait("the load", lambda: loaded.ask("query-status")["status"]
             != "inmigrate")
        whole.ask("cont")
        loaded.ask("cont")
        self.assertEqual(loaded.late(), whole.late())


if __name__ == "__main__":
    unittest.main()
