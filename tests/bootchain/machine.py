"""One QEMU process for the boot chain tests: console log, QMP, clean end."""

from __future__ import annotations

import json
import os
import re
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Self

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests"))
import child

QEMU = Path(os.environ.get("AD5M_QEMU", ROOT / "build/native/qemu-system-arm"))
QEMU_IMG = QEMU.with_name("qemu-img")
QEMU_IO = QEMU.with_name("qemu-io")
# The clock of full_stack.py (docs/running.md); run-native.sh uses another.
ICOUNT = os.environ.get("AD5M_ICOUNT", "shift=1,sleep=off")

# A terminated test still leaves its with blocks, so QEMU ends too.
signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))


class Machine:
    """Runs until the with block ends. Files go to the directory out."""

    def __init__(
        self,
        out: Path,
        drive: Path | None = None,
        machine: str = "",
        extra: tuple[str, ...] = (),
        drive_format: str = "qcow2",
        snapshot: bool = False,
        keys: bool = False,
    ) -> None:
        out.mkdir(parents=True, exist_ok=True)
        self.out = out
        self.console = out / "console.log"
        self.console.write_bytes(b"")
        self._qmp_path = out / "qmp"
        self._qmp_path.unlink(missing_ok=True)
        self._gdb_path = out / "gdb"
        self._gdb_path.unlink(missing_ok=True)
        serial = ["-serial", f"file:{self.console}"]
        if keys:
            # wait=on: no instruction runs before type() has connected.
            self._con_path = out / "con"
            self._con_path.unlink(missing_ok=True)
            con = f"path={self._con_path},server=on,wait=on,logfile={self.console}"
            serial = ["-chardev", f"socket,id=con,{con}", "-serial", "chardev:con"]
        self._con: socket.socket | None = None
        cmd = [
            str(QEMU),
            "-M",
            "ad5m" + ("," + machine if machine else ""),
            "-display",
            "none",
            "-nic",
            "none",
            *serial,
            "-qmp",
            f"unix:{self._qmp_path},server=on,wait=off",
            "-gdb",
            f"unix:{self._gdb_path},server=on,wait=off",
            "-d",
            "guest_errors",
            "-D",
            str(out / "qemu.log"),
        ]
        if ICOUNT:
            cmd += ["-icount", ICOUNT]
        if drive:
            cmd += [
                "-drive",
                f"file={drive},if=sd,format={drive_format},index=0"
                + (",snapshot=on" if snapshot else ""),
            ]
        self._stderr = open(out / "stderr.log", "w+")  # noqa: SIM115
        self.proc = child.start(
            cmd + list(extra), stdin=subprocess.DEVNULL, stderr=self._stderr
        )
        self.start = time.monotonic()
        self._sock: socket.socket | None = None

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_: object) -> None:
        if self._sock:
            self._sock.close()
        if self._con:
            self._con.close()
        child.stop(self.proc)
        self._stderr.close()

    def text(self) -> str:
        return self.console.read_text("utf-8", "replace")

    def errors(self) -> str:
        return (self.out / "stderr.log").read_text("utf-8", "replace")

    def wait(self, pattern: str, limit: float) -> float:
        """Wait for a console line; return the host seconds since the start."""
        end = time.monotonic() + limit
        while True:
            alive = self.proc.poll() is None
            if re.search(pattern, self.text()):
                return time.monotonic() - self.start
            if not alive:
                raise AssertionError(
                    f"QEMU exited with {self.proc.returncode}: " + self.errors()[-500:]
                )
            if time.monotonic() > end:
                raise AssertionError(
                    f"no {pattern!r} within {limit} s; console "
                    "ends with:\n" + self.text()[-1500:]
                )
            time.sleep(0.1)

    @staticmethod
    def _drain(con: socket.socket) -> None:
        try:
            while con.recv(65536):
                pass
        except OSError:
            pass

    def type(self, text: str) -> None:
        """Send keys to the console; needs keys=True."""
        end = time.monotonic() + 20
        while not self._con:
            con = socket.socket(socket.AF_UNIX)
            try:
                con.connect(str(self._con_path))
                self._con = con
                # Unread output fills the socket, and QEMU then holds the port.
                threading.Thread(target=self._drain, args=(con,), daemon=True).start()
            except OSError:
                con.close()
                if time.monotonic() > end:
                    raise
                time.sleep(0.1)
        self._con.sendall(text.encode())

    def qmp(self, command: str, **args: object) -> object:
        if not self._sock:
            self._sock = socket.socket(socket.AF_UNIX)
            self._sock.settimeout(30)
            end = time.monotonic() + 20
            while True:
                try:
                    self._sock.connect(str(self._qmp_path))
                    break
                except OSError:
                    if time.monotonic() > end:
                        raise
                    time.sleep(0.1)
            self._file = self._sock.makefile("rw")
            self._file.readline()
            self.qmp("qmp_capabilities")
        self._file.write(json.dumps({"execute": command, "arguments": args}) + "\n")
        self._file.flush()
        while True:
            reply = json.loads(self._file.readline())
            if "error" in reply:
                raise AssertionError(f"{command}: {reply['error']}")
            if "return" in reply:
                return reply["return"]

    def regs(self, cpu: int = 0) -> list[int]:
        """r0..r15 of one CPU, through the gdb stub; the guest runs on."""
        sock = socket.socket(socket.AF_UNIX)
        sock.settimeout(20)
        sock.connect(str(self._gdb_path))
        file = sock.makefile("rb")

        def ask(packet: str) -> str:
            raw = packet.encode()
            sock.sendall(b"$" + raw + b"#%02x" % (sum(raw) & 0xFF))
            while file.read(1) != b"$":
                pass
            reply = b""
            while (c := file.read(1)) != b"#":
                reply += c
            file.read(2)
            sock.sendall(b"+")
            return reply.decode()

        ask("?")
        ask(f"Hg{cpu + 1:x}")
        words = bytes.fromhex(ask("g")[:128])
        ask("D")
        file.close()
        sock.close()
        return list(struct.unpack("<16I", words))

    def shot(self, name: str) -> Path:
        path = self.out / name
        self.qmp("screendump", filename=str(path), format="png")
        return path
