#!/usr/bin/env python3
"""List every source file in the published OP-TEE with its licence.

Usage: optee_licences.py ARCHIVE BUILD READELF OUT.md

ARCHIVE is the archive of optee_os 3.7.0, BUILD the output directory of
optee.sh. The compile units come from the debug information of the two linked
programs, the headers and other files that they include from the dependency
files of those units, the standby code from its own source directory. A file
that differs from the archive, or is not in it, was changed or written by the
reconstruction in ad5m-decomp.
"""

import re
import subprocess
import sys
import tarfile
from collections import Counter, defaultdict
from pathlib import Path

from licences import NO_NOTICE, licence

RECONSTRUCTION = (
    "https://github.com/maci0/ad5m-decomp/tree/"
    "ae6640a3bdf45433b723dfb6fa3a4b0652950b20/vendor/optee"
)
# LICENSE in the archive: "Unless otherwise stated".
UPSTREAM_DEFAULT = "BSD-2-Clause, no notice in the file"
# The answer of 2026-12-25 in docs/provenance.md.
OWNER = "BSD-2-Clause, by the owner of the reconstruction"
# They belong to lib1funcs.S of U-Boot 2018.05: its headers, linker script and
# the change to it.
RUNTIME = "GPL-2.0+, belongs to lib1funcs.S"
# Patches 0001, 0002 and 0019 there are later commits of optee_os.
LATER = re.compile(r"/(sm[234][-\w]*\.[ch])$")


def units(tree: Path, program: Path, readelf: str) -> set[str]:
    out = subprocess.run(
        [readelf, "--debug-dump=info", "--dwarf-depth=1", program],
        check=True,
        timeout=60,
        capture_output=True,
        text=True,
    ).stdout
    names = re.findall(r"DW_AT_name +:(?: \(.*?\):)? (.*?) *$", out, re.MULTILINE)
    # The other two are made during the build: the program loader as numbers,
    # and the public key of the test key in keys/.
    found = {n for n in names if not n.startswith("/")}
    if missing := [n for n in found if not (tree / n).is_file()]:
        raise SystemExit(f"optee_licences.py: not in the tree: {missing}")
    return found


def included(tree: Path, build: Path, sources: set[str]) -> set[str]:
    deps: dict[str, set[str]] = defaultdict(set)
    for dep in build.glob("**/.*.o.d"):
        words = dep.read_text(errors="replace").replace("\\\n", " ").split()[1:]
        for source in words[:1]:
            deps[source] |= {w for w in words[1:] if not w.startswith("/")}
    if missing := [s for s in sources if s not in deps]:
        raise SystemExit(f"optee_licences.py: no dependency file: {missing}")
    found = {h for s in sources for h in deps[s]}
    return {str((tree / h).resolve().relative_to(tree.resolve())) for h in found}


def main() -> int:
    if len(sys.argv) != 5:
        print(__doc__, file=sys.stderr)
        return 2
    archive, build, readelf, out = (
        Path(sys.argv[1]),
        Path(sys.argv[2]).resolve(),
        sys.argv[3],
        Path(sys.argv[4]),
    )
    tree, standby = build / "source-tree", build / "standby-build/source"
    sources = units(tree, build / "artifacts/tee.elf", readelf)
    sources |= units(tree, build / "build/ldelf/ldelf.elf", readelf)
    names = sorted(sources | included(tree, build / "build", sources))
    upstream: dict[str, bytes] = {}
    with tarfile.open(archive) as tar:
        for member in tar:
            name = member.name.partition("/")[2]
            if name in names and (fh := tar.extractfile(member)):
                upstream[name] = fh.read()

    rows, count = [], Counter[str]()
    for name in names:
        text = licence(tree / name)
        if name not in upstream:
            origin = "optee_os, later commit" if LATER.search(name) else "reconstruction"
            text = OWNER if text == NO_NOTICE else text
        else:
            same = upstream[name] == (tree / name).read_bytes()
            origin = "optee_os" if same else "optee_os, changed"
            text = UPSTREAM_DEFAULT if text == NO_NOTICE else text
        rows.append((name, origin, text))
    for path in sorted(p for p in standby.rglob("*") if p.is_file()):
        name = path.relative_to(standby)
        if path.name in ("README.md", "COPYING"):
            continue
        text = licence(path)
        if text == NO_NOTICE:
            text = RUNTIME if "runtime" in name.parts else OWNER
        rows.append((f"standby-src/{name}", "reconstruction", text))
    for _, origin, text in rows:
        count[f"| {text} | {origin} |"] += 1
    lines = [
        "",
        "## OP-TEE",
        "",
        "Written by `tools/bootchain/own/optee_licences.py`. optee_os 3.7.0 with the",
        f"[patches and files of ad5m-decomp]({RECONSTRUCTION}). Those were rewritten",
        "from the program in the printer until the result was the same, byte for byte.",
        "A licence line in these files comes from the owner of that repository, not from",
        "Allwinner; so does BSD-2-Clause for the files without a line. Each file stays",
        "under its own licence. GPL-2.0-or-later is `lib1funcs.S` of U-Boot in the standby",
        "code, a program of its own that OP-TEE copies to SRAM. The complete source goes",
        "with the release.",
        "",
        "| Licence | From | Files |",
        "|---|---|---|",
        *(f"{key} {n} |" for key, n in count.most_common()),
        "",
        "| File | From | Licence |",
        "|---|---|---|",
        *(f"| {' | '.join(row)} |" for row in rows),
    ]
    out.write_text("\n".join(lines) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
