#!/usr/bin/env python3
"""The USB stick with the stock kernel and a root shell, without the stock UI.

Usage: tests/usb/test_usb.py IMAGE [--qemu PATH] [--keep DIR]

IMAGE comes from tools/image/build_disk.py; it is opened with a temporary
overlay. The kernel and device tree are read from its first partition with
mtools. init=/bin/sh gives a shell on the console, so no controller boards and
no klippy take part. Needs mtools, dosfstools, sfdisk and setpriv.

  plug      the partition appears, mounts as firmwareExe mounts it, and a file
            reads back with the right MD5 sum
  write     a file written by the guest is in the image after the stick is out
  pull      removal in the middle of a copy: cp fails, the node goes, the
            kernel survives, and the next stick works
  twin      the same through AD5M_CMD_INPUT, with the state bit
  errors    a missing image leaves the stick out and the bit clear
  boot      a stick that is in the port at power-on is found
  idle      no frame timer runs, with an empty port and with an idle stick
"""
import argparse
import hashlib
import json
import os
import re
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import ClassVar

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "tests/display")]
import child
from boot import P1_OFFSET, Qmp, Twin

STICK = "/machine/usb-stick"
CMD_INPUT = 3            # AD5M_CMD_INPUT
IN_USB_STICK = 1 << 8    # AD5M_IN_USB_STICK
PROMPT = b"ad5m-test# "
# mountDev() in firmwareExe
MOUNT = "mount -t vfat -o codepage=936,iocharset=utf8 /dev/sda1 /media"


def make_stick(path, mib, files):
    """An MBR and one FAT32 partition at 1 MiB."""
    path.write_bytes(b"")
    os.truncate(path, mib << 20)
    subprocess.run(["sfdisk", "-q", path], input=b"2048,,c\n", check=True)
    subprocess.run(["mkfs.fat", "-F", "32", "--offset", "2048", path,
                    str((mib - 1) * 1024)], check=True, stdout=subprocess.DEVNULL)
    for name, data in files.items():
        subprocess.run(["mcopy", "-i", f"{path}@@1M", "-", f"::{name}"],
                       input=data, check=True)


# A terminated test still leaves its with and finally blocks.
signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))


class Machine:
    """One QEMU with the shell of the image on its console."""

    running: ClassVar[list[subprocess.Popen]] = []
    stopping = False

    def __init__(self, qemu, image, tmp, *args):
        for name in ("uImage", "sunxi.dtb"):
            if not (tmp / name).exists():
                subprocess.run(["mcopy", "-n", "-i", f"{image}@@{P1_OFFSET}",
                                f"::{name}", tmp / name], check=True)
        for name in ("qmp", "con", "twin"):
            (tmp / name).unlink(missing_ok=True)
        self.trace = tmp / "trace.log"
        self.proc = child.start(
            [qemu, "-M", f"ad5m,twin={tmp}/twin", "-display", "none",
             "-nic", "none", "-kernel", tmp / "uImage",
             "-dtb", tmp / "sunxi.dtb",
             "-drive", f"if=sd,index=0,format=raw,snapshot=on,file={image}",
             "-append", ("console=ttyS3,115200 loglevel=4 "
                         "root=/dev/mmcblk0p6 "
                         "init=/bin/sh clk_ignore_unused cma=16M"),
             "-chardev", f"socket,id=con,path={tmp}/con,server=on,wait=off",
             "-serial", "chardev:con",
             "-qmp", f"unix:{tmp}/qmp,server=on,wait=off",
             "-trace", "usb_ohci_start", "-trace", "usb_ohci_stop",
             "-trace", "usb_ehci_state", *args],
            # Unlike a -D file, stderr is not buffered.
            stdin=subprocess.DEVNULL, stderr=self.trace.open("wb"))
        self.running.append(self.proc)
        try:
            if self.stopping:
                raise RuntimeError("the test is ending")
            self.qmp = Qmp(tmp / "qmp", self.proc)
            self.twin = Twin(tmp / "twin")
            self.con = socket.socket(socket.AF_UNIX)
            self.con.connect(str(tmp / "con"))
            # The shell may miss input typed before it runs.
            deadline = time.monotonic() + 60
            while True:
                self.con.sendall(b"PS1='ad5m-''test# '\n")
                try:
                    self.expect(PROMPT, 3)
                    break
                except TimeoutError:
                    if time.monotonic() > deadline:
                        raise
            self.sh("stty -echo; PS1=")
            self.sh("mount -t proc p /proc; mount -t sysfs s /sys; "
                    "mount -t devtmpfs d /dev; mount -t tmpfs t /tmp; dmesg -n 1")
        except BaseException:
            self.close()
            raise

    def close(self):
        child.stop(self.proc)

    @classmethod
    def stop_all(cls):
        """End the machines of other threads, whose tests then fail."""
        cls.stopping = True
        for proc in cls.running:
            proc.terminate()

    def expect(self, what, seconds):
        out = b""
        deadline = time.monotonic() + seconds
        while what not in out:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError(f"no {what!r} in {out[-400:]!r}")
            self.con.settimeout(left)
            try:
                data = self.con.recv(65536)
            except TimeoutError:
                continue
            if not data:
                raise RuntimeError(f"QEMU is gone: {out[-400:]!r}")
            out += data
        return out

    def start(self, command):
        self.mark = f"end{time.monotonic_ns()}"
        # Quoted, so that an echo of the command does not count.
        self.con.sendall(f"{command}; echo {self.mark[:3]}''{self.mark[3:]}:$?:\n".encode())

    def finish(self, seconds=30):
        out = self.expect(f"{self.mark}:".encode(), seconds)
        while not (m := re.search(rf"(.*){self.mark}:(\d+):".encode(), out, re.DOTALL)):
            out += self.con.recv(65536)
        self.status = int(m[2])
        return m[1].decode(errors="replace").strip()

    def sh(self, command, seconds=30):
        self.start(command)
        return self.finish(seconds)

    def wait(self, condition, seconds=20):
        self.sh(f"n=0; until {condition}; do n=$((n+1)); "
                f"[ $n -gt {seconds * 5} ] && break; usleep 200000; done; {condition}",
                seconds * 3)
        assert self.status == 0, f"not reached: {condition}"

    def plug(self, image):
        for prop, value in (("image", str(image)), ("plugged", True)):
            reply = self.qmp("qom-set", path=STICK, property=prop, value=value)
            assert "return" in reply, reply

    def unplug(self):
        self.qmp("qom-set", path=STICK, property="plugged", value=False)

    def command(self, active):
        t = self.twin
        head = t.get("cmd_head")
        struct.pack_into("<IIIIffII", t.mem, t.cmd + head % 256 * 32,
                         CMD_INPUT, IN_USB_STICK, active, 0, 0, 0, 0, 0)
        struct.pack_into("<I", t.mem, t.state + t.off("cmd_head"), head + 1)

    def shown(self, want, seconds=5):
        deadline = time.monotonic() + seconds
        while bool(self.twin.get("inputs") & IN_USB_STICK) != want:
            assert time.monotonic() < deadline, f"stick bit is not {want}"
            time.sleep(0.02)

    def steps(self):
        """Lines in the trace: state changes of EHCI and OHCI."""
        return self.trace.read_bytes().count(b"\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("image", type=Path)
    ap.add_argument("--qemu", default=ROOT / "build/native/qemu-system-arm")
    ap.add_argument("--keep", type=Path, help="directory for the logs")
    a = ap.parse_args()
    failed = 0
    with tempfile.TemporaryDirectory() as d:
        tmp = a.keep or Path(d)
        tmp.mkdir(exist_ok=True)
        data = os.urandom(24 << 20)
        md5 = hashlib.md5(data).hexdigest()
        stick, second = tmp / "stick.img", tmp / "second.img"
        make_stick(stick, 64, {"print.gx": data})
        make_stick(second, 64, {"second.gx": b"second"})

        def idle(m):
            m.sh("sync; sleep 4")     # the root hub suspends after about 2 s
            n = m.steps()
            m.sh("sleep 3")
            assert m.steps() - n <= 2, f"{m.steps() - n} controller steps in 3 s"

        def plug(m):
            idle(m)
            m.plug(stick)
            m.wait("[ -b /dev/sda1 ]")
            speed = m.sh("cat /sys/bus/usb/devices/3-1/speed")
            assert speed == "480", speed
            m.sh(MOUNT)
            assert m.status == 0, "mount"
            n = m.steps()
            out = m.sh("md5sum /media/print.gx", 60)
            assert out.startswith(md5), out
            assert m.steps() - n > 100, "the trace does not show transfers"

        def write(m):
            out = m.sh("cp /etc/fstab /media/fstab && umount /media")
            assert m.status == 0, out
            idle(m)
            m.unplug()
            m.wait("[ ! -e /dev/sda ]")
            got = subprocess.run(["mtype", "-i", f"{stick}@@1M", "::fstab"],
                                 capture_output=True, check=True).stdout
            assert got.split() == m.sh("cat /etc/fstab").encode().split(), got

        def pull(m):
            m.plug(stick)
            m.wait("[ -b /dev/sda1 ]")
            m.sh(MOUNT + " && echo 3 > /proc/sys/vm/drop_caches")
            m.start("cp /media/print.gx /tmp/copy & until [ -n \"$(find "
                    "/tmp/copy -size +4000 2>/dev/null)\" ]; do "
                    "usleep 10000; done; echo flowing; wait $!")
            m.expect(b"flowing", 30)
            m.unplug()
            out = m.finish(60)
            size = int(m.sh("wc -c < /tmp/copy"))
            assert size < len(data), "cp finished before the stick was out"
            assert "Input/output error" in out, out
            m.wait("[ ! -e /dev/sda1 ]")
            m.sh("umount /media")
            assert m.status == 0, "umount"

        def twin(m):
            m.qmp("qom-set", path=STICK, property="image", value=str(second))
            m.command(1)
            m.shown(True)
            m.wait("[ -b /dev/sda1 ]")
            out = m.sh(MOUNT + " && cat /media/second.gx; umount /media")
            assert out == "second", out
            m.command(0)
            m.shown(False)
            m.wait("[ ! -e /dev/sda ]")

        def errors(m):
            m.qmp("qom-set", path=STICK, property="image", value=str(tmp / "none"))
            m.command(1)
            reply = m.qmp("qom-set", path=STICK, property="plugged", value=True)
            assert "error" in reply, reply
            m.shown(False)

        def boot(m):
            m.shown(True)
            m.wait("[ -b /dev/sda1 ]")
            out = m.sh(MOUNT + " && cat /media/second.gx; umount /media")
            assert out == "second", out

        def run(machine, *cases):
            nonlocal failed
            try:
                for case in cases:
                    t0 = time.monotonic()
                    try:
                        case(machine)
                        print(f"ok    {case.__name__} ({time.monotonic() - t0:.1f} s)",
                              flush=True)
                    except (AssertionError, TimeoutError, RuntimeError) as e:
                        failed += 1
                        print(f"FAIL  {case.__name__}: {e}", flush=True)
            finally:
                machine.close()

        run(Machine(a.qemu, a.image, tmp), plug, write, pull, twin, errors)
        run(Machine(a.qemu, a.image, tmp,
                    # The form the browser uses for its own block driver.
                    "-global", "ad5m-usb-stick.image=json:" + json.dumps(
                        {"driver": "file", "filename": str(second)}),
                    "-global", "ad5m-usb-stick.plugged=on"), boot)
    return failed != 0


if __name__ == "__main__":
    sys.exit(main())
