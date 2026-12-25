#!/usr/bin/env python3
"""Build a deterministic sparse eMMC raw disk image for the AD5M Pro twin.

Usage:
  uv run tools/image/build_disk.py \\
    --rootfs /path/to/rootfs.tar \\
    --ota /path/to/Adventurer5MPro-5.2.0.tgz \\
    --out .scratch/disk.img
"""

from __future__ import annotations

import argparse
import errno
import hashlib
import io
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
from dataclasses import dataclass, field
from itertools import pairwise
from pathlib import Path

import fsmap
import geometry as geo

COPY_CHUNK_SIZE = 4 * 1024 * 1024

# Neutral twin identity
NEUTRAL_SERIAL = "AD5MTWIN0001"
NEUTRAL_NAME = "AD5M Twin"
NEUTRAL_LAN_CODE = "00000000"
NEUTRAL_LANGUAGE = "english"
NEUTRAL_MAC_ADDR = "02:ad:5e:00:00:01"  # locally administered unicast MAC

# Files in a community factory dump that may contain personal or unit data.
PERSONAL_EXACT_PATHS: frozenset[str] = frozenset(
    {
        "etc/MAC",
        "etc/random-seed",
        "etc/wpa_supplicant.conf",
        "etc/wifi/wpa_supplicant.conf",
        "etc/wifi/wpa_supplicant_src.conf",
        "etc/wifi/wpa_supplicant_overlay.conf",
        "etc/wifi/hostapd.conf",
        "etc/shadow-",
        "etc/passwd-",
        "opt/private.pem",
        "opt/key.priv",
        "opt/key.pub",
        # Note added by whoever published the community dump.
        "THIS_IS_NOT_YOUR_ROOT_FILESYSTEM",
    }
)

# Mount points a dump made with tar --one-file-system lacks. The kernel mounts
# devtmpfs on /dev before init runs, so /dev must be in the image. inittab
# creates /dev/pts and /dev/shm again inside that devtmpfs.
RUNTIME_DIRS: dict[str, int] = {
    "proc": 0o755,
    "sys": 0o755,
    "dev": 0o755,
    "dev/pts": 0o755,
    "dev/shm": 0o1777,
    "tmp": 0o1777,
}
# Directories the firmware needs besides the mount points in /etc/fstab. p7 is
# mounted on /data by the stock init scripts.
REQUIRED_DIRS = ("proc", "sys", "dev", "tmp", "data", "mnt", "run", "root")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(COPY_CHUNK_SIZE), b""):
            h.update(chunk)
    return h.hexdigest()


def norm_rel(name: str) -> str:
    """Return a tar or rootfs path without leading "./" or "/", dots kept."""
    return "/".join(p for p in name.split("/") if p not in ("", "."))


@dataclass
class Staging:
    """A rootfs being assembled, with the ownership the image must carry.

    The staging tree is written by an unprivileged user, so owner and mode live
    in `meta` (path -> mode, uid, gid). Paths without an entry are 0:0 with
    their on-disk mode. `special` holds device nodes and FIFOs, which need root
    to create and therefore go straight from the source tar to the image tar.
    """

    root: Path
    meta: dict[str, tuple[int, int, int]] = field(default_factory=dict)
    special: dict[str, tarfile.TarInfo] = field(default_factory=dict)

    def target(self, rel: str) -> Path:
        """Resolve rel inside the tree without following a final symlink."""
        path = self.root / rel
        parent = path.parent.resolve()
        if not parent.is_relative_to(self.root.resolve()) or path.name == "..":
            raise ValueError(f"Path leaves the staging tree: {rel}")
        return parent / path.name

    def source(self, rel: str) -> Path | None:
        """The regular file at rel, or None. A link may lead to one inside the tree only."""
        path = self.root / rel
        if not path.resolve().is_relative_to(self.root.resolve()):
            raise ValueError(f"Link leaves the staging tree: {rel}")
        return path if path.is_file() else None

    def drop_tree(self, rel: str) -> None:
        path = self.target(rel)
        if path.exists():
            shutil.rmtree(path)
        for table in (self.meta, self.special):
            for key in [k for k in table if k == rel or k.startswith(rel + "/")]:
                del table[key]

    def install(self, data: bytes, rel: str, mode: int) -> None:
        """Write a root-owned file. Like cp, keep the mode of a replaced file
        and add the execute bits of the new one. A file that did not exist
        gets the updater's umask of 022.
        """
        path = self.target(rel)
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_file() and not path.is_symlink():
            old = self.meta.get(rel, (path.stat().st_mode & 0o7777, 0, 0))[0]
            mode = old | (mode & 0o111)
        else:
            mode &= ~0o022
        if path.exists() or path.is_symlink():
            path.unlink()  # never write through a hard link or symlink
        path.write_bytes(data)
        path.chmod(mode | 0o600)
        self.meta[rel] = (mode, 0, 0)
        self.special.pop(rel, None)

    def write_tar(self, out: Path) -> None:
        """Write the tree as a sorted tar with fixed times for mke2fs -d."""
        entries = {str(p.relative_to(self.root)): p for p in self.root.rglob("*")}
        with tarfile.open(out, "w", format=tarfile.GNU_FORMAT) as tf:
            for rel in sorted({*entries, *self.special}):
                if rel == "lost+found":
                    continue  # mke2fs creates it
                info = self.special.get(rel)
                if info is None:
                    info = tf.gettarinfo(entries[rel], arcname=rel)
                    if info is None:
                        raise ValueError(f"Unsupported file type: {rel}")
                    mode, uid, gid = self.meta.get(rel, (info.mode, 0, 0))
                    info.mode, info.uid, info.gid = mode, uid, gid
                info.name = rel
                info.uname = info.gname = ""
                info.mtime = geo.SOURCE_DATE_EPOCH
                if info.isreg():
                    with entries[rel].open("rb") as fh:
                        tf.addfile(info, fh)
                else:
                    tf.addfile(info)


def _is_personal_path(rel_path: str) -> bool:
    norm = norm_rel(rel_path)
    if norm in PERSONAL_EXACT_PATHS:
        return True
    if norm.startswith(("data/", "run/")):  # user data, runtime state
        return True
    if norm.startswith("root/.ssh"):
        return True
    if norm.startswith("etc/ssh/ssh_host_"):
        return True
    return "/logFiles/" in norm and norm.endswith(".log")


def _extract_tar(
    tf: tarfile.TarFile,
    st: Staging,
    prefix: str = "",
    skip_personal: bool = False,
    keep_owner: bool = False,
) -> list[str]:
    """Extract into the staging tree and return the personal paths skipped.

    keep_owner records the uid and gid of the tar. OTA packages carry the
    vendor's build account (1000:1000), so they are installed as root instead.
    """
    skipped: list[str] = []
    for member in tf.getmembers():
        inner = norm_rel(member.name)
        if not inner:
            continue
        if skip_personal and _is_personal_path(inner):
            skipped.append(inner)
            continue
        rel = f"{prefix}/{inner}" if prefix else inner
        target = st.target(rel)
        mode = member.mode & 0o7777
        owner = (member.uid, member.gid) if keep_owner else (0, 0)
        st.special.pop(rel, None)
        if member.isdir():
            if target.is_symlink():
                target.unlink()  # its target may be outside
            target.mkdir(parents=True, exist_ok=True)
            target.chmod(mode | 0o700)
            st.meta[rel] = (mode, *owner)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists() or target.is_symlink():
            target.unlink()
        if member.issym():
            os.symlink(member.linkname, target)
            st.meta[rel] = (0o777, *owner)
        elif member.islnk():
            source = norm_rel(member.linkname)
            if skip_personal and _is_personal_path(source):
                skipped.append(inner)
                continue
            source = f"{prefix}/{source}" if prefix else source
            os.link(st.target(source), target, follow_symlinks=False)
            st.meta[rel] = st.meta[source]
        elif member.isfile():
            src = tf.extractfile(member)
            if src is None:
                raise ValueError(f"Unreadable tar member: {member.name}")
            with src, target.open("wb") as out:
                shutil.copyfileobj(src, out)
            target.chmod(mode | 0o600)
            st.meta[rel] = (mode, *owner)
        elif member.ischr() or member.isblk() or member.isfifo():
            member.uid, member.gid = owner
            st.special[rel] = member
        else:
            raise ValueError(f"Unsupported tar member type: {member.name}")
    return skipped


def _load_rootfs(rootfs: Path, st: Staging) -> list[str]:
    """Copy a rootfs directory or tar into staging without personal files.

    A directory has the owner of whoever unpacked it, so only a tar can set an
    owner other than 0:0.
    """
    if not rootfs.is_dir():
        with tarfile.open(rootfs, "r:*") as tf:
            return _extract_tar(tf, st, skip_personal=True, keep_owner=True)
    skipped: list[str] = []

    def ignore(folder: str, names: list[str]) -> set[str]:
        base = Path(folder).relative_to(rootfs)
        found = {n for n in names if _is_personal_path(str(base / n))}
        skipped.extend(str(base / n) for n in sorted(found))
        return found

    shutil.copytree(rootfs, st.root, symlinks=True, dirs_exist_ok=True, ignore=ignore)
    return skipped


def _collect_forbidden_needles(rootfs: Path) -> list[bytes]:
    """Read the unit's personal values from the source, to prove none survive."""
    wanted = ("opt/config/Adventurer5M.json", "opt/config/Adventurer5MPro.json", "opt/private.pem", "opt/key.priv")
    found: dict[str, bytes] = {}
    if rootfs.is_dir():
        found = {rel: (rootfs / rel).read_bytes() for rel in wanted if (rootfs / rel).is_file()}
    else:
        with tarfile.open(rootfs, "r:*") as tf:
            for member in tf:
                rel = norm_rel(member.name)
                fh = tf.extractfile(member) if rel in wanted and member.isfile() else None
                if fh is not None:
                    found[rel] = fh.read()
    needles: set[bytes] = set()
    for rel, raw in found.items():
        if not rel.endswith(".json"):
            # The first PEM lines are the same in every key; take the body.
            needles.update(line for line in raw.splitlines()[4:6] if len(line) >= 32)
            continue
        general = json.loads(raw).get("general", {})
        for key in ("printerSerialNumber", "printerName", "lanCode"):
            value = general.get(key)
            if isinstance(value, str) and len(value) >= 6 and value not in (NEUTRAL_SERIAL, NEUTRAL_NAME, NEUTRAL_LAN_CODE):
                needles.add(value.encode("utf-8"))
    return sorted(needles)


def _patch_printer_config(cfg_path: Path) -> None:
    """Edit Adventurer5M.json / Adventurer5MPro.json in place with neutral identity."""
    data = json.loads(cfg_path.read_text(encoding="utf-8"))
    gen = data.setdefault("general", {})
    gen["printerSerialNumber"] = NEUTRAL_SERIAL
    gen["printerName"] = NEUTRAL_NAME
    gen["printerLanguage"] = NEUTRAL_LANGUAGE
    gen["lanCode"] = NEUTRAL_LAN_CODE
    gen["guide"] = False
    gen["firstBuild"] = False

    fc = data.setdefault("flashcloud", {})
    fc["flashCloudStatus"] = False
    fc["flashCloudAccount"] = ""
    fc["flashCloudRegCode"] = ""

    pc = data.setdefault("polarcloud", {})
    pc["polarCloudStatus"] = False
    pc["polarCloudAccount"] = ""
    pc["polarCloudPINCode"] = ""
    pc["polarCloudSerialNo"] = ""

    net = data.setdefault("network", {})
    net["wifiStationStatus"] = False
    net["wifiHotspotStatus"] = False

    wc = data.setdefault("webConsole", {})
    wc["isFirstLogin"] = True

    cfg_path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _ensure_mount_points(st: Staging) -> None:
    """Create the runtime mount points and fail if any mount point is missing."""
    for rel, mode in RUNTIME_DIRS.items():
        path = st.target(rel)
        if not path.exists() and not path.is_symlink():
            path.mkdir()
            st.meta[rel] = (mode, 0, 0)

    wanted = set(REQUIRED_DIRS)
    fstab = st.source("etc/fstab")
    if fstab is not None:
        for line in fstab.read_text(encoding="utf-8").splitlines():
            fields = line.split("#", 1)[0].split()
            if len(fields) >= 2 and fields[1].startswith("/"):
                wanted.add(norm_rel(fields[1]))
    missing = []
    for rel in sorted(wanted - {""}):
        path = st.root / rel
        if path.is_symlink() or not path.is_dir():
            missing.append(f"/{rel}")
    if missing:
        raise ValueError(f"Rootfs lacks mount points: {', '.join(missing)}")


WPA_EMPTY = b"ctrl_interface=/var/run/wpa_supplicant\nupdate_config=1\n"

# Files this tool writes. make_recipe accepts them only with these exact bytes.
GENERATED_FILES: dict[str, bytes] = {
    "etc/MAC": f"{NEUTRAL_MAC_ADDR}\n".encode("ascii"),
    "etc/hostname": b"ad5m-twin\n",
    "etc/wpa_supplicant.conf": WPA_EMPTY,
    "etc/wifi/wpa_supplicant.conf": WPA_EMPTY,
}


def _apply_neutral_identity(st: Staging) -> None:
    """Write neutral identity files and remove Wi-Fi credentials and unit keys."""
    for rel, data in GENERATED_FILES.items():
        if rel.startswith("etc/wifi/") and not st.target("etc/wifi").is_dir():
            continue
        st.install(data, rel, 0o644)

    for rel in ("opt/private.pem", "opt/key.priv", "opt/key.pub", "opt/config/twin_identity.json"):
        st.target(rel).unlink(missing_ok=True)
        st.meta.pop(rel, None)

    for cfg_name in ("Adventurer5M.json", "Adventurer5MPro.json"):
        cfg_path = st.source(f"opt/config/{cfg_name}")
        if cfg_path is not None:
            _patch_printer_config(cfg_path)


def _generate_build_keypair(rootfs_dir: Path) -> None:
    """Generate /opt/private.pem, /opt/key.pub, /opt/key.priv as create_key() does.

    The keys are random, so the image is no longer reproducible.
    """
    openssl = shutil.which("openssl")
    if openssl is None:
        raise RuntimeError("--generate-key needs openssl")
    opt = rootfs_dir / "opt"
    opt.mkdir(parents=True, exist_ok=True)
    key_pair = opt / "private.pem"
    pub_key = opt / "key.pub"
    priv_key = opt / "key.priv"
    if key_pair.exists():
        return
    subprocess.run(
        [openssl, "genrsa", "-des3", "-passout", "pass:abcd", "-out", str(key_pair), "2048"],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        [openssl, "rsa", "-in", str(key_pair), "-passin", "pass:abcd", "-outform", "PEM", "-pubout", "-out", str(pub_key)],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        [openssl, "rsa", "-in", str(key_pair), "-passin", "pass:abcd", "-outform", "PEM", "-out", str(priv_key)],
        check=True,
        capture_output=True,
    )


def _apply_ota(ota_path: Path, st: Staging, p1_staging: Path, udisk: Staging) -> dict[str, str]:
    """Apply an official OTA package matching flashforge_init.sh and run.sh."""
    versions: dict[str, str] = {}

    with tarfile.open(ota_path, "r:") as tf:
        members = {norm_rel(m.name): m for m in tf.getmembers()}

        def read(name: str) -> tuple[bytes, int]:
            src = tf.extractfile(members[name])
            if src is None:
                raise ValueError(f"OTA member is not a file: {name}")
            return src.read(), members[name].mode & 0o777

        for name, tree, rel in (
            ("shadow", st, "etc/shadow"),
            ("inittab", st, "etc/inittab"),
            ("boot.img", st, "opt/boot.img"),
            ("mencoder", st, "opt/mencoder"),
            ("Cube-PLA-Test.gx", st, "root/Cube-PLA-Test.gx"),
            ("Cube-PLA-Test.gx", udisk, "Cube-PLA-Test.gx"),
        ):
            if name in members:
                data, mode = read(name)
                tree.install(data, rel, 0o600 if name == "shadow" else mode)

        for prefix in ("control", "kernel", "software", "library"):
            matches = [n for n in members if n.startswith(f"{prefix}-") and n.endswith(".tar.xz")]
            if not matches:
                continue
            comp_name = max(matches)
            comp_ver = comp_name[len(prefix) + 1 : -len(".tar.xz")]
            versions[prefix] = comp_ver

            # Delete old component versions as flashforge_init.sh does.
            st.drop_tree(f"opt/PROGRAM/{prefix}")
            if "/" in comp_name:
                raise ValueError(f"OTA member is not a component name: {comp_name}")
            comp_rel = f"opt/PROGRAM/{prefix}/{comp_ver}"
            comp_dir = st.target(comp_rel)
            comp_dir.mkdir(parents=True)
            with tarfile.open(fileobj=io.BytesIO(read(comp_name)[0]), mode="r:") as sub:
                _extract_tar(sub, st, comp_rel)

            copies: tuple[tuple[str, Staging, str], ...] = ()
            if prefix == "control":
                # Omit Update flag so auto_run.sh does not flash MCUs on first boot.
                (comp_dir / "Update").unlink(missing_ok=True)
            elif prefix == "kernel":
                for fname in ("uImage", "sunxi.dtb", "bootlogo.bmp", "fastbootlogo.bmp"):
                    boot_file = st.source(f"{comp_rel}/{fname}")
                    if boot_file is not None:
                        shutil.copyfile(boot_file, p1_staging / fname)
                copies = (
                    ("8821cu.ko", st, "lib/modules/8821cu.ko"),
                    ("rcS", st, "etc/init.d/rcS"),
                    ("udhcpd.conf", st, "etc/udhcpd.conf"),
                )
            elif prefix == "software":
                copies = (
                    ("auto_run.sh", st, "opt/auto_run.sh"),
                    ("rcS", st, "etc/init.d/rcS"),
                    ("network/iwlist", st, "sbin/iwlist"),
                    ("zip", st, "bin/zip"),
                    ("ntpclient", st, "opt/ntpclient"),
                    ("network/wifi_reconnect", st, "bin/wifi_reconnect"),
                    ("firmwareExe", udisk, "logFiles/firmwareExe"),
                )
            elif prefix == "library":
                copies = (
                    ("create-rsa.sh", st, "bin/create-rsa.sh"),
                    ("ffstartup.cfg", st, "opt/PROGRAM/ffstartup.cfg"),
                    # run.sh of 5.1.9 and 5.2.0 copies this only if there is
                    # an ffstartup-mipsle, so a stock update never does. The
                    # factory copy has the same bytes and mode 0755.
                    ("ffstartup-arm", st, "opt/PROGRAM/ffstartup-arm"),
                )
                nim_tar = st.source(f"{comp_rel}/nim.tar")
                if nim_tar is not None:
                    with tarfile.open(nim_tar, "r:") as ntf:
                        _extract_tar(ntf, st, "opt")
            for name, tree, rel in copies:
                src = st.source(f"{comp_rel}/{name}")
                if src is not None:
                    # run.sh marks what it copies executable.
                    tree.install(src.read_bytes(), rel, src.stat().st_mode & 0o777 | 0o111)

    return versions


# What mformat of mtools 4.0.48 writes; every version writes its own number.
FAT_OEM_NAME = b"MTOO4048"


def _set_oem_name(image: Path) -> None:
    """Give the boot sector of a FAT32 image, and its copy, the same name with every version of mtools."""
    with image.open("r+b") as fh:
        copy = int.from_bytes(fh.read(52)[50:52], "little")
        for sector in (0, copy):
            fh.seek(sector * 512)
            head = fh.read(11)
            if head[:1] != b"\xeb" or head[3:7] != b"MTOO":
                raise RuntimeError(f"mformat: sector {sector} is not its boot sector")
            fh.seek(sector * 512 + 3)
            fh.write(FAT_OEM_NAME)


def _build_fat_p1(p1_staging: Path, out_img: Path, size_bytes: int) -> None:
    """Create deterministic FAT image for p1 using mformat + mcopy."""
    with out_img.open("wb") as fh:
        fh.truncate(size_bytes)
    env = dict(os.environ)
    env["TZ"] = "UTC"
    env["SOURCE_DATE_EPOCH"] = str(geo.SOURCE_DATE_EPOCH)
    env["MTOOLS_NO_VFAT"] = "0"
    subprocess.run(
        ["mformat", "-i", str(out_img), "-F", "-N", "12345678", "-v", "BOOT-RES", "::"],
        env=env,
        check=True,
        capture_output=True,
    )
    _set_oem_name(out_img)
    for item in sorted(p1_staging.iterdir()):
        if item.is_file():
            os.utime(item, (geo.SOURCE_DATE_EPOCH, geo.SOURCE_DATE_EPOCH))
            subprocess.run(
                ["mcopy", "-m", "-i", str(out_img), str(item), f"::{item.name}"],
                env=env,
                check=True,
                capture_output=True,
            )


def _build_ext4(src: Staging, out_img: Path, size_bytes: int, uuid_str: str, hash_seed: str, label: str) -> None:
    """Create a deterministic Linux 5.4-compatible ext4 image.

    mke2fs reads a tar (e2fsprogs 1.47.1 or later, with libarchive), because a
    directory would give every file the uid of the build user.
    """
    src_tar = out_img.with_suffix(".tar")
    src.write_tar(src_tar)
    block_size = 4096
    blocks = size_bytes // block_size
    env = dict(os.environ)
    env["SOURCE_DATE_EPOCH"] = str(geo.SOURCE_DATE_EPOCH)
    env["E2FSPROGS_FAKE_TIME"] = str(geo.SOURCE_DATE_EPOCH)
    cmd = [
        "mke2fs",
        "-t",
        "ext4",
        "-b",
        str(block_size),
        "-O",
        "^orphan_file,^metadata_csum_seed",
        "-E",
        f"root_owner=0:0,hash_seed={hash_seed},lazy_itable_init=0,lazy_journal_init=0",
        "-U",
        uuid_str,
        "-L",
        label,
        "-d",
        str(src_tar),
        "-F",
        str(out_img),
        str(blocks),
    ]
    res = subprocess.run(cmd, env=env, capture_output=True, text=True, check=False)
    src_tar.unlink()
    if res.returncode != 0:
        # An older one takes the tar for a directory.
        old = "Not a directory" in res.stderr
        hint = "It has to be of e2fsprogs 1.47.1 or later: an older one cannot read a tar.\n" if old else ""
        raise RuntimeError(f"mke2fs failed for {label}:\n{hint}{res.stderr}")


def _scan_image_for_needles(img_path: Path, needles: list[bytes]) -> None:
    """Fail if the image holds a forbidden value. Sparse holes are skipped."""
    if not needles:
        return
    overlap = max(len(n) for n in needles) - 1
    with img_path.open("rb") as fh:
        for start, end in fsmap.data_ranges(fh, 0, img_path.stat().st_size):
            for pos in range(start, end, COPY_CHUNK_SIZE):
                buf = fsmap.pread(fh, pos, min(COPY_CHUNK_SIZE + overlap, end - pos))
                if any(n in buf for n in needles):
                    # Do not print the value: build logs get shared.
                    raise ValueError(f"A personal value of the source unit is in {img_path.name} near byte {pos}")


def _pwrite_all(dst_fd: int, data: bytes, offset: int) -> None:
    view = memoryview(data)
    while view:
        written = os.pwrite(dst_fd, view, offset)
        if written <= 0:
            raise OSError(errno.EIO, "Short pwrite")
        view = view[written:]
        offset += written


def _copy_sparse(src_path: Path, dst_fd: int, dst_offset: int, size: int) -> None:
    """Copy the data of a sparse image and leave its holes as holes."""
    with src_path.open("rb") as src:
        for start, end in fsmap.data_ranges(src, 0, min(size, src_path.stat().st_size)):
            for pos in range(start, end, COPY_CHUNK_SIZE):
                chunk = fsmap.pread(src, pos, min(COPY_CHUNK_SIZE, end - pos))
                if any(chunk):
                    _pwrite_all(dst_fd, chunk, dst_offset + pos)


# Sectors a boot area may write: the two environments, and what lies before p1
# without the partition table and its copy.
_GPT_SECTORS = -(-len(geo.build_primary_gpt()) // geo.SECTOR_SIZE)
_BOOT_AREA_WINDOWS = (
    (_GPT_SECTORS, geo.LBA_LOGICAL_OFFSET),
    (geo.LBA_LOGICAL_OFFSET + _GPT_SECTORS, geo.PARTITION_BY_NAME["boot-resource"][0]),
    *((start, start + size // geo.SECTOR_SIZE) for start, _, size, _ in (geo.PARTITION_BY_NAME[n] for n in ("env", "env-redund"))),
)


def load_boot_area(area: Path) -> list[tuple[int, bytes, str]]:
    """Return (sector, data, name) of every entry in layout.json of tools/bootchain.

    Raises ValueError if an entry has a wrong hash, overlaps another one, or
    leaves the sectors a boot area may write.
    """
    layout = json.loads((area / "layout.json").read_text(encoding="utf-8"))
    if not isinstance(layout, list) or not layout:
        raise ValueError(f"{area}: layout.json is not a list of entries")
    parts: list[tuple[int, bytes, str]] = []
    for entry in layout:
        name, file_name, sha256 = (entry[k] for k in ("name", "file", "sha256"))
        sector, offset, size = (entry[k] for k in ("sector", "file_offset", "size"))
        if any(type(v) is not int or v < 0 for v in (sector, offset, size)) or size == 0:
            raise ValueError(f"Boot area {name}: bad sector, offset or size")
        if Path(file_name).name != file_name:
            raise ValueError(f"Boot area {name}: {file_name} is not a plain file name")
        with (area / file_name).open("rb") as fh:
            fh.seek(offset)
            data = fh.read(size)
        if len(data) != size or hashlib.sha256(data).hexdigest() != sha256:
            raise ValueError(f"Boot area {name}: SHA-256 differs from layout.json")
        end = sector + -(-size // geo.SECTOR_SIZE)
        if not any(lo <= sector and end <= hi for lo, hi in _BOOT_AREA_WINDOWS):
            raise ValueError(f"Boot area {name}: sectors {sector} to {end - 1} overlap a partition table or a partition other than p2 and p3")
        parts.append((sector, data, str(name)))
    parts.sort()
    for (first, data, _), (second, _, _) in pairwise(parts):
        if first * geo.SECTOR_SIZE + len(data) > second * geo.SECTOR_SIZE:
            raise ValueError(f"Boot area: two entries overlap at sector {second}")
    return parts


def build_disk(
    rootfs: Path,
    ota: Path,
    out_path: Path,
    expected_ota_sha256: str | None = None,
    generate_key: bool = False,
    boot_area: Path | None = None,
) -> dict[str, object]:
    """Assemble the complete sparse AD5M Pro eMMC image.

    boot_area is an output directory of tools/bootchain/build.sh. Its
    environments replace the generated ones.
    """
    boot_parts = load_boot_area(boot_area) if boot_area else []
    ota_digest = sha256_file(ota)
    if expected_ota_sha256 and ota_digest != expected_ota_sha256:
        raise ValueError(f"OTA SHA-256 mismatch: got {ota_digest}, expected {expected_ota_sha256}")

    forbidden_needles = _collect_forbidden_needles(rootfs)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="ad5m-build-", dir=out_path.parent) as tmp_s:
        tmp = Path(tmp_s)
        rootfs_dir = tmp / "rootfs"
        p1_staging = tmp / "p1"
        udisk_dir = tmp / "udisk"
        for d in (rootfs_dir, p1_staging, udisk_dir, udisk_dir / "logFiles", udisk_dir / "config", udisk_dir / "update"):
            d.mkdir(parents=True, exist_ok=True)

        st = Staging(rootfs_dir)
        udisk = Staging(udisk_dir)
        skipped_personal = _load_rootfs(rootfs, st)
        versions = _apply_ota(ota, st, p1_staging, udisk)
        _apply_neutral_identity(st)
        _ensure_mount_points(st)
        if generate_key:
            _generate_build_keypair(rootfs_dir)

        p1_size = geo.PARTITION_BY_NAME["boot-resource"][2]
        p2_size = geo.PARTITION_BY_NAME["env"][2]
        p6_size = geo.PARTITION_BY_NAME["rootfs"][2]
        p7_size = geo.PARTITION_BY_NAME["UDISK"][2]

        p1_img = tmp / "p1.fat"
        p6_img = tmp / "p6.ext4"
        p7_img = tmp / "p7.ext4"
        _build_fat_p1(p1_staging, p1_img, p1_size)
        _build_ext4(st, p6_img, p6_size, geo.ROOTFS_UUID, geo.ROOTFS_HASH_SEED, "rootfs")
        _build_ext4(udisk, p7_img, p7_size, geo.UDISK_UUID, geo.UDISK_HASH_SEED, "UDISK")

        # Scan partitions for leaked personal values before writing output.
        for part_img in (p1_img, p6_img, p7_img):
            _scan_image_for_needles(part_img, forbidden_needles)

        primary_gpt = geo.build_primary_gpt()
        backup_gpt = geo.build_backup_gpt()
        env_pri = geo.build_uboot_env(flag=1, part_size=p2_size)
        env_red = geo.build_uboot_env(flag=0, part_size=p2_size)

        tmp_out = out_path.with_name(out_path.name + ".tmp")
        if tmp_out.exists() or tmp_out.is_symlink():
            tmp_out.unlink()

        fd = os.open(tmp_out, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o644)
        try:
            os.ftruncate(fd, geo.DISK_TOTAL_SIZE)
            _pwrite_all(fd, primary_gpt, 0)
            _pwrite_all(fd, primary_gpt, geo.LBA_LOGICAL_OFFSET * geo.SECTOR_SIZE)
            _copy_sparse(p1_img, fd, geo.PARTITION_BY_NAME["boot-resource"][0] * geo.SECTOR_SIZE, p1_size)
            for name, env in (("env", env_pri), ("env-redund", env_red)):
                first, last, _, _ = geo.PARTITION_BY_NAME[name]
                if not any(first <= sector <= last for sector, _, _ in boot_parts):
                    _pwrite_all(fd, env, first * geo.SECTOR_SIZE)
            _copy_sparse(p6_img, fd, geo.PARTITION_BY_NAME["rootfs"][0] * geo.SECTOR_SIZE, p6_size)
            _copy_sparse(p7_img, fd, geo.PARTITION_BY_NAME["UDISK"][0] * geo.SECTOR_SIZE, p7_size)
            _pwrite_all(fd, backup_gpt, geo.LBA_BACKUP_GPT_ENTRIES * geo.SECTOR_SIZE)
            for sector, data, _ in boot_parts:
                _pwrite_all(fd, data, sector * geo.SECTOR_SIZE)
        finally:
            os.close(fd)
        tmp_out.replace(out_path)

    out_stat = out_path.stat()
    return {
        "out": str(out_path),
        "size_bytes": out_stat.st_size,
        "allocated_bytes": out_stat.st_blocks * 512,
        "ota_sha256": ota_digest,
        "versions": versions,
        "skipped_personal_count": len(skipped_personal),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rootfs", type=Path, required=True, help="Rootfs tar (its owners are kept) or directory (all files become 0:0)")
    parser.add_argument("--ota", type=Path, required=True, help="Official Adventurer5MPro OTA .tgz")
    parser.add_argument("--out", type=Path, required=True, help="Output sparse raw disk image")
    parser.add_argument(
        "--ota-version",
        choices=sorted(geo.KNOWN_OTA_SHA256),
        default=geo.DEFAULT_OTA_VERSION,
        help="Version the OTA must be, checked by SHA-256 (default: %(default)s)",
    )
    parser.add_argument("--ota-sha256", type=str, default=None, help="Expected SHA-256, for a version not listed")
    parser.add_argument(
        "--generate-key",
        action="store_true",
        help="Put a random RSA key pair in /opt (local use; not reproducible, and a private key fails the leak scan)",
    )
    parser.add_argument(
        "--boot-area",
        type=Path,
        default=None,
        help="Output directory of tools/bootchain/build.sh: also write its boot0, TOC1 and environments",
    )
    args = parser.parse_args(argv)

    result = build_disk(
        rootfs=args.rootfs,
        ota=args.ota,
        out_path=args.out,
        expected_ota_sha256=args.ota_sha256 or geo.KNOWN_OTA_SHA256[args.ota_version],
        generate_key=args.generate_key,
        boot_area=args.boot_area,
    )
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
