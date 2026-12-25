#!/usr/bin/env python3
"""Convert a raw AD5M eMMC disk.img into recipe.json and base.pack.

The recipe covers the disk with extents counted in 512-byte sectors:
  {"start": <sector>, "count": <sectors>, "src": "zero"|"base"|"ota", "off": <byte>}

Files are matched to OTA members by content hash and mapped through the file
system's own block map. Tar pads members with zeros to 512 bytes, so the last
partial block of a file is OTA sectors followed by zero sectors. Each OTA range
is compared with the disk byte for byte.

Whatever is left goes to base.pack and needs a reason to be there: filesystem
metadata, bytes this tool generated, or a file listed in an open-source
manifest. Anything else stops the run unless --allow-local is given.
"""

from __future__ import annotations

import argparse
import csv
import fnmatch
import gzip
import hashlib
import io
import json
import mmap
import sys
import tarfile
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import BinaryIO

import add_ons
import build_disk
import fsmap
import geometry as geo

RECIPE_VERSION = 2
SECTOR = geo.SECTOR_SIZE
BLOCK_SIZE = 4096
BLOCK_SECTORS = BLOCK_SIZE // SECTOR
ZERO_BLOCK = bytes(BLOCK_SIZE)
DEFAULT_CHUNK_BYTES = 512 * 1024
OTA_HASH_CHUNK_BYTES = 1024 * 1024
DEFAULT_MANIFEST = Path(__file__).resolve().parent / "open-source.tsv"
# Hashes of the only boot area that may be published.
BOOT_AREA_MANIFEST = DEFAULT_MANIFEST.with_name("boot-area.tsv")
BOOT_AREA_PREFIX = "boot-area/"
MANIFEST_COLUMNS = ("path", "component", "version", "licence", "source")

# Where the visitor's browser gets the package, in order of preference: first
# FlashForge's own server (no CORS headers when measured 2026-12-22), then a
# public archive with CORS, pinned to a commit.
VENDOR_URL = "https://flashforge-resource.oss-us-east-1.aliyuncs.com/AD5MP%E5%9B%BA%E4%BB%B6/"
ARCHIVE_URL = (
    "https://raw.githubusercontent.com/maci0/ff5adm-fw-archive/"
    "93730a6e6936632ea4c2c8ca62b6a869023a7420/blobs/stock/"
)
VENDOR_FILES = {
    "5.2.0": "Adventurer5MPro-5.2.0-2.2.3-20261110.tgz",
    "5.1.9": "Adventurer5MPro-5.1.9-2.2.3-20260911.tgz",
}


def ota_sources(sha256: str) -> list[dict[str, str]]:
    """Return the download sources of a known OTA, or [] for any other file."""
    version = next((v for v, known in geo.KNOWN_OTA_SHA256.items() if known == sha256), None)
    if version is None:
        return []
    return [
        {
            "id": "flashforge",
            "label": "FlashForge download server",
            "url": VENDOR_URL + VENDOR_FILES[version],
            "kind": "vendor",
        },
        {
            "id": "archive",
            "label": "Firmware archive on GitHub",
            "url": f"{ARCHIVE_URL}Adventurer5MPro-{version}.tgz",
            "kind": "archive",
        },
    ]


FLASHFORGE_PATTERNS = (
    "firmwareexe",
    "ffstartup",
    "flashforge",
    "bootlogo",
    "mcu.img",
    "nationscommand",
    "iapcommand",
    "cube-pla-test.gx",
    "auto_run.sh",
    "create-rsa.sh",
    "wifi_reconnect",
)
NETEASE_PATTERNS = ("nim.tar", "libnim", "netease", "yunxin", "opt/nim/")

# Classes that may be published.
OPEN_SOURCE = "open-source"
GENERATED = "generated"
METADATA = "fs-metadata"
PUBLISHABLE = frozenset({OPEN_SOURCE, GENERATED, METADATA})


class NotPublishable(PermissionError):
    """base.pack would hold bytes nobody showed to be publishable."""


@dataclass(frozen=True)
class ManifestEntry:
    """Evidence that files matching a path glob are open source."""

    path: str
    component: str
    version: str
    licence: str
    source: str
    sha256: str = ""


@dataclass
class Owner:
    """What a range of disk bytes belongs to."""

    label: str
    kind: str = ""  # class if already known
    file: fsmap.FileMap | None = None
    partition: str = ""
    ota_off: int | None = None
    base_bytes: int = 0
    component: str = ""  # of an owner without a file


@dataclass
class OtaIndex:
    files: dict[tuple[int, bytes], int] = field(default_factory=dict)  # (size, sha256) -> offset
    sizes: set[int] = field(default_factory=set)
    blocks: dict[bytes, int] = field(default_factory=dict)  # full 4 KiB blocks only


def load_manifest(path: Path) -> list[ManifestEntry]:
    """Read a tab-separated manifest with a header line; '#' starts a comment.

    Columns: path, component, version, licence, source, and optionally sha256.
    path is relative to the root of the rootfs and may be a glob.
    """
    lines = [ln for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip() and not ln.startswith("#")]
    reader = csv.DictReader(lines, delimiter="\t", quoting=csv.QUOTE_NONE)
    missing = set(MANIFEST_COLUMNS) - set(reader.fieldnames or ())
    if missing:
        raise ValueError(f"{path}: missing columns {', '.join(sorted(missing))}")
    entries = []
    for row in reader:
        values = {k: (row.get(k) or "").strip() for k in (*MANIFEST_COLUMNS, "sha256")}
        if not all(values[k] for k in MANIFEST_COLUMNS if k != "version"):
            raise ValueError(f"{path}: incomplete entry for {values['path'] or '(no path)'}")
        if not values["source"].startswith(("https://", "http://")):
            raise ValueError(f"{path}: {values['path']}: source is not a URL")
        values["path"] = build_disk.norm_rel(values["path"])
        if not values["path"].strip("*?/"):
            raise ValueError(f"{path}: a glob that matches everything is not evidence")
        entries.append(ManifestEntry(**values))
    return entries


class Classifier:
    """Decides the class of a rootfs file. Vendor names win over the manifest."""

    def __init__(self, manifest: list[ManifestEntry]) -> None:
        self.exact: dict[str, ManifestEntry] = {}
        self.globs: list[ManifestEntry] = []
        for entry in manifest:
            if any(c in entry.path for c in "*?["):
                self.globs.append(entry)
            else:
                self.exact[entry.path] = entry

    def classify(self, rel_path: str, content: bytes | None = None) -> tuple[str, str]:
        """Return (origin, class) for a path relative to the rootfs."""
        path = build_disk.norm_rel(rel_path)
        lower = path.lower()
        if any(p in lower for p in NETEASE_PATTERNS):
            return ("NetEase", "NetEase")
        if any(p in lower for p in FLASHFORGE_PATTERNS) or lower.startswith("opt/program/"):
            return ("FlashForge", "FlashForge")
        if content is not None and build_disk.GENERATED_FILES.get(path) == content:
            return ("ad5m-emulator", GENERATED)
        entry = self.exact.get(path) or next((e for e in self.globs if fnmatch.fnmatchcase(path, e.path)), None)
        if entry is None:
            return ("unknown", "unknown")
        if entry.sha256 and (content is None or hashlib.sha256(content).hexdigest() != entry.sha256.lower()):
            return (f"{entry.component} (sha256 differs from manifest)", "unknown")
        return (entry.component, OPEN_SOURCE)


def iter_ota_files(ota: bytes | mmap.mmap, base: int, size: int) -> Iterator[tuple[str, int, int]]:
    """Yield (name, offset, size) of every file in nested plain tars."""
    with tarfile.open(fileobj=io.BytesIO(ota[base : base + size]), mode="r:") as tf:
        members = [m for m in tf.getmembers() if m.isreg() and m.size]
    for member in members:
        off = base + member.offset_data
        yield member.name, off, member.size
        # The .tar.xz members of an OTA are plain tars despite their name.
        if member.name.lower().endswith((".tar", ".tar.xz")) and ota[off + 257 : off + 262] == b"ustar":
            for name, sub_off, sub_size in iter_ota_files(ota, off, member.size):
                yield f"{member.name}!{name}", sub_off, sub_size


def index_ota(ota: bytes | mmap.mmap) -> OtaIndex:
    index = OtaIndex()
    for _, off, size in iter_ota_files(ota, 0, len(ota)):
        data = ota[off : off + size]
        index.files.setdefault((size, hashlib.sha256(data).digest()), off)
        index.sizes.add(size)
        for pos in range(0, size - BLOCK_SIZE + 1, BLOCK_SIZE):
            block = data[pos : pos + BLOCK_SIZE]
            if block.count(block[0]) != BLOCK_SIZE:
                index.blocks.setdefault(hashlib.sha256(block).digest(), off + pos)
    return index


@dataclass(frozen=True)
class Segment:
    start: int  # disk bytes
    end: int
    owner: Owner
    file_off: int = 0


def segment_disk(fh: BinaryIO, disk_size: int) -> list[Segment]:
    """Split the whole disk into segments with one owner each, in disk order."""
    segments: list[Segment] = []

    def fill(start: int, end: int, label: str) -> None:
        if start < end:
            segments.append(Segment(start, end, Owner(label)))

    pos = 0
    for name, start, end in fsmap.read_gpt(fh, disk_size):
        if start < pos or end > disk_size:
            raise ValueError(f"Partition {name} overlaps or leaves the disk")
        fill(pos, start, "(outside partitions)")
        fs = fsmap.map_partition(fh, start, end)
        owned: list[Segment] = []
        if fs is not None:
            meta = Owner(f"{name}: filesystem metadata", METADATA)
            owned.extend(Segment(off, off + length, meta) for off, length in fs.metadata)
            for item in fs.files:
                owner = Owner(f"{name}:/{item.paths[0] if item.paths else '(no name)'}", file=item, partition=name)
                owned.extend(Segment(off, off + length, owner, file_off) for file_off, off, length in item.runs)
        cursor = start
        for seg in sorted(owned, key=lambda s: s.start):
            if seg.start < cursor or seg.end > end:
                raise ValueError(f"{seg.owner.label}: blocks overlap or leave partition {name}")
            fill(cursor, seg.start, f"{name}: (unallocated)")
            segments.append(seg)
            cursor = seg.end
        fill(cursor, end, f"{name}: (unallocated)")
        pos = end
    fill(pos, disk_size, "(outside partitions)")
    return segments


def gpt_ranges() -> list[tuple[int, bytes]]:
    primary = geo.build_primary_gpt()
    return [
        (0, primary),
        (geo.LBA_LOGICAL_OFFSET * SECTOR, primary),
        (geo.LBA_BACKUP_GPT_ENTRIES * SECTOR, geo.build_backup_gpt()),
    ]


def generated_ranges() -> list[tuple[int, bytes]]:
    """Bytes outside the filesystems that build_disk.py writes."""
    ranges = gpt_ranges()
    for name, flag in (("env", 1), ("env-redund", 0)):
        start, _, size, _ = geo.PARTITION_BY_NAME[name]
        ranges.append((start * SECTOR, geo.build_uboot_env(flag=flag, part_size=size)))
    return ranges


def boot_area_ranges(area: Path, classifier: Classifier) -> list[tuple[int, bytes, str]]:
    """Offset, bytes and component of the entries that a manifest shows to be open source.

    The manifest path is boot-area/NAME. Only a row with the SHA-256 of the
    entry counts, never a glob.
    """
    ranges = []
    for sector, data, name in build_disk.load_boot_area(area):
        entry = classifier.exact.get(f"{BOOT_AREA_PREFIX}{name}")
        if entry is None or not entry.sha256:
            continue
        if classifier.classify(entry.path, data)[1] == OPEN_SOURCE:
            ranges.append((sector * SECTOR, data, entry.component))
    return ranges


def is_generated(off: int, data: bytes, ranges: list[tuple[int, bytes]]) -> bool:
    """True if data, at disk offset off, is exactly what ranges put there."""
    want = bytearray(len(data))
    for start, content in ranges:
        lo, hi = max(off, start), min(off + len(data), start + len(content))
        if lo < hi:
            want[lo - off : hi - off] = content[lo - start : hi - start]
    return bytes(want) == data


Extent = tuple[int, int, str, int]  # start sector, sector count, src, byte offset


def plan_extents(
    fh: BinaryIO, disk_size: int, ota: bytes | mmap.mmap, boot_area: list[tuple[int, bytes, str]] | None = None
) -> tuple[list[Extent], list[Owner]]:
    """Return the extents and the owners that need bytes in base.pack.

    boot_area holds the boot area entries that may be published.
    The offset of a base extent is its disk offset; write_pack replaces it.
    """
    index = index_ota(ota)
    generated = generated_ranges()
    generated_owner = Owner("partition tables and U-Boot environment", GENERATED)
    area = [(gpt_ranges(), generated_owner)]
    for start, content, component in boot_area or []:
        owner = Owner(f"boot area: {component}", OPEN_SOURCE, component=component)
        area.append(([*gpt_ranges(), (start, content)], owner))
    segments = segment_disk(fh, disk_size)
    owners = {id(seg.owner): seg.owner for seg in segments}
    owners[id(generated_owner)] = generated_owner
    owners.update((id(owner), owner) for _, owner in area)
    for owner in owners.values():
        if owner.file is not None and owner.file.size in index.sizes:
            digest = hashlib.sha256(fsmap.read_file(fh, owner.file)).digest()
            owner.ota_off = index.files.get((owner.file.size, digest))

    extents: list[Extent] = []

    def add(off: int, length: int, src: str, src_off: int = 0) -> None:
        if length == 0:
            return
        start, count = off // SECTOR, length // SECTOR
        if extents:
            p_start, p_count, p_src, p_off = extents[-1]
            if p_src == src and (src == "zero" or p_off + p_count * SECTOR == src_off):
                extents[-1] = (p_start, p_count + count, p_src, p_off)
                return
        extents.append((start, count, src, src_off))

    def place(off: int, block: bytes, seg: Segment) -> None:
        length = len(block)
        if block == ZERO_BLOCK[:length]:
            add(off, length, "zero")
            return
        owner = seg.owner
        if owner.file is not None and owner.ota_off is not None:
            file_off = seg.file_off + off - seg.start
            left = max(0, owner.file.size - file_off)
            used = min(length, (left + SECTOR - 1) // SECTOR * SECTOR)
            src_off = owner.ota_off + file_off
            if used and ota[src_off : src_off + used] == block[:used] and not any(block[used:]):
                add(off, used, "ota", src_off)
                add(off + used, length - used, "zero")
                return
        if length == BLOCK_SIZE:
            hit = index.blocks.get(hashlib.sha256(block).digest())
            if hit is not None and ota[hit : hit + BLOCK_SIZE] == block:
                add(off, length, "ota", hit)
                return
        if owner.file is None and not owner.kind:
            if is_generated(off, block, generated):
                owner = generated_owner
            else:
                owner = next((o for ranges, o in area if is_generated(off, block, ranges)), owner)
        owner.base_bytes += length
        add(off, length, "base", off)

    for seg in segments:
        pos = seg.start
        for lo, hi in fsmap.data_ranges(fh, seg.start, seg.end):
            # Blocks count from the start of the segment, not of the disk.
            lo = max(pos, seg.start + (lo - seg.start) // BLOCK_SIZE * BLOCK_SIZE)
            hi = min(seg.end, seg.start + -(-(hi - seg.start) // BLOCK_SIZE) * BLOCK_SIZE)
            add(pos, lo - pos, "zero")
            pos = lo
            while pos < hi:
                data = fsmap.pread(fh, pos, min(256 * BLOCK_SIZE, hi - pos))
                for i in range(0, len(data), BLOCK_SIZE):
                    place(pos + i, data[i : i + BLOCK_SIZE], seg)
                pos += len(data)
        add(pos, seg.end - pos, "zero")
    return extents, [o for o in owners.values() if o.base_bytes]


# Where partitions other than the rootfs appear in manifest paths.
MOUNTS = {"rootfs": "", "UDISK": "data/", "boot-resource": "boot-resource/"}


def classify_owners(fh: BinaryIO, owners: list[Owner], classifier: Classifier) -> list[tuple[str, str, str, int]]:
    """Return (class, origin, label, base bytes), largest first."""
    rows = []
    for owner in owners:
        origin, kind = owner.component or "ad5m-emulator", owner.kind or "unknown"
        if owner.file is not None:
            content = fsmap.read_file(fh, owner.file)
            prefix = MOUNTS.get(owner.partition, f"{owner.partition}/")
            # Every hard link needs evidence; report one that has none.
            results = [classifier.classify(prefix + p, content) for p in owner.file.paths] or [("unknown", "unknown")]
            origin, kind = next((r for r in results if r[1] not in PUBLISHABLE), results[0])
        elif not owner.kind:
            origin = "unknown"
        rows.append((kind, origin, owner.label, owner.base_bytes))
    return sorted(rows, key=lambda r: (-r[3], r[2]))


def refusal_table(rows: list[tuple[str, str, str, int]]) -> str:
    blocked = [r for r in rows if r[0] not in PUBLISHABLE]
    total = sum(r[3] for r in blocked)
    lines = [
        f"REFUSED: {len(blocked)} files or areas would put {total} bytes without publishing evidence into base.pack.",
        "Use a licence-clean rootfs and its --manifest, or --allow-local for a recipe that must not be published.",
        f"{'bytes':>12}  {'class':<11}  path",
    ]
    lines.extend(f"{size:>12}  {kind:<11}  {label}" for kind, _, label, size in blocked)
    return "\n".join(lines)


def write_pack(
    fh: BinaryIO, extents: list[Extent], pack_path: Path, chunk_bytes: int
) -> tuple[list[Extent], list[dict[str, object]], int]:
    """Write the base extents as concatenated gzip members of chunk_bytes each.

    Returns the extents with pack offsets, the chunk table and the pack size.
    """
    out: list[Extent] = []
    chunks: list[dict[str, object]] = []
    buffer = bytearray()
    cursor = pack_off = 0
    with pack_path.open("wb") as pack:

        def flush(size: int) -> None:
            nonlocal pack_off
            raw = bytes(buffer[:size])
            del buffer[:size]
            comp = gzip.compress(raw, compresslevel=6, mtime=0)
            pack.write(comp)
            chunks.append(
                {
                    "id": len(chunks),
                    "off": pack_off,
                    "comp_len": len(comp),
                    "raw_len": len(raw),
                    "raw_sha256": hashlib.sha256(raw).hexdigest(),
                    "comp_sha256": hashlib.sha256(comp).hexdigest(),
                }
            )
            pack_off += len(comp)

        for start, count, src, off in extents:
            if src != "base":
                out.append((start, count, src, off))
                continue
            out.append((start, count, src, cursor))
            cursor += count * SECTOR
            pos, end = off, off + count * SECTOR
            while pos < end:
                take = min(chunk_bytes - len(buffer), end - pos)
                buffer += fsmap.pread(fh, pos, take)
                pos += take
                if len(buffer) == chunk_bytes:
                    flush(chunk_bytes)
        if buffer:
            flush(len(buffer))
    return out, chunks, pack_off


def make_recipe(
    disk_path: Path,
    ota_path: Path,
    out_dir: Path,
    chunk_bytes: int = DEFAULT_CHUNK_BYTES,
    allow_local: bool = False,
    manifests: tuple[Path, ...] = (DEFAULT_MANIFEST, BOOT_AREA_MANIFEST),
    boot_area: Path | None = None,
) -> dict[str, object]:
    """Write recipe.json and base.pack, or raise NotPublishable and write neither."""
    disk_size = disk_path.stat().st_size
    if disk_size % SECTOR:
        raise ValueError(f"Disk size {disk_size} is not a multiple of {SECTOR}")
    if chunk_bytes % SECTOR:
        raise ValueError(f"Chunk size {chunk_bytes} is not a multiple of {SECTOR}")
    classifier = Classifier([entry for path in manifests for entry in load_manifest(path)])
    area = boot_area_ranges(boot_area, classifier) if boot_area else []

    out_dir.mkdir(parents=True, exist_ok=True)
    recipe_path, pack_path = out_dir / "recipe.json", out_dir / "base.pack"
    # A refused run must not leave an older result that looks like its output.
    recipe_path.unlink(missing_ok=True)
    pack_path.unlink(missing_ok=True)

    with ota_path.open("rb") as ota_fh, disk_path.open("rb") as fh:
        with mmap.mmap(ota_fh.fileno(), 0, access=mmap.ACCESS_READ) as ota:
            ota_sha256 = hashlib.sha256(ota).hexdigest()
            ota_chunks = [
                hashlib.sha256(ota[i : i + OTA_HASH_CHUNK_BYTES]).hexdigest()
                for i in range(0, len(ota), OTA_HASH_CHUNK_BYTES)
            ]
            ota_size = len(ota)
            planned, owners = plan_extents(fh, disk_size, ota, area)
        rows = classify_owners(fh, owners, classifier)
        if not allow_local and any(kind not in PUBLISHABLE for kind, *_ in rows):
            raise NotPublishable(refusal_table(rows))
        extents, chunks, pack_size = write_pack(fh, planned, pack_path, chunk_bytes)
        lacks, reads_sticks, seed = add_ons.inspect(fh, disk_size)

    sectors = dict.fromkeys(("zero", "base", "ota"), 0)
    for _, count, src, _ in extents:
        sectors[src] += count
    base_classes: dict[str, int] = {}
    base_components: dict[str, int] = {}
    for kind, origin, _, size in rows:
        base_classes[kind] = base_classes.get(kind, 0) + size
        name = origin if kind == OPEN_SOURCE else kind
        base_components[name] = base_components.get(name, 0) + size
    recipe: dict[str, object] = {
        "version": RECIPE_VERSION,
        "sector_size": SECTOR,
        "disk_size": disk_size,
        "local_only": allow_local,
        # Left out if false, as in every recipe before they existed.
        **({} if lacks else {"add_ons": True}),
        **({"forge_x_usb": True} if reads_sticks else {}),
        **({"seed": seed} if seed is not None else {}),
        "ota": {
            "size": ota_size,
            "sha256": ota_sha256,
            "chunk_bytes": OTA_HASH_CHUNK_BYTES,
            "chunks": ota_chunks,
            "sources": ota_sources(ota_sha256),
        },
        "base": {
            "compression": "gzip",
            "chunk_bytes": chunk_bytes,
            "pack_size": pack_size,
            "chunks": chunks,
        },
        "extents": [{"start": st, "count": cnt, "src": src, "off": off} for st, cnt, src, off in extents],
    }
    recipe_path.write_text(json.dumps(recipe, separators=(",", ":")) + "\n", encoding="utf-8")
    return {
        "disk_size": disk_size,
        "local_only": allow_local,
        "add_ons_need": lacks,
        "forge_x_usb": reads_sticks,
        "seed": seed,
        "extent_count": len(extents),
        "sectors": sectors,
        "base_pack_size": pack_size,
        "base_bytes_by_class": base_classes,
        "base_bytes_by_component": dict(sorted(base_components.items())),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--disk", type=Path, required=True, help="Input raw disk.img")
    parser.add_argument("--ota", type=Path, required=True, help="Official OTA .tgz")
    parser.add_argument("--out-dir", type=Path, required=True, help="Output directory for recipe.json and base.pack")
    parser.add_argument("--chunk-kib", type=int, choices=(256, 512, 1024), default=512, help="Base pack chunk size")
    parser.add_argument(
        "--manifest",
        type=Path,
        action="append",
        default=[],
        help="Open-source manifest of the rootfs, in addition to open-source.tsv and boot-area.tsv (repeatable)",
    )
    parser.add_argument(
        "--boot-area",
        type=Path,
        help="Boot area of the disk; only entries with the sha256 in boot-area.tsv, or in a --manifest, may be published",
    )
    parser.add_argument("--allow-local", action="store_true", help="Pack unproven files too (marks local_only)")
    args = parser.parse_args(argv)
    try:
        summary = make_recipe(
            disk_path=args.disk,
            ota_path=args.ota,
            out_dir=args.out_dir,
            chunk_bytes=args.chunk_kib * 1024,
            allow_local=args.allow_local,
            manifests=(DEFAULT_MANIFEST, BOOT_AREA_MANIFEST, *args.manifest),
            boot_area=args.boot_area,
        )
    except NotPublishable as exc:
        print(exc, file=sys.stderr)
        return 1
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
