#!/usr/bin/env python3
"""The home, print and probe checks with Klipper inside the full machine.

Usage: guest_motion.py --kernel uImage --dtb sunxi.dtb --disk DISK.img \\
           --mcus CONTROL_DIR --iap BOOTLOADER [--qemu QEMU] [SCENARIO...]

In klippy_e2e.py Klipper is a host process beside the emulator, so a busy host
can delay it past the 25 ms that homing with two controllers allows
(TRSYNC_TIMEOUT in klippy/mcu.py). Here all of it runs on the virtual clock.
The image must allow a root login without a password. The disk is not changed.
probe goes last: it leaves the bed tilted and an axis blocked. GX is the print
file, as in klippy.sh.
"""
import argparse
import base64
import os
import pathlib
import re
import socket
import sys
import tempfile
import threading
import time

from klippy_e2e import ROOT, SCENARIOS, Rig, child
from twin import Twin

RELAY = pathlib.Path(__file__).with_name("guest_relay.py")
PYTHON = "/opt/Python-3.7.11/bin/python3.7"
READY_AT = 60           # virtual s; the UI has started and Klipper is up
CHUNK = 512             # the console line buffer of the guest has 4096


class Guest(Rig):
    """A Rig whose klippy is behind the console of the full machine."""

    def __init__(self, o: argparse.Namespace):
        self.dir = pathlib.Path(tempfile.mkdtemp(prefix="guest.",
                                                 dir=ROOT / ".scratch"))
        mcus = pathlib.Path(o.mcus)
        self.procs, self.output, self.dumps = [], [], []
        self.buf, self.next_id, self.closing = b"", 0, False
        self.governor = threading.Thread(target=self.pump, daemon=True)
        self.qemu = self.spawn("qemu", [
            o.qemu, "-M", (
                f"ad5m,twin={self.dir}/twin,"
                f"mainboard-fw={next(mcus.glob('Mainboard-*.bin'))},"
                f"eboard-fw={next(mcus.glob('Eboard-*.hex'))},"
                f"eboard-boot={o.iap}"),
            "-kernel", o.kernel, "-dtb", o.dtb, "-snapshot",
            "-drive", f"if=sd,index=0,format=raw,file={o.disk}",
            "-display", "none", "-monitor", "none", "-nic", "none",
            "-icount", o.icount,
            "-qmp", f"unix:{self.dir}/qmp,server=on,wait=off",
            "-serial", f"unix:{self.dir}/con,server=on,wait=on"])
        try:
            self.console = self.connect(self.dir / "con")
            self.twin = Twin(str(self.dir / "twin"), timeout=10)
            self.login()
            self.sock, self.inner = socket.socketpair()
            self.governor.start()
            self.call("gcode/subscribe_output",
                      response_template={"output": 1})
        except BaseException:
            self.closing = True
            child.stop(self.qemu)
            print(f"logs kept in {self.dir}")
            raise

    def connect(self, path: pathlib.Path) -> socket.socket:
        s = socket.socket(socket.AF_UNIX)
        for _ in range(100):
            try:
                s.connect(str(path))
                s.settimeout(0.2)
                return s
            except OSError:
                time.sleep(0.1)
        raise TimeoutError(f"no {path}")

    def read(self) -> bytes:
        try:
            data = self.console.recv(65536)
        except TimeoutError:
            return b""
        with (self.dir / "console.log").open("ab") as log:
            log.write(data)
        return data

    def expect(self, want: bytes, limit: float) -> None:
        text, end = b"", time.monotonic() + limit
        while want not in text:
            if time.monotonic() > end or self.qemu.poll() is not None:
                raise TimeoutError(f"no {want!r} on the console")
            text += self.read()

    def login(self) -> None:
        self.expect(b"login:", 120)
        while self.now() < READY_AT:
            self.read()
        self.console.sendall(b"root\n")
        self.expect(b"# ", 60)
        code = base64.b64encode(RELAY.read_bytes()).decode()
        self.console.sendall(b"stty -echo; : > /tmp/r; echo EN''D\n")
        self.expect(b"END", 60)
        for i in range(0, len(code), CHUNK):
            self.console.sendall(
                f"echo -n {code[i:i + CHUNK]} >> /tmp/r; echo EN''D\n".encode())
            self.expect(b"END", 60)
        self.console.sendall(
            f"{PYTHON} -c \"import base64;open('/tmp/r.py','wb').write("
            f"base64.b64decode(open('/tmp/r').read()))\"; "
            f"exec {PYTHON} /tmp/r.py\n".encode())
        self.expect(b"@K up", 60)

    def pump(self) -> None:
        """Carry requests to the guest and the marked lines back."""
        def requests() -> None:
            text = b""
            while data := self.inner.recv(65536):
                text += data
                *whole, text = text.split(b"\x03")
                for line in whole:
                    self.console.sendall(line + b"\n")
        threading.Thread(target=requests, daemon=True).start()
        text = b""
        while not self.closing:
            text += self.read()
            *whole, text = text.split(b"\n")
            for line in whole:
                m = re.search(rb"@K (\{.*\})\s*$", line)
                if m:
                    self.inner.sendall(m[1] + b"\x03")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    for name in ("--kernel", "--dtb", "--disk", "--mcus", "--iap"):
        ap.add_argument(name, required=True)
    ap.add_argument("--qemu", default=str(ROOT / "build/native"
                                          / "qemu-system-arm"))
    ap.add_argument("--icount", default="shift=1,sleep=off")
    ap.add_argument("scenarios", nargs="*")
    o = ap.parse_args()
    os.environ.setdefault("GX", str(
        ROOT / ".scratch/factory/data/Cube-PLA-Test.gx"))
    began = time.monotonic()
    r = Guest(o)
    ok = False
    try:
        r.ready()
        for name in o.scenarios or ("home", "print", "probe"):
            SCENARIOS[name](r)
            print(f"ok {name}, at virtual {r.now():.1f} s, wall "
                  f"{time.monotonic() - began:.0f} s", flush=True)
        ok = True
    finally:
        r.close(keep=not ok)
    return 0


if __name__ == "__main__":
    sys.exit(main())
