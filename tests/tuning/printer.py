"""A native machine with Forge-X, driven by the serial console and the panel.

The disk is a qcow2 file in the work directory and keeps what the printer
writes, so the steps of a tuning trial can follow each other. Vendor bytes stay
there: keep it in .scratch or below the build directory.

AD5M_QEMU: QEMU, default build/native/qemu-system-arm. AD5M_MCU_DIR: directory
with one Mainboard-*.bin and one Eboard-*.hex. AD5M_IAP: the eboard's
bootloader. AD5M_ICOUNT: default shift=0,sleep=off, the clock of the browser and
of live.ts. The defaults are what `bun tools/local.ts 5.2.0` leaves.
"""

from __future__ import annotations

import os
import re
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Self

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / d) for d in ("tests", "tests/display", "tests/plant")]
import child
from boot import Qmp
from twin import Twin

QEMU = Path(os.environ.get("AD5M_QEMU", ROOT / "build/native/qemu-system-arm"))
QEMU_IMG = QEMU.with_name("qemu-img")
LOCAL = ROOT / "build/local"
MCUS = Path(os.environ.get("AD5M_MCU_DIR", LOCAL / "control-5.2.0"))
IAP = Path(os.environ.get("AD5M_IAP", LOCAL / "eboard_iap_64k.bin"))
ICOUNT = os.environ.get("AD5M_ICOUNT", "shift=0,sleep=off")
STICK = "/machine/usb-stick"
TOOL = "/opt/config/mod/.bin/tools/overclocking/bin/t113-profilectl"
STATE = "/data/.forge-x-overclocking/profile"


class Printer:
    """Runs until the with block ends. Files go to the directory work."""

    def __init__(self, work: Path, machine: str = "", extra: tuple[str, ...] = ()) -> None:
        self.work = work.resolve()
        self.began, self.asked = time.monotonic(), 0
        for name in ("twin", "qmp", "serial"):
            (self.work / name).unlink(missing_ok=True)
        (main,), (eboard,) = MCUS.glob("Mainboard-*.bin"), MCUS.glob("Eboard-*.hex")
        fw = f"mainboard-fw={main},eboard-fw={eboard},eboard-boot={IAP}"
        cmd = [str(QEMU), "-M", f"ad5m,twin={self.work}/twin,{fw}"]
        if machine:
            cmd[-1] += "," + machine
        cmd += ["-global", "n32g455-tim.burst-us=200", "-icount", ICOUNT]
        cmd += ["-display", "none", "-nic", "none", "-monitor", "none", "-S"]
        disk = self.work / "disk.qcow2"
        cmd += ["-drive", f"file={disk},if=sd,index=0,format=qcow2"]
        cmd += ["-serial", f"unix:{self.work}/serial,server=on,wait=off"]
        cmd += ["-qmp", f"unix:{self.work}/qmp,server=on,wait=off"]
        self.proc = child.start(cmd + list(extra), stdin=subprocess.DEVNULL)
        self.qmp = Qmp(self.work / "qmp", self.proc)
        self.twin = Twin(str(self.work / "twin"))
        self.text = ""
        self._serial = socket.socket(socket.AF_UNIX)
        self._serial.connect(str(self.work / "serial"))
        # A socket without a reader stops the guest at the first full FIFO.
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        with open(self.work / "console.log", "ab") as log:
            while data := self._serial.recv(65536):
                log.write(data)
                log.flush()
                self.text += data.decode("utf-8", "replace")

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_: object) -> None:
        # The mapping of the qcow2 file is complete only after a normal end.
        child.stop(self.proc, 60)

    def ask(self, command: str, **args: object) -> object:
        reply = self.qmp(command, **args)
        if "error" in reply:
            raise RuntimeError(f"{command}: {reply['error']['desc']}")
        return reply["return"]

    def now(self) -> float:
        if self.proc.poll() is not None:
            raise RuntimeError(f"QEMU ended with {self.proc.returncode}")
        return self.twin.vtime() / 1e9

    def sleep(self, seconds: float) -> None:
        end = self.now() + seconds
        while self.now() < end:
            time.sleep(0.02)

    def plug(self, stick: Path | None) -> None:
        if stick:
            self.ask("qom-set", path=STICK, property="image", value=str(stick))
        self.ask("qom-set", path=STICK, property="plugged", value=stick is not None)

    def reset(self) -> None:
        """Power off and on."""
        self.text = ""
        self.twin.command("RESET")

    def tap(self, x: int, y: int) -> None:
        self.twin.command("TOUCH", x, y, 1)
        self.sleep(0.2)
        self.twin.command("TOUCH", x, y, 0)

    def shot(self, name: str) -> None:
        self.ask("screendump", filename=str(self.work / f"{name}.png"), format="png")

    def wait(self, pattern: str, limit: float, start: int = 0) -> re.Match[str]:
        """Until the console matches, at most limit seconds of the printer."""
        end = self.now() + limit
        while not (found := re.search(pattern, self.text[start:])):
            if self.now() > end:
                raise TimeoutError(
                    f"no {pattern!r} within {limit} s; the console ends with:\n"
                    + self.text[-1500:]
                )
            time.sleep(0.05)
        return found

    def send(self, text: str) -> None:
        self._serial.sendall(text.encode())

    def login(self, limit: float = 300) -> None:
        # Services may still print behind the prompt: ask for a new one.
        self.wait(r"login: ", limit)
        for more in range(20, -1, -1):
            self.send("\n")
            try:
                self.wait(r"login: *$", 3)
                break
            except TimeoutError:
                if not more:
                    raise
        start = len(self.text)
        self.send("root\n")
        # The published base has no password before Forge-X, "root" with it.
        if self.wait(r"assword: |[#$] *$", 20, start)[0].startswith("assword"):
            self.send("root\n")
        self.sleep(2)
        self.send("stty -echo; dmesg -n 1; PS1=; PS2=\n")
        self.sleep(1)

    def sh(self, command: str, limit: float = 60) -> tuple[int, str]:
        """Status and output of a command in the root shell."""
        self.asked += 1
        mark, start = f"@{self.asked}@", len(self.text)
        self.send(f"({command}) >/tmp/out 2>&1 </dev/null; S=$?; ")
        self.send(f"echo; echo '{mark}B'; cat /tmp/out; echo \"{mark}E$S\"\n")
        found = self.wait(rf"(?s){mark}B\r?\n(.*?){mark}E(\d+)", limit, start)
        return int(found[2]), found[1].replace("\r", "")

    def tool(self, arguments: str, limit: float = 120) -> tuple[int, str]:
        """Forge-X's tuning tool, called as its Recovery does."""
        env = f"PATH=/opt/uboot:$PATH T113_STATE_DIR={STATE}"
        return self.sh(f"{env} {TOOL} {arguments}", limit)
