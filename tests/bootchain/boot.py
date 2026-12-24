#!/usr/bin/env python3
"""Boot a complete eMMC image and show how far it gets, with times.

Usage: tests/bootchain/boot.py IMAGE OUT_DIR [--area DIR] [--kernel DIR]
           [--mcu DIR] [--seconds N] [--until REGEX | --home | --tap]
           [--shot REGEX=NAME.png]... [--machine PROPS] [-- QEMU_ARGS]

--area puts the boot area of tools/bootchain over the image first. --kernel
starts uImage and sunxi.dtb from DIR directly, for comparison. --mcu adds both
controller boards with the stock firmware in DIR. --home waits for the home
page, --tap also opens the settings page by touch. IMAGE is never written.
OUT_DIR gets console.log, qemu.log and the screenshots; they hold vendor
bytes, so keep it in .scratch.

One line per event: host seconds, virtual seconds, insns in millions (0
without icount), name.
"""

import argparse
import mmap
import re
import struct
import subprocess
import sys
import time
from pathlib import Path

from machine import QEMU_IMG, QEMU_IO, ROOT, Machine

sys.path.append(str(ROOT / "tests/display"))
# Not later: Python drops the exit of the SIGTERM handler during an import.
from run import state_offset

P6_OFFSET = 219148 * 512
STAGES = (
    ("boot0", r"HELLO! BOOT0 is starting"),
    ("DRAM", r"dram size =128"),
    ("package", r"Loading boot-pkg Succeed"),
    ("OP-TEE", r"OP-TEE version"),
    ("U-Boot", r"U-Boot 2018\.05"),
    ("logo", r"LCD open finish"),
    ("kernel", r"Starting kernel"),
    ("userspace", r"Starting syslogd"),
    ("login", r"login:"),
    ("ffstartup", r"ffstartup-arm version"),
)
MCU_IMAGES = (
    ("mainboard-fw", "Mainboard-20230831.bin"),
    ("eboard-fw", "Eboard-20231012.bin"),
    ("eboard-boot", "ad5mpro_eboard_bootloader.bin"),
)
# Page icons of the stock UI: centre of each on the 800x480 screen. The icon
# of the open page is blue, the others are grey.
ICONS = {"home": (39, 92), "settings": (39, 343)}


def make_overlay(image: Path, area: Path, overlay: Path) -> None:
    overlay.unlink(missing_ok=True)
    tool = ROOT / "tools/bootchain/bootarea.py"
    subprocess.run(
        [sys.executable, tool, "overlay", "--area", area, "--qemu-io", QEMU_IO]
        + ["--qemu-img", QEMU_IMG, image, overlay],
        check=True,
        timeout=90,
    )


def copy_with_files(image: Path, copy: Path, files: dict[str, str]) -> Path:
    """Clone a disk and add executable files to its root file system (p6)."""
    subprocess.run(
        ["cp", "--reflink=auto", "--sparse=always", image, copy],
        check=True,
        timeout=60,
    )
    source = copy.with_suffix(".file")
    for name, text in files.items():
        source.write_text(text)
        for command in (f"write {source} {name}", f"sif {name} mode 0100755"):
            subprocess.run(
                ["debugfs", "-w", "-R", command, f"{copy}?offset={P6_OFFSET}"],
                check=True,
                timeout=30,
                capture_output=True,
            )
    source.unlink()
    return copy


def mcu_props(folder: Path) -> str:
    return ",".join(f"{prop}={folder / name}" for prop, name in MCU_IMAGES)


class Screen:
    """The twin file of a machine: times, published picture, touch."""

    TOUCH = 1

    def __init__(self, path: Path) -> None:
        self.offset = state_offset
        with path.open("r+b") as f:
            self.mem = mmap.mmap(f.fileno(), 0)
        self.state, self.cmd, self.fb = (
            struct.unpack_from("<I", self.mem, at)[0] for at in (12, 40, 44)
        )

    def get(self, field: str, fmt: str = "<I") -> int:
        return struct.unpack_from(fmt, self.mem, self.state + self.offset(field))[0]

    def times(self) -> str:
        virtual = self.get("vtime_ns", "<Q") / 1e9
        return f"{virtual:7.1f} v {self.get('insns_total', '<Q') / 1e6:8.0f} M"

    def page(self) -> str | None:
        """The page whose icon is blue."""
        for name, (cx, cy) in ICONS.items():
            blue = 0
            for y in range(cy - 16, cy + 16, 2):
                at = self.fb + (y * 800 + cx - 16) * 4
                row = self.mem[at : at + 128]
                blue += sum(
                    b > 200 and r < 90
                    for b, r in zip(row[0::4], row[2::4], strict=True)
                )
            if blue > 60:
                return name
        return None

    def touch(self, x: int, y: int, down: bool) -> None:
        head = self.get("cmd_head")
        at = self.cmd + head % 256 * 32
        struct.pack_into("<IIIIffII", self.mem, at, self.TOUCH, x, y, down, 0, 0, 0, 0)
        at = self.state + self.offset("cmd_head")
        struct.pack_into("<I", self.mem, at, (head + 1) & 0xFFFFFFFF)

    def tap(self, page: str) -> None:
        self.tap_at(*ICONS[page])

    def tap_at(self, x: int, y: int) -> None:
        """Hold for 0.3 s of virtual time, whatever the speed."""
        self.touch(x, y, True)
        end = self.get("vtime_ns", "<Q") + 300_000_000
        limit = time.monotonic() + 30
        while self.get("vtime_ns", "<Q") < end and time.monotonic() < limit:
            time.sleep(0.02)
        self.touch(x, y, False)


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
    ap.add_argument("--kernel", type=Path)
    ap.add_argument("--mcu", type=Path)
    ap.add_argument("--seconds", type=float, default=60)
    goal = ap.add_mutually_exclusive_group()
    goal.add_argument("--until", default=r"login:")
    goal.add_argument("--home", action="store_true")
    goal.add_argument("--tap", action="store_true")
    ap.add_argument("--shot", action="append", default=[])
    ap.add_argument("--machine", default="")
    a = ap.parse_args(argv)
    a.out.mkdir(parents=True, exist_ok=True)
    drive, fmt = a.image, "raw"
    if a.area:
        drive, fmt = a.out / "disk.qcow2", "qcow2"
        make_overlay(a.image, a.area, drive)
    if a.kernel:
        extra += ["-kernel", str(a.kernel / "uImage")]
        extra += ["-dtb", str(a.kernel / "sunxi.dtb")]
    twin = a.out / "twin.bin"
    twin.unlink(missing_ok=True)
    props = [f"twin={twin}", mcu_props(a.mcu) if a.mcu else "", a.machine]
    machine = ",".join(p for p in props if p)
    shots = [s.rsplit("=", 1) for s in a.shot]
    with Machine(a.out, drive, machine, tuple(extra), fmt, snapshot=True) as m:
        m.qmp("query-status")
        screen = Screen(twin)
        todo = list(STAGES)

        def event(name: str) -> None:
            now = time.monotonic() - m.start
            print(f"{now:6.1f} s {screen.times()}  {name}", flush=True)

        def finished(text: str) -> bool:
            if not (a.home or a.tap):
                return bool(re.search(a.until, text)) and not shots
            page = screen.page()
            if page not in seen and page:
                seen.append(page)
                event(f"page {page} {m.shot(f'page-{page}.png')}")
                if a.tap and page == "home":
                    screen.tap("settings")
                    event("tap on settings")
            return ("settings" if a.tap else "home") in seen

        seen: list[str] = []
        ok = ui = False
        while time.monotonic() - m.start < a.seconds and m.proc.poll() is None:
            text = m.text()
            for stage in [t for t in todo if re.search(t[1], text)]:
                event(stage[0])
                todo.remove(stage)
            for s in [s for s in shots if re.search(s[0], text)]:
                event(str(m.shot(s[1])))
                shots.remove(s)
            if not ui and screen.get("boot_stage") >= 6:
                ui = True
                event("first UI frame")
            if finished(text):
                ok = True
                break
            time.sleep(0.2)
        if not ok:
            if m.proc.poll() is None:
                event(str(m.shot("last.png")))
                for cpu in (0, 1):
                    print(f"CPU {cpu}:", " ".join(f"{r:08x}" for r in m.regs(cpu)))
            else:
                print(f"QEMU exited with {m.proc.returncode}")
        print(m.errors(), end="")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
