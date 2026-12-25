#!/usr/bin/env python3
"""Boot area of the AD5M eMMC: layout, checks and assembly.

    bootarea.py pack --boot0 F --toc1 F --toc1-backup F --env F --out DIR
        writes DIR/boot-area.bin (the first 36 MiB without the partition
        tables), DIR/env.bin and DIR/layout.json for the image builder
    bootarea.py own --loader F --uboot F --env TEXT [--optee F] --out DIR
        the same three files from our own loader and U-Boot, see own/build.sh
    bootarea.py overlay --area DIR --qemu-io F --qemu-img F IMAGE OVERLAY
        makes a new qcow2 OVERLAY over IMAGE with the boot area in it;
        IMAGE is not written

Offsets: ad5m-decomp tools/build/build-stock-reserved-gpt.py and
docs/board-notes/partition-map.md. The partition tables at sectors 0 and
40960 come from tools/image/geometry.py and are left alone.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import struct
import subprocess
import sys
import zlib
from pathlib import Path

SECTOR = 512
RESERVED_SECTORS = 73728

LBA_BOOT0 = 16
LBA_BOOT0_BACKUP = 256
LBA_SDMMC_ARG = 24504
LBA_TOC1 = 24576
LBA_TOC1_BACKUP = 32800
LBA_LOGICAL_GPT = 40960
LBA_ENV = 142604
LBA_ENV_REDUND = 144652
ENV_SIZE = 2048 * SECTOR

STAMP = 0x5F0A6C39
TOC1_MAGIC = b"sunxi-package"
TOC1_WORD = 0x89119800
TOC1_DATA = 0x800
UBOOT_BASE = 0x43000000
OPTEE_BASE = 0x41B00000
# Forge-X looks for it here (t113-profilectl, optee_supported).
OPTEE_OFFSET = 968704
ENV_SLOT = 0x20000


def word_sum(data: bytes | bytearray) -> int:
    return sum(struct.unpack(f"<{len(data) // 4}I", data)) & 0xFFFFFFFF


def check_boot0(data: bytes) -> None:
    """Raise ValueError unless data is an image the boot ROM accepts."""
    if data[4:12] != b"eGON.BT0":
        raise ValueError("boot0: no eGON header")
    total, length = struct.unpack_from("<II", data, 12)
    if length != len(data) or length % SECTOR:
        raise ValueError(f"boot0: header says {length} bytes, file has {len(data)}")
    if total != (word_sum(data) - total + STAMP) & 0xFFFFFFFF:
        raise ValueError("boot0: bad checksum")


def check_toc1(data: bytes) -> None:
    """struct sbrom_toc1_head_info: name[16], magic, add_sum, ..., valid_len."""
    if not data.startswith(TOC1_MAGIC):
        raise ValueError("toc1: no sunxi-package header")
    (total,) = struct.unpack_from("<I", data, 0x14)
    (length,) = struct.unpack_from("<I", data, 0x24)
    if length != len(data):
        raise ValueError(f"toc1: header says {length} bytes, file has {len(data)}")
    if total != (word_sum(data) - total + STAMP) & 0xFFFFFFFF:
        raise ValueError("toc1: bad checksum")


def sdmmc_arg() -> bytes:
    """Tuning record that U-Boot keeps before the package: not calibrated."""
    rec = bytearray(0x7C)
    rec[0:9] = b"sdmmc_arg"
    struct.pack_into("<I4sII", rec, 0x10, 1, b"acmm", 0, len(rec))
    rec[0x30:0x60] = b"\xff" * 48
    rec[0x61:0x65] = b"\xff" * 4
    rec[0x6B] = 8  # bus width
    struct.pack_into("<I", rec, 0x18, sum(rec) & 0xFFFFFFFF)
    return bytes(rec)


def make_boot0(code: bytes) -> bytes:
    """Fill in length and checksum of the eGON header the loader brings."""
    data = bytearray(code + bytes(-len(code) % SECTOR))
    struct.pack_into("<II", data, 12, STAMP, len(data))
    struct.pack_into("<I", data, 12, word_sum(data))
    return bytes(data)


def make_toc1(uboot: bytes, optee: bytes | None = None) -> bytes:
    """Package with U-Boot, and OP-TEE behind it: sbrom_toc1_head_info and
    sbrom_toc1_item_info of U-Boot's include/private_toc.h."""
    items = [(b"u-boot", TOC1_DATA, uboot, UBOOT_BASE)]
    if optee is not None:
        if TOC1_DATA + len(uboot) > OPTEE_OFFSET:
            raise ValueError(f"U-Boot reaches past {OPTEE_OFFSET}, where OP-TEE is")
        items.append((b"optee", OPTEE_OFFSET, optee, OPTEE_BASE))
    length = items[-1][1] + len(items[-1][2])
    length += -length % SECTOR
    data = bytearray(length)
    head = (TOC1_MAGIC, TOC1_WORD, STAMP, 0, 0, len(items), length, 0, 0, b"MIE;")
    struct.pack_into("<16s8I12x4s", data, 0, *head)
    for i, (name, offset, content, base) in enumerate(items):
        data[offset : offset + len(content)] = content
        item = (name, offset, len(content), 0, 3, base, 0, b"IIE;")
        struct.pack_into("<64s6I276x4s", data, 64 + i * 368, *item)
    struct.pack_into("<I", data, 0x14, word_sum(data))
    return bytes(data)


def make_env(text: str) -> bytes:
    """U-Boot redundant environment: CRC, flag byte, name=value strings."""
    lines = [s for s in text.splitlines() if s and not s.startswith("#")]
    if bad := [s for s in lines if "=" not in s or not s.isascii()]:
        raise ValueError(f"env: not name=value: {bad[0]}")
    body = "\0".join(lines).encode() + b"\0\0"
    if len(body) > ENV_SLOT - 5:
        raise ValueError("env: too long")
    body = body.ljust(ENV_SLOT - 5, b"\0")
    slot = struct.pack("<IB", zlib.crc32(body), 1) + body
    return slot.ljust(ENV_SIZE, b"\0")


def own(a: argparse.Namespace) -> None:
    toc1 = make_toc1(
        a.uboot.read_bytes(), a.optee.read_bytes() if a.optee else None
    )
    write_area(
        a.out,
        make_boot0(a.loader.read_bytes()),
        toc1,
        toc1,
        make_env(a.env.read_text()),
        OPTEE_OFFSET if a.optee else None,
    )


def pack(a: argparse.Namespace) -> None:
    files = (a.boot0, a.toc1, a.toc1_backup, a.env)
    write_area(a.out, *(p.read_bytes() for p in files))


def write_area(
    out: Path,
    boot0: bytes,
    toc1: bytes,
    backup: bytes,
    env: bytes,
    optee_at: int | None = None,
) -> None:
    """With optee_at, OP-TEE is an entry of its own in layout.json, so that
    tools/image/boot-area.tsv names it with its own licence and hash."""
    check_boot0(boot0)
    check_toc1(toc1)
    check_toc1(backup)
    if len(env) != ENV_SIZE:
        raise ValueError(f"env: {len(env)} bytes instead of {ENV_SIZE}")
    parts = [
        ("boot0", LBA_BOOT0, boot0, LBA_BOOT0_BACKUP),
        ("boot0-backup", LBA_BOOT0_BACKUP, boot0, LBA_SDMMC_ARG),
        ("sdmmc_arg", LBA_SDMMC_ARG, sdmmc_arg(), LBA_TOC1),
        ("toc1", LBA_TOC1, toc1, LBA_TOC1_BACKUP),
        ("toc1-backup", LBA_TOC1_BACKUP, backup, LBA_LOGICAL_GPT),
    ]
    area = bytearray(RESERVED_SECTORS * SECTOR)
    layout = []
    for name, lba, data, end in parts:
        if lba * SECTOR + len(data) > end * SECTOR:
            raise ValueError(f"{name} does not fit before sector {end}")
        area[lba * SECTOR : lba * SECTOR + len(data)] = data
        pieces = [(name, lba, data)]
        if optee_at and name.startswith("toc1"):
            (size,) = struct.unpack_from("<I", data, 64 + 368 + 68)
            pieces = [
                (name, lba, data[:optee_at]),
                (
                    name.replace("toc1", "optee"),
                    lba + optee_at // SECTOR,
                    data[optee_at : optee_at + size],
                ),
            ]
        for piece, sector, content in pieces:
            layout.append(
                {
                    "name": piece,
                    "file": "boot-area.bin",
                    "file_offset": sector * SECTOR,
                    "sector": sector,
                    "size": len(content),
                    "sha256": hashlib.sha256(content).hexdigest(),
                }
            )
    for name, lba in (("env", LBA_ENV), ("env-redund", LBA_ENV_REDUND)):
        layout.append(
            {
                "name": name,
                "file": "env.bin",
                "file_offset": 0,
                "sector": lba,
                "size": len(env),
                "sha256": hashlib.sha256(env).hexdigest(),
            }
        )
    out.mkdir(parents=True, exist_ok=True)
    (out / "boot-area.bin").write_bytes(area)
    (out / "env.bin").write_bytes(env)
    (out / "layout.json").write_text(json.dumps(layout, indent=2) + "\n")


def overlay(a: argparse.Namespace) -> None:
    layout = json.loads((a.area / "layout.json").read_text())
    if a.overlay.exists():
        raise ValueError(f"{a.overlay} exists")
    # The card model wants a power of two; the guest sees unused space.
    subprocess.run(
        [
            a.qemu_img,
            "create",
            "-q",
            "-f",
            "qcow2",
            "-F",
            "raw",
            "-b",
            a.image.resolve(),
            a.overlay,
            "8G",
        ],
        check=True,
        timeout=30,
    )
    cmds = []
    for part in layout:
        data = (a.area / part["file"]).read_bytes()
        data = data[part["file_offset"] : part["file_offset"] + part["size"]]
        if hashlib.sha256(data).hexdigest() != part["sha256"]:
            raise ValueError(f"{part['name']}: wrong hash")
        piece = a.overlay.with_name(f"{a.overlay.name}.{part['name']}")
        piece.write_bytes(data + bytes(-len(data) % SECTOR))
        size = piece.stat().st_size
        cmds += ["-c", f"write -s {piece} {part['sector'] * SECTOR} {size}"]
    run = subprocess.run(
        [a.qemu_io, "-f", "qcow2", *cmds, a.overlay],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    for part in layout:
        a.overlay.with_name(f"{a.overlay.name}.{part['name']}").unlink()
    if run.returncode or run.stdout.count("wrote ") != len(layout):
        raise ValueError(f"qemu-io failed: {run.stdout}{run.stderr}")


def main() -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("pack")
    for name in ("boot0", "toc1", "toc1-backup", "env", "out"):
        p.add_argument(f"--{name}", type=Path, required=True)
    p.set_defaults(run=pack)
    p = sub.add_parser("own")
    for name in ("loader", "uboot", "env", "out"):
        p.add_argument(f"--{name}", type=Path, required=True)
    p.add_argument("--optee", type=Path)
    p.set_defaults(run=own)
    p = sub.add_parser("overlay")
    for name in ("area", "qemu-io", "qemu-img"):
        p.add_argument(f"--{name}", type=Path, required=True)
    p.add_argument("image", type=Path)
    p.add_argument("overlay", type=Path)
    p.set_defaults(run=overlay)
    a = ap.parse_args()
    try:
        a.run(a)
    except (OSError, ValueError) as e:
        print(f"bootarea.py: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
