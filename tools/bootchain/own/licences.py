#!/usr/bin/env python3
"""List every source file in the published loader and U-Boot with its licence.

Usage: licences.py U_BOOT_TREE READELF OUT.md

The compile units come from the debug information of the linked U-Boot, the
headers, and other files that they include, from the dependency files of those
units. A file without a notice of its own is marked: Licenses/README puts it
under GPL-2.0. Exits with 1 when a file must not be there (lib/openssl, or one
of the files that build.sh leaves out), or has a notice that NOTICES does not
know.
"""

import re
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
SOURCE = (
    "https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/"
    "fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/"
)
BANNED = re.compile(
    r"^(lib/openssl/|drivers/smc/smc_helps|cmd/sunxi_dma\.c|board/sunxi/sunxi_chall)"
)
NO_NOTICE = "GPL-2.0, no notice in the file"
# First match wins, on text without comment marks and line breaks.
NOTICES = (
    (
        r"(?:SPDX-License-Identifier|\bGPL license)\s*:\s*\(?([\w.+-]+(?: (?:OR|AND|WITH) [\w.+-]+)*)",
        None,
    ),
    (r"libfdt is dual licensed", "GPL-2.0-or-later OR BSD-2-Clause"),
    (r"BEER-WARE", "Beerware"),
    (r"Lesser General Public|Library General Public|\bLGPL\b", "LGPL-2.1-or-later"),
    (r"General Public License.{0,200}any later version", "GPL-2.0-or-later"),
    (r"General Public License|under the terms of the GPL|\bGPL\b", "GPL-2.0"),
    (r"Redistribution and use in source and binary", "BSD"),
    (r"Permission is hereby granted, free of charge", "MIT"),
    (r"Permission to use, copy, modify, and(?:/or)? distribute", "ISC"),
    (
        (
            r"Permission to use, copy, modify and distribute this software and its"
            r" documentation is hereby granted, provided that both the copyright notice"
            r" and this permission notice"
        ),
        "MIT-CMU",
    ),
    (r"public domain", "public domain"),
    (
        (
            r"conditions of distribution and use, see copyright notice in zlib"
            r"|see zlib\.h for conditions of distribution and use"
        ),
        "Zlib",
    ),
)
# A file with one of these has a notice, whether NOTICES knows it or not.
SIGNS = re.compile(
    r"SPDX|licensed under|Permission to use|Redistribution and use|public domain|All Rights Reserved",
    re.IGNORECASE,
)


def licence(path: Path) -> str:
    text = path.read_text(encoding="utf-8", errors="replace")
    text = re.sub(r"[\s*/#@;]+", " ", text[:12000])
    for pattern, name in NOTICES:
        if m := re.search(pattern, text, re.IGNORECASE | re.DOTALL):
            return name or m.group(1)
    if m := SIGNS.search(text):
        raise SystemExit(f"licences.py: {path}: unknown notice, it has {m.group()!r}")
    return NO_NOTICE


def units(tree: Path, readelf: str) -> list[str]:
    out = subprocess.run(
        [readelf, "--debug-dump=info", "--dwarf-depth=1", tree / "u-boot"],
        check=True,
        timeout=60,
        capture_output=True,
        text=True,
    ).stdout
    names = re.findall(r"DW_AT_name +:(?: \(.*?\):)? (.*?) *$", out, re.MULTILINE)
    found = {n.replace(f"{tree}/", "") for n in names}
    if missing := [n for n in found if not (tree / n).is_file()]:
        raise SystemExit(f"licences.py: not in the tree: {missing}")
    return sorted(found)


def included(tree: Path, sources: list[str]) -> list[str]:
    found: set[str] = set()
    for name in sources:
        src = Path(name)
        dep = tree / src.parent / f".{src.stem}.o.cmd"
        if not dep.is_file():
            raise SystemExit(f"licences.py: no {dep}")
        for word in re.findall(r"[^\s()\\]+\.(?:h|c|S|inc)\b", dep.read_text(errors="replace")):
            path = Path(word.replace(f"{tree}/", ""))
            # Generated from the configuration, or from the compiler.
            made = "generated" in path.parts or "config" in word
            if path.is_absolute() or (made and "include/configs" not in word):
                continue
            if (tree / path).is_file():
                resolved = (tree / path).resolve()
                found.add(str(resolved.relative_to(tree.resolve())))
    return sorted(found - set(sources))


def table(tree: Path, names: list[str]) -> list[str]:
    rows = ["| File | Licence |", "|---|---|"]
    return rows + [f"| [{n}]({SOURCE}{n}) | {licence(tree / n)} |" for n in names]


def main() -> int:
    if len(sys.argv) != 4:
        print(__doc__, file=sys.stderr)
        return 2
    tree, readelf, out = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
    sources = units(tree, readelf)
    others = included(tree, sources)
    if bad := [n for n in sources + others if BANNED.match(n)]:
        print(f"licences.py: must not be linked: {bad}", file=sys.stderr)
        return 1
    count: dict[str, Counter[str]] = defaultdict(Counter)
    for kind, names in (("sources", sources), ("others", others)):
        for name in names:
            count[licence(tree / name)][kind] += 1
    own = [p for p in sorted(HERE.iterdir()) if p.suffix in (".S", ".c", ".ld")]
    own += [HERE / "ad5m.dts", HERE / "env.txt", HERE / "u-boot.patch"]
    lines = [
        "# Source files of the published boot area",
        "",
        "Written by `tools/bootchain/own/licences.py` during the build. The U-Boot",
        "files are links to the unchanged source at commit `fc662c13f3fd`; the",
        "changes are in `u-boot.patch`.",
        "",
        "| Licence | Sources | Headers and other included files |",
        "|---|---|---|",
        *(
            f"| {name} | {n['sources']} | {n['others']} |"
            for name, n in sorted(count.items(), key=lambda i: -i[1].total())
        ),
        "",
        "## Ours",
        "",
        "| File | Licence |",
        "|---|---|",
        *(
            f"| [{p.name}](../tools/bootchain/own/{p.name}) | "
            + (
                "GPL-2.0, changes to U-Boot"
                if p.suffix == ".patch"
                else "GPL-2.0-or-later"
            )
            + " |"
            for p in own
        ),
        "",
        "## U-Boot sources",
        "",
        *table(tree, sources),
        "",
        "## U-Boot headers and other included files",
        "",
        *table(tree, others),
    ]
    out.write_text("\n".join(lines) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
