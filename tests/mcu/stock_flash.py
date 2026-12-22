#!/usr/bin/env python3
"""Run the stock flasher binaries of an OTA against the emulated boards.

    uv run tests/mcu/stock_flash.py [-v] [BOOTLOADER.bin ...]

IAPCommand runs in qemu-arm user mode inside a bubblewrap sandbox. Its serial
port is a pty; this script copies the bytes to the board and records them.
The board starts with an empty application flash. Afterwards the flash is
compared with the image, 'A' starts the application and it must identify.

Default bootloaders: ours, and the factory dump if it exists.
    AD5M_CONTROL    unpacked control package of an OTA (IAPCommand, images)
    AD5M_ROOTFS     ARM root filesystem with glibc for the flasher
"""

import argparse
import concurrent.futures
import dataclasses
import os
import pty
import re
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import tty
from pathlib import Path

import test_mcu as t
from gdbremote import GdbRemote

CONTROL = Path(os.environ.get("AD5M_CONTROL", ""))
ROOTFS = Path(os.environ.get("AD5M_ROOTFS", ""))
LIMIT = 60.0
APP = 0x08010000


@dataclasses.dataclass
class Result:
    log: list[tuple[str, bytes]]  # direction, bytes; neighbours are joined
    text: str
    status: int
    flags: str


def record(log: list[tuple[str, bytes]], way: str, data: bytes) -> None:
    if log and log[-1][0] == way:
        log[-1] = (way, log[-1][1] + data)
    else:
        log.append((way, data))


def sandbox(tmp: Path, binds: list[tuple[Path, str]]) -> list[str]:
    """No network, read-only host, private /root and work directory."""
    work = tmp / "work"
    root = tmp / "root"
    work.mkdir()
    root.mkdir()
    (work / "Update").touch()
    cmd = ["bwrap", "--unshare-all", "--die-with-parent", "--ro-bind", "/", "/"]
    cmd += ["--dev", "/dev", "--proc", "/proc", "--tmpfs", "/home"]
    cmd += ["--bind", str(root), "/root", "--bind", str(work), "/mnt"]
    cmd += ["--tmpfs", "/tmp", "--ro-bind", str(ROOTFS), "/tmp/rootfs"]
    cmd += ["--ro-bind", str(CONTROL), "/tmp/control"]
    for src, dst in binds:
        cmd += ["--dev-bind", str(src), dst]
    return [*cmd, "--chdir", "/mnt", "qemu-arm", "-L", "/tmp/rootfs"]


def iapcommand(tmp: Path, m: t.Machine, corrupt: int | None) -> Result:
    host, port = pty.openpty()
    tty.setraw(port)
    name = os.ttyname(port)
    cmd = sandbox(tmp, [(Path(name), "/dev/ttyS1")])
    cmd += ["/tmp/control/IAPCommand", f"/tmp/control/{t.EBOARD.name}", "/dev/ttyS1"]
    out = tmp / "flasher.txt"
    log: list[tuple[str, bytes]] = []
    board = m.socks[0]
    to_host, to_board = bytearray(), bytearray()
    os.set_blocking(host, False)
    sent = 0
    # 'C', then blocks of 1030 bytes: byte 500 of the chosen block.
    target = None if corrupt is None else 1 + 1030 * corrupt + 500
    with out.open("wb") as f:
        p = subprocess.Popen(
            cmd, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT
        )
        try:
            end = time.monotonic() + LIMIT
            while p.poll() is None:
                if time.monotonic() > end:
                    p.terminate()
                    p.wait(10)
                    break
                # Queue both ways: a full pty must not stop the board.
                want = [f for f, q in ((host, to_host), (board, to_board)) if q]
                ready = select.select([host, board], want, [], 0.1)
                if host in ready[1]:
                    del to_host[: os.write(host, to_host)]
                if board in ready[1]:
                    del to_board[: board.send(to_board, socket.MSG_DONTWAIT)]
                for r in ready[0]:
                    if r is board:
                        data = m.recv()
                        record(log, "<", data)
                        to_host += data
                    else:
                        data = os.read(host, 4096)
                        if target is not None and sent <= target < sent + len(data):
                            i = target - sent
                            data = data[:i] + bytes([data[i] ^ 1]) + data[i + 1 :]
                        sent += len(data)
                        record(log, ">", data)
                        to_board += data
        finally:
            if p.poll() is None:
                p.terminate()
                p.wait(10)
            os.close(host)
            os.close(port)
    flags = f"N32 {'created' if (tmp / 'root/N32').exists() else 'missing'}, "
    flags += f"Update {'kept' if (tmp / 'work/Update').exists() else 'removed'}"
    return Result(log, out.read_text(errors="replace"), p.returncode, flags)


def show(way: str, data: bytes) -> str:
    text = data.replace(b"Ready.\r\n", b"[R]")
    if len(text) > 40:
        text = text[:16] + b"..."
    return f"{way} {len(data):5} B {text!r}"


def exchange(log: list[tuple[str, bytes]]) -> list[str]:
    """Both directions without banners; a run of NAK counts as one."""
    out: list[str] = []
    for way, data in log:
        if way == "<":
            data = re.sub(rb"\x15+", b"\x15", data.replace(b"Ready.\r\n", b""))
        if data:
            out.append(f"{way} {data.hex()}")
    return out


def flash(iap: Path, corrupt: int | None, verbose: bool) -> tuple[str, Result | None]:
    image = t.EBOARD_BIN.read_bytes()
    r: Result | None = None
    lines = [f"## {iap}"]
    began = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="ad5m-flash-") as d:
        tmp = Path(d)
        gdb = tmp / "gdb"
        extra = [*t.IDLE_SKIP, "-gdb", f"unix:{gdb},server=on,wait=off"]
        m = t.empty_eboard(tmp, extra, iap)
        m.deadline = time.monotonic() + LIMIT + 30
        try:
            r = iapcommand(tmp, m, corrupt)
            if verbose:
                lines += ["", r.text]
            naks = sum(d.count(b"\x15") for w, d in r.log if w == "<")
            again = r.text.count("send error. again")
            lines.append(f"NAK bytes {naks}, blocks the flasher sent again {again}")
            lines.append(f"exit status {r.status}, {r.flags}")
            g = GdbRemote(gdb, 20)
            data = b""
            while len(data) < len(image):
                n = min(1024, len(image) - len(data))
                data += bytes.fromhex(g.call(f"m{APP + len(data):x},{n:x}"))
            g.call("D")
            g.close()
            lines.append(f"flash equals the image: {data == image}")
            if data != image:
                bad = next(i for i, x in enumerate(image) if data[i] != x)
                lines.append(f"first difference at {APP + bad:#x}")
            t.eboard_boot(m)
            t.check_dict(m.identify())
            lines.append("'A' after the next banner: application identifies")
            ok = r.status == 0 and data == image
        except Exception as e:  # noqa: BLE001 (reported with the recording)
            lines.append(f"{type(e).__name__}: {e}")
            ok = False
        finally:
            m.close()
    lines.append(f"{'ok' if ok else 'FAIL'} in {time.monotonic() - began:.1f} s")
    if verbose and r:
        lines[1:1] = [show(*x) for x in r.log]
    return "\n".join(lines), r


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("-v", action="store_true", help="flasher output and all bytes")
    ap.add_argument("--corrupt", type=int, metavar="N", help="damage block N once")
    ap.add_argument("iap", nargs="*", type=Path)
    opts = ap.parse_args()
    if not shutil.which("bwrap") or not shutil.which("qemu-arm"):
        print("skip: needs bwrap and qemu-arm")
        return 0
    if not (CONTROL / "IAPCommand").exists() or not (ROOTFS / "lib").exists():
        print("skip: set AD5M_CONTROL and AD5M_ROOTFS")
        return 0
    iaps = opts.iap or [t.build_iap(t.IAP.parent)]
    if not opts.iap and t.FACTORY_IAP.exists():
        iaps.append(t.FACTORY_IAP)
    failed = 0
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda i: flash(i, opts.corrupt, opts.v), iaps))
    for text, _ in results:
        print(text)
        failed += not text.splitlines()[-1].startswith("ok")
    logs = [exchange(r.log) for _, r in results if r]
    if len(logs) == 2:
        print(f"exchange equal, without banners: {logs[0] == logs[1]}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
