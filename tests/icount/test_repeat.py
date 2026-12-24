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


def wait(what: str, ok: Callable[[], object]) -> None:
    end = time.monotonic() + LIMIT_S
    while not ok():
        if time.monotonic() > end:
            raise AssertionError(f"{what}: not within {LIMIT_S} s")
        time.sleep(0.02)


class Machine:
    """A QEMU that runs a guest which writes to the serial line `out`."""

    def __init__(self, tmp: Path, name: str, *args: str, **env: str) -> None:
        self.out = tmp / f"{name}.out"
        self.path = tmp / f"{name}.qmp"
        self.errors = (tmp / f"{name}.err").open("w+")
        self.run = subprocess.Popen(
            [QEMU, "-M", "ad5m", "-display", "none", "-monitor", "none",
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

    def test_the_clock_of_the_host(self) -> None:
        """It stands still, and jumps by a second at each look."""
        lib = self.preload("hostclock.c")
        load = f"loader,file={self.file('tlb', guests.TLB)}," \
            "addr=0x41000000,cpu-num=0"
        runs = [self.start(f"step{step}", "-device", load,
                           LD_PRELOAD=lib, HOST_STEP=step)
                for step in ("0", "1")]
        wait("both answers", lambda: all(run.text() for run in runs))
        self.assertEqual([run.text() for run in runs], ["E", "E"])

    def test_a_save(self) -> None:
        load = f"loader,file={self.file('save', guests.SAVE)}," \
            "addr=0x41000000,cpu-num=0"
        whole = self.start("whole", "-device", load)
        first = self.start("first", "-device", load)
        wait("the dot", lambda: first.text() == ".")
        first.ask("stop")
        self.assertEqual(first.text(), ".", "saved too late")
        state = f"file:{self.tmp}/state"
        first.ask("migrate", uri=state)
        wait("the save", lambda: first.ask("query-migrate").get("status")
             == "completed")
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


if __name__ == "__main__":
    unittest.main()
