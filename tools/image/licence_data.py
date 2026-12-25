#!/usr/bin/env python3
"""Write the data of the licence page: web/src/licences/{data.json,texts/}.

Usage:
  uv run tools/image/licence_data.py --rootfs rootfs.tar \\
    --components tools/rootfs/components.json --sources DIR [--sources DIR]...

The base pack part comes from components.json and the licence texts in
rootfs.tar. The boot area, both builds of QEMU, the parts of the page and those
of the executable for Linux come from licence-sources.json, their texts from the source archives, which are checked
by SHA-256, and from web/. Copyright lines are read from the licence texts and
from the source files named in licence-sources.json. A component without
licence text or copyright line is an error.

--check compares with the files in web/src/licences instead of writing.
--collect DIR copies the archives marked "offer", for `packs.ts stage`.
--download DIR loads archives that are in no --sources directory into DIR.
"""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import re
import shutil
import sys
import tarfile
import urllib.request
import zipfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "web/src/licences"
LICENCE_DIR = "usr/share/licenses/"
# Groups of licence-sources.json that are not in components.json.
HAND_GROUPS = ("boot", "qemu", "native", "native-port", "page", "local", "forge-x")
YEAR = re.compile(r"(?:19|20)\d\d")
NOTICE = re.compile(r"(?:copyright|\(c\)|©).*", re.IGNORECASE)
# Sentences about copyright, and the holder of the GNU licence texts themselves.
NOT_A_HOLDER = re.compile(r"copyright (?:treaty|notice|law|holder)|Free Software Foundation", re.IGNORECASE)

# A font under the OFL: the reserved name is part of its notice.
RESERVED = re.compile(r'.*with Reserved Font Names? "[^"]+"')


def decode(raw: bytes) -> str:
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        text = raw.decode("latin-1")
    return text.replace("\r\n", "\n").replace("\f", "\n")


def notices(text: str, skip: re.Pattern[str] | None = NOT_A_HOLDER) -> list[str]:
    """Return the copyright lines of a text, joined where they wrap."""
    lines = [re.sub(r"^[\s/*#;.\"]+|[\s*/]+$", "", line) for line in text.split("\n")]
    found: dict[str, None] = {}
    for i, line in enumerate(lines):
        match = NOTICE.search(line)
        if not match:
            continue
        note = match[0]
        for following in lines[i + 1 : i + 4]:
            if not following or not re.search(r"(?:,|&|\b(?:and|by|of|University|\d{4}))$", note) or NOTICE.match(following):
                break
            note = f"{note} {following}"
        note = re.sub(r"\s+", " ", note)
        # The innermost notice, for sentences that quote one.
        note = note[max(0, *(note.lower().rfind(mark) for mark in ("copyright (c)", "copyright ©", "copyright 2"))) :]
        reserved = RESERVED.match(note)
        note = reserved[0] if reserved else re.split(r"[.;,]? All\b|,? and are\b|,? and (?:is )?licensed\b| It is licensed\b| Distributed under\b|\\n| or$|\"", note)[0].strip(" '#")
        dated = YEAR.search(note) or (skip is None and re.match(r"copyright \(c\) ", note, re.IGNORECASE))
        if dated and not (skip and skip.search(note)):
            found[note] = None
    return list(found)


def read_members(path: Path, patterns: list[str]) -> dict[str, str]:
    """Return the first member that matches each pattern below the top directory."""
    found: dict[str, str] = {}
    want = list(patterns)
    if path.suffix == ".zip":
        with zipfile.ZipFile(path) as archive:
            for name in archive.namelist():
                for pattern in [p for p in want if fnmatch.fnmatchcase(name.partition("/")[2], p)]:
                    found[pattern] = decode(archive.read(name))
                    want.remove(pattern)
    else:
        with tarfile.open(path) as tar:
            for member in tar:
                for pattern in [p for p in want if member.isfile() and fnmatch.fnmatchcase(member.name.partition("/")[2], p)]:
                    stream = tar.extractfile(member)
                    assert stream is not None
                    found[pattern] = decode(stream.read())
                    want.remove(pattern)
                if not want:
                    break
    if want:
        raise ValueError(f"{path.name}: no {', '.join(want)}")
    return found


def added_file(patch: str, name: str) -> str:
    """Return the content of a file that the patch adds."""
    found = re.search(rf"^--- /dev/null\n\+\+\+ b/{re.escape(name)}\n@@ .*\n((?:\+.*\n)+)", patch, re.MULTILINE)
    if not found:
        raise ValueError(f"the patch does not add {name}")
    return re.sub(r"^\+", "", found[1], flags=re.MULTILINE)


def cut(text: str, part: dict[str, str], name: str) -> str:
    """Return the text from the line with `from` to the line with `to`."""
    lines = text.split("\n")
    first = next((i for i, line in enumerate(lines) if part["from"] in line), None)
    last = next((i for i, line in enumerate(lines) if first is not None and i >= first and part["to"] in line), None)
    if first is None or last is None:
        raise ValueError(f"{name}: cannot find {part['from']!r} to {part['to']!r}")
    return "\n".join(lines[first : last + 1]) + "\n"


def sha256_of(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def find_archive(name: str, dirs: list[Path]) -> Path | None:
    """Return the file with this name below the directories."""
    # Near the top first: a walk through an unpacked source tree is slow.
    found = (p for pattern in (name, f"*/{name}", f"**/{name}") for d in dirs for p in sorted(d.glob(pattern)))
    return next((p for p in found if p.is_file()), None)


def download(source: dict[str, Any], path: Path) -> None:
    """Load an archive from its address if it is not there. A file with another SHA-256 is not kept."""
    if path.is_file():
        return
    if not source["url"].startswith("https://"):
        raise ValueError(f"{path.name}: {source['url']} is not https")
    print(f"downloading {source['url']}", file=sys.stderr)
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_name(f"{path.name}.part")
    with urllib.request.urlopen(source["url"], timeout=60) as reply, part.open("wb") as stream:
        shutil.copyfileobj(reply, stream, 1 << 20)
    digest = sha256_of(part)
    if digest != source.get("sha256"):
        part.unlink()
        raise ValueError(f"{source['url']}: SHA-256 {digest}, expected {source.get('sha256')}")
    part.replace(path)


class Builder:
    """Collects components and their texts."""

    def __init__(self, source_dirs: list[Path], downloads: Path | None = None) -> None:
        self.source_dirs = source_dirs
        self.downloads = downloads
        self.texts: dict[str, str] = {}
        self.used: dict[str, Path] = {}

    def archive(self, source: dict[str, Any]) -> Path:
        name = source.get("file") or source["url"].rsplit("/", 1)[-1]
        path = self.used.get(name) or find_archive(name, self.source_dirs)
        # One with "from" is made by a build script of ours, not loaded.
        if path is None and self.downloads and "from" not in source:
            path = self.downloads / name
            download(source, path)
        if path is None:
            raise ValueError(f"source archive {name} not found")
        if path not in self.used.values():
            digest = sha256_of(path)
            if digest != source.get("sha256"):
                raise ValueError(f"{path}: SHA-256 {digest}, expected {source.get('sha256')}")
        self.used[name] = path
        return path

    def text(self, name: str, content: str) -> dict[str, str]:
        if len(content.strip()) < 100:
            raise ValueError(f"licence text {name} is empty or too short")
        if re.search(r"^\+?(?:diff --git |@@ |\+\+\+ )", content, re.MULTILINE):
            raise ValueError(f"licence text {name} holds lines of a patch")
        file = f"{hashlib.sha256(content.encode()).hexdigest()[:16]}.txt"
        self.texts[file] = content
        return {"name": name, "file": file}


def rootfs_texts(path: Path) -> dict[str, dict[str, str]]:
    texts: dict[str, dict[str, str]] = {}
    with tarfile.open(path) as tar:
        for member in tar:
            _, found, rest = member.name.partition(LICENCE_DIR)
            if not found or not member.isfile():
                continue
            component, _, name = rest.partition("/")
            stream = tar.extractfile(member)
            assert stream is not None
            texts.setdefault(component, {})[name] = decode(stream.read())
    return texts


def build(args: argparse.Namespace) -> tuple[dict[str, Any], Builder]:
    hand = json.loads(args.hand.read_text())
    listed = json.loads(args.components.read_text())
    pack, patches = listed["components"], listed["patches"]
    if gone := [p["path"] for p in patches if "change" in p and not (ROOT / p["path"]).is_file()]:
        raise ValueError(f"not in this repository: {', '.join(gone)}")
    builder = Builder(args.sources, args.download)
    in_rootfs = rootfs_texts(args.rootfs)
    if set(in_rootfs) != set(pack):
        raise ValueError(f"texts and components differ: {', '.join(sorted(set(in_rootfs) ^ set(pack)))}")
    unknown = set(hand["pack"]) - set(pack)
    if unknown:
        raise ValueError(f"licence-sources.json names unknown components: {', '.join(sorted(unknown))}")

    # The archive members to read, in parallel, since some archives are large.
    wanted: dict[Path, set[str]] = {}
    entries: list[tuple[str, str, dict[str, Any], dict[str, Any]]] = []
    for name, entry in sorted(pack.items()):
        entries.append(("pack", name, entry, hand["pack"].get(name, {})))
    for group in HAND_GROUPS:
        for name, entry in hand[group].items():
            entries.append((group, name, entry, entry))
    for _, _, entry, extra in entries:
        members = [*extra.get("copyright_from", []), *(t["member"] for t in extra.get("texts", []) if "member" in t)]
        if members:
            wanted.setdefault(builder.archive(entry["source"]), set()).update(members)
        elif extra.get("offer"):
            builder.archive(entry["source"])
    with ProcessPoolExecutor(max_workers=3) as pool:
        jobs = {path: pool.submit(read_members, path, sorted(members)) for path, members in wanted.items()}
        members_of = {path: job.result() for path, job in jobs.items()}

    components = []
    for group, name, entry, extra in entries:
        source = entry["source"]
        read = members_of[builder.archive(source)] if extra.get("copyright_from") or extra.get("texts", [{}])[0].get("member") else {}
        texts = dict(sorted(in_rootfs[name].items())) if group == "pack" else {}
        for part in extra.get("texts", []):
            content = read[part["member"]] if "member" in part else decode((ROOT / part["path"]).read_bytes())
            if "file" in part:
                content = added_file(content, part["file"])
            texts[part["name"]] = cut(content, part, name) if "from" in part else content
        lines = dict.fromkeys(extra.get("copyright", []))
        # A list of the files of one component names their holders itself.
        lists = {part["name"] for part in extra.get("texts", []) if part.get("list")}
        for text_name, text in texts.items():
            if text_name not in lists:
                lines.update(dict.fromkeys(notices(text)))
        for member in extra.get("copyright_from", []):
            lines.update(dict.fromkeys(notices(read[member], None)))
        # "blessing" is the SPDX name of the notice of SQLite, whose author disclaims copyright.
        if not lines and "public-domain" not in entry["spdx"] and entry["spdx"] != "blessing":
            raise ValueError(f"{name}: no copyright line")
        row = {
            "group": group,
            "name": name,
            "version": entry["version"],
            "licence": entry["spdx"].replace("LicenseRef-", ""),
            "contains": entry.get("contains", []),
            "copyright": list(lines),
            "source": {k: source[k] for k in ("url", "file", "sha256", "from", "from_sha256") if k in source},
            "texts": [builder.text(text_name, text) for text_name, text in texts.items()],
        }
        if "path" in source:
            row["source"]["path"] = source["path"]
        for key in ("note", "modules", "package", "systems"):
            if key in extra:
                row[key] = extra[key]
        if entry.get("buildroot_patches"):
            row["patches"] = len(entry["buildroot_patches"])
        # The licences ask to say that a file was changed.
        changes = [p for p in patches if group == "pack" and "change" in p and p["applies_to"].partition(":")[0] == name]
        if changes:
            row["changes"] = [{"what": p["change"], "path": p["path"]} for p in changes]
        components.append(row)
    names = {c["name"] for c in components}
    for credit in hand["credits"]:
        if credit["component"] not in names:
            raise ValueError(f"credit for unknown component {credit['component']}")
    return {"credits": hand["credits"], "components": components}, builder


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--rootfs", type=Path, required=True)
    parser.add_argument("--components", type=Path, required=True)
    parser.add_argument("--sources", type=Path, action="append", required=True)
    parser.add_argument("--hand", type=Path, default=Path(__file__).with_name("licence-sources.json"))
    parser.add_argument("--out", type=Path, default=OUT)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--collect", type=Path)
    parser.add_argument("--download", type=Path)
    args = parser.parse_args(argv)
    data, builder = build(args)
    files = {"data.json": json.dumps(data, indent=1, ensure_ascii=False) + "\n"}
    files.update({f"texts/{name}": text for name, text in builder.texts.items()})
    present = {str(p.relative_to(args.out)) for p in (args.out / "data.json", *(args.out / "texts").glob("*")) if p.is_file()}
    if args.check:
        stale = [n for n in sorted(present | set(files)) if n not in files or n not in present or (args.out / n).read_text() != files[n]]
        if stale:
            raise ValueError(f"out of date: {', '.join(stale)}")
    else:
        (args.out / "texts").mkdir(parents=True, exist_ok=True)
        for name, text in files.items():
            (args.out / name).write_text(text)
        for name in present - set(files):
            (args.out / name).unlink()
    if args.collect:
        args.collect.mkdir(parents=True, exist_ok=True)
        hand = json.loads(args.hand.read_text())
        for entry in (e for group in HAND_GROUPS for e in hand[group].values()):
            if entry.get("offer"):
                path = builder.archive(entry["source"])
                shutil.copyfile(path, args.collect / path.name)
    print(f"{len(data['components'])} components, {len(builder.texts)} texts, {sum(len(t.encode()) for t in builder.texts.values()):,} bytes")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError) as exc:
        print(f"licence_data.py: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
