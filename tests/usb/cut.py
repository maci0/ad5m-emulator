#!/usr/bin/env python3
"""Restart the printer while it writes, many times. Run by hand.

    tests/usb/cut.py IMAGE WORK_DIR [--package FORGE_X] [--cuts N] [--seed N]

IMAGE is not written. WORK_DIR gets the disk (raw, as tools/local.ts keeps it),
the console and, for a cut that did damage, the disk of that moment. Keep it in
.scratch, on a file system with reflinks.

A cut: at a random moment of a start, with writes to the card since the last
look some milliseconds before, the machine stops, the disk is copied, and the
machine is reset. It then starts from that disk by itself. On the copy e2fsck
replays the journal of both ext4 partitions and checks them. What a power cut
always leaves (orphaned inodes, free counts of the superblock) is no damage.
The start after the cut must reach the user interface's stage or the next cut.

With --package the stock software starts once in peace. Half of the cuts come
while the package installs, then it installs in peace, and the other half come
in its first starts.

--looks N finds more in less time: N times while the printer writes, the machine
only pauses for a copy of its disk, which is what a power cut would leave.

Ends at the first damage with 1 (--looks: after all). For contrast use --qemu with a build that
lacks patches/0131-hw-sd-emmc-reliable-write.patch.
"""

import argparse
import errno
import os
import random
import re
import subprocess
import sys
import time
from pathlib import Path

from install import AREA, BUILD, ROOT, Printer, make_stick

sys.path.insert(0, str(ROOT / "tools/image"))
from geometry import PARTITION_BY_NAME, SECTOR_SIZE

EARLIEST_S, LATEST_S = 4, 50  # virtual, after the reset
QUIET_S = 60  # virtual, without any write
USUAL = re.compile(
    r"e2fsck |.*recovering journal|Setting free (blocks|inodes) count|"
    r"Clearing orphaned inode|Pass \d|Free (blocks|inodes) count wrong|Fix\? yes|"
    r".*FILE SYSTEM WAS MODIFIED|.*: \d+/\d+ files|.*Optimizing directories|\s*$"
)
KERNEL = re.compile(
    rb"EXT4-fs error|JBD2: .*(?:error|fail|corrupt|bad)|error loading journal|"
    rb"transaction \d+ was corrupt|Kernel panic|[Uu]nable to mount root|Journal checksum error",
)


def extract(disk: Path, name: str, out: Path) -> None:
    """Copy a partition without its holes. e2fsck cannot repair at an offset."""
    first, last = (n * SECTOR_SIZE for n in PARTITION_BY_NAME[name][:2])
    end = last + SECTOR_SIZE
    with open(disk, "rb") as src, open(out, "wb") as dst:
        dst.truncate(end - first)
        at = first
        while at < end:
            try:
                at = os.lseek(src.fileno(), at, os.SEEK_DATA)
            except OSError as e:
                if e.errno != errno.ENXIO:
                    raise
                break
            stop = min(end, os.lseek(src.fileno(), at, os.SEEK_HOLE))
            while at < stop:
                data = os.pread(src.fileno(), min(stop - at, 1 << 20), at)
                os.pwrite(dst.fileno(), data, at - first)
                at += len(data)


def check(disk: Path) -> list[str]:
    """What e2fsck finds beyond the usual. The disk is not changed."""
    found = []
    for name in ("rootfs", "UDISK"):
        part = disk.with_suffix(f".{name}")
        extract(disk, name, part)
        cmd = ["e2fsck", "-fy", part]
        r = subprocess.run(cmd, check=False, capture_output=True, text=True, timeout=120)
        lines = (r.stdout + r.stderr).splitlines()
        found += [f"{name}: {line}" for line in lines if not USUAL.match(line)]
        if r.returncode not in (0, 1):
            found.append(f"{name}: e2fsck ended with {r.returncode}")
        part.unlink()
    return found


class Cutter:
    def __init__(self, p: Printer, seed: int) -> None:
        self.p, self.random = p, random.Random(seed)
        self.count, self.console_at = 0, 0

    def writes(self) -> int:
        """Changes with every write; the card model keeps no statistics."""
        return self.p.disk.stat().st_mtime_ns

    def console(self) -> bytes:
        """What the kernel said since the last call."""
        with open(self.p.work / "console.log", "rb") as f:
            f.seek(self.console_at)
            text = f.read()
        self.console_at += len(text)
        return text

    def cut(self, phase: str) -> bool:
        p, r = self.p, self.random
        began, start = time.monotonic(), p.now()
        after = r.uniform(EARLIEST_S, LATEST_S)
        delay = r.uniform(0, 0.02)
        while p.now() < start + after:
            time.sleep(0.02)
        seen = last = self.writes()
        due = p.now() + QUIET_S
        while (seen := self.writes()) == last and p.now() < due:
            time.sleep(0.002)
        time.sleep(delay)
        p.ask("stop")
        at, stage = p.now() - start, p.twin.state()["boot_stage"]
        kept = p.work / f"cut{self.count + 1:03}.img"
        subprocess.run(["cp", "--reflink=always", p.disk, kept], check=True)
        p.ask("system_reset")
        p.ask("cont")
        self.count += 1
        damage = check(kept)
        said = self.console()
        damage += [f"kernel: {m.decode()}" for m in KERNEL.findall(said)]
        writing = "writing" if seen != last else "quiet"
        print(
            f"cut {self.count} {phase}: at {at:.1f} s, stage {stage}, {writing}, "
            f"host {time.monotonic() - began:.0f} s: {damage or 'ok'}",
            flush=True,
        )
        if not damage:
            kept.unlink()
        return not damage


def look(p: Printer, opts: argparse.Namespace) -> bool:
    """Checks the disk as it was at many moments of writing."""
    r = random.Random(opts.seed)
    total = bad = 0
    began, last = time.monotonic(), p.disk.stat().st_mtime_ns
    p.ask("cont")
    start = p.now()
    while total < opts.looks:
        copies: list[tuple[Path, float]] = []
        due = p.now() + QUIET_S
        while len(copies) < min(20, opts.looks - total):
            if p.disk.stat().st_mtime_ns == last:
                if p.now() > due:
                    break
                time.sleep(0.0003)
                continue
            time.sleep(r.uniform(0, 0.002))
            p.ask("stop")
            copy = p.work / f"look{total + len(copies) + 1:04}.img"
            subprocess.run(["cp", "--reflink=always", p.disk, copy], check=True)
            last = p.disk.stat().st_mtime_ns
            copies.append((copy, p.now()))
            p.ask("cont")
        if not copies:
            raise TimeoutError(f"no write within {QUIET_S} virtual s")
        p.ask("stop")
        for copy, at in copies:
            total += 1
            if damage := check(copy):
                bad += 1
                print(f"look {total} at v={at:.2f} s: {damage}", flush=True)
            else:
                copy.unlink()
        # The start writes most.
        if p.now() - start > LATEST_S:
            p.ask("system_reset")
            start = p.now()
        p.ask("cont")
    wall = time.monotonic() - began
    print(f"{bad} of {total} looks with damage, v={p.now():.0f} s, host {wall:.0f} s")
    return bad == 0


def run(p: Printer, opts: argparse.Namespace, stick: Path | None) -> bool:
    c = Cutter(p, opts.seed)
    p.ask("cont")
    if stick is None:
        good = all(c.cut("start") for _ in range(opts.cuts))
    else:
        p.klipper()
        p.report("stock software started")
        p.plug(stick)
        p.ask("system_reset")
        good = all(c.cut("install") for _ in range(opts.cuts // 2))
        if good:
            p.rest()
            p.report("installed")
            p.pull()
            p.ask("system_reset")
            good = all(c.cut("first starts") for _ in range(opts.cuts - c.count))
    if good:
        p.klipper()
        p.report(f"{c.count} cuts without damage, Klipper runs")
        if said := KERNEL.findall(c.console()):
            print(f"FAIL kernel: {said}")
            return False
    return good


def main() -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("image", type=Path)
    ap.add_argument("work", type=Path)
    ap.add_argument("--package", type=Path)
    ap.add_argument("--cuts", type=int, default=20)
    ap.add_argument("--looks", type=int, default=0)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--qemu", type=Path, default=BUILD / "qemu-system-arm")
    opts = ap.parse_args()
    if opts.looks and opts.package:
        ap.error("--looks is for a disk without --package")
    work = opts.work.resolve()
    work.mkdir(parents=True)
    overlay, disk = work / "disk.qcow2", work / "disk.img"
    tool = [sys.executable, ROOT / "tools/bootchain/bootarea.py", "overlay"]
    tool += ["--area", AREA, "--qemu-io", BUILD / "qemu-io"]
    tool += ["--qemu-img", BUILD / "qemu-img", opts.image.resolve(), overlay]
    subprocess.run(tool, check=True)
    cmd = [BUILD / "qemu-img", "convert", "-O", "raw", overlay, disk]
    subprocess.run(cmd, check=True)
    overlay.unlink()
    stick = None
    if opts.package:
        stick = work / "stick.img"
        make_stick(opts.package, stick)
    p = Printer(work, disk, opts.qemu)
    try:
        good = look(p, opts) if opts.looks else run(p, opts, stick)
    except (RuntimeError, TimeoutError) as e:
        print(f"FAIL {e}; console: {work}/console.log")
        good = False
    finally:
        p.close()
    left = check(disk)
    print(f"disk at the end: {left or 'ok'}")
    return 0 if good and not left else 1


if __name__ == "__main__":
    sys.exit(main())
