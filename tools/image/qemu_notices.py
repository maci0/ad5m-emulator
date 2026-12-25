#!/usr/bin/env python3
"""List the notices of the files that are compiled into one build of QEMU.

Usage:
  qemu_notices.py files BUILD_DIR TARGET... > LIST
  qemu_notices.py text SOURCE_TREE LIST TITLE PROGRAM... > NOTICES.txt

`files` runs in the build directory's own records: the objects behind the
targets, and the sources and headers that ninja noted for them. Names are those
in the source tree. Files that the build itself makes and those of the compiler
and of other libraries are left out; these libraries have their own entries on
the licence page.

`text` writes each licence text that has to go with a binary once, as it is in
the files, and below it the copyright lines and files under it. The GNU
licences are not repeated; COPYING and COPYING.LIB have them. The list names the
SHA-256 of the programs it belongs to. A file with an unknown notice, or one that
is not in the tree, is an error.
SPDX-License-Identifier: GPL-2.0-or-later
"""

from __future__ import annotations

import hashlib
import posixpath
import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/bootchain/own"))
import licences

# It has an entry of its own, with its texts.
OTHER_ENTRY = "subprojects/dtc/"
# The name, start and end of each licence text that has to go with a binary.
TEXTS = (
    ("MIT", r"Permission is hereby granted, free of charge", r"DEALINGS\s+IN\s+THE\s+SOFTWARE\."),
    ("ISC", r"Permission to use, copy, modify,? and(?:/or)? distribute", r"PERFORMANCE\s+OF\s+THIS\s+SOFTWARE\."),
    ("BSD", r"Redistribution and use in source and binary forms", r"SUCH\s+DAMAGE\.|DEALINGS\s+IN\s+THE\s+SOFTWARE\."),
    ("SoftFloat-2a", r"This (?:C|header|source) [\w ]{0,20}is part of the SoftFloat", r"this\s+code\s+that\s+are\s+retained\."),
    ("FSFAP", r"Copying and distribution of this file, with or without modification", r"notice\s+are\s+preserved\."),
    # What the author says about it can stand anywhere, so all of the comment.
    ("public domain", r"^(?=.*\bpublic domain\b)", r"\Z"),
)
START = re.compile("|".join(f"(?P<t{i}>{start})" for i, (_, start, _) in enumerate(TEXTS)), re.IGNORECASE)
SPDX = re.compile(r"SPDX-License-Identifier:\s*([^\n]*)")
GNU = re.compile(r"\b(?:A?L?GPL)\b|GNU (?:Lesser |Library )?General Public", re.IGNORECASE)
COMMENT = re.compile(r"/\*.*?\*/|<!--.*?-->|(?:^[ \t]*//[^\n]*\n)+|(?:^#(?![ \t]*(?:include|define|if|ifdef|ifndef|else|elif|endif|undef|pragma|error|warning)\b)[^\n]*\n)+", re.DOTALL | re.MULTILINE)
COPYRIGHT = re.compile(r"^\W*(?:copyright\b(?! (?:notice|holder|law|info))|\(c\) |©)|copyright (?:\(c\)|\d{4})", re.IGNORECASE)
# Without a name behind the years, or in the middle of a list.
WRAPS = re.compile(r"(?:,|&|\band|\bby|-|^\W*(?:\(c\) *)?copyright(?: *\(c\))?[\d ,-]*)$", re.IGNORECASE)


INTRO = """\
QEMU as a whole is under the GNU General Public License, version 2. {count} of the
{all} files that are compiled into this program have a licence that asks for its
notice to go with the program. Each text stands here once, as in the source,
with the copyright lines and files under it. The source archive has all files."""


def ninja(build: Path, *args: str) -> list[str]:
    run = subprocess.run(["ninja", "-C", str(build), "-t", *args], check=True, timeout=60, capture_output=True, text=True)
    return run.stdout.splitlines()


def compiled(build: Path, targets: list[str]) -> list[str]:
    inputs = {i.strip() for i in ninja(build, "inputs", *targets)}
    objects = {i for i in inputs if i.endswith((".o", ".obj"))}
    if not objects:
        raise ValueError(f"no objects for {' '.join(targets)}")
    # Descriptions for gdb are in the program as they are.
    found = {i for i in inputs if i.endswith(".xml")}
    noted = set()
    current = ""
    for line in ninja(build, "deps"):
        if line and not line.startswith(" "):
            current = line.partition(": #deps")[0]
        elif line.strip() and current in objects:
            found.add(line.strip())
            noted.add(current)
    if without := sorted(objects - noted):
        raise ValueError(f"no record of {len(without)} objects, first {without[0]}: build first")
    names = sorted({name for path in found if (name := in_tree(path))})
    if not names:
        raise ValueError(f"no file of the source tree in the records of {build}")
    return names


def in_tree(path: str) -> str | None:
    """The name in the source tree: /src in a container, else the directory that qemu-prepare.sh makes."""
    path = posixpath.normpath(posixpath.join("/obj", path))
    if "/qemu/overlay/" in path:
        return path.partition("/qemu/overlay/")[2]
    if path.startswith("/src/"):
        return path[5:]
    return m[1] if (m := re.search(r"/qemu-\d[\d.]*/(.+)", path)) else None


def plain(comment: str) -> list[str]:
    """The lines of a comment without its marks."""
    text = re.sub(r"^\s*(?:/\*+|<!--)|(?:\*+/|-->)\s*$", "", comment)
    lines = [re.sub(r"^[ \t]*(?:\*+(?!\w)|//+|#+)?", "", line).rstrip() for line in text.expandtabs().split("\n")]
    return [line.removeprefix(" ") for line in lines]


def holders(lines: list[str]) -> list[str]:
    """The copyright lines, joined where they wrap."""
    found: list[str] = []
    for i, line in enumerate(lines):
        if not COPYRIGHT.search(line):
            continue
        note = line.strip()
        for more in lines[i + 1 : i + 4]:
            if not more.strip() or COPYRIGHT.search(more) or not WRAPS.search(note):
                break
            note += " " + more.strip()
        found.append(re.sub(r"\s+", " ", note))
    return found


def paragraphs(lines: list[str]) -> str:
    """The licence text: without the names above it, blank lines single, no common indent."""
    lines = [line for line in lines if not SPDX.search(line)]
    indents = [len(line) - len(line.lstrip()) for line in lines[1:] if line.strip()]
    cut = min(indents, default=0)
    lines = [lines[0].lstrip(), *(line[cut:] for line in lines[1:])]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def of_file(path: Path) -> tuple[list[tuple[str, str]], list[str], list[str]]:
    """Return the licence texts (name, text) of a file, its permissive SPDX names, and its copyright lines."""
    content = path.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")
    texts: list[tuple[str, str]] = []
    names: list[str] = []
    lines: list[str] = []
    for comment in COMMENT.findall(content):
        block = plain(comment)
        whole = "\n".join(block)
        lines += holders(block)
        if (m := SPDX.search(whole)) and not GNU.search(m[1]):
            names.append(m[1].strip(" */"))
        # Words can stand on two lines, and a file can hold more than one text.
        flat = re.sub(r"\s", " ", whole)
        for m in START.finditer(flat):
            name, _, end = next(t for i, t in enumerate(TEXTS) if m[f"t{i}"] is not None)
            if name == "public domain" and texts:
                continue
            last = re.compile(end, re.IGNORECASE).search(whole, m.end())
            if not last:
                raise ValueError(f"{path}: no end of the {name} text")
            text = paragraphs(whole[m.start() : last.end()].split("\n"))
            if name == "BSD":
                name = "BSD-3-Clause" if re.search(r"Neither\s+the\s+name", text) else "BSD-2-Clause"
            texts.append((name, text))
    known = licences.licence(path)
    if not texts and not names and not GNU.search(known) and known != licences.NO_NOTICE:
        raise ValueError(f"{path}: {known}, but no text found")
    return texts, names, list(dict.fromkeys(lines))


def key_of(text: str) -> str:
    """Equal for texts that differ in line breaks, bullets and the kind of file only."""
    text = re.sub(r"^This C (?:header file|source file|source fragment)", "This C file", text)
    return re.sub(r"\W+", " ", text).strip().lower()


def text_of(tree: Path, files: list[str], title: str, programs: list[Path]) -> str:
    groups: dict[tuple[str, str], list[tuple[str, tuple[str, ...]]]] = defaultdict(list)
    texts: dict[tuple[str, str], str] = {}
    only_named: dict[str, list[tuple[str, tuple[str, ...]]]] = defaultdict(list)
    count = 0
    for file in files:
        if file.startswith(OTHER_ENTRY):
            continue
        found, names, holds = of_file(tree / file)
        count += bool(found or names)
        for name, text in found:
            key = (name, key_of(text))
            texts.setdefault(key, text)
            if (file, tuple(holds)) not in groups[key]:
                groups[key].append((file, tuple(holds)))
        if names and not found:
            only_named[names[0]].append((file, tuple(holds)))
    # A file with the SPDX name alone means the text without another name in it.
    for name, rows in only_named.items():
        fits = [k for k in groups if k[0] == name and (name != "BSD-3-Clause" or "name of the copyright holder" in k[1])]
        if not fits:
            raise ValueError(f"{rows[0][0]}: no text for {name}")
        groups[max(fits, key=lambda k: len(groups[k]))] += rows
    if not count:
        raise ValueError("no notices found")
    out = [title, "=" * len(title), "", INTRO.format(count=count, all=len(files)), "", "The program files, with their SHA-256:"]
    out += [*(f"    {p.name} {hashlib.sha256(p.read_bytes()).hexdigest()}" for p in programs), ""]
    for number, (key, rows) in enumerate(sorted(groups.items(), key=lambda g: (-len(g[1]), g[0])), 1):
        head = f"{number}. {key[0]}, {len(rows)} file{'s' * (len(rows) > 1)}"
        out += ["", head, "-" * len(head), "", texts[key], ""]
        same: dict[tuple[str, ...], list[str]] = defaultdict(list)
        for file, holds in sorted(rows):
            same[holds].append(file)
        for holds, names in sorted(same.items(), key=lambda s: ([h.lower() for h in s[0]] or ["~"], s[1])):
            out += [*(holds or ("No copyright line in the file:",)), *(f"    {n}" for n in names), ""]
    return "\n".join(out).rstrip("\n") + "\n"


def main(argv: list[str]) -> int:
    if len(argv) >= 3 and argv[0] == "files":
        print("\n".join(compiled(Path(argv[1]), argv[2:])))
    elif len(argv) >= 5 and argv[0] == "text":
        sys.stdout.write(text_of(Path(argv[1]), Path(argv[2]).read_text().split(), argv[3], [Path(a) for a in argv[4:]]))
    else:
        print(__doc__, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"qemu_notices.py: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
