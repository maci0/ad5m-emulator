#!/usr/bin/env python3
"""List what a base.pack holds: licence, source, size and what must go with it.

Usage:
  uv run tools/image/component_list.py --summary SUMMARY.json \\
    --components tools/rootfs/components.json --sources DIR [--sources DIR]...

SUMMARY.json is the output of make_recipe.py. The source archives are looked up
by name below the --sources directories and checked against the SHA-256 in
components.json. Loader and U-Boot come from licence-sources.json. --collect DIR also copies the archives and patches that have
to be offered, for `packs.ts stage`. --download DIR loads those that are in no
--sources directory into DIR. The table goes to stdout as Markdown.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
from pathlib import Path
from typing import Any

from licence_data import download, find_archive, sha256_of

# What the licences ask of someone who distributes binaries. A reading of the
# texts, not legal advice.
SOURCE = "complete source with patches and build scripts"
TEXT = "licence text with copyright notices"
REPLACEABLE = "library stays replaceable (it is a shared file)"
ADVERTISING = "acknowledgement in advertising that names its features"
DUTIES: tuple[tuple[str, tuple[str, ...]], ...] = (
    (r"\bL?GPL-", (TEXT, SOURCE)),
    (r"\bLGPL-", (REPLACEABLE,)),
    (r"\bMPL-2\.0", (TEXT, SOURCE)),
    (r"\bApache-2\.0", (TEXT, "NOTICE file if there is one", "note of changes")),
    (r"\bOpenSSL\b", (TEXT, ADVERTISING)),
    (r"BSD-4-Clause|MIT-advertising", (TEXT, ADVERTISING)),
    (r"\b(MIT|BSD-[23]-Clause|ISC|curl|BSL-1\.0|Python-2\.0|bzip2-1\.0\.6)\b", (TEXT,)),
    (r"\bFTL\b", ("credit to the FreeType project in the documentation",)),
    (r"\bIJG\b", ("credit to the Independent JPEG Group in the documentation",)),
    (r"\beCos-2\.0", (TEXT, SOURCE)),
    (r"\b(Beerware|IBM-pibs)\b", (TEXT,)),
    # "blessing" is the SPDX name of the notice of SQLite, whose author disclaims copyright.
    (r"\b(Zlib|Libpng|blessing)\b|public.domain", ()),
)
# Offered under a choice of licences; the one without a source duty is taken.
CHOSEN = {"wqy-microhei": "Apache-2.0"}
ROOT = Path(__file__).resolve().parents[2]
HAND = Path(__file__).with_name("licence-sources.json")
IN_TREE = {"ad5m-emulator", "ad5m-loader"}
# One program under the GPL as a whole, which section 3 of the LGPL allows.
ONE_PROGRAM = {"u-boot"}
OURS = {"fs-metadata": "ext4 and FAT32 structures", "generated": "partition tables, environment, identity files"}


def duties(name: str, spdx: str, contains: list[str]) -> list[str]:
    """Return what the licences of a component and its bundled code ask for."""
    found: dict[str, None] = {}
    for text in (CHOSEN.get(name, spdx), *contains):
        rules = [asked for pattern, asked in DUTIES if re.search(pattern, text, re.IGNORECASE)]
        if not rules:
            raise ValueError(f"{name}: no rule for licence {text}")
        found.update(dict.fromkeys(duty for asked in rules for duty in asked))
    if name in ONE_PROGRAM:
        found.pop(REPLACEABLE, None)
    return list(found)


def checked_archive(name: str, sha256: str | None, dirs: list[Path]) -> Path | None:
    path = find_archive(name, dirs)
    if path and sha256 and sha256_of(path) != sha256:
        raise ValueError(f"{path}: SHA-256 differs from components.json")
    return path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--summary", type=Path, required=True)
    parser.add_argument("--components", type=Path, required=True)
    parser.add_argument("--sources", type=Path, action="append", required=True)
    parser.add_argument("--collect", type=Path)
    parser.add_argument("--download", type=Path)
    args = parser.parse_args(argv)
    sizes: dict[str, int] = json.loads(args.summary.read_text())["base_bytes_by_component"]
    listed = json.loads(args.components.read_text())
    components: dict[str, dict[str, Any]] = listed["components"]
    patches: list[dict[str, str]] = listed["patches"]
    components |= json.loads(HAND.read_text())["boot"]
    unknown = set(sizes) - set(components) - set(OURS)
    if unknown:
        raise ValueError(f"not in {args.components}: {', '.join(sorted(unknown))}")
    if args.collect:
        args.collect.mkdir(parents=True)

    print("| Component | Version | Licence | Raw bytes in the pack | Source archive | Archive bytes | Asked for |")
    print("|---|---|---|---:|---|---:|---|")
    needed: dict[str, int] = {}
    missing = []
    for name in sorted(components, key=lambda n: (-sizes.get(n, 0), n)):
        if name not in sizes:
            continue
        entry = components[name]
        source = entry["source"]
        asked = duties(name, entry["spdx"], entry.get("contains", []))
        if name in IN_TREE:
            print(f"| {name} | {entry['version']} | {entry['spdx']} | {sizes[name]:,} | this repository | | {'; '.join(asked)} |")
            continue
        file_name = source.get("file") or source["url"].rsplit("/", 1)[-1]
        path = checked_archive(file_name, source.get("sha256"), args.sources)
        # One with "from" is made by a build script of ours, not loaded.
        if path is None and args.download and SOURCE in asked and "from" not in source:
            path = args.download / file_name
            download(source, path)
        size = f"{path.stat().st_size:,}" if path else "not downloaded"
        extra = f"; contains {', '.join(entry['contains'])}" if entry.get("contains") else ""
        # An archive of ours, made from the one at the address.
        link = f"{file_name}, made from [{source['from']}]" if "from" in source else f"[{file_name}]"
        print(
            f"| {name} | {entry['version']} | {entry['spdx'].replace('LicenseRef-', '')}{extra} | {sizes[name]:,} "
            f"| {link}({source['url']}) | {size} | {'; '.join(asked) or 'nothing'} |"
        )
        if SOURCE not in asked:
            continue
        if path is None or not source.get("sha256"):
            missing.append(file_name)
        if path is None:
            continue
        needed[file_name] = path.stat().st_size
        if args.collect:
            # GitHub renames release files with special characters.
            shutil.copyfile(path, args.collect / file_name.replace("+", "_"))
            for patch in entry.get("buildroot_patches", []):
                shutil.copyfile(path.parent / patch, args.collect / f"{name}-{patch}")
            for own in patches:
                if own["applies_to"] == name and own["path"].endswith(".patch"):
                    shutil.copyfile(ROOT / own["path"], args.collect / f"{name}-{Path(own['path']).name}")
    for name, what in OURS.items():
        print(f"| {what} | | generated | {sizes[name]:,} | this repository | | nothing |")
    print(
        f"\nSource archives to offer: {len(needed)} files, {sum(needed.values()):,} bytes; "
        f"not downloaded or without SHA-256: {', '.join(missing) or 'none'}."
    )
    if args.collect and missing:
        raise ValueError(f"{args.collect} lacks source that the licences ask for: {', '.join(missing)}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError) as exc:
        print(f"component_list.py: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
