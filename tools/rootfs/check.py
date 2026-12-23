#!/usr/bin/env python3
"""Acceptance checks on the composed root filesystem.

usage: check.py STEP... --out DIR --ota TGZ [--ota TGZ] [--dump DIR] [--src DIR]

steps:
  lay       unpack rootfs.tar and lay the OTA over it in DIR/laid
  libs      ld.so --list and symbol resolution of every dynamic program
  commands  every command named by the boot scripts exists
  paths     files named by the U-Boot environment, env.cfg and the strings of
            all OTA programs exist, if the factory system has them
  runs      core programs start under qemu-arm
  klippy    klippy reads its configuration and tries the serial ports
  hashes    list files identical to a vendor OTA or the factory dump
  blocks    list files that share 4 KiB blocks with vendor packages, for the
            allowlist of tools/verify (a report, never a failure)
  strings   no home directory of a build machine in any file

lay, libs, commands and paths run once per --ota; run the lay step before the others.
runs and klippy use the last one laid. The OTA and the dump are only read. DIR/laid holds vendor files: it must stay
in a scratch directory.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import zipfile
from collections import Counter
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path

HERE = Path(__file__).resolve().parent
QEMU = shutil.which("qemu-arm-static") or "qemu-arm-static"
NUMPY = "opt/Python-3.7.11/lib/python3.7/site-packages/numpy"
LD = "/lib/ld-linux.so.3"
OPT = "/opt"
# LD_LIBRARY_PATH of env.cfg in the OTA's library package.
LIB_PATH: str = ":".join(
    f"{OPT}/{d}/lib"
    for d in (
        "nim", "libffi-3.4.4", "cloud/curl-7.55.1-https", "cloud/jsoncpp", "cloud/boost", "cloud/socketio",
        "openssl-1.0.2d", "ffmpeg-4.0.2", "mjpg-streamer", "x264", "tslib-1.12", "qt-4.8.6",
    )
)  # fmt: skip
PY_PATH = f"{OPT}/Python-3.7.11/lib:{OPT}/libffi-3.4.4/lib:{OPT}/openssl-1.0.2d/lib"
PATHS = (
    "bin",
    "sbin",
    "usr/bin",
    "usr/sbin",
    "opt/cloud/curl-7.55.1-https/bin",
    "opt/openssl-1.0.2d/bin",
    "opt/tslib-1.12/bin",
    "opt/ffmpeg-4.0.2/bin",
    "opt/mjpg-streamer/bin",
)
SHELL_WORDS = {
    "[",
    "cd",
    "echo",
    "exit",
    "export",
    "set",
    "trap",
    "continue",
    "break",
    "test",
    "return",
    "read",
    ".",
    "unset",
    "shift",
    "wait",
    "local",
    "exec",
    "eval",
    "true",
    "false",
    ":",
    "source",
    "umask",
    "printf",
    "kill",
}


def target(
    laid: Path, argv: list[str], env: dict[str, str] | None = None, timeout: int = 30
) -> subprocess.CompletedProcess[str]:
    """Run a target program under qemu-arm with the laid tree as root.

    Group 5 is tty: openpty() wants its terminals in that group, as the devpts
    mount of S05devdirs sets it.
    """
    binds: list[str] = [
        "--bind",
        str(laid),
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
        "--ro-bind",
        QEMU,
        "/tmp/qemu",
    ]
    sets = [a for k, v in (env or {}).items() for a in ("-E", f"{k}={v}")]
    return subprocess.run(
        ["bwrap", "--unshare-all", "--uid", "0", "--gid", "5", "--die-with-parent", "--clearenv", *binds, "/tmp/qemu", *sets, *argv],
        capture_output=True, text=True, errors="replace", timeout=timeout, check=False,
    )  # fmt: skip


def members(data: bytes) -> Iterator[tuple[str, int, bytes]]:
    """Yield the regular files of a tar, whatever its compression."""
    with tarfile.open(fileobj=io.BytesIO(data)) as tf:
        for m in tf:
            fh = tf.extractfile(m) if m.isreg() else None
            if fh is not None:
                yield m.name.removeprefix("./"), m.mode, fh.read()


def put(root: Path, rel: str, data: bytes, mode: int) -> None:
    path = root / rel
    if not path.parent.resolve().is_relative_to(root) or ".." in Path(rel).parts:
        raise SystemExit(f"check: {rel} leaves the tree")
    path.parent.mkdir(parents=True, exist_ok=True)
    if os.path.lexists(path):
        path.unlink()
    path.write_bytes(data)
    path.chmod(mode | 0o600)


def laid_dir(args: argparse.Namespace, ota: Path) -> Path:
    return args.out / "laid" / ota.stem


def step_lay(args: argparse.Namespace, ota: Path) -> bool:
    laid = laid_dir(args, ota)
    shutil.rmtree(laid, ignore_errors=True)
    laid.mkdir(parents=True)
    laid = laid.resolve()
    with tarfile.open(args.out / "rootfs.tar") as tf:
        tf.extractall(laid, members=[m for m in tf if not m.isdev()], filter="tar")
    for name, mode, data in members(ota.read_bytes()):
        part, _, rest = name.partition("-")
        if name in ("inittab", "boot.img", "mencoder"):
            put(laid, {"inittab": "etc/inittab"}.get(name, f"opt/{name}"), data, mode)
        if part not in (
            "control",
            "kernel",
            "software",
            "library",
        ) or not rest.endswith(".tar.xz"):
            continue
        base = f"opt/PROGRAM/{part}/{rest.removesuffix('.tar.xz')}"
        for sub, submode, blob in members(data):
            put(laid, f"{base}/{sub}", blob, submode)
            # Destinations of the run.sh in each package. ffstartup-arm is
            # meant to be copied, but run.sh tests for a wrong name.
            dest = {
                "rcS": "etc/init.d/rcS", "8821cu.ko": "lib/modules/8821cu.ko", "udhcpd.conf": "etc/udhcpd.conf",
                "auto_run.sh": "opt/auto_run.sh", "network/iwlist": "sbin/iwlist", "zip": "bin/zip", "ntpclient": "opt/ntpclient",
                "network/wifi_reconnect": "bin/wifi_reconnect", "create-rsa.sh": "bin/create-rsa.sh",
                "ffstartup.cfg": "opt/PROGRAM/ffstartup.cfg", "ffstartup-arm": "opt/PROGRAM/ffstartup-arm",
            }.get(sub)  # fmt: skip
            if dest:
                put(laid, dest, blob, submode | 0o111)
            if sub == "nim.tar":
                for lib, libmode, code in members(blob):
                    put(laid, f"opt/{lib}", code, libmode)
    for name in ("ssl", "crypto"):  # rcS makes these links
        (laid / f"usr/lib/lib{name}.so.1.0.0").symlink_to(f"/usr/lib/lib{name}.so.1.1")
    print(f"laid {ota.name} over the tree")
    return True


def elf_files(root: Path) -> list[str]:
    found = []
    for folder, _, files in os.walk(root):
        for name in files:
            path = Path(folder) / name
            if path.is_symlink() or not path.is_file():
                continue
            with path.open("rb") as fh:
                head = fh.read(20)
            if (
                head[:4] == b"\x7fELF"
                and head[18:20] == b"\x28\x00"
                and head[16] in (2, 3)
            ):
                found.append("/" + str(path.relative_to(root)))
    return sorted(found)


def step_libs(args: argparse.Namespace, ota: Path) -> bool:
    laid = laid_dir(args, ota)
    ours = {"/" + p for p in json.loads((args.out / "files.json").read_text())}

    def probe(rel: str) -> tuple[str, str, list[str]]:
        head = subprocess.run(
            ["readelf", "-dW", str(laid / rel[1:])],
            capture_output=True,
            text=True,
            check=False,
        ).stdout
        if "(NEEDED)" not in head:
            return rel, "static", []
        env: dict[str, str] = {
            "LD_LIBRARY_PATH": PY_PATH if "Python" in rel else LIB_PATH
        }
        with (laid / rel[1:]).open("rb") as fh:
            fixed = fh.read(17)[16] == 2
        # ld.so crashes under qemu-user when it loads a program with a fixed
        # address itself, the one of the factory image included. Such a program
        # is started with the variable that ldd uses.
        start = [rel] if fixed else [LD, rel]
        listed = target(
            laid,
            start if fixed else [LD, "--list", rel],
            {**env, "LD_TRACE_LOADED_OBJECTS": "1"} if fixed else env,
        )
        bound = target(
            laid,
            start,
            {**env, "LD_TRACE_LOADED_OBJECTS": "1", "LD_WARN": "1", "LD_BIND_NOW": "1"},
        )
        lines = (
            listed.stdout.splitlines()
            + listed.stderr.splitlines()
            + bound.stdout.splitlines()
            + bound.stderr.splitlines()
        )
        bad = sorted(
            {
                s.strip()
                for s in lines
                if re.search(r"not found|undefined symbol|error|cannot", s)
            }
        )
        if listed.returncode or bound.returncode:
            bad.append(f"exit {listed.returncode}/{bound.returncode}")
        return rel, "dynamic", bad

    files = elf_files(laid)
    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(probe, files))
    dynamic = [r for r in results if r[1] == "dynamic"]
    vendor = [r for r in dynamic if r[0] not in ours]
    broken = [r for r in dynamic if r[2]]
    # Extension modules and plugins take symbols from the program that loads
    # them and from its libraries, so those are looked up there.
    python = [
        f"{OPT}/Python-3.7.11/lib/libpython3.7m.so.1.0",
        f"{OPT}/Python-3.7.11/bin/python3.7",
        "/lib/libpthread.so.0",
    ]
    loaders = {
        "/Python-3.7.11/": python,
        "/klippy/": python,
        "/ts/": [f"{OPT}/tslib-1.12/lib/libts.so.0"],
        "/mjpg-streamer/": [
            f"{OPT}/mjpg-streamer/mjpg_streamer",
            "/lib/libpthread.so.0",
        ],
    }
    unexplained = []
    for rel, _, bad in broken:
        hosts = next((h for k, h in loaders.items() if k in rel), [])
        names = [m[1] for s in bad if (m := re.search(r"undefined symbol: (\w+)", s))]
        table = ""
        for host in hosts:
            table += subprocess.run(
                ["readelf", "--dyn-syms", "-W", str((laid / host[1:]).resolve())],
                capture_output=True,
                text=True,
                check=False,
            ).stdout
        defined = {
            f[7].split("@")[0]
            for line in table.splitlines()
            if len(f := line.split()) > 7 and f[6] != "UND"
        }
        if names and len(names) == len(bad) and defined >= set(names):
            print(f"  {rel}: {len(names)} symbols come from {', '.join(hosts)}")
            continue
        unexplained.append(rel)
        print(f"FAIL {rel}")
        for s in bad[:8]:
            print(f"       {s}")
    print(
        f"{len(files)} ARM files: {len(dynamic)} dynamic ({len(vendor)} from the OTA), {len(files) - len(dynamic)} static or without NEEDED"
    )
    for rel, _, bad in vendor:
        print(f"  {'FAIL' if bad else 'ok  '} {rel}")
    return not unexplained


def script_commands(path: Path) -> set[str]:
    """Return the command names of a script, from ast-grep's bash parser."""
    out = subprocess.run(
        ["ast-grep", "scan", "--json=compact", "--stdin", "--inline-rules", "{id: c, language: bash, rule: {kind: command_name}}"],
        input=path.read_text(errors="replace"), capture_output=True, text=True, check=True,
    )  # fmt: skip
    return {m["text"].strip("\"'") for m in json.loads(out.stdout or "[]")}


def step_commands(args: argparse.Namespace, ota: Path) -> bool:
    laid = laid_dir(args, ota)
    named: dict[str, set[str]] = {}

    def add(word: str, where: str) -> None:
        if word and word not in SHELL_WORDS and "$" not in word and "`" not in word:
            named.setdefault(word, set()).add(where)

    scripts = [
        laid / "etc/init.d/rcS",
        laid / "etc/init.d/rcK",
        laid / "opt/auto_run.sh",
        laid / "bin/wifi_reconnect",
        laid / "bin/create-rsa.sh",
        laid / "opt/klipper/start.sh",
    ]
    scripts += sorted((laid / "opt/PROGRAM").glob("*/*/run.sh"))
    init = laid / "opt/flashforge_init.sh"
    for name, _, data in members(ota.read_bytes()):
        if name == "flashforge_init.sh":
            init.write_bytes(data)
    scripts.append(init)
    functions: set[str] = set()
    for script in scripts:
        functions |= set(
            re.findall(
                r"^\s*(?:function\s+)?(\w+)\s*\(\)",
                script.read_text(errors="replace"),
                re.MULTILINE,
            )
        )
        for word in script_commands(script):
            add(word, script.name)
    init.unlink()
    for line in (laid / "etc/inittab").read_text().splitlines():
        if line and not line.startswith("#"):
            add(line.split(":", 3)[3].split()[0], "inittab")
    for word in (
        "busybox",
        "udevd",
        "fsck.ext4",
        "fsck.vfat",
        "mkfs.ext4",
        "tinymix",
        "wpa_supplicant",
        "wpa_cli",
        "hostapd",
        "udhcpc",
        "udhcpd",
        "ffmpeg",
        "mjpg_streamer",
        "curl",
        "openssl",
    ):
        add(word, "task")
    # Commands inside firmwareExe: strings that start with a program name of
    # the factory root filesystem.
    if args.dump:
        known = {
            p.name
            for d in ("bin", "sbin", "usr/bin", "usr/sbin")
            for p in (args.dump / d).iterdir()
        }
        exe = next((laid / "opt/PROGRAM/software").glob("*/firmwareExe"))
        text = subprocess.run(
            ["strings", "-n", "4", str(exe)], capture_output=True, text=True, check=True
        ).stdout
        for line in text.splitlines():
            for piece in re.split(r"[;|&`]+|\$\(", line):
                words = piece.split()
                if len(words) > 1 and words[0].rsplit("/", 1)[-1] in known:
                    add(words[0], "firmwareExe")

    def exists(word: str) -> bool:
        candidates = (
            [word.lstrip("/")] if "/" in word else [f"{d}/{word}" for d in PATHS]
        )
        for rel in candidates:
            path = laid / rel
            for _ in range(8):
                if not path.is_symlink():
                    break
                link = os.readlink(path)
                path = laid / link[1:] if link.startswith("/") else path.parent / link
            if path.is_file() and os.access(path, os.X_OK):
                return True
        return False

    # Not part of the root filesystem at any time.
    expected = {
        "/etc/preinit": "absent in the factory image as well, BusyBox init logs it",
        "fsck.vfat": "absent in the factory image as well",
        "./run.sh": "script of the OTA's control package, run in its directory",
        "/data/update/flashforge_init.sh": "script of an update package",
        "/mnt/flashforge_init.sh": "script of an update package",
    }
    missing = {w: s for w, s in named.items() if w not in functions and not exists(w)}
    print(
        f"{len(named) - len(functions & set(named))} commands from {len(scripts)} scripts, inittab and firmwareExe"
    )
    print(
        "  "
        + " ".join(sorted(w for w in named if w not in functions and w not in missing))
    )
    for word, where in sorted(missing.items()):
        note = expected.get(word, "")
        if (
            args.dump
            and not note
            and "/" not in word
            and not any(os.path.lexists(args.dump / d / word) for d in PATHS)
        ):
            note = "absent in the factory image as well"
        print(
            f"  {'note' if note else 'MISSING'} {word} ({', '.join(sorted(where))}) {note}"
        )
        if note:
            expected[word] = note
    return not set(missing) - set(expected)


def resolve(root: Path, rel: str) -> Path | None:
    """Follow links inside root. Return None if the file does not exist."""
    path = root / rel.lstrip("/")
    for _ in range(8):
        if not path.is_symlink():
            return path if path.exists() else None
        link = os.readlink(path)
        path = root / link[1:] if link.startswith("/") else path.parent / link
    return None


# Named by an OTA file, present in the factory system, not in this tree.
ABSENT: dict[str, str] = {
    "/etc/MAC": "written by tools/image/build_disk.py",
    "/etc/qtenv.sh": "only in a comment of rcS",
    "/lib/firmware": "the Wi-Fi module looks here for an optional file",
    "/opt/cloud/jsoncpp/lib": "in LD_LIBRARY_PATH, but no program needs a library from it",
    "/opt/mjpg-streamer/lib": "in LD_LIBRARY_PATH; the plugins are one directory up, in the run path",
    "/opt/config/Adventurer5M.json": "state of one printer",
    "/opt/config/PowerOff": "state of one printer",
    "/opt/config/printer.base.cfg": "restored by firmwareExe",
    "/opt/config/printer.cfg": "restored by firmwareExe",
    "/opt/key.priv": "key of one printer, made by create-rsa.sh",
    "/opt/key.pub": "key of one printer, made by create-rsa.sh",
    "/root/N32": "written by IAPCommand after flashing, read by nothing",
    "/usr/sbin/myBin": "firmwareExe renames telnetd to this",
    "/var/run/wpa_supplicant": "made at run time",
}


def step_paths(args: argparse.Namespace, ota: Path) -> bool:
    laid = laid_dir(args, ota)
    wanted: dict[str, str] = {}
    # Boot arguments: what the kernel starts comes from the environment.
    sys.path.insert(0, str(HERE.parent / "image"))
    from geometry import DEFAULT_UBOOT_ENV

    lines = {"image environment": list(DEFAULT_UBOOT_ENV)}
    for file in args.env:
        lines[file.name] = file.read_text().splitlines()
    for where, entries in lines.items():
        for value in re.findall(
            r"^(?:rd)?init=(\S+)", "\n".join(entries), re.MULTILINE
        ):
            wanted[value] = where
    boot = set(wanted)
    # env.cfg uses %(NAME)s for its own values.
    config = next((laid / "opt/PROGRAM/library").glob("*/env.cfg"))
    values: dict[str, str] = {}
    for line in config.read_text().splitlines():
        key, eq, value = line.partition("=")
        if eq and not key.startswith("#"):
            values[key.strip()] = re.sub(
                r"%\((\w+)\)s", lambda m: values.get(m[1], ""), value.strip()
            )
    for key, value in values.items():
        for part in value.split(":"):
            if (
                part.startswith("/")
                and "%" not in part
                and not part.startswith("/dev/")
            ):
                wanted.setdefault(part, f"env.cfg {key}")
    strict = set(wanted) if args.dump is None else boot
    for base in ("opt/PROGRAM", "etc/init.d/rcS", "etc/inittab", "opt/auto_run.sh"):
        top = laid / base
        for file in [top] if top.is_file() else sorted(top.rglob("*")):
            if file.is_file():
                text = subprocess.run(
                    ["strings", "-n", "5", str(file)],
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
                for m in re.finditer(
                    r"(?<![\w.:/%$}])/(?:bin|sbin|lib|etc|usr|opt|root|var)/[\w.+/-]*[\w+]",
                    text,
                ):
                    wanted.setdefault(m[0], file.name)
    good = True
    checked = 0
    for path, where in sorted(wanted.items()):
        here = resolve(laid, path) is not None
        there = args.dump is not None and resolve(args.dump, path) is not None
        checked += here
        if here or not (there or path in strict):
            continue
        note = ABSENT.get(path, "")
        good &= bool(note)
        print(f"  {'note' if note else 'MISSING'} {path} ({where}) {note}")
    print(f"{len(wanted)} paths named, {checked} present")
    return good


def touch_seconds(laid: Path) -> list[str]:
    """Name what differs from the touch calls that firmwareExe relies on.

    Config::updateFileModifyTime counts seconds past 59 and expects that they
    carry over. See patches/busybox.
    """
    probe = laid / "data/.touch-check"
    base = 1577840460  # 2020-01-01 01:01:00 UTC
    old = 1600000000
    wrong = []
    try:
        for stamp, want in (
            ("202001010101.60", base + 60),
            ("202001010101.61", base + 61),
            ("202001010101.114", base + 114),
            ("202013010101.05", None),
        ):
            probe.write_text("x")
            os.utime(probe, (old, old))
            argv = ["/bin/busybox", "touch", "-a", "-m", "-c", "-d", stamp]
            done = target(laid, [*argv, "/data/.touch-check"], {"TZ": "UTC0"})
            got = int(probe.stat().st_mtime)
            refused = done.returncode != 0 and "invalid date" in done.stderr
            if (want is None and not (refused and got == old)) or (
                want is not None and (done.returncode != 0 or got != want)
            ):
                wrong.append(f"{stamp}: status {done.returncode}, time {got}")
    finally:
        probe.unlink(missing_ok=True)
    return wrong


def step_runs(args: argparse.Namespace) -> bool:
    laid = laid_dir(args, args.ota[-1])
    wrong = touch_seconds(laid)
    good = not wrong
    print(f"  {'FAIL' if wrong else 'ok  '} touch -d: {'; '.join(wrong) or 'as stock'}")
    env: dict[str, str] = {"LD_LIBRARY_PATH": LIB_PATH}
    runs: list[tuple[list[str], str]] = [
        (["/bin/busybox", "ls", "/etc/fstab"], "/etc/fstab"),
        (["/sbin/udevd", "--version"], r"\d"),
        (["/sbin/fsck.ext4", "-V"], "e2fsck"),
        (["/usr/bin/tinymix", "--help"], "(?i)usage"),
        (["/usr/sbin/wpa_supplicant", "-v"], "wpa_supplicant v"),
        (["/usr/sbin/wpa_cli", "-v"], "wpa_cli v"),
        (["/opt/ffmpeg-4.0.2/bin/ffmpeg", "-version"], "ffmpeg version 4.0.2"),
        (["/opt/mjpg-streamer/bin/mjpg_streamer", "--help"], "(?i)usage"),
        # The camera command line of firmwareExe, up to the missing camera.
        (["/opt/mjpg-streamer/bin/mjpg_streamer", "-i", "input_uvc.so -r 1280x720 -f 30", "-o", "output_file.so -f /data/camera -d 3000 -s 2", "-o", "output_http.so -w /opt/mjpg-streamer/www --port 8080"], "(?i)error opening V4L|cannot open|not open|No such file"),
        (["/opt/cloud/curl-7.55.1-https/bin/curl", "--version"], "curl 7.55.1.*OpenSSL/1.0.2d"),
        (["/opt/openssl-1.0.2d/bin/openssl", "version"], "OpenSSL 1.0.2d"),
        (["/opt/Python-3.7.11/bin/python3.7", "-c", "import ssl,zlib,ctypes,json,numpy,greenlet,cffi,jinja2,serial;print('py',numpy.fft.rfft(numpy.ones(4))[0].real)"], "py 4.0"),
    ]  # fmt: skip
    # What Forge-X needs of the system, without the library path of firmwareExe.
    addon: list[tuple[list[str], str]] = [
        (["/bin/bash", "-c", "a=(1 2 3); [[ x25 =~ ([0-9]+) ]] && printf 'bash %s %s %s' ${#a[@]} ${BASH_REMATCH[1]} ${BASH_VERSION}"], "bash 3 25 5.2.37"),
        (["/usr/bin/python3", "-c", "import json,os,sys;print(sys.prefix,os.confstr('CS_GNU_LIBC_VERSION'))"], "^/opt/Python-3.7.11 glibc 2.25$"),
        (["/usr/bin/python", "-c", "import sys;print(sys.version_info[:2])"], r"\(3, 7\)"),
    ]  # fmt: skip
    # Their boot script waits for this one.
    start = (laid / "opt/klipper/start.sh").read_text().rstrip()
    returns = start.endswith("&") and not re.search(r"^\s*exec\b", start, re.MULTILINE)
    good &= returns
    print(f"  {'ok  ' if returns else 'FAIL'} opt/klipper/start.sh returns")
    if not (laid / "usr/lib/python3.7/site-packages").is_dir():
        good = False
        print("  FAIL /usr/lib/python3.7/site-packages is missing")
    for argv, want in [*runs, *addon]:
        if (argv, want) in addon:
            path = {}
        else:
            path = {"LD_LIBRARY_PATH": PY_PATH} if "python" in argv[0] else env
        done = target(laid, argv, path)
        text = done.stdout + done.stderr
        ok = re.search(want, text) is not None and "error while loading" not in text
        good &= ok
        line = next(
            (s for s in text.splitlines() if re.search(want, s)), text.strip()[-300:]
        )
        print(f"  {'ok  ' if ok else 'FAIL'} {' '.join(argv)[:70]}: {line[:110]}")
    return good


# Enough of a machine to reach the serial ports; the pins are not real.
PRINTER_CFG = """[mcu]
serial: /dev/ttyS5
restart_method: command
[mcu eboard]
serial: /dev/ttyS1
restart_method: command
[virtual_sdcard]
path: /data
[pause_resume]
[display_status]
[input_shaper]
[printer]
kinematics: none
max_velocity: 600
max_accel: 20000
[gcode_macro T]
gcode: {% if 1 %} M117 a {% endif %}
"""


def klipper_changes(klippy: Path) -> list[str]:
    """Name what is missing of patches/klipper, notices included."""
    toolhead = (klippy / "toolhead.py").read_text()
    tmc = (klippy / "extras/tmc.py").read_text()
    wanted = {
        "toolhead.py: lookahead time": "\nLOOKAHEAD_FLUSH_TIME = 0.5\n" in toolhead,
        "tmc.py: no driver checks": ".start_checks(" not in tmc,
        "toolhead.py: notice": "\n# Modified for ad5m-emulator on " in toolhead,
        "tmc.py: notice": "\n# Modified for ad5m-emulator on " in tmc,
    }
    return [name for name, present in wanted.items() if not present]


def step_klippy(args: argparse.Namespace) -> bool:
    laid = laid_dir(args, args.ota[-1])
    if missing := klipper_changes(laid / "opt/klipper/klippy"):
        print(f"  missing changes: {', '.join(missing)}")
        return False
    (laid / "data/twin.cfg").write_text(PRINTER_CFG)
    log = laid / "data/klippy.log"
    log.unlink(missing_ok=True)
    try:
        target(
            laid,
            [
                "/opt/Python-3.7.11/bin/python3.7",
                "/opt/klipper/klippy/klippy.py",
                "/data/twin.cfg",
                "-l",
                "/data/klippy.log",
                "-a",
                "/tmp/uds",
            ],
            {"LD_LIBRARY_PATH": PY_PATH},
            timeout=25,
        )
    except subprocess.TimeoutExpired:
        pass  # klippy retries the serial port until it is stopped
    text = log.read_text(errors="replace") if log.exists() else ""
    for line in [
        s
        for s in text.splitlines()
        if re.search(
            r"^Python|Git version|Unable to open|Starting serial|Traceback|Error", s
        )
    ][:10]:
        print(f"  {line}")
    return "Unable to open serial port" in text and "Traceback" not in text


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def nested(name: str, data: bytes, depth: int = 0) -> Iterator[tuple[str, bytes]]:
    """Yield every file of an archive and of the archives inside it."""
    yield name, data
    if depth > 4 or not (
        data[:2] in (b"\x1f\x8b", b"PK")
        or data[:3] == b"BZh"
        or data[:6] == b"\xfd7zXZ\0"
        or data[257:262] == b"ustar"
    ):
        return
    try:
        inner = list(members(data)) if not name.endswith(".zip") else []
    except (tarfile.TarError, EOFError, OSError):
        inner = []
    for sub, _, blob in inner:
        yield from nested(f"{name}!{sub}", blob, depth + 1)
    if name.endswith(".zip") and zipfile.is_zipfile(io.BytesIO(data)):
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            for item in zf.infolist():
                if not item.is_dir():
                    yield f"{name}!{item.filename}", zf.read(item)


# Short files that the build writes, equal because the content is trivial.
GENERATED = {
    "etc/network/interfaces": "the loopback lines of package/ifupdown-scripts/ifupdown-scripts.mk",
    "etc/timezone": "the text Etc/UTC, from BR2_TARGET_LOCALTIME",
    f"{NUMPY}-1.20.2-py3.7.egg-info/entry_points.txt": "written by numpy's setup.py",
    f"{NUMPY}-1.20.2-py3.7.egg-info/top_level.txt": "written by numpy's setup.py",
    f"{NUMPY}/core/lib/npy-pkg-config/mlib.ini": "written by numpy's setup.py from mlib.ini.in",
    f"{NUMPY}/core/lib/npy-pkg-config/npymath.ini": "written by numpy's setup.py from npymath.ini.in",
    f"{NUMPY}/random/_bounded_integers.pxd": "written by numpy's setup.py from _bounded_integers.pxd.in",
}


def step_hashes(args: argparse.Namespace) -> bool:
    files = {
        p: d
        for p, d in json.loads((args.out / "files.json").read_text()).items()
        if d["sha256"]
    }
    vendor: dict[str, str] = {}
    counts = []
    for ota in args.ota:
        n = 0
        for name, data in nested(ota.name, ota.read_bytes()):
            vendor.setdefault(sha(data), name)
            n += 1
        counts.append(f"{ota.name}: {n}")
    n = 0
    for folder, _, names in os.walk(args.dump or "/nonexistent"):
        for name in names:
            path = Path(folder) / name
            if path.is_file() and not path.is_symlink():
                try:
                    vendor.setdefault(
                        sha(path.read_bytes()),
                        "dump:/" + str(path.relative_to(args.dump)),
                    )
                    n += 1
                except PermissionError:
                    print(f"  unreadable: {path}")
    counts.append(f"dump: {n}")
    same = {p: vendor[d["sha256"]] for p, d in files.items() if d["sha256"] in vendor}
    # An identical file is fine when the pinned upstream source has it.
    upstream: dict[str, str] = {sha(b""): "empty file"}
    wanted = {files[p]["sha256"] for p in same} - set(upstream)
    for path, why in GENERATED.items():
        if path in same:
            upstream[files[path]["sha256"]] = why
            wanted.discard(files[path]["sha256"])
    skip = {".git", "output"}
    for base, archive in ((b, p) for b in args.src for p in sorted(b.rglob("*"))):
        if (
            not wanted
            or skip & set(archive.parts)
            or not archive.is_file()
            or archive.is_symlink()
        ):
            continue
        if (
            archive.stat().st_size < 300_000
            and (h := sha(archive.read_bytes())) in wanted
        ):
            upstream[h] = f"{base.name}/{archive.relative_to(base)}!"
            wanted.discard(h)
        elif re.search(r"\.(tar\.\w+|tgz|zip)$", archive.name):
            for name, data in (
                nested(archive.name, archive.read_bytes())
                if archive.stat().st_size < 60_000_000
                else ()
            ):
                h = sha(data)
                if h in wanted:
                    upstream[h] = name
                    wanted.discard(h)
    print(f"compared {len(files)} files with {', '.join(counts)}")
    by_source: dict[str, int] = {}
    unexplained = []
    for path in sorted(same):
        h = files[path]["sha256"]
        if h in upstream:
            key = upstream[h].split("!")[0]
            by_source[key] = by_source.get(key, 0) + 1
        else:
            unexplained.append(path)
    print(f"{len(same)} identical files")
    for key, count in sorted(by_source.items()):
        print(f"  {count:5d} also in upstream source {key}")
    for path in unexplained:
        print(f"  NOT EXPLAINED {path} ({files[path]['component']}) = {same[path]}")
    (args.out / "identical.json").write_text(
        json.dumps(
            {
                p: {"vendor": same[p], "upstream": upstream.get(files[p]["sha256"])}
                for p in same
            },
            indent=1,
            sort_keys=True,
        )
    )
    return not unexplained


def step_blocks(args: argparse.Namespace) -> bool:
    if args.scanner is None:
        raise SystemExit("check: blocks needs --scanner tools/verify/scan-artifact.ts")
    tree = args.out / "tree"
    files = json.loads((args.out / "files.json").read_text())
    with (args.out / "rootfs-manifest.tsv").open(encoding="utf-8") as fh:
        rows = {
            r["path"]: r
            for r in csv.DictReader(fh, delimiter="\t", quoting=csv.QUOTE_NONE)
        }
    # The scanner stops at a link without a target, such as /dev/fd.
    scan = args.out / "scan"
    shutil.rmtree(scan, ignore_errors=True)
    for rel in (p for p, d in files.items() if d["sha256"]):
        (scan / rel).parent.mkdir(parents=True, exist_ok=True)
        os.link(tree / rel, scan / rel)
    done = subprocess.run(
        ["bun", str(args.scanner), str(scan)],
        capture_output=True,
        text=True,
        check=False,
    )
    if done.returncode not in (0, 1):
        raise SystemExit(done.stderr)
    out = ["path\tcomponent\tversion\tkind\tdetail\tsource"]
    for line in done.stderr.splitlines():
        m = re.match(r"\[scan-artifact\] (?:FAIL|NOTICE) (\S+): (.+?) \((.*)\)$", line)
        if m is None:
            print(f"  not understood: {line}")
            continue
        rel = os.path.relpath(m[2], scan)
        row = rows[rel]
        out.append(
            "\t".join(
                (rel, row["component"], row["version"], m[1], m[3], row["source"])
            )
        )
    (args.out / "vendor-blocks.tsv").write_text("\n".join(out) + "\n")
    # Formats that the scanner does not know are counted, not printed.
    plain = [line for line in out if line.split("\t")[3] != "file-type"]
    print("\n".join("  " + " | ".join(line.split("\t")[:5]) for line in plain))
    suffixes = Counter(
        Path(line.split("\t")[0]).suffix or "none" for line in out if line not in plain
    )
    print(f"  file type unknown to the scanner: {dict(suffixes)}")
    return True


# Example paths in the documentation of upstream sources.
HOME_EXAMPLES = re.compile(
    r"site-packages/numpy/lib/(__pycache__/)?(utils|_datasource)\."
)


def step_strings(args: argparse.Namespace) -> bool:
    bad = 0
    count = 0
    with tarfile.open(args.out / "rootfs.tar") as tf:
        for m in tf:
            fh = tf.extractfile(m) if m.isreg() else None
            if fh is None:
                continue
            count += 1
            for hit in sorted(set(re.findall(rb"/home/[\x20-\x7e]{0,60}", fh.read()))):
                known = HOME_EXAMPLES.search(m.name) is not None
                bad += not known
                print(f"  {'example' if known else 'FAIL'} {m.name}: {hit.decode()}")
    print(f"{count} files, {bad} unexplained strings with /home/")
    return bad == 0


PER_OTA = {
    "lay": step_lay,
    "libs": step_libs,
    "commands": step_commands,
    "paths": step_paths,
}
STEPS = {
    "runs": step_runs,
    "klippy": step_klippy,
    "hashes": step_hashes,
    "blocks": step_blocks,
    "strings": step_strings,
}


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("steps", nargs="+", choices=[*PER_OTA, *STEPS])
    parser.add_argument("--out", type=lambda p: Path(p).resolve(), required=True)
    parser.add_argument("--ota", type=Path, action="append", default=[])
    parser.add_argument("--dump", type=Path)
    parser.add_argument(
        "--env",
        type=Path,
        action="append",
        default=[],
        help="U-Boot environment as text, in addition to the one of tools/image",
    )
    parser.add_argument("--scanner", type=Path, help="tools/verify/scan-artifact.ts")
    parser.add_argument(
        "--src",
        type=Path,
        action="append",
        default=[],
        help="directory with upstream archives or files (repeatable)",
    )
    args = parser.parse_args()
    failed = []
    for step in args.steps:
        runs = (
            [(f"{step} {o.name}", partial(PER_OTA[step], args, o)) for o in args.ota]
            if step in PER_OTA
            else [(step, partial(STEPS[step], args))]
        )
        for name, run in runs:
            print(f"== {name}", flush=True)
            ok = run()
            print(f"== {name} {'passed' if ok else 'FAILED'}", flush=True)
            if not ok:
                failed.append(name)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
