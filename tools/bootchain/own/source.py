#!/usr/bin/env python3
"""Make the U-Boot source archive that may be published.

Usage: source.py uboot-src.zip OUT.tar.bz2
       source.py --find ARCHIVE    list what may not be published, and why

It leaves out the files of source-removed.tsv and adds REMOVED.tsv, which names
each of them. The rest is unchanged. It writes nothing if a file is left that is
not text or that has a notice against redistribution. The same input gives the
same bytes: bzip2, since its output does not depend on the version in use, and
no times or owners. Uses the standard library only.
"""

import hashlib
import io
import re
import stat
import sys
import tarfile
import zipfile
from pathlib import Path

REMOVED = Path(__file__).with_name("source-removed.tsv")
ORIGIN = "uboot-src.zip"
ORIGIN_SHA256 = "d4233e9c0f3695b5adf2ec8bb385b9f0f8e4b2e87748704a22367511ecd8b0ec"
TOP = "u-boot-2018.05-fc662c13f3fd-cut"
LINK = "link"
# On text without comment marks and line breaks.
NOTICE = re.compile(
    rb"authori[sz]ed licen[sc]e from|proprietary software of|SPDX-License-Identifier: Intel\b"
    rb"|binary form,? without modification|reverse engineering, decompilation"
    rb"|proprietary and confidential|(?:confidential|trade secret)s? (?:information|property)"
    rb"|strictly prohibited|under (?:the terms of )?(?:a|an|your) (?:non-disclosure|licen[sc]e) agreement"
    rb"|(?:must|may|shall|can) ?not be (?:copied|distributed|redistributed|disclosed|reproduced)\b"
    rb"|do not (?:re)?distribute|not for (?:re)?distribution|for internal use only",
    re.IGNORECASE,
)
# Read by a person: the match does not restrict the file.
REVIEWED = {
    "Licenses/OFL.txt": "font licence: fonts stay under it",
    "Licenses/r8a779x_usb3.txt": "licence text of removed firmware",
    "REMOVED.tsv": "quotes the reasons",
    "drivers/video/sunxi/disp2/hdmi2/hdmi_core/api/hdmitx_dev.h": "about a structure; the file is under GPL-2.0",
    "lib/bzip2/bzlib.c": "about an error that cannot be reproduced",
    "scripts/dtc/dtc-lexer.lex.c_shipped": "about a macro of flex",
    "scripts/kconfig/zconf.lex.c_shipped": "about a macro of flex",
}

Files = dict[str, tuple[int | str, bytes]]  # path: (mode or LINK, content)


def read(archive: Path) -> Files:
    """Files below the top directory of a zip or tar archive."""
    files: Files = {}
    if zipfile.is_zipfile(archive):
        with zipfile.ZipFile(archive) as z:
            for info in z.infolist():
                if info.is_dir():
                    continue
                mode = info.external_attr >> 16
                kind = LINK if stat.S_ISLNK(mode) else 0o755 if mode & 0o100 else 0o644
                files[info.filename.partition("/")[2]] = (kind, z.read(info))
        return files
    with tarfile.open(archive) as tar:
        for member in tar:
            name = member.name.partition("/")[2]
            if member.issym():
                files[name] = (LINK, member.linkname.encode())
            elif member.isreg():
                stream = tar.extractfile(member)
                assert stream is not None
                files[name] = (member.mode, stream.read())
    return files


def problem(data: bytes) -> str | None:
    """Why a file may not be published, or None."""
    if re.search(rb"[\0-\x08\x0e-\x1a\x1c-\x1f]", data) or data.startswith(b"%PDF"):
        return "not text"
    found = NOTICE.search(re.sub(rb"[\s*/#;]+", b" ", data))
    return f"notice: {found[0].decode('latin-1')}" if found else None


def find(files: Files) -> dict[str, str]:
    """The files that may not be published, with the reason."""
    found = {}
    for name, (kind, data) in sorted(files.items()):
        why = None if kind == LINK or (name in REVIEWED and problem(data) != "not text") else problem(data)
        if why:
            found[name] = why
    return found


def cut(files: Files, table: str) -> Files:
    """Leave out what the table names and add REMOVED.tsv."""
    rows = [line.split("\t") for line in table.splitlines() if line and not line.startswith("#")][1:]
    rest = dict(files)
    lines = [f"# Left out of {ORIGIN}, SHA-256 {ORIGIN_SHA256}.", "file\tbytes\tsha256\treason"]
    for path, reason in rows:
        names = [n for n in rest if n == path or (path.endswith("/") and n.startswith(path))]
        if not names:
            raise ValueError(f"{path}: not in the archive")
        for name in sorted(names):
            data = rest.pop(name)[1]
            lines.append(f"{name}\t{len(data)}\t{hashlib.sha256(data).hexdigest()}\t{reason}")
    rest["REMOVED.tsv"] = (0o644, ("\n".join(lines) + "\n").encode())
    return rest


def write(files: Files, out: Path, top: str = TOP) -> None:
    part = out.with_name(f"{out.name}.part")
    with tarfile.open(part, "w:bz2", format=tarfile.USTAR_FORMAT) as tar:
        for name, (kind, data) in sorted(files.items()):
            info = tarfile.TarInfo(f"{top}/{name}")
            if isinstance(kind, str):
                info.type, info.linkname, info.mode = tarfile.SYMTYPE, data.decode(), 0o777
                tar.addfile(info)
            else:
                info.size, info.mode = len(data), kind
                tar.addfile(info, io.BytesIO(data))
    part.replace(out)


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    if argv[0] == "--find":
        for name, why in find(read(Path(argv[1]))).items():
            print(f"{name}\t{why}")
        return 0
    source, out = map(Path, argv)
    if hashlib.sha256(source.read_bytes()).hexdigest() != ORIGIN_SHA256:
        raise ValueError(f"{source} is not {ORIGIN} with SHA-256 {ORIGIN_SHA256}")
    files = cut(read(source), REMOVED.read_text(encoding="utf-8"))
    if left := find(files):
        raise ValueError("may not be published:\n" + "\n".join(f"  {n}: {why}" for n, why in left.items()))
    write(files, out)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except (OSError, ValueError) as exc:
        print(f"source.py: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
