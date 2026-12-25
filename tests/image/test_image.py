from __future__ import annotations

import contextlib
import gzip
import hashlib
import io
import json
import os
import random
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import unittest.mock
import zlib
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools" / "image"))

import add_ons
import build_disk
import component_list
import geometry as geo
import licence_data
import make_recipe
import verify_recipe

FSTAB = "/dev/root / ext2 rw 0 1\nproc /proc proc defaults 0 0\ntmpfs /dev/shm tmpfs mode=0777 0 0\ntmpfs /tmp tmpfs mode=1777 0 0\n"
MANIFEST = (
    "path\tcomponent\tversion\tlicence\tsource\n"
    "bin/*\tbusybox\t1.36\tGPL-2.0-only\thttps://busybox.net/\n"
    "lib/*\tglibc\t2.25\tLGPL-2.1-or-later\thttps://www.gnu.org/software/libc/\n"
    "usr/bin/*\tpython\t3.7\tPSF-2.0\thttps://www.python.org/\n"
    "opt/klipper/start.sh\town\t\tGPL-2.0-or-later\thttps://github.com/maci0/ad5m-emulator\n"
    "etc/init.d/S00seed\town\t\tGPL-2.0-or-later\thttps://github.com/maci0/ad5m-emulator\n"
    "etc/fstab\tbuildroot\t2024\tGPL-2.0-or-later\thttps://buildroot.org/\n"
)
ROOTFS_OFFSET = geo.PARTITION_BY_NAME["rootfs"][0] * geo.SECTOR_SIZE


def pattern(size: int, seed: int) -> bytes:
    """Bytes that do not repeat, standing in for a vendor file."""
    out = b"".join(hashlib.sha256(f"{seed}:{i}".encode()).digest() for i in range(size // 32 + 1))
    return out[:size]


def tar_bytes(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:") as tf:
        for name, data in files.items():
            info = tarfile.TarInfo(f"./{name}")
            info.size, info.mode, info.uid, info.gid = len(data), 0o775, 1000, 1000
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def write_rootfs(path: Path, skip: tuple[str, ...] = (), extra: dict[str, bytes] | None = None, links: dict[str, str] | None = None) -> None:
    """A minimal rootfs tar without /proc, /sys, /dev and /tmp, as in the dump."""
    with tarfile.open(path, "w:") as tf:
        for name in ("bin", "etc", "etc/sub", "data", "mnt", "run", "root"):
            if name not in skip:
                info = tarfile.TarInfo(f"./{name}")
                info.type, info.mode = tarfile.DIRTYPE, 0o755
                tf.addfile(info)
        files = {"bin/su": pattern(9000, 1), "bin/owned": b"owned", "etc/fstab": FSTAB.encode(), **(extra or {})}
        for name, data in files.items():
            info = tarfile.TarInfo(f"./{name}")
            info.size, info.mode = len(data), 0o4755 if name == "bin/su" else 0o644
            if name == "bin/owned":
                info.uid, info.gid = 123, 45
            tf.addfile(info, io.BytesIO(data))
        link = tarfile.TarInfo("./bin/su-link")
        link.type, link.linkname = tarfile.LNKTYPE, "./bin/su"
        tf.addfile(link)
        for name, target in (links or {}).items():
            link = tarfile.TarInfo(f"./{name}")
            link.type, link.linkname = tarfile.SYMTYPE, target
            tf.addfile(link)


def write_area(path: Path, entries: list[tuple[str, int, bytes]], **change: object) -> Path:
    """A boot area as tools/bootchain writes it; change overrides fields of the first entry."""
    path.mkdir()
    layout, blob = [], b""
    for name, sector, data in entries:
        layout.append(
            {
                "name": name,
                "file": "boot-area.bin",
                "file_offset": len(blob),
                "sector": sector,
                "size": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
            }
        )
        blob += data
    layout[0].update(change)
    (path / "boot-area.bin").write_bytes(blob)
    (path / "layout.json").write_text(json.dumps(layout), encoding="utf-8")
    return path


def debugfs(disk: Path, command: str) -> str:
    res = subprocess.run(
        ["debugfs", "-R", command, f"{disk}?offset={ROOTFS_OFFSET}"], capture_output=True, text=True, timeout=60, check=True
    )
    return res.stdout + res.stderr


def inode(disk: Path, path: str) -> tuple[str, int, int, int]:
    """Return (type, mode, uid, gid) as debugfs reads them from the image."""
    words = debugfs(disk, f"stat {path}").replace("\n", " ").split()
    value = {key: words[words.index(key) + 1] for key in ("Type:", "Mode:", "User:", "Group:") if key in words}
    if len(value) != 4:
        raise AssertionError(f"{path} is not in the image")
    return value["Type:"], int(value["Mode:"], 8), int(value["User:"]), int(value["Group:"])


def typed_tar(entries: list[tuple[str, bytes, bytes | str]]) -> bytes:
    """A tar of (name, tar type, content or link target)."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as tf:
        for name, kind, value in entries:
            info = tarfile.TarInfo(name)
            info.type, info.mode = kind, 0o777 if kind == tarfile.DIRTYPE else 0o644
            if isinstance(value, str):
                info.linkname = value
                tf.addfile(info)
            else:
                info.size = len(value)
                tf.addfile(info, io.BytesIO(value))
    return out.getvalue()


class TestHostileArchives(unittest.TestCase):
    """No archive reads or changes anything beside the staging tree."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for name in ("rootfs", "host", "p1", "udisk"):
            (self.root / name).mkdir()
        self.host = self.root / "host"
        self.host.chmod(0o700)
        self.secret = self.host / "secret"
        self.secret.write_text('{"mine": 1}', encoding="utf-8")
        self.st = build_disk.Staging(self.root / "rootfs")

    def extract(self, entries: list[tuple[str, bytes, bytes | str]]) -> None:
        with tarfile.open(fileobj=io.BytesIO(typed_tar(entries))) as tf:
            build_disk._extract_tar(tf, self.st)

    def apply(self, component: str, entries: list[tuple[str, bytes, bytes | str]]) -> None:
        ota = self.root / "ota"
        ota.write_bytes(typed_tar([(component, tarfile.REGTYPE, typed_tar(entries))]))
        build_disk._apply_ota(ota, self.st, self.root / "p1", build_disk.Staging(self.root / "udisk"))

    def test_directory_replaces_a_link(self) -> None:
        self.extract([("x", tarfile.SYMTYPE, str(self.host)), ("x", tarfile.DIRTYPE, b"")])
        self.assertEqual(self.host.stat().st_mode & 0o777, 0o700)
        self.assertFalse((self.st.root / "x").is_symlink())

    def test_component_name_with_dots(self) -> None:
        with self.assertRaisesRegex(ValueError, "not a component name"):
            self.apply("control-/../../../../host/made.tar.xz", [])
        self.assertEqual([p.name for p in self.host.iterdir()], ["secret"])

    def test_files_of_the_host_are_not_copied(self) -> None:
        for component, name in (("kernel", "uImage"), ("kernel", "rcS"), ("software", "zip"), ("library", "nim.tar")):
            with self.subTest(name), self.assertRaisesRegex(ValueError, "Link leaves"):
                self.apply(f"{component}-1.tar.xz", [(name, tarfile.SYMTYPE, str(self.secret))])

    def test_settings_of_the_host_are_not_written(self) -> None:
        self.extract([("etc", tarfile.DIRTYPE, b""), ("opt/config/Adventurer5M.json", tarfile.SYMTYPE, str(self.secret))])
        with self.assertRaisesRegex(ValueError, "Link leaves"):
            build_disk._apply_neutral_identity(self.st)
        self.assertEqual(self.secret.read_text(encoding="utf-8"), '{"mine": 1}')

    def test_file_replaces_a_device(self) -> None:
        self.extract([("dev/a", tarfile.CHRTYPE, b""), ("dev/a", tarfile.REGTYPE, b"x")])
        self.assertEqual((self.st.special, (self.st.root / "dev/a").read_bytes()), ({}, b"x"))

    def test_random_packages(self) -> None:
        """Whatever a package holds, it is built or refused, and the host is neither read nor changed."""
        rnd = random.Random(5)
        folders = ("opt", "opt/PROGRAM", "opt/config", "etc", "etc/wifi", "lib", "network", ".", "..")
        names = ("a", "Update", "uImage", "rcS", "zip", "auto_run.sh", "firmwareExe", "nim.tar", "MAC", "key.pub", "Adventurer5M.json")
        targets = (str(self.secret), str(self.host), "..", "../../../../../../host", "../../../../host/secret", "a", "opt", "uImage")
        kinds = (tarfile.REGTYPE,) * 4 + (tarfile.DIRTYPE, tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.CHRTYPE, tarfile.FIFOTYPE)

        def content(depth: int = 0) -> bytes:
            entries: list[tuple[str, bytes, bytes | str]] = []
            for _ in range(rnd.randint(0, 5)):
                name, kind = rnd.choice(names), rnd.choice(kinds)
                if rnd.random() < 0.6:
                    name = f"{rnd.choice(folders)}/{name}" if rnd.random() < 0.7 else rnd.choice(folders)
                if kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
                    entries.append((name, kind, rnd.choice(targets)))
                elif kind == tarfile.REGTYPE:
                    data = content(1) if name.endswith(".tar") and depth == 0 else b"{}" if name.endswith(".json") else b"x"
                    entries.append((name, kind, data))
                else:
                    entries.append((name, kind, b""))
            data = bytearray(typed_tar(entries))
            if rnd.random() < 0.1:
                data[rnd.randrange(min(len(data), 1024))] = rnd.randrange(256)
            return bytes(data)

        base: list[tuple[str, bytes, bytes | str]] = [(name, tarfile.DIRTYPE, b"") for name in (*build_disk.REQUIRED_DIRS, "etc", "opt", "lib")]
        built = 0
        for number in range(60):
            top = self.root / str(number)
            for name in ("rootfs", "p1", "udisk"):
                (top / name).mkdir(parents=True)
            st, udisk = build_disk.Staging(top / "rootfs"), build_disk.Staging(top / "udisk")
            parts: list[tuple[str, bytes, bytes | str]] = [
                (f"{c}-1.tar.xz", tarfile.REGTYPE, content()) for c in ("control", "kernel", "software", "library") if rnd.random() < 0.5
            ]
            (top / "ota").write_bytes(typed_tar(parts))
            try:
                for entries in (typed_tar(base), content()):
                    with tarfile.open(fileobj=io.BytesIO(entries)) as tf:
                        build_disk._extract_tar(tf, st, skip_personal=True, keep_owner=True)
                build_disk._apply_ota(top / "ota", st, top / "p1", udisk)
                build_disk._apply_neutral_identity(st)
                build_disk._ensure_mount_points(st)
                st.write_tar(top / "out.tar")
                built += 1
            except (ValueError, KeyError, OSError, tarfile.TarError):
                pass
            with self.subTest(number):
                self.assertEqual({p.name for p in top.iterdir()} - {"rootfs", "p1", "udisk", "ota", "out.tar"}, set())
                self.assertEqual([p.name for p in self.host.iterdir()], ["secret"])
                self.assertEqual(self.host.stat().st_mode & 0o777, 0o700)
                self.assertEqual((self.secret.read_text(encoding="utf-8"), self.secret.stat().st_nlink), ('{"mine": 1}', 1))
                copies = [p for p in top.rglob("*") if p.is_file() and not p.is_symlink() and b'"mine"' in p.read_bytes()]
                self.assertEqual(copies, [])
        self.assertGreater(built, 10)


class TestGeometry(unittest.TestCase):
    def test_partition_bounds_and_gpt_crc(self) -> None:
        self.assertEqual(geo.DISK_TOTAL_SIZE, 7818182656)
        primary = geo.build_primary_gpt()
        backup = geo.build_backup_gpt()
        self.assertEqual(primary[0x1FE:0x200], b"\x55\xaa")
        self.assertEqual(primary[512:520], b"EFI PART")
        self.assertEqual(len(backup), 33 * geo.SECTOR_SIZE)
        self.assertEqual(backup[-512:-504], b"EFI PART")

    def test_uboot_env_crc(self) -> None:
        env = geo.build_uboot_env(flag=1, part_size=1048576)
        self.assertEqual(len(env), 1048576)
        stored_crc = int.from_bytes(env[0:4], "little")
        calc_crc = zlib.crc32(env[5 : geo.ENV_REDUND_SLOT_SIZE]) & 0xFFFFFFFF
        self.assertEqual(stored_crc, calc_crc)
        self.assertEqual(env[4], 1)


class TestComponentList(unittest.TestCase):
    def test_duties(self) -> None:
        source = component_list.SOURCE
        for spdx, needed in (
            ("GPL-3.0-or-later WITH GCC-exception-3.1", True),
            ("LGPL-2.1-only", True),
            ("GPL-2.0-or-later AND MPL-2.0", True),
            ("BSD-3-Clause", False),
            ("Zlib", False),
        ):
            self.assertEqual(source in component_list.duties("x", spdx, []), needed, spdx)
        self.assertNotIn("library stays", " ".join(component_list.duties("x", "GPL-2.0-only", [])))
        self.assertNotIn("library stays", " ".join(component_list.duties("u-boot", "GPL-2.0-only", ["uClibc (LGPL-2.1-or-later)"])))
        self.assertIn("FreeType", " ".join(component_list.duties("qt", "LGPL-2.1-only", ["FreeType (FTL)"])))
        with self.assertRaisesRegex(ValueError, "no rule"):
            component_list.duties("x", "Proprietary", [])
        with self.assertRaisesRegex(ValueError, "no rule"):
            component_list.duties("x", "MIT", ["thing (Unknown)"])

    def test_collect_fails_without_a_source_archive(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_s:
            tmp = Path(tmp_s)
            (tmp / "in").mkdir()
            data = b"source"
            entry = {"version": "1", "spdx": "GPL-2.0-only", "source": {"url": "https://example.org/thing-1.tar", "sha256": hashlib.sha256(data).hexdigest()}}
            (tmp / "components.json").write_text(json.dumps({"components": {"thing": entry}, "patches": []}))
            (tmp / "sum.json").write_text(json.dumps({"base_bytes_by_component": {"thing": 1, **dict.fromkeys(component_list.OURS, 0)}}))
            args = ["--summary", str(tmp / "sum.json"), "--components", str(tmp / "components.json"), "--sources", str(tmp / "in"), "--collect"]
            with contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(ValueError, "lacks source .*thing-1.tar"):
                    component_list.main([*args, str(tmp / "a")])
                (tmp / "in/thing-1.tar").write_bytes(data)
                self.assertEqual(component_list.main([*args, str(tmp / "b")]), 0)
                (tmp / "in/thing-1.tar").unlink()
                with (
                    contextlib.redirect_stderr(io.StringIO()),
                    unittest.mock.patch("urllib.request.urlopen", return_value=io.BytesIO(data)),
                ):
                    self.assertEqual(component_list.main([*args, str(tmp / "c"), "--download", str(tmp / "new")]), 0)
            for collected in "bc":
                self.assertEqual((tmp / collected / "thing-1.tar").read_bytes(), data)

    def test_every_listed_component_has_a_rule(self) -> None:
        listed = json.loads((component_list.ROOT / "tools/rootfs/components.json").read_text())["components"]
        boot = json.loads(component_list.HAND.read_text())["boot"]
        for name, entry in {**listed, **boot}.items():
            with self.subTest(name):
                component_list.duties(name, entry["spdx"], entry.get("contains", []))


class TestAddOns(unittest.TestCase):
    def test_start_script_that_returns(self) -> None:
        for script, want in (
            ("#!/bin/sh\ncd /opt\npython klippy.py \\\n  -l log &\n# end\n", True),
            ("#!/bin/sh\npython klippy.py\n", False),
            ("#!/bin/sh\nexec python klippy.py &\n", False),
            ("#!/bin/sh\n", False),
        ):
            self.assertEqual(add_ons._returns(script), want, script)

    def test_links_are_followed_and_end(self) -> None:
        links = {"usr/bin/a": "../lib/b", "usr/lib/b": "/bin/c", "x": "x", "y": "none"}
        fs = add_ons.fsmap.FsMap(links=links)
        files = {"bin/c": add_ons.fsmap.FileMap(["bin/c"], 0)}
        found = {path: add_ons._resolve(fs, files, path) for path in ("bin/c", "usr/bin/a", "x", "y", "z")}
        self.assertEqual(found, {"bin/c": "bin/c", "usr/bin/a": "bin/c", "x": None, "y": None, "z": None})

    def test_lsblk_of_busybox_reads_no_stick(self) -> None:
        def reads(links: dict[str, str], *files: list[str]) -> bool:
            maps = [add_ons.fsmap.FileMap(paths, 0) for paths in files]
            named = {path: item for item in maps for path in item.paths}
            return add_ons._reads_sticks(add_ons.fsmap.FsMap(links=links), named)

        self.assertFalse(reads({}))
        self.assertFalse(reads({"bin/lsblk": "busybox"}, ["bin/busybox"]))
        self.assertFalse(reads({}, ["bin/busybox", "bin/lsblk"]))
        self.assertFalse(reads({"sbin/lsblk": "../bin/busybox"}, ["bin/busybox"], ["bin/lsblk"]))
        self.assertTrue(reads({}, ["bin/busybox"], ["bin/lsblk"]))
        self.assertTrue(reads({"usr/bin/lsblk": "../../bin/busybox"}, ["bin/busybox"], ["bin/lsblk"]))


class TestLicenceData(unittest.TestCase):
    def test_copyright_lines(self) -> None:
        text = """/*
 * Copyright (c) 1989, 1993
 *\tThe Regents of the University of California.  All rights reserved.
 * The above copyright notice and this 2001 text are not a holder.
 Everyone is permitted. Copyright (C) 1989, 1991 Free Software Foundation, Inc.
 Section 11 of the WIPO copyright treaty adopted on 20 December 1996, or
 notice of copyright, i.e., "Copyright (c) 2001,
 2002 Some Foundation; All Rights Reserved" are kept
 */"""
        self.assertEqual(
            licence_data.notices(text),
            ["Copyright (c) 1989, 1993 The Regents of the University of California", "Copyright (c) 2001, 2002 Some Foundation"],
        )
        # In a named source file the foundation can be the holder.
        self.assertIn("Copyright (C) 1989, 1991 Free Software Foundation, Inc.", licence_data.notices(text, None))
        # A quote ends a notice, but not before the reserved name of a font.
        plex = 'Copyright © 2017 IBM Corp. with Reserved Font Name "Plex"'
        self.assertEqual(licence_data.notices(f'{plex}\nputs("Copyright 2001 Someone" x)'), [plex, "Copyright 2001 Someone"])

    def test_text_is_cut_and_never_empty(self) -> None:
        text = "code\nfirst line\nsecond\nlast line\ncode\n"
        self.assertEqual(licence_data.cut(text, {"from": "first", "to": "last"}, "x"), "first line\nsecond\nlast line\n")
        with self.assertRaisesRegex(ValueError, "cannot find"):
            licence_data.cut(text, {"from": "last", "to": "first"}, "x")
        with self.assertRaisesRegex(ValueError, "too short"):
            licence_data.Builder([]).text("LICENSE", "\n")

    def test_archive_is_checked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "a.tar").write_bytes(b"x")
            builder = licence_data.Builder([Path(tmp)])
            with self.assertRaisesRegex(ValueError, "expected"):
                builder.archive({"url": "https://example.org/a.tar", "sha256": "0" * 64})
            with self.assertRaisesRegex(ValueError, "not found"):
                builder.archive({"url": "https://example.org/b.tar", "sha256": "0" * 64})

    def test_missing_archive_is_downloaded_and_checked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            source = {"url": "https://example.org/v1.tar", "file": "a-1.tar", "sha256": hashlib.sha256(b"right").hexdigest()}
            builder = licence_data.Builder([Path(tmp, "none")], Path(tmp, "new"))

            def load(answer: bytes, asked: dict[str, str]) -> Path:
                with (
                    contextlib.redirect_stderr(io.StringIO()),
                    unittest.mock.patch("urllib.request.urlopen", return_value=io.BytesIO(answer)) as opened,
                ):
                    path = builder.archive(asked)
                self.assertEqual(opened.call_args.args, (source["url"],))
                return path

            with self.assertRaisesRegex(ValueError, "v1.tar: SHA-256"):
                load(b"wrong", source)
            self.assertEqual(list(Path(tmp, "new").iterdir()), [])
            self.assertEqual(load(b"right", source), Path(tmp, "new/a-1.tar"))
            self.assertEqual(Path(tmp, "new/a-1.tar").read_bytes(), b"right")
            # Made by a build script from another file: the address has not this one.
            with self.assertRaisesRegex(ValueError, "not found"):
                builder.archive({**source, "file": "cut.tar", "from": "a-1.tar"})
            with self.assertRaisesRegex(ValueError, "not https"):
                builder.archive({"url": "http://example.org/c.tar", "sha256": "0" * 64})


class TestBuildAndRecipe(unittest.TestCase):
    def test_patch_printer_config_in_place(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "Adventurer5M.json"
            cfg.write_text(
                json.dumps(
                    {
                        "general": {
                            "printerSerialNumber": "SNTEST0000042",
                            "printerName": "SNTEST0000042",
                            "lanCode": "deadc0de",
                            "printerLanguage": "russian",
                            "guide": True,
                            "firstBuild": True,
                        },
                        "flashcloud": {"flashCloudStatus": True, "flashCloudAccount": "alice"},
                        "polarcloud": {"polarCloudStatus": True, "polarCloudAccount": "bob"},
                        "network": {"wifiStationStatus": True, "wifiHotspotStatus": True},
                        "webConsole": {"isFirstLogin": False},
                    }
                ),
                encoding="utf-8",
            )
            build_disk._patch_printer_config(cfg)
            out = json.loads(cfg.read_text(encoding="utf-8"))
            self.assertEqual(out["general"]["printerSerialNumber"], "AD5MTWIN0001")
            self.assertEqual(out["general"]["printerName"], "AD5M Twin")
            self.assertEqual(out["general"]["printerLanguage"], "english")
            self.assertEqual(out["general"]["lanCode"], "00000000")
            self.assertFalse(out["general"]["guide"])
            self.assertFalse(out["general"]["firstBuild"])
            self.assertFalse(out["flashcloud"]["flashCloudStatus"])
            self.assertEqual(out["flashcloud"]["flashCloudAccount"], "")
            self.assertFalse(out["polarcloud"]["polarCloudStatus"])
            self.assertFalse(out["network"]["wifiStationStatus"])

    def test_personal_path_filter(self) -> None:
        for path in (
            "etc/MAC",
            "etc/wifi/wpa_supplicant.conf",
            "opt/private.pem",
            "data/logFiles/foo.log",
            "run/blkid/blkid.tab",
            "THIS_IS_NOT_YOUR_ROOT_FILESYSTEM",
        ):
            self.assertTrue(build_disk._is_personal_path(path), path)
        for path in ("bin/busybox", "data", "run"):
            self.assertFalse(build_disk._is_personal_path(path), path)

    def test_classify(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "m.tsv"
            sha = hashlib.sha256(b"good").hexdigest()
            path.write_text(
                "path\tcomponent\tversion\tlicence\tsource\tsha256\n"
                "bin/*\tbusybox\t1\tGPL-2.0-only\thttps://busybox.net/\t\n"
                f"lib/a.so\ta\t1\tMIT\thttps://example.org/\t{sha}\n"
                "opt/**\tx\t1\tMIT\thttps://example.org/\t\n",
                encoding="utf-8",
            )
            c = make_recipe.Classifier(make_recipe.load_manifest(path))
        self.assertEqual(c.classify("bin/busybox"), ("busybox", "open-source"))
        self.assertEqual(c.classify("lib/a.so", b"good")[1], "open-source")
        self.assertEqual(c.classify("lib/a.so", b"patched")[1], "unknown")
        self.assertEqual(c.classify("lib/b.so")[1], "unknown")
        # A manifest cannot clear a vendor file.
        self.assertEqual(c.classify("opt/PROGRAM/software/5.2.0/firmwareExe")[1], "FlashForge")
        self.assertEqual(c.classify("opt/nim/lib/libnim.so")[1], "NetEase")
        # Generated files are recognised by content, not by name.
        self.assertEqual(c.classify("etc/hostname", b"ad5m-twin\n")[1], "generated")
        self.assertEqual(c.classify("etc/hostname", b"other\n")[1], "unknown")

    def test_every_known_ota_has_both_sources(self) -> None:
        self.assertIn(geo.DEFAULT_OTA_VERSION, geo.KNOWN_OTA_SHA256)
        for version, sha256 in geo.KNOWN_OTA_SHA256.items():
            sources = make_recipe.ota_sources(sha256)
            self.assertEqual([s["kind"] for s in sources], ["vendor", "archive"], version)
            self.assertTrue(all(f"Adventurer5MPro-{version}" in s["url"] for s in sources), version)
        self.assertEqual(make_recipe.ota_sources("0" * 64), [])

    def test_manifest_needs_complete_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "m.tsv"
            for row in ("bin/a\ta\t1\t\thttps://example.org/", "bin/a\ta\t1\tMIT\tsomewhere", "**\ta\t1\tMIT\thttps://e.org/"):
                path.write_text(f"path\tcomponent\tversion\tlicence\tsource\n{row}\n", encoding="utf-8")
                with self.assertRaises(ValueError, msg=row):
                    make_recipe.load_manifest(path)

    def test_make_recipe_refuses_without_allow_local(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            disk, ota, out = Path(tmp) / "disk.img", Path(tmp) / "ota.tgz", Path(tmp) / "out"
            disk.write_bytes(bytes(4096) + pattern(4096, 9))
            ota.write_bytes(tar_bytes({"a": b"a"}))
            with self.assertRaises(PermissionError) as ctx:
                make_recipe.make_recipe(disk, ota, out)
            self.assertIn("4096", str(ctx.exception))
            self.assertEqual(list(out.iterdir()), [])
            self.assertTrue(make_recipe.make_recipe(disk, ota, out, allow_local=True)["local_only"])

    def test_boot_area_refuses_bad_entries(self) -> None:
        ok = pattern(1000, 20)
        env = geo.PARTITION_BY_NAME["env"][0]
        sector = geo.SECTOR_SIZE
        with tempfile.TemporaryDirectory() as tmp:
            good = [("boot0", 4, ok), ("toc1", 40958, ok), ("env", env, bytes(2048 * sector)), ("env-redund", env + 2048, ok)]
            self.assertEqual(len(build_disk.load_boot_area(write_area(Path(tmp) / "good", good))), 4)
            cases: list[tuple[str, list[tuple[str, int, bytes]], dict[str, object], str]] = [
                ("hash", [("a", 16, ok)], {"sha256": "0" * 64}, "SHA-256"),
                ("short", [("a", 16, ok)], {"size": 1001}, "SHA-256"),
                ("gpt", [("a", 3, ok)], {}, "partition table"),
                ("into-copy", [("a", 40959, ok)], {}, "partition table"),
                ("in-copy", [("a", 40963, ok)], {}, "partition table"),
                ("over-copy", [("a", 40900, bytes(100 * sector))], {}, "partition table"),
                ("p1", [("a", 73727, ok)], {}, "partition"),
                ("before-p2", [("a", env - 1, ok)], {}, "partition"),
                ("p2-p3", [("a", env + 2047, ok)], {}, "partition"),
                ("p4", [("a", env + 4095, ok)], {}, "partition"),
                ("backup", [("a", geo.LBA_BACKUP_GPT_ENTRIES, ok)], {}, "partition"),
                ("twice", [("a", 16, ok), ("b", 17, ok)], {}, "overlap at sector 17"),
                ("negative", [("a", 16, ok)], {"file_offset": -1}, "bad sector"),
                ("path", [("a", 16, ok)], {"file": "../boot-area.bin"}, "plain file name"),
            ]
            for name, entries, change, message in cases:
                with self.subTest(name), self.assertRaisesRegex(ValueError, message):
                    build_disk.load_boot_area(write_area(Path(tmp) / name, entries, **change))

    def test_missing_mount_point_stops_the_build(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ota = Path(tmp) / "ota.tgz"
            ota.write_bytes(tar_bytes({"a": b"a"}))
            for skip, extra, name in (
                (("mnt",), {}, "/mnt"),
                ((), {"etc/fstab": FSTAB.encode() + b"tmpfs /var/spool tmpfs defaults 0 0\n"}, "/var/spool"),
            ):
                write_rootfs(Path(tmp) / "r.tar", skip, extra)
                with self.assertRaisesRegex(ValueError, f"mount points: {name}"):
                    build_disk.build_disk(Path(tmp) / "r.tar", ota, Path(tmp) / "disk.img")
                self.assertFalse((Path(tmp) / "disk.img").exists())


class TestOldMke2fs(unittest.TestCase):
    def test_the_error_names_the_version(self) -> None:
        for text, named in (("Not a directory while populating file system", True), ("No space left on device", False)):
            answer = subprocess.CompletedProcess([], 1, "", f"mke2fs: {text}")
            with (
                tempfile.TemporaryDirectory() as tmp,
                unittest.mock.patch("subprocess.run", return_value=answer),
                self.assertRaisesRegex(RuntimeError, text) as caught,
            ):
                build_disk._build_ext4(build_disk.Staging(Path(tmp) / "s"), Path(tmp) / "x.img", 4096, "", "", "rootfs")
            self.assertEqual("1.47.1 or later" in str(caught.exception), named)


class TestOemName(unittest.TestCase):
    """mtools writes its version into the boot sector; the pack must not depend on it."""

    def test_same_bytes_for_every_version(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            results = set()
            for version in (b"4048", b"4050"):
                sector = bytearray(pattern(512, 21))
                sector[:11] = b"\xeb\x58\x90MTOO" + version
                sector[50:52] = (6).to_bytes(2, "little")
                other = pattern(5 * 512, 22)
                image = Path(tmp) / "p1.img"
                image.write_bytes(bytes(sector) + other + bytes(sector) + other)
                build_disk._set_oem_name(image)
                sector[3:11] = b"MTOO4048"
                self.assertEqual(image.read_bytes(), bytes(sector) + other + bytes(sector) + other)
                results.add(image.read_bytes())
            self.assertEqual(len(results), 1)

    def test_another_layout_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            image = Path(tmp) / "p1.img"
            image.write_bytes(bytes(4096))
            with self.assertRaisesRegex(RuntimeError, "boot sector"):
                build_disk._set_oem_name(image)


@unittest.skipUnless(shutil.which("mke2fs") and shutil.which("mformat"), "needs e2fsprogs and mtools")
class TestFinishedImage(unittest.TestCase):
    """Builds one full-size sparse image from invented inputs and measures it."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        root = Path(cls.tmp.name)
        cls.vendor = {"firmwareExe": pattern(3 * 4096 + 1, 2), "run.sh": pattern(700, 3), "auto_run.sh": pattern(5000, 4)}
        nim = tar_bytes({"nim/lib/libnim.so": pattern(20000, 5)})
        cls.ota = root / "ota.tgz"
        cls.ota.write_bytes(
            tar_bytes(
                {
                    "software-9.9.9.tar.xz": tar_bytes(cls.vendor),
                    "kernel-1.0.0.tar.xz": tar_bytes({"uImage": pattern(10000, 6)}),
                    "library-1.0.0.tar.xz": tar_bytes({"nim.tar": nim, "ffstartup-arm": pattern(6001, 7)}),
                }
            )
        )
        cls.rootfs = root / "rootfs.tar"
        write_rootfs(cls.rootfs, extra={"run/utmp": b"stale", "THIS_IS_NOT_YOUR_ROOT_FILESYSTEM": b"note"})
        cls.manifest = root / "manifest.tsv"
        cls.manifest.write_text(MANIFEST, encoding="utf-8")
        cls.disk = root / "disk.img"
        cls.again = root / "elsewhere" / "other-name.img"
        cls.area_parts = [
            ("boot0", 16, pattern(6000, 10)),
            ("record", 24504, pattern(124, 11)),
            ("toc1", 32800, pattern(9000, 12)),
            ("env", geo.PARTITION_BY_NAME["env"][0], pattern(700, 13)),
        ]
        cls.area = write_area(root / "area", cls.area_parts)
        cls.with_area = root / "area.img"
        newer = root / "newer.tar"
        write_rootfs(
            newer,
            extra={
                "bin/bash": b"bash",
                "bin/lsblk": b"lsblk",
                "lib/libc-2.25.so": b"libc",
                "usr/bin/python3.7": b"python",
                "opt/klipper/start.sh": b"#!/bin/sh\npython klippy.py &\n",
                "etc/init.d/S00seed": (ROOT / "tools/rootfs/overlay/etc/init.d/S00seed").read_bytes(),
            },
            links={"usr/bin/python3": "python3.7"},
        )
        cls.newer = root / "newer.img"
        with ThreadPoolExecutor(4) as pool:
            jobs = (
                (cls.rootfs, cls.disk, None),
                (cls.rootfs, cls.again, None),
                (cls.rootfs, cls.with_area, cls.area),
                (newer, cls.newer, None),
            )
            list(pool.map(lambda j: build_disk.build_disk(j[0], cls.ota, j[1], boot_area=j[2]), jobs))
        cls.out = root / "recipe"
        cls.summary = make_recipe.make_recipe(cls.disk, cls.ota, cls.out, manifests=(cls.manifest,))

    def test_mount_points(self) -> None:
        for path, mode in (("/proc", 0o755), ("/sys", 0o755), ("/dev", 0o755), ("/tmp", 0o1777), ("/dev/shm", 0o1777)):
            self.assertEqual(inode(self.disk, path), ("directory", mode, 0, 0), path)
        for path in ("/data", "/mnt", "/run", "/root"):
            self.assertEqual(inode(self.disk, path), ("directory", 0o755, 0, 0), path)
        for path in ("/THIS_IS_NOT_YOUR_ROOT_FILESYSTEM", "/run/utmp"):
            self.assertIn("File not found", debugfs(self.disk, f"stat {path}"))

    def test_ownership(self) -> None:
        self.assertEqual(inode(self.disk, "/bin/su"), ("regular", 0o4755, 0, 0))
        self.assertEqual(inode(self.disk, "/bin/su-link"), ("regular", 0o4755, 0, 0))
        self.assertEqual(inode(self.disk, "/bin/owned"), ("regular", 0o644, 123, 45))
        self.assertEqual(inode(self.disk, "/opt/PROGRAM/software/9.9.9/firmwareExe"), ("regular", 0o775, 0, 0))

    def test_startup_program_is_installed(self) -> None:
        # The library package holds it without an execute bit in the OTA.
        self.assertEqual(inode(self.disk, "/opt/PROGRAM/ffstartup-arm"), ("regular", 0o755, 0, 0))

    def test_boot_area_is_the_only_difference(self) -> None:
        def head(path: Path) -> bytearray:
            with path.open("rb") as fh:
                return bytearray(fh.read(ROOTFS_OFFSET))

        want = head(self.disk)
        env = geo.PARTITION_BY_NAME["env"]
        want[env[0] * 512 : (env[1] + 1) * 512] = bytes(env[2])  # no rest of the generated one
        for _, sector, data in self.area_parts:
            want[sector * 512 : sector * 512 + len(data)] = data
        self.assertTrue(head(self.with_area) == want)
        self.assertEqual(want[:1920], geo.build_primary_gpt())
        self.assertEqual(want[40960 * 512 : 40960 * 512 + 1920], geo.build_primary_gpt())
        sizes = [self.disk.stat().st_size - ROOTFS_OFFSET] * 2
        digests = []
        for path, size in zip((self.disk, self.with_area), sizes):
            h = hashlib.sha256()
            with path.open("rb") as fh:
                for start, end in build_disk.fsmap.data_ranges(fh, ROOTFS_OFFSET, ROOTFS_OFFSET + size):
                    h.update(f"{start}-{end}".encode())
                    h.update(build_disk.fsmap.pread(fh, start, end - start))
            digests.append(h.digest())
        self.assertEqual(digests[0], digests[1])

    def test_boot_area_needs_a_manifest_row_per_entry(self) -> None:
        rows = [
            f"boot-area/{name}\tloader\t1\tGPL-2.0-or-later\thttps://example.org/\t{hashlib.sha256(data).hexdigest()}\n"
            for name, _, data in self.area_parts
        ]
        head = MANIFEST.replace("source\n", "source\tsha256\n")
        globbed = "boot-area/*\tloader\t1\tGPL-2.0-or-later\thttps://example.org/\t\n"
        with tempfile.TemporaryDirectory() as tmp:
            manifest, out = Path(tmp) / "m.tsv", Path(tmp) / "o"

            def make(text: str, area: Path | None) -> dict[str, object]:
                manifest.write_text(head + text, encoding="utf-8")
                return make_recipe.make_recipe(self.with_area, self.ota, out, manifests=(manifest,), boot_area=area)

            for text, area in (("", None), ("", self.area), (globbed, self.area), ("".join(rows), None), ("".join(rows[1:]), self.area)):
                with self.assertRaisesRegex(make_recipe.NotPublishable, "outside partitions"):
                    make(text, area)
                self.assertEqual(list(out.iterdir()), [])
            summary = make("".join(rows), self.area)
            self.assertFalse(summary["local_only"])
            sizes = summary["base_bytes_by_component"]
            assert isinstance(sizes, dict)
            self.assertGreater(sizes["loader"], sum(len(data) for _, _, data in self.area_parts))
            raw = gzip.decompress((out / "base.pack").read_bytes())
            for _, _, data in self.area_parts:
                self.assertIn(data, raw)
            _, bad, _ = verify_recipe.verify(self.with_area, out, self.ota, jobs=2)
            self.assertEqual(bad, {"zero": 0, "base": 0, "ota": 0})

    def test_only_the_listed_boot_area_may_be_published(self) -> None:
        rows = {e.path: e for e in make_recipe.load_manifest(make_recipe.BOOT_AREA_MANIFEST)}
        names = {"boot0", "boot0-backup", "sdmmc_arg", "optee", "optee-backup", "toc1", "toc1-backup", "env", "env-redund"}
        self.assertEqual(set(rows), {f"boot-area/{n}" for n in names})
        self.assertTrue(all(len(e.sha256) == 64 for e in rows.values()))
        boot = json.loads(component_list.HAND.read_text())["boot"]
        self.assertEqual({e.component: (e.version, e.licence) for e in rows.values()}, {n: (c["version"], c["spdx"]) for n, c in boot.items()})
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(make_recipe.NotPublishable, "outside partitions"):
                make_recipe.make_recipe(
                    self.with_area, self.ota, Path(tmp), manifests=(self.manifest, make_recipe.BOOT_AREA_MANIFEST), boot_area=self.area
                )
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_vendor_files_come_from_the_ota_to_the_last_sector(self) -> None:
        _, extents = verify_recipe.load_recipe(self.out)
        names = [*self.vendor, "uImage", "libnim.so", "nim.tar"]
        rows = verify_recipe.file_sources(self.disk, extents, names)
        self.assertGreaterEqual(len(rows), 9)
        for path, blocks, ota, base, zero in rows:
            self.assertEqual((ota + zero, base), (blocks, 0), path)
            if not path.endswith("nim.tar"):  # a tar ends in zero blocks
                self.assertEqual(ota, blocks, path)
        # 700 bytes: 2 OTA sectors, 6 zero. 5,000 bytes: 8 + 2 OTA, 6 zero.
        raw = self.ota.read_bytes()
        for name, sectors in (("run.sh", 2), ("auto_run.sh", 10)):
            off = raw.index(self.vendor[name])
            i = next(i for i, e in enumerate(extents) if e.src == "ota" and e.off <= off < e.off + e.length)
            tail = extents[i]
            self.assertEqual(tail.off + tail.length, off + sectors * 512, name)
            self.assertEqual(extents[i + 1].src, "zero", name)

    def test_pack_holds_no_vendor_bytes(self) -> None:
        self.assertFalse(self.summary["local_only"])
        raw = gzip.decompress((self.out / "base.pack").read_bytes())
        self.assertIn(pattern(9000, 1), raw)
        for name, data in self.vendor.items():
            self.assertNotIn(data[:64], raw, name)
            self.assertNotIn(data[-64:], raw, name)

    def test_unlisted_file_is_refused(self) -> None:
        with (
            tempfile.TemporaryDirectory() as tmp,
            self.assertRaisesRegex(make_recipe.NotPublishable, "rootfs:/bin/su"),
        ):
            make_recipe.make_recipe(self.disk, self.ota, Path(tmp) / "o")

    def test_verifier_accepts_the_disk_and_finds_changes(self) -> None:
        _, bad, _ = verify_recipe.verify(self.disk, self.out, self.ota, jobs=2)
        self.assertEqual(bad, {"zero": 0, "base": 0, "ota": 0})
        _, extents = verify_recipe.load_recipe(self.out)
        with tempfile.TemporaryDirectory() as tmp:
            changed = Path(tmp) / "disk.img"
            subprocess.run(["cp", "--sparse=always", str(self.disk), str(changed)], check=True, timeout=60)
            with changed.open("r+b") as fh:
                for src in ("zero", "base", "ota"):
                    ext = next(e for e in extents if e.src == src and e.start > ROOTFS_OFFSET)
                    fh.seek(ext.start + ext.length - 1)
                    byte = fh.read(1)[0]
                    fh.seek(-1, os.SEEK_CUR)
                    fh.write(bytes([byte ^ 0xFF]))
            _, bad, _ = verify_recipe.verify(changed, self.out, self.ota, jobs=2)
        self.assertEqual(bad, {"zero": 1, "base": 1, "ota": 1})

    def test_add_ons_is_a_fact_of_the_disk(self) -> None:
        old = ["glibc 2.25", "/bin/bash", "/usr/bin/python3", "/opt/klipper/start.sh that returns"]
        self.assertEqual(self.summary["add_ons_need"], old)
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "recipe"
            summary = make_recipe.make_recipe(self.newer, self.ota, out, manifests=(self.manifest,))
            self.assertEqual((summary["add_ons_need"], summary["forge_x_usb"]), ([], True))
            self.assertIs(self.summary["forge_x_usb"], False)
            for disk, made, want in ((self.disk, self.out, None), (self.newer, out, True)):
                recipe = json.loads((made / "recipe.json").read_text(encoding="utf-8"))
                self.assertEqual((recipe["version"], recipe.get("add_ons")), (2, want))
                self.assertIs(recipe.get("forge_x_usb"), want)
                self.assertEqual(recipe.get("seed"), 73720 if want else None)
                _, bad, _ = verify_recipe.verify(disk, made, self.ota, jobs=2)
                self.assertEqual(sum(bad.values()), 0)
                wrong = Path(tmp) / f"wrong-{want}"
                shutil.copytree(made, wrong)
                for field in ("add_ons", "forge_x_usb"):
                    (wrong / "recipe.json").write_text(json.dumps({**recipe, field: not want}), encoding="utf-8")
                    with self.assertRaisesRegex(ValueError, f"{field} differs"):
                        verify_recipe.verify(disk, wrong, self.ota, jobs=2)
                (wrong / "recipe.json").write_text(json.dumps({**recipe, "seed": 1}), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "seed differs"):
                    verify_recipe.verify(disk, wrong, self.ota, jobs=2)

    def test_second_build_is_identical(self) -> None:
        with ThreadPoolExecutor(2) as pool:
            first, second = pool.map(build_disk.sha256_file, (self.disk, self.again))
        self.assertEqual(first, second)


class TestRealBootAreas(unittest.TestCase):
    """AD5M_OWN_AREA is the output of tools/bootchain/own/build.sh, AD5M_STOCK_AREA that of tools/bootchain/build.sh."""

    def accepted(self, variable: str) -> tuple[set[int], set[int]]:
        path = os.environ.get(variable)
        if not path:
            self.skipTest(f"{variable} not set")
        classifier = make_recipe.Classifier(make_recipe.load_manifest(make_recipe.BOOT_AREA_MANIFEST))
        ranges = make_recipe.boot_area_ranges(Path(path), classifier)
        return {start // 512 for start, _, _ in ranges}, {sector for sector, _, _ in build_disk.load_boot_area(Path(path))}

    def test_own_area_is_accepted(self) -> None:
        accepted, every = self.accepted("AD5M_OWN_AREA")
        self.assertEqual(accepted, every)

    def test_stock_area_is_refused(self) -> None:
        accepted, every = self.accepted("AD5M_STOCK_AREA")
        # The tuning record is written by tools/bootchain/bootarea.py for both.
        self.assertLessEqual(accepted, {24504})
        self.assertEqual(len(every), 7)


class TestRealInputs(unittest.TestCase):
    def test_double_build(self) -> None:
        """Set AD5M_ROOTFS and AD5M_OTA to run it; takes some minutes."""
        rootfs, ota = os.environ.get("AD5M_ROOTFS"), os.environ.get("AD5M_OTA")
        if not rootfs or not ota or not Path(rootfs).exists() or not Path(ota).exists():
            self.skipTest("AD5M_ROOTFS or AD5M_OTA is unset or missing")
        scratch = ROOT / ".scratch"
        scratch.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=scratch) as tmp:
            disks = [Path(tmp) / "a.img", Path(tmp) / "b" / "b.img"]
            with ThreadPoolExecutor(2) as pool:
                list(pool.map(lambda d: build_disk.build_disk(Path(rootfs), Path(ota), d), disks))
                hashes = list(pool.map(build_disk.sha256_file, disks))
        print(f"double build: {hashes[0]} {hashes[1]}", file=sys.stderr)
        self.assertEqual(hashes[0], hashes[1])


class RootfsDownload(unittest.TestCase):
    """tools/rootfs/build.sh against a server that ends each answer early."""

    BODY = bytes(range(256)) * 256

    def fetch(self, body: bytes, piece: int, ranges: bool = True, part: bytes = b"", missing: bool = False, busy: int = -1) -> tuple[int, bytes | None, list[str | None]]:
        asked: list[str | None] = []

        class Server(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                want = self.headers.get("Range")
                asked.append(want)
                start = int(want[6:-1]) if want and ranges else 0
                rest = body[start:]
                if len(asked) == busy:
                    self.send_error(503)
                    return
                self.send_response(404 if missing else 200 if start == 0 else 206 if rest else 416)
                if start and rest:
                    self.send_header("Content-Range", f"bytes {start}-{len(body) - 1}/{len(body)}")
                self.send_header("Content-Length", str(len(rest)))
                self.end_headers()
                self.wfile.write(rest[:piece])

            def log_message(self, format: str, *args: object) -> None:
                pass

        script = (ROOT / "tools/rootfs/build.sh").read_text()
        function = script[script.index("download() {") : script.index("\n}\n", script.index("download() {")) + 3]
        with tempfile.TemporaryDirectory() as tmp, HTTPServer(("127.0.0.1", 0), Server) as server:
            Thread(target=server.serve_forever, daemon=True).start()
            out = Path(tmp) / "file"
            if part:
                Path(f"{out}.part").write_bytes(part)
            url = f"http://127.0.0.1:{server.server_port}/file"
            cmd = ["bash", "-euc", f'{function}\ndownload "$@"', "-", url, str(out), hashlib.sha256(self.BODY).hexdigest()]
            env = {k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy")} | {"RETRY_S": "0"}
            code = subprocess.run(cmd, env=env, capture_output=True, timeout=60, check=False).returncode
            server.shutdown()
            return code, out.read_bytes() if out.exists() else None, asked

    def test_goes_on_where_it_ended(self) -> None:
        third = len(self.BODY) // 3 + 1
        self.assertEqual(self.fetch(self.BODY, third), (0, self.BODY, [None, f"bytes={third}-", f"bytes={2 * third}-"]))

    def test_a_busy_server_costs_nothing_of_the_part(self) -> None:
        half = len(self.BODY) // 2
        self.assertEqual(self.fetch(self.BODY, half, busy=2), (0, self.BODY, [None, f"bytes={half}-", f"bytes={half}-"]))

    def test_takes_the_part_of_an_earlier_run(self) -> None:
        self.assertEqual(self.fetch(self.BODY, 1 << 20, part=self.BODY[:1000]), (0, self.BODY, ["bytes=1000-"]))
        self.assertEqual(self.fetch(self.BODY, 1 << 20, part=self.BODY)[:2], (0, self.BODY))

    def test_starts_again_where_going_on_is_no_use(self) -> None:
        code, got, asked = self.fetch(self.BODY, 1 << 20, ranges=False, part=self.BODY[:1000])
        self.assertEqual((code, got, len(asked)), (0, self.BODY, 2))
        code, got, asked = self.fetch(self.BODY, 1 << 20, part=b"another file")
        self.assertEqual((code, got, asked[1]), (0, self.BODY, None))

    def test_gives_up(self) -> None:
        self.assertEqual(self.fetch(b"wrong" * 100, 1 << 20), (1, None, [None] * 5))
        self.assertEqual(self.fetch(b"no such file", 1 << 20, missing=True), (1, None, [None] * 5))


if __name__ == "__main__":
    unittest.main()
