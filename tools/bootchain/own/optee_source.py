#!/usr/bin/env python3
"""Make the source archive that goes with the published OP-TEE.

Usage: optee_source.py optee-src.tar.gz AD5M_DECOMP OUT.tar.bz2

AD5M_DECOMP is a clone of ad5m-decomp at the commit of optee.sh. The archive
has the release of optee_os as it was loaded and unpacked, and the patches,
files and scripts of ad5m-decomp that the build reads, so that it can be built
without either address. It writes nothing if a file has a notice against
redistribution. The same input gives the same bytes.
"""

import hashlib
import subprocess
import sys
from pathlib import Path

import source

ORIGIN_SHA256 = "1662d74cd682ebfe1d52b3ced8a61c2d490a12a011b9c4255a73bd6b460e1b58"
COMMIT = "ae6640a3bdf45433b723dfb6fa3a4b0652950b20"
TOP = "optee-3.7.0-ad5m-decomp-ae6640a3"
PARTS = ("vendor/optee", "tools/build/build-stock-optee.sh", "tools/build/build-stock-optee-standby.sh")
# Read by a person: "for internal use only" is about a function; Apache-2.0.
REVIEWED = {f"optee_os/lib/libmbedtls/mbedtls/include/mbedtls/sha{n}.h" for n in (256, 512)}
README = f"""\
Source of the OP-TEE in the boot area of ad5m-emulator.

optee-src.tar.gz  optee_os 3.7.0, commit a2fa5018cb595a9cd9ab62e82c7485ca57a62084,
                  SHA-256 {ORIGIN_SHA256}
optee_os/         the same, unpacked
ad5m-decomp/      patches, files and scripts of https://github.com/maci0/ad5m-decomp,
                  commit {COMMIT}

To build it, with python3, pycryptodome, pyelftools and cryptography, and the
compiler gcc-linaro-5.3.1-2016.05-x86_64_arm-linux-gnueabi:

  OPTEE_STOCK_METADATA=1 CROSS_COMPILE=.../bin/arm-linux-gnueabi- \\
    ad5m-decomp/tools/build/build-stock-optee.sh optee-src.tar.gz OUT_DIR

The licence of every file that is compiled is in docs/bootchain-own-licences.md
of https://github.com/maci0/ad5m-emulator.
"""


def git(clone: Path, *args: str) -> bytes:
    return subprocess.run(["git", "-C", clone, *args], check=True, timeout=60, capture_output=True).stdout


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    archive, clone, out = map(Path, argv)
    data = archive.read_bytes()
    if hashlib.sha256(data).hexdigest() != ORIGIN_SHA256:
        raise ValueError(f"{archive} does not have SHA-256 {ORIGIN_SHA256}")
    files = {f"optee_os/{name}": entry for name, entry in source.read(archive).items() if name}
    for line in git(clone, "ls-tree", "-r", COMMIT, "--", *PARTS).decode().splitlines():
        mode, _, rest = line.split(" ", 2)
        blob, _, name = rest.partition("\t")
        files[f"ad5m-decomp/{name}"] = (int(mode[-3:], 8), git(clone, "cat-file", "blob", blob))
    if left := {n: why for n, why in source.find(files).items() if why != "not text" and n not in REVIEWED}:
        raise ValueError("may not be published:\n" + "\n".join(f"  {n}: {why}" for n, why in left.items()))
    files["optee-src.tar.gz"] = (0o644, data)
    files["README"] = (0o644, README.encode())
    source.write(files, out, TOP)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        print(f"optee_source.py: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
