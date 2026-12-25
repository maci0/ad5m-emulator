"""The U-Boot source archive that may be published. AD5M_BOOT_CACHE/downloads
with uboot-src.zip adds the checks on the real archive."""

import hashlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("own_source", ROOT / "tools/bootchain/own/source.py")
assert SPEC and SPEC.loader
source = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(source)
CACHE = Path(os.environ.get("AD5M_BOOT_CACHE", Path.home() / ".cache/ad5m-emulator/bootchain"))
ORIGINAL = CACHE / "downloads" / source.ORIGIN
OPTEE = CACHE / "downloads/optee-src.tar.gz"
DECOMP = CACHE / "ad5m-decomp-ae6640a3bdf45433b723dfb6fa3a4b0652950b20"
TABLE = "# note\npath\treason\nlib/x/\tdirectory\na.bin\tone file\n"


class Build(unittest.TestCase):
    def test_missing_tools_are_named_before_a_download(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tools = Path(tmp, "bin")
            tools.mkdir()
            bash = shutil.which("bash")
            assert bash
            for name in ("bzip2", "cc", "curl", "dtc", "make", "patch", "python3"):
                (tools / name).symlink_to("/bin/true")
            (tools / "dirname").symlink_to(shutil.which("dirname") or "")
            made = [Path(tmp, "out"), Path(tmp, "cache")]
            run = subprocess.run(
                [bash, ROOT / "tools/bootchain/own/build.sh", made[0]],
                env={"PATH": str(tools), "AD5M_BOOT_CACHE": str(made[1])},
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            self.assertEqual((run.returncode, run.stderr), (1, "not installed: xxd xz\n"))
            self.assertFalse(any(p.exists() for p in made))


class Source(unittest.TestCase):
    def test_problems_are_found(self) -> None:
        for data in (
            b"\x7fELF\1\1\1",
            b"!<arch>\nx\0",
            b"text\0text",
            b" * This program is the proprietary software of\n * Realtek",
            b"/* only under the authorized\n * license from Realtek */",
            b"// SPDX-License-Identifier: Intel",
            b"use in binary form, without\n * modification, are permitted",
            b"PROPRIETARY AND CONFIDENTIAL",
            b"# may not be\n# distributed",
        ):
            self.assertIsNotNone(source.problem(data), data)
        for data in (
            b"/* SPDX-License-Identifier: GPL-2.0+ */\n\tint a;\f\x1b",
            b"Redistribution and use in source and binary forms, with or without modification, are permitted",
            "/* 版 */".encode("gbk"),
        ):
            self.assertIsNone(source.problem(data), data)

    def test_cut_and_write(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            archive, out, again = (Path(tmp) / n for n in ("in.zip", "a.tar.bz2", "b.tar.bz2"))
            with zipfile.ZipFile(archive, "w") as z:
                for name in ("lib/x/1.c", "lib/xy.c", "a.bin", "run.sh"):
                    info = zipfile.ZipInfo(f"top/{name}")
                    info.external_attr = (0o100755 if name == "run.sh" else 0o100664) << 16
                    z.writestr(info, name)
                info = zipfile.ZipInfo("top/link")
                info.external_attr = 0o120777 << 16
                z.writestr(info, "run.sh")
            files = source.read(archive)
            for path in (out, again):
                source.write(source.cut(files, TABLE), path)
            self.assertEqual(out.read_bytes(), again.read_bytes())
            back = source.read(out)
            self.assertEqual(set(back), {"lib/xy.c", "run.sh", "link", "REMOVED.tsv"})
            self.assertEqual(back["run.sh"], (0o755, b"run.sh"))
            self.assertEqual(back["link"], (source.LINK, b"run.sh"))
            removed = back["REMOVED.tsv"][1].decode().splitlines()[2:]
            self.assertEqual([r.split("\t")[0] for r in removed], ["lib/x/1.c", "a.bin"])
            self.assertIn(hashlib.sha256(b"a.bin").hexdigest(), removed[1])
            with self.assertRaisesRegex(ValueError, "gone.c: not in the archive"):
                source.cut(files, TABLE + "gone.c\tx\n")

    def test_another_original_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "x.zip").write_bytes(b"x")
            with self.assertRaisesRegex(ValueError, "is not uboot-src.zip"):
                source.main([f"{tmp}/x.zip", f"{tmp}/out"])
            self.assertFalse(Path(tmp, "out").exists())

    @unittest.skipUnless(ORIGINAL.is_file(), f"no {ORIGINAL}")
    def test_real_archive(self) -> None:
        files = source.read(ORIGINAL)
        found = source.find(files)
        # Control: the search finds what is known to be there.
        for name in (
            "drivers/video/sunxi/disp2/hdmi/libhdmi_sun8iw11",
            "drivers/net/rtl8363_nb/acl.c",
            "drivers/usb/host/xhci-rcar-r8a779x_usb3_v3.h",
            "tools/binman/test/bss_data",
        ):
            self.assertIn(name, found)
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out.tar.bz2"
            self.assertEqual(source.main([str(ORIGINAL), str(out)]), 0)
            row = next(r for r in (ROOT / "tools/bootchain/sources.tsv").read_text().splitlines() if f"\t{source.TOP}.tar.bz2\t" in r)
            self.assertEqual(hashlib.sha256(out.read_bytes()).hexdigest(), row.split("\t")[0])
            with tarfile.open(fileobj=io.BytesIO(out.read_bytes())) as tar:
                names = {m.name.partition("/")[2] for m in tar}
        self.assertEqual(names - set(files), {"REMOVED.tsv"})
        self.assertFalse(names & (set(found) - set(source.REVIEWED)))

    @unittest.skipUnless(OPTEE.is_file() and DECOMP.is_dir(), "no source of OP-TEE in the cache")
    def test_optee_archive(self) -> None:
        """The licence page names the archive that optee_source.py makes."""
        listed = json.loads((ROOT / "tools/image/licence-sources.json").read_text())["boot"]["optee"]["source"]
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / listed["file"]
            command = [sys.executable, ROOT / "tools/bootchain/own/optee_source.py", OPTEE, DECOMP, out]
            subprocess.run(command, check=True, timeout=60)
            self.assertEqual(hashlib.sha256(out.read_bytes()).hexdigest(), listed["sha256"])
            names = set(source.read(out))
        self.assertIn("optee_os/LICENSE", names)
        self.assertIn("ad5m-decomp/vendor/optee/standby-src/runtime/COPYING", names)


if __name__ == "__main__":
    unittest.main()
