#!/usr/bin/env python3
"""Write manifest.tsv and components.json: where every file comes from.

manifest.tsv has the columns of tools/image/README.md: path, component,
version, licence, source. components.json has the rest of the evidence: archive
hashes, bundled code, licence texts, patches.

Run it after a change of versions or packages, then read the difference. The
build does not run it: compose.py only checks the tree against the result.

usage: make_manifest.py --work WORKDIR --paths LIST
LIST is the output of `compose.py --list-only`.
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
OWN_URL = "https://github.com/maci0/ad5m-emulator"
PY = "opt/Python-3.7.11"
SITE = f"{PY}/lib/python3.7/site-packages"

# First match wins, so narrow globs come first.
GLOBS: list[tuple[str, str]] = [
    ("dev/console", "ad5m-emulator"),
    ("dev/null", "ad5m-emulator"),
    ("init", "ad5m-emulator"),
    ("etc/fstab", "ad5m-emulator"),
    ("etc/adb_conf.sh", "ad5m-emulator"),
    ("etc/rtl_hostapd_2G.conf", "ad5m-emulator"),
    ("opt/config/Adventurer5M.json", "ad5m-emulator"),
    ("etc/init.d/S00seed", "ad5m-emulator"),
    ("etc/init.d/S05devdirs", "ad5m-emulator"),
    ("etc/fw_env.config", "ad5m-emulator"),
    ("opt/uboot/fw_env.config", "ad5m-emulator"),
    ("opt/klipper/start.sh", "ad5m-emulator"),
    ("opt/klipper/usb_map.sh", "ad5m-emulator"),
    ("opt/tslib-1.12/etc/*", "ad5m-emulator"),
    ("opt/mjpg-streamer/www/*", "ad5m-emulator"),
    ("opt/klipper/*", "klipper"),
    ("opt/qt-4.8.6/lib/fonts/*", "wqy-microhei"),
    ("opt/qt-4.8.6/*", "qt"),
    ("opt/tslib-1.12/*", "tslib"),
    ("opt/openssl-1.0.2d/*", "openssl-1.0.2d"),
    ("opt/cloud/curl-7.55.1-https/*", "curl"),
    ("opt/cloud/boost/*", "boost"),
    ("opt/cloud/socketio/*", "socketio"),
    ("opt/x264/*", "x264"),
    ("opt/ffmpeg-4.0.2/*", "ffmpeg"),
    ("opt/mjpg-streamer/*", "mjpg-streamer"),
    ("opt/libffi-3.4.4/*", "libffi"),
    (f"{SITE}/numpy*/*", "numpy"),
    (f"{SITE}/greenlet*/*", "greenlet"),
    (f"{SITE}/jinja2/*", "jinja2"),
    (f"{SITE}/Jinja2*/*", "jinja2"),
    (f"{SITE}/markupsafe/*", "markupsafe"),
    (f"{SITE}/MarkupSafe*/*", "markupsafe"),
    (f"{SITE}/serial/*", "pyserial"),
    (f"{SITE}/pyserial*/*", "pyserial"),
    (f"{SITE}/pycparser*/*", "pycparser"),
    (f"{SITE}/cffi*/*", "cffi"),
    (f"{SITE}/*cffi*", "cffi"),
    (f"{PY}/*", "python"),
    ("usr/lib/libpython3.7m.so.1.0", "python"),
    ("usr/bin/python", "python"),
    ("usr/bin/python3", "python"),
    ("bin/bash", "bash"),
    ("lib/ld-*", "glibc"),
    ("lib/*-2.25.so", "glibc"),
    ("usr/lib/libssl.so.1.1", "openssl-1.1.1w"),
    ("usr/lib/libcrypto.so.1.1", "openssl-1.1.1w"),
    ("lib/libgcc_s.so.1", "gcc-runtime"),
    ("usr/lib/libatomic.so.1", "gcc-runtime"),
    ("usr/lib/libstdc++.so.6*", "gcc-runtime"),
]
# Code of other projects inside a component's own files.
CONTAINS: dict[str, list[str]] = {
    "qt": [
        "FreeType (FTL)",
        "libjpeg (IJG)",
        "libpng (Libpng)",
        "zlib (Zlib)",
        "HarfBuzz (MIT)",
        "SHA-1 and MD5 (public domain)",
    ],
    "python": ["zlib 1.3.1 (Zlib)", "Expat (MIT)", "libmpdec (BSD-2-Clause)"],
    "socketio": [
        "websocketpp (BSD-3-Clause)",
        "rapidjson (MIT)",
        "Boost.Asio (BSL-1.0)",
    ],
    "numpy": [
        "lapack_lite (BSD-3-Clause)",
        "Random123, PCG64, SFC64, MT19937 (MIT, BSD-3-Clause)",
        "PocketFFT (BSD-3-Clause)",
    ],
}
BUILT_FROM: dict[str, list[str]] = {
    "python": ["zlib"],
    "socketio": ["websocketpp", "rapidjson", "boost"],
}
# Texts to install below /usr/share/licenses. The pattern is searched in the
# archive, below its top directory.
TEXTS: dict[str, str] = {
    "qt": r"(LICENSE\.LGPL|LGPL_EXCEPTION\.txt|src/3rdparty/(freetype/docs/FTL\.TXT|libjpeg/README|libpng/LICENSE|harfbuzz/COPYING))",
    "openssl-1.0.2d": r"LICENSE",
    "openssl-1.1.1w": r"LICENSE",
    "boost": r"LICENSE_1_0\.txt",
    "ffmpeg": r"(LICENSE\.md|COPYING\.GPLv2)",
    "mjpg-streamer": r"mjpg-streamer-experimental/LICENSE",
    "python": r"(LICENSE|Modules/expat/COPYING)",
    "zlib": r"LICENSE",
    "wqy-microhei": r"(LICENSE_Apache2|LICENSE_GPLv3|AUTHORS|README)(\.txt)?",
    "numpy": r"(LICENSE\.txt|numpy/linalg/lapack_lite/LICENSE\.txt|numpy/random/LICENSE\.md|numpy/random/src/[a-z0-9]+/LICENSE\.md)",
    "gcc-runtime": r"COPYING(3|\.RUNTIME)",
    "glibc": r"(COPYING|COPYING\.LIB|LICENSES)",
    "greenlet": r"LICENSE(\.PSF)?",
}
DEFAULT_TEXT = r"(COPYING|LICENSE|license)(\.txt|\.rst)?"
# Buildroot names its licences with SPDX identifiers and free text.
SPDX_FIX: dict[str, str] = {
    "Public domain": "LicenseRef-public-domain",
    "MIT-like with advertising clause": "LicenseRef-MIT-advertising",
    "GPL-2.0": "GPL-2.0-only",
    "GPL-2.0+": "GPL-2.0-or-later",
    "LGPL-2.1+": "LGPL-2.1-or-later",
}
# Buildroot gives the licence of the package. fw_printenv also has
# lib/linux_string.c, from Linux without "or later", and lib/crc32.c of zlib.
SPDX_FILES = {"uboot-tools": "GPL-2.0-only AND Zlib"}
BUSYBOX = {"bin/busybox", "usr/share/udhcpc/default.script"}
COLUMNS = ("path", "component", "version", "licence", "source")
# Changes to upstream code, all in public places.
PATCHES = [
    {
        "applies_to": "socketio",
        "path": "tools/rootfs/stage-opt.sh",
        "change": "namespace sio renamed to ssio and emit to io_emit",
        "url": OWN_URL,
    },
    {
        "applies_to": "qt",
        "path": "tools/rootfs/patches/qt/0001-premultiplied-screen.patch",
        "change": "a screen with 8 alpha bits has a premultiplied format",
        "url": OWN_URL,
    },
    {
        "applies_to": "klipper",
        "path": "tools/rootfs/patches/klipper/0001-move-like-the-factory.patch",
        "change": "lookahead time 0.5 s, no driver checks when a motor is enabled",
        "url": OWN_URL,
    },
    {
        "applies_to": "busybox",
        "path": "tools/rootfs/patches/busybox/0001-touch-carry-seconds-over.patch",
        "change": "touch -d accepts more than 60 seconds and carries them over",
        "url": OWN_URL,
    },
    {
        "applies_to": "gcc-runtime: libstdc++.so.6.0.20",
        "path": "tools/rootfs/compose.py",
        "change": "build directory in one assert message replaced by slashes",
        "url": OWN_URL,
    },
    {
        "applies_to": "Buildroot packages",
        "path": "package/*/*.patch",
        "url": "https://gitlab.com/buildroot.org/buildroot/-/tree/cd8011d7c9965e1bcfc9c18d4272943f9c333b68",
    },
]


def buildroot_components(work: Path) -> dict[str, dict[str, object]]:
    """Read the package table that `make legal-info` writes."""
    info = work / "br-out/legal-info"
    sums = {
        name: digest
        for digest, name in (
            line.split(None, 1)
            for line in (info / "legal-info.sha256").read_text().splitlines()
        )
    }
    found: dict[str, dict[str, object]] = {}
    with (info / "manifest.csv").open(newline="", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            name, version, archive = (
                row["PACKAGE"],
                row["VERSION"],
                row["SOURCE ARCHIVE"],
            )
            if archive in ("", "not saved"):
                continue
            digest = next(
                (
                    d
                    for f, d in sums.items()
                    if f.strip() == f"sources/{name}-{version}/{archive}"
                ),
                "",
            )
            spdx = " AND ".join(
                SPDX_FIX.get(p.strip(), p.strip())
                for p in re.sub(r"\([^)]*\)", "", row["LICENSE"]).split(",")
            )
            found[name] = {
                "version": version,
                "spdx": SPDX_FILES.get(name, spdx),
                "source": {
                    "url": row["SOURCE SITE"].rstrip("/") + "/" + archive,
                    "sha256": digest,
                },
                "licence_dir": f"{name}-{version}",
            }
            patches = sorted(
                p.name
                for p in (info / "sources" / f"{name}-{version}").glob("*.patch")
                # Ours are listed in PATCHES.
                if not (HERE / "patches" / name / p.name).is_file()
            )
            if patches:
                found[name]["buildroot_patches"] = patches
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--paths", type=Path, required=True)
    args = parser.parse_args()
    sys.path.insert(0, str(HERE))
    from compose import Rules

    components: dict[str, dict[str, object]] = {
        "ad5m-emulator": {
            "version": "in-tree",
            "spdx": "GPL-2.0-or-later",
            "source": {"url": OWN_URL, "path": "tools/rootfs/overlay"},
        },
    }
    for line in (HERE / "sources.tsv").read_text(encoding="utf-8").splitlines():
        if line and not line.startswith("#"):
            name, version, spdx, file, digest, url = line.split("\t")[:6]
            if name.startswith("linaro-gcc") or name == "cython":  # build tools
                continue
            entry: dict[str, object] = {
                "version": version,
                "spdx": spdx,
                "source": {"url": url, "sha256": digest, "file": file},
            }
            entry["licence_texts"] = TEXTS.get(name, DEFAULT_TEXT)
            if name in CONTAINS:
                entry["contains"] = CONTAINS[name]
            if name in BUILT_FROM:
                entry["built_from"] = BUILT_FROM[name]
            components[name] = entry
    system = buildroot_components(args.work)
    components["buildroot"] = {
        "version": "2026.08.2",
        "spdx": "GPL-2.0-or-later",
        "source": {
            "url": "https://gitlab.com/buildroot.org/buildroot/-/archive/2026.08.2/buildroot-2026.08.2.tar.gz",
            "sha256": "9e92f7761a01c59cec6753b243af52a8003b6ed1302a678dc4810d9255366c57",
            "commit": "cd8011d7c9965e1bcfc9c18d4272943f9c333b68",
        },
        "licence_dir": "buildroot",
    }

    owner: dict[str, str] = {}
    for line in (
        (args.work / "br-out/build/packages-file-list.txt").read_text().splitlines()
    ):
        package, path = line.split(",", 1)
        owner[path.removeprefix("./")] = package
    rules = [{"path": g, "component": c} for g, c in GLOBS]
    globs = Rules(GLOBS)
    tree = args.work / "rootfs/tree"  # left by --list-only
    unknown = []
    used: set[str] = {c for _, c in GLOBS} | {"zlib", "websocketpp", "rapidjson"}
    zoneinfo = False
    for path in args.paths.read_text().splitlines():
        if path.startswith("usr/share/licenses/") or globs.find(path):
            continue
        if path.startswith("usr/share/zoneinfo/"):
            zoneinfo = True
            continue
        package = owner.get(path, "")
        # Buildroot's list forgets files that a package installs again.
        link = tree / path
        if not package and (
            path in BUSYBOX or (link.is_symlink() and link.readlink().name == "busybox")
        ):
            package = "busybox"
        if path == "lib/udev/hwdb.bin":  # compiled from eudev's hwdb.d
            package = "eudev"
        if path == "etc/inittab":  # package/busybox/inittab of Buildroot
            package = "buildroot"
        if package.startswith("toolchain"):
            package = "glibc"
        elif package.startswith(
            ("skeleton", "initscripts", "ifupdown-scripts", "urandom-scripts")
        ) or (
            not package
            and path.startswith(
                (
                    "dev/",
                    "etc/",
                    "var/",
                    "lib32",
                    "usr/lib32",
                    "linuxrc",
                    "usr/lib/os-release",
                )
            )
        ):
            package = "buildroot"
        if package in system:
            components[package] = system[package]
        if package not in components:
            unknown.append(f"{path} ({package or 'no package'})")
            continue
        used.add(package)
        rules.append({"path": path, "component": package})
    if zoneinfo:
        name = "tzdata" if "tzdata" in system else "zoneinfo"
        components[name] = system[name]
        used.add(name)
        rules.append({"path": "usr/share/zoneinfo/*", "component": name})
    if unknown:
        raise SystemExit("no component for:\n  " + "\n  ".join(unknown))
    for name in sorted(used):
        rules.append({"path": f"usr/share/licenses/{name}/*", "component": name})
    components = {k: v for k, v in sorted(components.items()) if k in used}
    data = {"components": components, "patches": PATCHES}
    (HERE / "components.json").write_text(
        json.dumps(data, indent=1, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    rows = [COLUMNS]
    for rule in rules:
        entry = components[rule["component"]]
        source = entry["source"]
        assert isinstance(source, dict)
        rows.append(
            (
                rule["path"],
                rule["component"],
                str(entry["version"]),
                str(entry["spdx"]),
                str(source["url"]),
            )
        )
    (HERE / "manifest.tsv").write_text(
        "".join("\t".join(r) + "\n" for r in rows), encoding="utf-8"
    )
    print(f"{len(components)} components, {len(rules)} rules")
    return 0


if __name__ == "__main__":
    sys.exit(main())
