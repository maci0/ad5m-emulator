"""Read-only maps from disk bytes to files, for the images build_disk.py makes.

Everything is parsed from the image itself: the GPT, FAT32 and ext4. Layouts
follow the UEFI specification, the Microsoft FAT specification and
Documentation/filesystems/ext4 in the kernel tree. Unsupported features raise.
"""

from __future__ import annotations

import os
import struct
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import BinaryIO

SECTOR = 512

# ext4 incompat features that change the layout this parser relies on:
# compression, meta_bg, inline_data, encrypt.
EXT4_UNSUPPORTED = 0x1 | 0x10 | 0x8000 | 0x10000


@dataclass
class FileMap:
    """A regular file: runs are (file offset, disk offset, length) in bytes."""

    paths: list[str]
    size: int
    runs: list[tuple[int, int, int]] = field(default_factory=list)


@dataclass
class FsMap:
    files: list[FileMap] = field(default_factory=list)
    metadata: list[tuple[int, int]] = field(default_factory=list)  # (disk offset, length)
    links: dict[str, str] = field(default_factory=dict)  # ext4 links stored in their inode: path -> target


def pread(fh: BinaryIO, off: int, length: int) -> bytes:
    data = os.pread(fh.fileno(), length, off)
    if len(data) != length:
        raise ValueError(f"Short read at {off}: {len(data)} of {length} bytes")
    return data


def data_ranges(fh: BinaryIO, start: int, end: int) -> Iterator[tuple[int, int]]:
    """Yield the (start, end) parts of a range that are not sparse holes."""
    pos = start
    while pos < end:
        try:
            pos = os.lseek(fh.fileno(), pos, os.SEEK_DATA)
        except OSError:  # ENXIO: only a hole remains
            return
        if pos >= end:
            return
        stop = min(end, os.lseek(fh.fileno(), pos, os.SEEK_HOLE))
        yield pos, stop
        pos = stop


def read_file(fh: BinaryIO, item: FileMap) -> bytes:
    """Return the content of a file as the image stores it."""
    out = bytearray(item.size)
    for file_off, disk_off, length in item.runs:
        take = min(length, item.size - file_off)
        if take > 0:
            out[file_off : file_off + take] = pread(fh, disk_off, take)
    return bytes(out)


def read_gpt(fh: BinaryIO, disk_size: int) -> list[tuple[str, int, int]]:
    """Return (name, first byte, end byte) per partition, or [] without a GPT."""
    if disk_size < 34 * SECTOR:
        return []
    header = pread(fh, SECTOR, 92)
    if header[:8] != b"EFI PART":
        return []
    entries_lba, count, entry_size = struct.unpack_from("<QII", header, 72)
    parts = []
    for i in range(count):
        entry = pread(fh, entries_lba * SECTOR + i * entry_size, 128)
        if any(entry[:16]):
            first, last = struct.unpack_from("<QQ", entry, 32)
            name = entry[56:128].decode("utf-16le").rstrip("\0")
            parts.append((name, first * SECTOR, (last + 1) * SECTOR))
    return sorted(parts, key=lambda p: p[1])


def map_fat32(fh: BinaryIO, base: int) -> FsMap:
    boot = pread(fh, base, SECTOR)
    bps, spc, reserved, nfats = struct.unpack_from("<HBHB", boot, 11)
    fat_sectors = struct.unpack_from("<I", boot, 36)[0]
    root_cluster = struct.unpack_from("<I", boot, 44)[0]
    if bps != SECTOR or struct.unpack_from("<H", boot, 22)[0] != 0:
        raise ValueError("Not a FAT32 filesystem with 512-byte sectors")
    fat = pread(fh, base + reserved * bps, fat_sectors * bps)
    data_off = base + (reserved + nfats * fat_sectors) * bps
    cluster_size = spc * bps
    out = FsMap(metadata=[(base, data_off - base)])

    def chain(cluster: int, size: int | None) -> list[tuple[int, int, int]]:
        runs: list[tuple[int, int, int]] = []
        pos = 0
        while 2 <= cluster < 0x0FFFFFF8 and (size is None or pos < size):
            off = data_off + (cluster - 2) * cluster_size
            if runs and runs[-1][1] + runs[-1][2] == off:
                runs[-1] = (runs[-1][0], runs[-1][1], runs[-1][2] + cluster_size)
            else:
                runs.append((pos, off, cluster_size))
            pos += cluster_size
            if pos > len(fat) // 4 * cluster_size:
                raise ValueError("FAT chain loops")
            cluster = struct.unpack_from("<I", fat, cluster * 4)[0] & 0x0FFFFFFF
        return runs

    def walk(cluster: int, prefix: str) -> None:
        runs = chain(cluster, None)
        out.metadata.extend((off, length) for _, off, length in runs)
        data = b"".join(pread(fh, off, length) for _, off, length in runs)
        long_name = ""
        for pos in range(0, len(data), 32):
            entry = data[pos : pos + 32]
            if entry[0] == 0:
                break
            if entry[0] == 0xE5:
                long_name = ""
                continue
            if entry[11] == 0x0F:
                part = (entry[1:11] + entry[14:26] + entry[28:32]).decode("utf-16le")
                long_name = part.split("\0")[0] + long_name
                continue
            stem, ext = entry[:8].decode("ascii").rstrip(), entry[8:11].decode("ascii").rstrip()
            name = long_name or (f"{stem}.{ext}" if ext else stem)
            long_name = ""
            hi, lo = struct.unpack_from("<H", entry, 20)[0], struct.unpack_from("<H", entry, 26)[0]
            size = struct.unpack_from("<I", entry, 28)[0]
            if entry[11] & 0x08 or name in (".", ".."):
                continue  # volume label
            if entry[11] & 0x10:
                walk(hi << 16 | lo, f"{prefix}{name}/")
            else:
                out.files.append(FileMap([prefix + name], size, chain(hi << 16 | lo, size)))

    walk(root_cluster, "")
    return out


def map_ext4(fh: BinaryIO, base: int) -> FsMap:
    sb = pread(fh, base + 1024, 1024)

    def u32(buf: bytes, off: int) -> int:
        return struct.unpack_from("<I", buf, off)[0]

    def u16(buf: bytes, off: int) -> int:
        return struct.unpack_from("<H", buf, off)[0]

    if u16(sb, 0x38) != 0xEF53:
        raise ValueError("Not an ext4 filesystem")
    incompat, ro_compat = u32(sb, 0x60), u32(sb, 0x64)
    if incompat & EXT4_UNSUPPORTED:
        raise ValueError(f"Unsupported ext4 features {incompat:#x}")
    if not ro_compat & 0x1:
        raise ValueError("ext4 without sparse_super is not supported")
    bs = 1024 << u32(sb, 0x18)
    if bs != 4096:
        raise ValueError(f"Unsupported ext4 block size {bs}")
    wide = bool(incompat & 0x80)
    desc_size = u16(sb, 0xFE) if wide else 32
    inodes, per_group, inode_size = u32(sb, 0), u32(sb, 0x28), u16(sb, 0x58)
    blocks = u32(sb, 4) | (u32(sb, 0x150) << 32 if wide else 0)
    blocks_per_group = u32(sb, 0x20)
    groups = (blocks + blocks_per_group - 1) // blocks_per_group
    gdt_blocks = (groups * desc_size + bs - 1) // bs
    gdt = pread(fh, base + bs, gdt_blocks * bs)
    table_blocks = per_group * inode_size // bs
    meta: set[int] = set()

    def has_backup(group: int) -> bool:
        if group <= 1:
            return True
        for prime in (3, 5, 7):
            power = prime
            while power < group:
                power *= prime
            if power == group:
                return True
        return False

    tables = []
    for g in range(groups):
        desc = gdt[g * desc_size : (g + 1) * desc_size]
        block_bm, inode_bm, table = (u32(desc, o) | (u32(desc, o + 0x20) << 32 if wide else 0) for o in (0, 4, 8))
        tables.append(table)
        meta.update((block_bm, inode_bm), range(table, table + table_blocks))
        if has_backup(g):
            first = g * blocks_per_group
            meta.update(range(first, first + 1 + gdt_blocks + u16(sb, 0xCE)))

    def extents(node: bytes) -> list[tuple[int, int, int]]:
        magic, count, _, depth = struct.unpack_from("<HHHH", node, 0)
        if magic != 0xF30A:
            raise ValueError("Bad ext4 extent node")
        found: list[tuple[int, int, int]] = []
        for i in range(count):
            logical, a, b, c = struct.unpack_from("<IHHI", node, 12 + i * 12)
            if depth == 0:
                if a <= 32768:  # longer means allocated but unwritten: reads as zero
                    found.append((logical, b << 32 | c, a))
            else:
                child = (struct.unpack_from("<H", node, 12 + i * 12 + 8)[0] << 32) | u32(node, 12 + i * 12 + 4)
                meta.add(child)
                found.extend(extents(pread(fh, base + child * bs, bs)))
        return found

    names: dict[int, list[str]] = {}
    files: dict[int, FileMap] = {}
    dirs: dict[int, list[tuple[int, int, int]]] = {}
    targets: dict[int, str] = {}
    for g, table in enumerate(tables):
        # Unused inode tables are zero, so skip groups that hold nothing.
        raw = pread(fh, base + table * bs, table_blocks * bs)
        if not any(raw):
            continue
        for i in range(per_group):
            number = g * per_group + i + 1
            inode = raw[i * inode_size : (i + 1) * inode_size]
            mode = u16(inode, 0)
            if number > inodes or (mode == 0 and number != 7):
                continue
            acl = u32(inode, 0x68) | u16(inode, 0x76) << 32
            if acl:
                meta.add(acl)
            size = u32(inode, 4) | u32(inode, 0x6C) << 32
            kind = mode & 0xF000
            if number == 7:
                # The resize inode maps the reserved GDT blocks, counted above,
                # through one double-indirect block.
                if u32(inode, 0x28 + 13 * 4):
                    meta.add(u32(inode, 0x28 + 13 * 4))
                continue
            if kind == 0xA000 and size < 60:
                targets[number] = inode[0x28 : 0x28 + size].decode("utf-8", "surrogateescape")
                continue
            if kind not in (0x8000, 0x4000, 0xA000):
                continue  # device nodes and FIFOs have no blocks
            if not u32(inode, 0x20) & 0x80000:
                raise ValueError(f"Inode {number} has no extents")
            runs = extents(inode[0x28:0x64])
            if kind == 0x8000 and number >= 11:
                files[number] = FileMap([], size, [(lo * bs, base + pb * bs, n * bs) for lo, pb, n in runs])
                continue
            for _, physical, count in runs:
                meta.update(range(physical, physical + count))
            if kind == 0x4000:
                dirs[number] = runs

    def walk(number: int, prefix: str) -> None:
        for _, physical, count in dirs[number]:
            for b in range(physical, physical + count):
                data = pread(fh, base + b * bs, bs)
                pos = 0
                while pos < bs:
                    child, rec_len, name_len, kind = struct.unpack_from("<IHBB", data, pos)
                    if rec_len < 8:
                        raise ValueError(f"Bad directory entry in inode {number}")
                    name = data[pos + 8 : pos + 8 + name_len].decode("utf-8", "surrogateescape")
                    pos += rec_len
                    if child == 0 or name in (".", "..") or kind == 0xDE:
                        continue
                    names.setdefault(child, []).append(prefix + name)
                    if kind == 2:
                        walk(child, f"{prefix}{name}/")

    walk(2, "")
    out = FsMap()
    for number, item in sorted(files.items()):
        item.paths = sorted(names.get(number, []))
        out.files.append(item)
    out.links = {path: target for number, target in targets.items() for path in names.get(number, [])}
    for b in sorted(meta):
        off = base + b * bs
        if out.metadata and sum(out.metadata[-1]) == off:
            out.metadata[-1] = (out.metadata[-1][0], out.metadata[-1][1] + bs)
        else:
            out.metadata.append((off, bs))
    return out


def map_partition(fh: BinaryIO, start: int, end: int) -> FsMap | None:
    """Map a FAT32 or ext4 partition, or return None for anything else."""
    if end - start < 4096:
        return None
    head = pread(fh, start, 2048)
    if head[82:90] == b"FAT32   ":
        return map_fat32(fh, start)
    if head[1024 + 0x38 : 1024 + 0x3A] == b"\x53\xef":
        return map_ext4(fh, start)
    return None
