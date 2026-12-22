#!/usr/bin/env python3
"""Let the stock run.sh of an OTA flash both controllers in the full machine.

    uv run tests/mcu/mcu_update.py [-v] [BOOTLOADER]

The stock kernel starts a shell from the eMMC image, both controllers have an
erased application. run.sh then calls NationsCommand (mainboard, through the
ROM loader) and IAPCommand (eboard, through BOOTLOADER, default ours).
Afterwards the flash of both is compared with the images, byte for byte up to
the end of the flash, and the mainboard must answer.

    AD5M_KERNEL     stock uImage, with sunxi.dtb next to it
    AD5M_DISK       raw eMMC image whose partition 6 has the control package
The case is skipped without them. AD5M_QEMU and AD5M_MCU_DIR: see test_mcu.py.
"""

import argparse
import json
import os
import re
import socket
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import test_mcu as t

LIMIT = 110.0
FLASH_SIZE = 512 * 1024
KERNEL = Path(os.environ.get("AD5M_KERNEL", ""))
DISK = Path(os.environ.get("AD5M_DISK", ""))
CMDLINE = (
    "console=ttyS3,115200 loglevel=4 clk_ignore_unused root=/dev/mmcblk0p6 rw "
    "init=/bin/sh cma=16M gpt=1 partitions=boot-resource@mmcblk0p1:"
    "env@mmcblk0p2:env-redund@mmcblk0p3:boot@mmcblk0p4:dsp0@mmcblk0p5:"
    "rootfs@mmcblk0p6:UDISK@mmcblk0p7"
)
MOUNT = (
    "mount -t proc p /proc; mount -t sysfs s /sys; mount -t devtmpfs d /dev; "
    "cd /opt/PROGRAM/control/2*"
)


class Printer:
    def __init__(self, tmp: Path, iap: Path) -> None:
        self.end = time.monotonic() + LIMIT
        self.tmp = tmp
        self.text = ""
        self.pos = 0
        blank = tmp / "blank"
        blank.write_bytes(b"\xff" * 8)
        machine = f"ad5m,mainboard-fw={blank},eboard-fw={blank},eboard-boot={iap}"
        cmd: list[str | Path] = [t.QEMU, "-M", machine, "-kernel", KERNEL]
        cmd += ["-dtb", KERNEL.parent / "sunxi.dtb", "-append", CMDLINE]
        cmd += ["-icount", "shift=3,sleep=off", "-nic", "none", "-display", "none"]
        cmd += ["-monitor", "none", "-serial", f"unix:{tmp / 'tty'},server=on"]
        cmd += ["-qmp", f"unix:{tmp / 'qmp'},server=on,wait=off"]
        cmd += ["-drive", f"if=sd,index=0,format=raw,snapshot=on,file={DISK}"]
        self.err = open(tmp / "stderr", "w+")  # noqa: SIM115 (closed in close)
        env = {**os.environ, "TMPDIR": str(tmp)}
        self.proc = subprocess.Popen(
            cmd, stdin=subprocess.DEVNULL, stderr=self.err, env=env
        )
        self.tty = self.connect("tty")

    def close(self) -> None:
        self.proc.terminate()
        try:
            self.proc.wait(10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(10)
        self.err.close()

    def connect(self, name: str) -> socket.socket:
        while True:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(5)
            try:
                s.connect(str(self.tmp / name))
                return s
            except OSError:
                s.close()
            if self.proc.poll() is not None:
                self.err.seek(0)
                raise RuntimeError(f"QEMU exited: {self.err.read()}")
            t.check(time.monotonic() < self.end, f"no {name} socket")
            time.sleep(0.05)

    def until(self, want: str) -> str:
        """Unread console text up to and with `want`."""
        start = self.pos
        while want not in self.text[start:]:
            t.check(time.monotonic() < self.end, f"no {want!r} on the console")
            try:
                data = self.tty.recv(65536)
            except TimeoutError:
                continue
            t.check(bool(data), "QEMU closed the console")
            self.text += data.decode("latin-1")
        self.pos = self.text.index(want, start) + len(want)
        return self.text[start : self.pos]

    def sh(self, line: str) -> str:
        """Output of a command, with its exit status in the last line."""
        # The echo of the command line must not look like its end.
        self.tty.sendall(f"{line}; echo END$((40+2))=$?\n".encode())
        return self.until("END42=") + self.until("\n")

    def flash(self, board: str) -> bytes:
        """Flash of a controller as its CPU reads it."""
        out = self.tmp / board
        with self.connect("qmp") as s, s.makefile("rw") as f:

            def call(name: str, **args: object) -> object:
                f.write(json.dumps({"execute": name, "arguments": args}) + "\n")
                f.flush()
                while True:
                    reply = json.loads(f.readline())
                    if "error" in reply:
                        raise RuntimeError(f"{name}: {reply['error']}")
                    if "return" in reply:
                        return reply["return"]

            f.readline()
            call("qmp_capabilities")
            cpus = call("query-cpus-fast")
            assert isinstance(cpus, list)
            found = [c["cpu-index"] for c in cpus if f"/{board}/" in c["qom-path"]]
            t.check(len(found) == 1, f"{board}: {cpus}")
            args = {"val": t.FLASH, "size": FLASH_SIZE, "filename": str(out)}
            call("memsave", **args, **{"cpu-index": found[0]})
        return out.read_bytes()


def compare(name: str, got: bytes, want: bytes) -> str:
    want = want.ljust(len(got), b"\xff")
    bad = [i for i, (a, b) in enumerate(zip(got, want, strict=True)) if a != b]
    at = bad[0] if bad else 0
    what = f"{len(bad)} bytes differ, from {at:#x}: {got[at : at + 16].hex()}"
    t.check(not bad, f"{name}: {what}")
    return f"{name} flash equals the image"


def padded(image: bytes, unit: int, fill: bytes) -> bytes:
    return image.ljust(-(-len(image) // unit) * unit, fill)


def update(p: Printer, iap: Path) -> list[str]:
    # NationsCommand fills the last 16 bytes, IAPCommand the last block.
    main_image = padded(t.MAINBOARD.read_bytes(), 16, b"\0")
    eboard_image = padded(t.EBOARD_BIN.read_bytes(), 1024, b"\xff")
    boot = iap.read_bytes().ljust(0x10000, b"\xff")
    p.until("# ")
    p.sh(MOUNT)
    t.check(p.flash("mainboard") == b"\xff" * FLASH_SIZE, "mainboard not blank")
    blank = p.flash("eboard")
    t.check(blank == boot.ljust(FLASH_SIZE, b"\xff"), "eboard application not blank")
    out = p.sh("touch Update; ./run.sh")
    for want in ("Chip verification succeeded", "STM32iap finished"):
        t.check(want in out, f"no {want!r} from run.sh")
    t.check("END42=0" in p.sh("[ ! -e Update ]"), "Update kept")
    notes = [compare("mainboard", p.flash("mainboard"), main_image)]
    notes.append(compare("eboard", p.flash("eboard"), boot + eboard_image))
    frame = bytes([8, 0x10, 1, 0, 40])
    frame += struct.pack(">H", t.crc16(frame)) + b"\x7e"
    esc = "".join(f"\\x{b:02x}" for b in frame)
    p.sh("stty -F /dev/ttyS5 230400 raw -echo; cat /dev/ttyS5 > /tmp/o &\nsleep 1")
    out = p.sh(f"printf '{esc}' > /dev/ttyS5; sleep 1; hexdump -C /tmp/o")
    # identify_response: message 0, offset 0, 40 bytes of a zlib stream.
    t.check(bool(re.search(r"\b00 00 28 78 da", out)), "mainboard does not answer")
    return [*notes, "mainboard answers identify"]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("-v", action="store_true", help="show the console")
    ap.add_argument("iap", nargs="?", type=Path)
    opts = ap.parse_args()
    if not KERNEL.is_file() or not DISK.is_file():
        print("skip: set AD5M_KERNEL and AD5M_DISK")
        return 0
    iap = opts.iap or t.build_iap(t.IAP.parent)
    began = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="ad5m-update-") as d:
        p = Printer(Path(d), iap)
        try:
            print("\n".join(update(p, iap)))
            ok = True
        except Exception as e:  # noqa: BLE001 (a failed case is reported)
            print(f"{type(e).__name__}: {e}\n{p.text[-2000:]}")
            ok = False
        finally:
            p.close()
        if opts.v:
            print(p.text)
    print(f"{'ok' if ok else 'FAIL'} in {time.monotonic() - began:.1f} s")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
