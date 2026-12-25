#!/usr/bin/env python3
"""Rebuild a disk from recipe.json, base.pack and the OTA, and compare it with
the image. Zero extents are checked too. Exits 1 on any difference.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import mmap
import sys
from bisect import bisect_right
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from itertools import pairwise
from pathlib import Path

import add_ons
import fsmap

BLOCK = 4096
STEP = 1024 * 1024


@dataclass(frozen=True)
class Extent:
    start: int  # disk bytes
    length: int
    src: str
    off: int


def load_recipe(recipe_dir: Path) -> tuple[dict, list[Extent]]:
    recipe = json.loads((recipe_dir / "recipe.json").read_text(encoding="utf-8"))
    if recipe["version"] != 2:
        raise ValueError(f"Unsupported recipe version {recipe['version']}")
    sector = recipe["sector_size"]
    return recipe, [Extent(e["start"] * sector, e["count"] * sector, e["src"], e["off"]) for e in recipe["extents"]]


def check_extents(disk: Path, recipe_dir: Path, ota: Path, first: int, last: int) -> tuple[dict[str, int], list[str]]:
    """Compare extents[first:last]. Returns differing sectors per source and samples."""
    recipe, extents = load_recipe(recipe_dir)
    sector, base = recipe["sector_size"], recipe["base"]
    bad = {"zero": 0, "base": 0, "ota": 0}
    samples: list[str] = []
    cached: tuple[int, bytes] = (-1, b"")

    with disk.open("rb") as fh, ota.open("rb") as ota_fh, (recipe_dir / "base.pack").open("rb") as pack:

        def read_base(off: int, length: int) -> bytes:
            nonlocal cached
            out = bytearray()
            while length:
                number, inner = divmod(off, base["chunk_bytes"])
                if cached[0] != number:
                    meta = base["chunks"][number]
                    comp = fsmap.pread(pack, meta["off"], meta["comp_len"])
                    raw = gzip.decompress(comp)
                    if (hashlib.sha256(comp).hexdigest(), hashlib.sha256(raw).hexdigest(), len(raw)) != (
                        meta["comp_sha256"],
                        meta["raw_sha256"],
                        meta["raw_len"],
                    ):
                        raise ValueError(f"base.pack chunk {number} does not match its metadata")
                    cached = (number, raw)
                part = cached[1][inner : inner + length]
                if not part:
                    raise ValueError(f"base offset {off} is outside the pack")
                out += part
                off += len(part)
                length -= len(part)
            return bytes(out)

        with mmap.mmap(ota_fh.fileno(), 0, access=mmap.ACCESS_READ) as ota_map:
            for ext in extents[first:last]:
                end = ext.start + ext.length
                # Holes read as zero, so a zero extent needs only its data ranges.
                ranges = fsmap.data_ranges(fh, ext.start, end) if ext.src == "zero" else [(ext.start, end)]
                for lo, hi in ranges:
                    for pos in range(lo, hi, STEP):
                        want = fsmap.pread(fh, pos, min(STEP, hi - pos))
                        src_off = ext.off + pos - ext.start
                        if ext.src == "zero":
                            got = bytes(len(want))
                        elif ext.src == "ota":
                            got = ota_map[src_off : src_off + len(want)]
                        else:
                            got = read_base(src_off, len(want))
                        if got == want:
                            continue
                        for i in range(0, len(want), sector):
                            if got[i : i + sector] != want[i : i + sector]:
                                bad[ext.src] += 1
                                if len(samples) < 5:
                                    samples.append(f"sector {(pos + i) // sector} ({ext.src})")
    return bad, samples


def file_sources(disk: Path, extents: list[Extent], names: list[str]) -> list[tuple[str, int, int, int, int]]:
    """For files whose name ends with one of names, count their 4 KiB blocks on
    the disk by source: (path, blocks, ota, base, zero). A block with any base
    sector counts as base, else with any OTA sector as ota.
    """
    starts = [e.start for e in extents]
    rows = []
    with disk.open("rb") as fh:
        for part, start, end in fsmap.read_gpt(fh, disk.stat().st_size):
            fs = fsmap.map_partition(fh, start, end)
            for item in fs.files if fs else []:
                if not any(p.split("/")[-1] in names for p in item.paths):
                    continue
                counts = {"ota": 0, "base": 0, "zero": 0}
                blocks = -(-item.size // BLOCK)
                for file_off, disk_off, length in item.runs:
                    for pos in range(0, min(length, item.size - file_off), BLOCK):
                        lo, hi = disk_off + pos, disk_off + min(pos + BLOCK, length)
                        i = bisect_right(starts, lo) - 1
                        found = set()
                        while i < len(extents) and extents[i].start < hi:
                            found.add(extents[i].src)
                            i += 1
                        counts["base" if "base" in found else "ota" if "ota" in found else "zero"] += 1
                counts["zero"] = blocks - counts["ota"] - counts["base"]  # file holes included
                rows.append((f"{part}:/{item.paths[0]}", blocks, counts["ota"], counts["base"], counts["zero"]))
    return sorted(rows)


def verify(disk: Path, recipe_dir: Path, ota: Path, jobs: int = 4) -> tuple[dict[str, int], dict[str, int], list[str]]:
    """Return (sectors per source, differing sectors per source, samples)."""
    recipe, extents = load_recipe(recipe_dir)
    if recipe["disk_size"] != disk.stat().st_size or recipe["ota"]["size"] != ota.stat().st_size:
        raise ValueError("Disk or OTA size differs from the recipe")
    with ota.open("rb") as fh:
        if hashlib.file_digest(fh, "sha256").hexdigest() != recipe["ota"]["sha256"]:
            raise ValueError("OTA SHA-256 differs from the recipe")
    with disk.open("rb") as fh:
        lacks, reads_sticks, seed = add_ons.inspect(fh, recipe["disk_size"])
    if recipe.get("add_ons", False) is not (not lacks):
        raise ValueError(f"add_ons differs from the disk, which lacks: {', '.join(lacks) or 'nothing'}")
    if recipe.get("forge_x_usb", False) is not reads_sticks:
        raise ValueError(f"forge_x_usb differs from the disk, which says {reads_sticks}")
    if recipe.get("seed") != seed:
        raise ValueError(f"seed differs from the disk, which says {seed}")
    pos = 0
    sectors = {"zero": 0, "base": 0, "ota": 0}
    for ext in extents:
        if ext.start != pos or ext.length <= 0:
            raise ValueError(f"Extents leave a gap or overlap at byte {pos}")
        pos += ext.length
        sectors[ext.src] += ext.length // recipe["sector_size"]
    if pos != recipe["disk_size"]:
        raise ValueError(f"Extents end at {pos}, disk at {recipe['disk_size']}")

    # Split so that every worker compares about the same number of stored bytes.
    stored = sum(e.length for e in extents if e.src != "zero")
    cuts, seen = [0], 0
    for i, ext in enumerate(extents):
        seen += ext.length if ext.src != "zero" else 0
        if len(cuts) < jobs and seen * jobs >= stored * len(cuts):
            cuts.append(i + 1)
    cuts.append(len(extents))
    bad = {"zero": 0, "base": 0, "ota": 0}
    samples: list[str] = []
    with ProcessPoolExecutor(jobs) as pool:
        tasks = [pool.submit(check_extents, disk, recipe_dir, ota, a, b) for a, b in pairwise(cuts) if a < b]
        for task in tasks:
            part, found = task.result()
            samples.extend(found)
            for src, count in part.items():
                bad[src] += count
    return sectors, bad, samples


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--disk", type=Path, required=True)
    parser.add_argument("--recipe-dir", type=Path, required=True)
    parser.add_argument("--ota", type=Path, required=True)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--file", action="append", default=[], help="Also show where the blocks of files with this name come from")
    args = parser.parse_args(argv)
    sectors, bad, samples = verify(args.disk, args.recipe_dir, args.ota, args.jobs)
    print(f"{'source':<8}{'sectors':>12}{'4 KiB blocks':>16}{'mismatched':>12}")
    for src in ("ota", "base", "zero"):
        print(f"{src:<8}{sectors[src]:>12}{sectors[src] / 8:>16.1f}{bad[src]:>12}")
    if args.file:
        _, extents = load_recipe(args.recipe_dir)
        print(f"{'file blocks':>11}{'ota':>7}{'base':>7}{'zero':>7}  path")
        for path, *counts in file_sources(args.disk, extents, args.file):
            print(f"{counts[0]:>11}{counts[1]:>7}{counts[2]:>7}{counts[3]:>7}  {path}")
    for sample in samples:
        print(f"mismatch at {sample}", file=sys.stderr)
    return 1 if any(bad.values()) else 0


if __name__ == "__main__":
    raise SystemExit(main())
