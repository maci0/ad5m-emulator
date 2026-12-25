"""What the base system of a disk can do: take add-ons such as Forge-X, use a random seed.

Read from the root file system of the disk itself. The list comes from
installing Forge-X 1.4.2, see docs/running.md.
"""

from __future__ import annotations

import re
from typing import BinaryIO

import fsmap

GLIBC = re.compile(r"lib/libc-(\d+)\.(\d+)\.so")
GLIBC_MIN = (2, 25)
START_SCRIPT = "opt/klipper/start.sh"
# Of tools/rootfs. The sector where it looks for the seed is in a line of its own.
SEED_SCRIPT = "etc/init.d/S00seed"
SEED_SECTOR = re.compile(r"^at=(\d+)$", re.MULTILINE)
# Order of the search path that Forge-X's klippy hands to its scripts.
PROGRAM_DIRS = ("sbin", "usr/sbin", "bin", "usr/bin")


def _resolve(fs: fsmap.FsMap, files: dict[str, fsmap.FileMap], path: str) -> str | None:
    """Follow links in the last part of a path, as far as they are stored in the inode.

    None if that does not end at a file.
    """
    for _ in range(8):
        if path in files:
            return path
        target = fs.links.get(path)
        if target is None:
            return None
        parts = [] if target.startswith("/") else path.split("/")[:-1]
        for part in target.split("/"):
            if part == "..":
                parts = parts[:-1]
            elif part not in ("", "."):
                parts.append(part)
        path = "/".join(parts)
    return None


def _returns(script: str) -> bool:
    """The last command runs in the background, and none replaces the shell."""
    lines = [ln.strip() for ln in script.replace("\\\n", " ").splitlines()]
    commands = [ln for ln in lines if ln and not ln.startswith("#")]
    return bool(commands) and commands[-1].endswith("&") and not any(re.match(r"exec\s", c) for c in commands)


def _reads_sticks(fs: fsmap.FsMap, files: dict[str, fsmap.FileMap]) -> bool:
    """Whether the lsblk that a script finds first is a program of its own.

    Forge-X asks `lsblk -dnro FSTYPE DEVICE` before it mounts a stick
    (.shell/boot/usb_storage.sh, tag 1.4.2) and has no other way. The applet of
    BusyBox knows no options; it is a link, symbolic or hard, to busybox.
    """
    found = (_resolve(fs, files, f"{d}/lsblk") for d in PROGRAM_DIRS)
    first = next((path for path in found if path), None)
    return first is not None and not any(path.endswith("/busybox") for path in files[first].paths)


def inspect(fh: BinaryIO, disk_size: int) -> tuple[list[str], bool, int | None]:
    """(what the base system lacks for add-ons, whether Forge-X can read a stick, sector of the seed)."""
    bounds = next(((start, end) for name, start, end in fsmap.read_gpt(fh, disk_size) if name == "rootfs"), None)
    fs = fsmap.map_partition(fh, *bounds) if bounds else None
    if fs is None:
        return ["root file system"], False, None
    files = {path: item for item in fs.files for path in item.paths}
    lacks = []
    versions = [(int(m[1]), int(m[2])) for path in files if (m := GLIBC.fullmatch(path))]
    if not versions or max(versions) < GLIBC_MIN:
        lacks.append("glibc 2.25")
    lacks += [f"/{path}" for path in ("bin/bash", "usr/bin/python3") if _resolve(fs, files, path) is None]
    script = files.get(START_SCRIPT)
    if script is None or not _returns(fsmap.read_file(fh, script).decode("utf-8", "replace")):
        lacks.append(f"/{START_SCRIPT} that returns")
    seed = files.get(SEED_SCRIPT)
    sector = SEED_SECTOR.search(fsmap.read_file(fh, seed).decode("utf-8", "replace")) if seed else None
    return lacks, not lacks and _reads_sticks(fs, files), int(sector[1]) if sector else None
