"""Whether the base system of a disk has what add-ons such as Forge-X need.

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


def _exists(fs: fsmap.FsMap, files: dict[str, fsmap.FileMap], path: str) -> bool:
    """Follow links in the last part of a path, as far as they are stored in the inode."""
    for _ in range(8):
        if path in files:
            return True
        target = fs.links.get(path)
        if target is None:
            return False
        parts = [] if target.startswith("/") else path.split("/")[:-1]
        for part in target.split("/"):
            if part == "..":
                parts = parts[:-1]
            elif part not in ("", "."):
                parts.append(part)
        path = "/".join(parts)
    return False


def _returns(script: str) -> bool:
    """The last command runs in the background, and none replaces the shell."""
    lines = [ln.strip() for ln in script.replace("\\\n", " ").splitlines()]
    commands = [ln for ln in lines if ln and not ln.startswith("#")]
    return bool(commands) and commands[-1].endswith("&") and not any(re.match(r"exec\s", c) for c in commands)


def missing(fh: BinaryIO, disk_size: int) -> list[str]:
    """What the base system lacks for add-ons; empty if it can take them."""
    bounds = next(((start, end) for name, start, end in fsmap.read_gpt(fh, disk_size) if name == "rootfs"), None)
    fs = fsmap.map_partition(fh, *bounds) if bounds else None
    if fs is None:
        return ["root file system"]
    files = {path: item for item in fs.files for path in item.paths}
    lacks = []
    versions = [(int(m[1]), int(m[2])) for path in files if (m := GLIBC.fullmatch(path))]
    if not versions or max(versions) < GLIBC_MIN:
        lacks.append("glibc 2.25")
    lacks += [f"/{path}" for path in ("bin/bash", "usr/bin/python3") if not _exists(fs, files, path)]
    script = files.get(START_SCRIPT)
    if script is None or not _returns(fsmap.read_file(fh, script).decode("utf-8", "replace")):
        lacks.append(f"/{START_SCRIPT} that returns")
    return lacks
