#!/usr/bin/env python3
"""Boot a complete eMMC image from power on and show how far it gets.

Usage: tests/bootchain/boot.py IMAGE OUT_DIR [--area DIR] [--seconds N]
           [--until REGEX] [--shot REGEX=NAME.png]... [--machine PROPS]
           [-- QEMU_ARGS]

--area puts the boot area of tools/bootchain over the image first. IMAGE is
never written. OUT_DIR gets console.log, qemu.log and the screenshots; they
hold vendor bytes, so keep it in .scratch.
"""

import argparse
import re
import subprocess
import sys
import time
from pathlib import Path

from machine import QEMU_IMG, QEMU_IO, ROOT, Machine

STAGES = (
    ("boot0", r"HELLO! BOOT0 is starting"),
    ("DRAM", r"dram size =128"),
    ("package", r"Loading boot-pkg Succeed"),
    ("OP-TEE", r"OP-TEE version"),
    ("U-Boot", r"U-Boot 2018\.05"),
    ("kernel", r"Starting kernel"),
    ("Linux", r"Booting Linux on physical CPU"),
    ("login", r"login:"),
)


def make_overlay(image: Path, area: Path, overlay: Path) -> None:
    overlay.unlink(missing_ok=True)
    subprocess.run(
        [
            sys.executable,
            ROOT / "tools/bootchain/bootarea.py",
            "overlay",
            "--area",
            area,
            "--qemu-io",
            QEMU_IO,
            "--qemu-img",
            QEMU_IMG,
            image,
            overlay,
        ],
        check=True,
        timeout=90,
    )


def main() -> int:
    argv, extra = sys.argv[1:], []
    if "--" in argv:
        i = argv.index("--")
        argv, extra = argv[:i], argv[i + 1 :]
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("image", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--area", type=Path)
    ap.add_argument("--seconds", type=float, default=60)
    ap.add_argument("--until", default=r"login:")
    ap.add_argument("--shot", action="append", default=[])
    ap.add_argument("--machine", default="")
    a = ap.parse_args(argv)
    a.out.mkdir(parents=True, exist_ok=True)
    drive, fmt = a.image, "raw"
    if a.area:
        drive, fmt = a.out / "disk.qcow2", "qcow2"
        make_overlay(a.image, a.area, drive)
    shots = [s.rsplit("=", 1) for s in a.shot]
    with Machine(a.out, drive, a.machine, tuple(extra), fmt, snapshot=True) as m:
        todo = list(STAGES)
        ok = False
        while time.monotonic() - m.start < a.seconds and m.proc.poll() is None:
            text = m.text()
            now = time.monotonic() - m.start

            while todo and re.search(todo[0][1], text):
                print(f"{now:6.1f} s  {todo.pop(0)[0]}", flush=True)
            for s in [s for s in shots if re.search(s[0], text)]:
                print(f"{now:6.1f} s  {m.shot(s[1])}", flush=True)
                shots.remove(s)
            if re.search(a.until, text) and not shots:
                ok = True
                break
            time.sleep(0.2)
        if not ok:
            if m.proc.poll() is None:
                m.shot("last.png")
                for cpu in (0, 1):
                    print(f"CPU {cpu}:", " ".join(f"{r:08x}" for r in m.regs(cpu)))
            else:
                print(f"QEMU exited with {m.proc.returncode}")
        print(m.errors(), end="")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
