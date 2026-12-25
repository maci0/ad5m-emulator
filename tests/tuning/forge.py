#!/usr/bin/env python3
"""Install Forge-X from a USB stick and keep the disk. Run by hand.

    tests/tuning/forge.py IMAGE WORK_DIR PACKAGE [MACHINE [QEMU_ARGS...]]

As a visitor does it: one start of the official software, stick in, restart,
install, stick out, restart, first start of Forge-X. WORK_DIR gets disk.qcow2
on top of IMAGE, the console and a picture per step. IMAGE is not written and
has to stay where it is. MACHINE and QEMU_ARGS are as in trial.py. Needs mtools,
dosfstools and sfdisk.
"""

import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tests/usb"), str(ROOT / "tests/tuning")]
from install import make_stick
from printer import QEMU_IMG, Printer

STAGE_KLIPPER = 7


def say(p: Printer, what: str) -> None:
    p.shot(what.replace(" ", "-"))
    print(f"{what}: {p.now():.0f} s, host {time.monotonic() - p.began:.0f} s", flush=True)


def stage(p: Printer, least: int, limit: float) -> None:
    end = p.now() + limit
    while p.twin.state()["boot_stage"] < least:
        if p.now() > end:
            raise TimeoutError(f"boot stage {least} not reached in {limit} s")
        time.sleep(0.2)


def main() -> None:
    image, work, package = (Path(a).resolve() for a in sys.argv[1:4])
    machine, extra = (sys.argv[4] if len(sys.argv) > 4 else ""), tuple(sys.argv[5:])
    work.mkdir(parents=True)
    cmd = [QEMU_IMG, "create", "-q", "-f", "qcow2", "-F", "raw", "-b", image]
    subprocess.run([*cmd, work / "disk.qcow2"], check=True)
    make_stick(package, work / "stick.img")
    with Printer(work, machine, extra) as p:
        p.ask("cont")
        stage(p, STAGE_KLIPPER, 300)
        p.sleep(20)
        say(p, "official software")
        p.plug(work / "stick.img")
        p.reset()
        # The installer leaves its last picture; its last console line is not
        # known before, so the display decides: see Printer.rest in install.py.
        p.sleep(60)
        still, last = p.now(), b""
        at = p.twin.head["off_fb"]
        while p.now() - still < 40:
            view = bytes(b & 0xF0 for b in p.twin.map[at : at + 1536000 : 997])
            if view != last:
                still, last = p.now(), view
            time.sleep(0.2)
        say(p, "installed")
        print(f"the display last changed at {still:.0f} s", flush=True)
        p.plug(None)
        p.reset()
        p.login(400)
        say(p, "login")
        p.sleep(150)
        say(p, "first start")
        print(p.sh("cat /opt/config/mod/version.txt; free; sync")[1])
        p.sh("sync")
        p.sleep(5)


if __name__ == "__main__":
    main()
