#!/usr/bin/env python3
"""Compose the publishable root filesystem from the staged builds.

Reads the Buildroot tar, the /opt stages, the open font and overlay/, drops
development files, strips ELF files, compiles the Python library and writes a
sorted tar with root ownership and fixed times. Every file must match exactly
one component in manifest.tsv, or the build fails.

usage: compose.py --work WORKDIR --out DIR
"""

from __future__ import annotations

import argparse
import csv
import fnmatch
import hashlib
import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import zipfile
from collections import Counter
from pathlib import Path
from typing import NoReturn

HERE = Path(__file__).resolve().parent
EPOCH = 1700000000
PYTHON = "opt/Python-3.7.11"

# Directories that stay empty and are easy to lose: mount points of the stock
# fstab, inittab and auto_run.sh, and targets that OTA scripts copy into.
DIRS: dict[str, int] = {
    "proc": 0o755,
    "sys": 0o755,
    "dev": 0o755,
    "tmp": 0o1777,
    "run": 0o755,
    "data": 0o755,
    "mnt": 0o755,
    "media": 0o755,
    "root": 0o700,
    "lib/modules": 0o755,
    "opt/PROGRAM": 0o755,
    "opt/config": 0o755,
    # Add-ons put Python modules here.
    "usr/lib/python3.7/site-packages": 0o755,
}
VAR_LINKS = {
    "cache": "../tmp",
    "lock": "../tmp",
    "log": "../tmp",
    "spool": "../tmp",
    "run": "../run",
}
# The kernel opens /dev/console before inittab mounts devtmpfs.
NODES = {"dev/console": (5, 1, 0o600), "dev/null": (1, 3, 0o666)}
SUID = {"bin/busybox"}
GCC_LIBS = (
    "libstdc++",
    "libgcc_s",
    "libatomic",
    "libgfortran",
    "libgomp",
    "libquadmath",
    "libssp",
    "libitm",
    "libasan",
    "libubsan",
)

# Development and documentation files that no program on the target reads.
DROP = re.compile(
    r"""(^|/)(include|man|doc|info|pkgconfig|aclocal|cmake|mkspecs|examples|__pycache__)(/|$)
    |\.(a|la|prl|pyc|pyo|h|c\.orig)$
    |^opt/openssl-1\.0\.2d/(ssl/(misc|man)|bin/c_rehash)
    |^opt/cloud/curl-7\.55\.1-https/bin/curl-config$
    |^opt/ffmpeg-4\.0\.2/share
    |^opt/mjpg-streamer/www/
    |^opt/qt-4\.8\.6/(bin|imports|phrasebooks|translations)(/|$)
    |^opt/qt-4\.8\.6/lib/fonts/
    |^opt/qt-4\.8\.6/plugins/(script|qmltooling|accessible)(/|$)
    |^opt/qt-4\.8\.6/plugins/imageformats/libq(mng|tiff)\.so$
    |^opt/libffi-3\.4\.4/share
    |^opt/Python-3\.7\.11/(share|bin/(?!python3))
    |^opt/Python-3\.7\.11/bin/python3.*config$
    |^opt/Python-3\.7\.11/lib/python3\.7/(test|idlelib|tkinter|turtledemo|lib2to3|ensurepip|distutils/tests|unittest/test|ctypes/test|sqlite3/test|venv|pydoc_data|config-3\.7m[^/]*)(/|$)
    |^opt/Python-3\.7\.11/lib/python3\.7/site-packages/numpy/(f2py|distutils|doc)/
    |^opt/Python-3\.7\.11/lib/python3\.7/site-packages/numpy/(.*/)?tests/
    |^opt/Python-3\.7\.11/lib/python3\.7/(turtle|_sysconfigdata_m_linux_arm-linux-gnueabi)\.py$
    |^opt/Python-3\.7\.11/lib/python3\.7/distutils/command/wininst-.*\.exe$
    |^bin/(compile_et|mk_cmds)$
    |^etc/init\.d/S50crond$
    |^etc/hostapd\.conf$
    |^usr/share/(et|ss)(/|$)
    |^THIS_IS_NOT_YOUR_ROOT_FILESYSTEM$
    """,
    re.VERBOSE,
)
# numpy imports numpy.f2py and numpy.distutils only on request; headers of the
# Klipper C helper are kept, since they are part of its source.
KEEP = re.compile(
    r"^opt/klipper/|^etc/(?!init\.d/S50crond|hostapd\.conf)|^usr/share/zoneinfo/"
)


def fail(message: str) -> NoReturn:
    raise SystemExit(f"compose: {message}")


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def walk(root: Path) -> list[str]:
    """Return every path below root, sorted, without following links."""
    found: list[str] = []
    for folder, dirs, files in os.walk(root):
        base = Path(folder).relative_to(root)
        found.extend(str(base / n) for n in dirs + files)
    return sorted(found)


def merge(source: Path, tree: Path) -> None:
    """Copy source over tree. A file never replaces one from another stage."""
    for rel in walk(source):
        src, dst = source / rel, tree / rel
        if src.is_dir() and not src.is_symlink():
            dst.mkdir(parents=True, exist_ok=True)
            continue
        if DROP.search(rel) and not KEEP.search(rel):
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        if os.path.lexists(dst):
            fail(f"two stages install {rel}")
        shutil.copy2(src, dst, follow_symlinks=False)


def is_elf(path: Path) -> bool:
    with path.open("rb") as fh:
        return fh.read(4) == b"\x7fELF"


def prune(tree: Path) -> None:
    """Remove dropped paths and directories that became empty."""
    for rel in walk(tree):
        path = tree / rel
        if not path.is_dir() and DROP.search(rel) and not KEEP.search(rel):
            path.unlink()
    for rel in reversed(walk(tree)):
        path = tree / rel
        if (
            path.is_dir()
            and not path.is_symlink()
            and rel.startswith(("opt/", "usr/"))
            and not any(path.iterdir())
        ):
            path.rmdir()


def compile_python(tree: Path, host_python: str) -> None:
    """Precompile with source hashes, so the files do not depend on times.

    checked-hash also keeps firmwareExe's replacement of virtual_sdcard.py
    working: the interpreter sees the new source and recompiles it.
    """
    # Not -I: it ignores PYTHONHASHSEED, which fixes the order of stored sets.
    for rel in (f"{PYTHON}/lib/python3.7", "opt/klipper/klippy"):
        subprocess.run(
            [
                host_python,
                "-s",
                "-m",
                "compileall",
                "-q",
                "--invalidation-mode",
                "checked-hash",
                "-d",
                f"/{rel}",
                str(tree / rel),
            ],
            check=True,
            env={"PYTHONHASHSEED": "0", "PATH": "/usr/bin"},
        )


class Rules:
    """Path rules with the matching of tools/image/make_recipe.py.

    An exact path wins over a glob, then the first glob wins. `*` also matches
    a slash.
    """

    def __init__(self, rows: list[tuple[str, str]]) -> None:
        self.exact = {p: c for p, c in rows if not any(ch in p for ch in "*?[")}
        self.globs = [(p, c) for p, c in rows if p not in self.exact]
        self.used: set[str] = set()

    def find(self, path: str) -> str | None:
        if path in self.exact:
            self.used.add(path)
            return self.exact[path]
        for glob, component in self.globs:
            if fnmatch.fnmatchcase(path, glob):
                self.used.add(glob)
                return component
        return None

    def unused(self) -> list[str]:
        return [
            p for p in (*self.exact, *(g for g, _ in self.globs)) if p not in self.used
        ]


def load_components() -> dict[str, dict[str, object]]:
    return json.loads((HERE / "components.json").read_text(encoding="utf-8"))[
        "components"
    ]


def classify(paths: list[str]) -> dict[str, dict[str, str]]:
    """Map each path to its manifest row; an uncovered path is an error."""
    with (HERE / "manifest.tsv").open(newline="", encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh, delimiter="\t", quoting=csv.QUOTE_NONE))
    by_name = {r["component"]: r for r in rows}
    unknown = set(by_name) ^ set(load_components())
    if unknown:
        fail(f"manifest.tsv and components.json differ in {', '.join(sorted(unknown))}")
    rules = Rules([(r["path"], r["component"]) for r in rows])
    owner = {p: rules.find(p) for p in paths}
    missing = [p for p, c in owner.items() if c is None]
    if missing:
        fail(
            f"{len(missing)} files without a manifest entry:\n  "
            + "\n  ".join(missing[:60])
        )
    if rules.unused():
        fail("manifest entries that match nothing:\n  " + "\n  ".join(rules.unused()))
    return {p: by_name[c] for p, c in owner.items() if c is not None}


def install_licences(tree: Path, work: Path) -> None:
    """Install the licence texts that the components require with a copy."""
    components = load_components()
    base = tree / "usr/share/licenses"
    for name, entry in components.items():
        texts: dict[str, bytes] = {}
        folder = entry.get("licence_dir")
        if name == "ad5m-emulator" or folder == "buildroot":
            texts["COPYING"] = (work / "vendor/buildroot/COPYING").read_bytes()
        elif isinstance(folder, str):
            source = work / "br-out/legal-info/licenses" / folder
            texts = {
                p: (source / p).read_bytes()
                for p in walk(source)
                if (source / p).is_file()
            }
        else:
            source = entry["source"]
            assert isinstance(source, dict)
            texts = archive_texts(
                work / "src-dl" / source["file"],
                re.compile(str(entry["licence_texts"]) + r"\Z"),
            )
        if not texts:
            fail(f"no licence text found for {name}")
        for rel, data in texts.items():
            path = base / name / rel.replace("/", "_")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            path.chmod(0o644)


def archive_texts(archive: Path, wanted: re.Pattern[str]) -> dict[str, bytes]:
    """Read the files below the top directory whose whole path matches."""
    found: dict[str, bytes] = {}
    if archive.suffix == ".zip":
        with zipfile.ZipFile(archive) as zf:
            return {
                n.split("/", 1)[1]: zf.read(n)
                for n in zf.namelist()
                if "/" in n and wanted.match(n.split("/", 1)[1])
            }
    with tarfile.open(archive) as tf:
        for m in tf:
            rel = m.name.removeprefix("./").partition("/")[2]
            fh = tf.extractfile(m) if m.isreg() and wanted.match(rel) else None
            if fh is not None:
                found[rel] = fh.read()
    return found


def write_tar(tree: Path, out: Path) -> None:
    modes = {**DIRS}
    with tarfile.open(out, "w", format=tarfile.GNU_FORMAT) as tf:
        for rel in sorted([*walk(tree), *NODES]):
            if rel in NODES:
                info = tarfile.TarInfo(rel)
                info.type = tarfile.CHRTYPE
                info.devmajor, info.devminor, info.mode = NODES[rel]
            else:
                path = tree / rel
                info = tarfile.TarInfo(rel)
                st = path.lstat()
                if path.is_symlink():
                    info.type, info.linkname, info.mode = (
                        tarfile.SYMTYPE,
                        os.readlink(path),
                        0o777,
                    )
                elif path.is_dir():
                    info.type, info.mode = tarfile.DIRTYPE, modes.get(rel, 0o755)
                else:
                    info.size = st.st_size
                    info.mode = 0o755 if st.st_mode & stat.S_IXUSR else 0o644
                    if rel in SUID:
                        info.mode |= 0o4000
                    if rel == "etc/shadow":
                        info.mode = 0o600
            info.mtime = EPOCH
            if info.isreg():
                with (tree / rel).open("rb") as fh:
                    tf.addfile(info, fh)
            else:
                tf.addfile(info)


def check_tar(out: Path) -> None:
    """Check the written tar, since empty directories get lost before it."""
    with tarfile.open(out) as tf:
        members = {m.name: m for m in tf.getmembers()}
        for rel, mode in DIRS.items():
            m = members.get(rel)
            if m is None or not m.isdir() or m.mode != mode:
                fail(f"directory /{rel} with mode {mode:o} is not in the tar")
        for name, target in VAR_LINKS.items():
            m = members.get(f"var/{name}")
            if m is None or not m.issym() or m.linkname != target:
                fail(f"/var/{name} is not a link to {target}")
        fh = tf.extractfile("etc/fstab")
        assert fh is not None
        for line in fh.read().decode().splitlines():
            fields = line.split()
            if fields and not line.startswith("#") and fields[1] != "/":
                m = members.get(fields[1].lstrip("/"))
                if m is None or not m.isdir():
                    fail(f"fstab mount point {fields[1]} is not in the tar")
        for m in members.values():
            if (m.uid, m.gid, m.uname, m.gname, m.mtime) != (0, 0, "", "", EPOCH):
                fail(f"owner or time of {m.name} is not fixed")


def check_strings(tree: Path) -> None:
    """No home directory and no builder host name may reach a program."""
    host = os.uname().nodename.encode()
    for rel in walk(tree):
        path = tree / rel
        if path.is_file() and not path.is_symlink() and is_elf(path):
            data = path.read_bytes()
            for needle in (b"/home/", host):
                if len(needle) > 3 and needle in data:
                    at = data.index(needle)
                    fail(f"{rel} contains {data[at:at + 60]!r}")


def write_font(src: Path, dst: Path) -> None:
    """Write WenQuanYi Micro Hei with visible degree Celsius and Fahrenheit signs.

    The font maps U+2103 and U+2109 to empty glyphs, so the temperatures in the
    UI had no unit. Both become composites of the font's own degree sign and
    letter in the original advance width.
    """
    sys.path.insert(0, str(next(src.glob("fonttools-*.whl"))))
    from fontTools.pens.ttGlyphPen import TTGlyphPen
    from fontTools.ttLib import TTFont

    font = TTFont(
        src / "x/wqy/wqy-microhei/wqy-microhei.ttc", fontNumber=0, recalcTimestamp=False
    )
    glyphs, names = font["glyf"], font.getBestCmap() or {}
    for code, letter in ((0x2103, "C"), (0x2109, "F")):
        name = names[code]
        if glyphs[name].numberOfContours:
            raise SystemExit(f"compose: U+{code:04X} is no longer empty, drop the fix")
        parts = {names[0xB0]: -60, names[ord(letter)]: 800}
        pen = TTGlyphPen({part: glyphs[part] for part in parts})
        for part, x in parts.items():
            pen.addComponent(part, (1, 0, 0, 1, x, 0))
        glyphs[name] = pen.glyph()
        glyphs[name].recalcBounds(glyphs)
        font["hmtx"][name] = (font["hmtx"][name][0], glyphs[name].xMin)
    font.save(dst)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument(
        "--list-only",
        action="store_true",
        help="compose the tree and print its files, without the manifest check",
    )
    args = parser.parse_args()
    work, out = args.work.resolve(), args.out.resolve()
    tree = out / "tree"
    if tree.exists():
        shutil.rmtree(tree)
    tree.mkdir(parents=True)

    with tarfile.open(work / "br-out/images/rootfs.tar") as tf:
        nodes = [m for m in tf if m.isdev()]
        # Our own archive. Python 3.11.2 in the container has no filters.
        if hasattr(tarfile, "tar_filter"):
            tf.extraction_filter = tarfile.tar_filter
        tf.extractall(tree, members=[m for m in tf if not m.isdev()])
    print(
        f"compose: {len(nodes)} device nodes of the Buildroot tar replaced by {len(NODES)}"
    )
    # Our C library replaces that of the toolchain.
    base = work / "base-build/rootfs"
    for old in [*(tree / "lib").glob("*-2.21.so"), *(tree / r for r in walk(base))]:
        if old.is_symlink() or old.is_file():
            old.unlink()
    merge(base, tree)
    merge(work / "opt-build/rootfs", tree)
    merge(work / "py-build/rootfs", tree)

    prune(tree)
    fonts = tree / "opt/qt-4.8.6/lib/fonts"
    fonts.mkdir(parents=True, exist_ok=True)
    write_font(work / "src-dl", fonts / "wqy-microhei.ttf")
    # firmwareExe loads its only font by this name.
    (fonts / "code2000.ttf").symlink_to("wqy-microhei.ttf")

    # Files of ours that replace Buildroot defaults.
    for rel in walk(HERE / "overlay"):
        src, dst = HERE / "overlay" / rel, tree / rel
        if src.is_dir():
            dst.mkdir(parents=True, exist_ok=True)
        else:
            if os.path.lexists(dst):
                dst.unlink()
            shutil.copy2(src, dst)
    for rel in DIRS:
        (tree / rel).mkdir(parents=True, exist_ok=True)
    # The stock U-Boot environment passes init=/init.
    (tree / "init").symlink_to("bin/busybox")
    # create-rsa.sh expects the configuration one directory up.
    (tree / "opt/openssl-1.0.2d/openssl.cnf").symlink_to("ssl/openssl.cnf")
    for name, target in VAR_LINKS.items():
        link = tree / "var" / name
        if os.path.lexists(link):
            if link.is_symlink():
                link.unlink()
            else:
                link.rmdir()
        link.symlink_to(target)

    # The exact source of the GCC 5.3.1 release is offline; that of 4.9.4 is a
    # tag in the GCC repository, and nothing needs a newer C++ runtime.
    gcc4 = (
        work
        / "build/toolchains/gcc-linaro-4.9.4-2017.01-x86_64_arm-linux-gnueabi/arm-linux-gnueabi/lib"
    )
    for old in [
        p for d in ("lib", "usr/lib") for n in GCC_LIBS for p in tree.glob(f"{d}/{n}*")
    ]:
        old.unlink()
    shutil.copyfile(gcc4 / "libgcc_s.so.1", tree / "lib/libgcc_s.so.1")
    shutil.copyfile(gcc4 / "libatomic.so.1", tree / "usr/lib/libatomic.so.1")
    # An assert message holds the source path on Linaro's build server. The
    # directory becomes slashes, so that no offset changes.
    cxx = (gcc4 / "libstdc++.so.6.0.20").read_bytes()
    cxx = re.sub(
        rb"/home/[\x21-\x7e]+?(?=/libstdc\+\+-v3/)", lambda m: b"/" * len(m[0]), cxx
    )
    (tree / "usr/lib/libstdc++.so.6.0.20").write_bytes(cxx)
    (tree / "usr/lib/libstdc++.so.6").symlink_to("libstdc++.so.6.0.20")
    # The factory has a second libpython here, so python3.7 starts without
    # LD_LIBRARY_PATH.
    libpython = "opt/Python-3.7.11/lib/libpython3.7m.so.1.0"
    (tree / "usr/lib/libpython3.7m.so.1.0").symlink_to(f"../../{libpython}")
    # As in the factory system. Add-ons call python3 and put modules here.
    (tree / "usr/bin/python3").symlink_to("/opt/Python-3.7.11/bin/python3.7")
    (tree / "usr/bin/python").symlink_to("python3")

    # Buildroot writes `git describe` here, which depends on the clone depth.
    release = tree / "usr/lib/os-release"
    text = release.read_text()
    version = re.search(r"^VERSION_ID=(.+)$", text, re.MULTILINE)
    if version is None:
        fail("os-release has no VERSION_ID")
    release.write_text(
        re.sub(r"^VERSION=.*$", f"VERSION={version[1]}", text, flags=re.MULTILINE)
    )

    strip = (
        work
        / "vendor/toolchains/gcc-linaro-5.3.1-2016.05-x86_64_arm-linux-gnueabi/bin/arm-linux-gnueabi-strip"
    )
    regular = [
        p for p in walk(tree) if (tree / p).is_file() and not (tree / p).is_symlink()
    ]
    for rel in regular:
        path = tree / rel
        path.chmod(path.stat().st_mode | 0o600)
        if is_elf(path):
            # ld.so and libpthread keep symbols that debuggers need; the
            # dynamic symbol table is what programs use.
            subprocess.run(
                [
                    strip,
                    "--strip-unneeded",
                    "-R",
                    ".comment",
                    "-R",
                    ".note.gnu.build-id",
                    str(path),
                ],
                check=True,
            )
    compile_python(tree, str(work / "py-build/host/bin/python3.7"))
    check_strings(tree)

    paths = [
        p for p in walk(tree) if (tree / p).is_symlink() or not (tree / p).is_dir()
    ]
    if args.list_only:
        print("\n".join(paths))
        return 0
    install_licences(tree, work)
    paths = [
        p for p in walk(tree) if (tree / p).is_symlink() or not (tree / p).is_dir()
    ]
    owner = classify([*paths, *NODES])
    listing = {
        p: {
            "component": owner[p]["component"],
            "sha256": None if (tree / p).is_symlink() else sha256(tree / p),
        }
        for p in paths
    }
    out_tar = out / "rootfs.tar"
    write_tar(tree, out_tar)
    check_tar(out_tar)
    (out / "files.json").write_text(
        json.dumps(listing, indent=1, sort_keys=True) + "\n", encoding="utf-8"
    )
    # The same evidence per file, with hashes, for make_recipe.py --manifest.
    columns = ("path", "component", "version", "licence", "source")
    with (out / "rootfs-manifest.tsv").open("w", encoding="utf-8") as fh:
        print(*columns, "sha256", sep="\t", file=fh)
        for p in paths:
            print(
                p,
                *(owner[p][c] for c in columns[1:]),
                listing[p]["sha256"] or "",
                sep="\t",
                file=fh,
            )
    size = sum((tree / p).stat().st_size for p in paths if not (tree / p).is_symlink())
    licences = Counter(owner[p]["licence"] for p in paths)
    report = io.StringIO()
    for name, count in licences.most_common():
        print(f"  {count:6d}  {name}", file=report)
    print(
        f"files {len(paths)}, {size} bytes, tar {out_tar.stat().st_size} bytes\n{report.getvalue()}sha256 {sha256(out_tar)}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
