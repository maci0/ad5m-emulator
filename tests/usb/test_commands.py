#!/usr/bin/env python3
"""Commands that Forge-X and the stock scripts run on the base system.

Usage: tests/usb/test_commands.py IMAGE [--qemu PATH] [--keep DIR]

IMAGE comes from tools/image/build_disk.py. The machine is that of test_usb.py:
stock kernel, a root shell, no stock UI. commands.sh comes in on the stick and
runs every form there. Before that, lsblk has to name the type of sticks with
other file systems. Needs the tools of test_usb.py, e2fsprogs, exfatprogs and util-linux.
"""

import argparse
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE)]
from test_usb import MOUNT, ROOT, Machine, make_stick

# Partition type and the command that fills the partition, by what lsblk has to
# say. Forge-X mounts ext and FAT; the others must not pass for one of them.
KINDS: dict[str, tuple[str, list[str]]] = {
    "ext2": ("83", ["mkfs.ext2", "-q"]),
    "ext3": ("83", ["mkfs.ext3", "-q"]),
    "ext4": ("83", ["mkfs.ext4", "-q"]),
    "exfat": ("7", ["mkfs.exfat"]),
    "swap": ("82", ["mkswap", "-q"]),
    "": ("83", ["true"]),
}


def make_disk(path: Path, kind: str) -> None:
    """An MBR and one partition at 1 MiB with the given file system."""
    number, command = KINDS[kind]
    part = path.with_suffix(".part")
    with part.open("wb") as f:
        f.truncate(16 << 20)
    subprocess.run([*command, part], check=True, stdout=subprocess.DEVNULL)
    path.write_bytes(bytes(17 << 20))
    table = f"2048,,{number}\n".encode()
    subprocess.run(["sfdisk", "-q", path], input=table, check=True)
    with path.open("r+b") as f:
        f.seek(1 << 20)
        f.write(part.read_bytes())
    part.unlink()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("image", type=Path)
    ap.add_argument("--qemu", default=ROOT / "build/native/qemu-system-arm")
    ap.add_argument("--keep", type=Path, help="directory for the logs")
    a = ap.parse_args()
    failed = 0
    with tempfile.TemporaryDirectory() as d:
        tmp = a.keep or Path(d)
        tmp.mkdir(exist_ok=True)
        stick = tmp / "stick.img"
        make_stick(stick, 64, {"commands.sh": (HERE / "commands.sh").read_bytes()})
        for i, kind in enumerate(KINDS):
            make_disk(tmp / f"kind{i}.img", kind)
        m = Machine(a.qemu, a.image, tmp)
        try:
            start = time.monotonic()
            m.sh("ln -s /proc/self/fd /dev/fd; /sbin/udevd -d")
            for i, want in enumerate(KINDS):
                m.plug(tmp / f"kind{i}.img")
                m.wait("[ -b /dev/sda1 ]")
                kind = m.sh("lsblk -dnro FSTYPE /dev/sda1")
                good = kind == want and m.status == 0
                failed += not good
                word = "ok   " if good else "FAIL "
                print(f"{word} stick with {want or 'nothing'}: {kind[:60]!r}")
                m.unplug()
                m.wait("[ ! -e /dev/sda ]")
            m.plug(stick)
            m.wait("[ -b /dev/sda1 ]")
            m.sh(f"{MOUNT} && cp /media/commands.sh /tmp/ && umount /media")
            out = m.sh("bash /tmp/commands.sh /dev/sda1 vfat", 400)
            print(out.replace("\r", ""))
            failed += not out.endswith(" 0 failed")
            print(f"{time.monotonic() - start:.0f} s")
        finally:
            m.close()
    return failed != 0


if __name__ == "__main__":
    sys.exit(main())
