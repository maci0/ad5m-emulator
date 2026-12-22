#!/usr/bin/env python3
"""Black-box probe of an eboard bootloader: bytes in, bytes and times out.

    uv run tests/mcu/iap_probe.py BOOTLOADER.bin [PROBE ...]

Only the serial link and the application flash are observed. Each probe starts
a fresh board. Times are seconds since the last byte sent, a little below 0 if the board
ran ahead; align=on ties
virtual time to host time, so they are good to some milliseconds on a host
that keeps up. ">" is sent, "<" is received; "x7" is a repeat count.
"""

import concurrent.futures
import select
import struct
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path

import test_mcu as t
from gdbremote import GdbRemote

APP = 0x08010000
BANNER = b"Ready.\r\n"


def frame(seq: int, data: bytes, pad: bytes = b"\xff", bad: bool = False) -> bytes:
    body = data.ljust(1024, pad)
    crc = t.crc_xmodem(body) ^ bad
    return struct.pack("<BBH", 1, seq & 0xFF, len(data)) + body + struct.pack("<H", crc)


class Probe:
    def __init__(self, m: t.Machine, tmp: Path) -> None:
        self.m = m
        self.tmp = tmp
        self.out: list[str] = []
        self.sent = time.monotonic()

    def send(self, data: bytes, what: str = "") -> None:
        self.m.socks[0].sendall(data)
        # The bytes need this long on the wire.
        self.sent = time.monotonic() + len(data) * 11 / 115200
        self.out.append(f"> {what or data!r}")

    def listen(self, seconds: float) -> bytes:
        """Log everything that arrives until `seconds` after the last send."""
        got = b""
        times: list[float] = []
        while (left := self.sent + seconds - time.monotonic()) > 0:
            if not select.select([self.m.socks[0]], [], [], left)[0]:
                break
            data = self.m.recv()
            times += [time.monotonic() - self.sent] * len(data)
            got += data
        runs: list[tuple[str, list[float]]] = []
        pos = 0
        while pos < len(got):
            n = len(BANNER) if got.startswith(BANNER, pos) else 1
            text = "'Ready.\\r\\n'" if n > 1 else f"{got[pos]:02x}"
            if not runs or runs[-1][0] != text:
                runs.append((text, []))
            runs[-1][1].append(times[pos])
            pos += n
        for text, at in runs:
            span = f"{at[0]:.3f}"
            if len(at) > 1:
                span += f"..{at[-1]:.3f} x{len(at)}"
            self.out.append(f"< {text} at {span}")
        self.out.append(f"  (listened {seconds} s)")
        self.sent = time.monotonic()
        return got

    def ready(self) -> None:
        self.m.recv_until(BANNER)
        self.sent = time.monotonic()

    def flash(self, addr: int, n: int) -> bytes:
        while not (self.tmp / "gdb").exists():
            time.sleep(0.02)
        g = GdbRemote(self.tmp / "gdb", 20)
        try:
            data = b""
            while len(data) < n:
                size = min(1024, n - len(data))
                data += bytes.fromhex(g.call(f"m{addr + len(data):x},{size:x}"))
        finally:
            g.call("D")
            g.close()
        return data

    def note(self, text: str) -> None:
        self.out.append(f"= {text}")


A, B, C = (bytes((i * k + k) & 0xFF for i in range(1024)) for k in (3, 5, 7))


def sync(p: Probe) -> None:
    p.ready()
    p.send(b"C")
    p.listen(2.0)


def banner(p: Probe) -> None:
    p.sent = time.monotonic()
    p.listen(3.0)


def sync_idle(p: Probe) -> None:
    sync(p)
    p.send(b"C")
    p.listen(12.0)


def boot_app(p: Probe) -> None:
    p.ready()
    p.send(b"A")
    p.listen(1.5)


def boot_empty(p: Probe) -> None:
    p.ready()
    p.send(b"A")
    p.listen(3.0)
    p.send(b"C")
    p.listen(2.0)
    p.send(b"A")
    p.listen(2.0)


def good_blocks(p: Probe) -> None:
    sync(p)
    for i, data in enumerate((A, B, C[:100])):
        p.send(frame(i, data, pad=b"\x00"), f"block {i}, {len(data)} B, padded 00")
        p.listen(0.6)
    data = p.flash(APP, 4096)
    p.note(f"block 0 stored: {data[:1024] == A}, block 1: {data[1024:2048] == B}")
    p.note(f"block 2 data stored: {data[2048:2148] == C[:100]}")
    p.note(f"padding of block 2 in flash: {set(data[2148:3072])}")
    p.note(f"after it: {set(data[3072:])}")
    p.send(b"\x04")
    p.listen(4.0)


def erase_range(p: Probe) -> None:
    """The stock application is in flash; what does 'C' alone erase?"""
    before = p.flash(APP, 40 * 1024)
    sync(p)
    after = p.flash(APP, 40 * 1024)
    p.note(
        f"application before 'C' blank: {set(before) == {255}}, after: "
        f"{set(after) == {255}}"
    )


def bad_crc(p: Probe) -> None:
    sync(p)
    p.send(frame(0, A), "block 0")
    p.listen(0.6)
    p.send(frame(1, B, bad=True), "block 1 with a wrong CRC")
    p.listen(0.6)
    p.send(frame(1, B), "block 1")
    p.listen(0.6)
    p.send(frame(2, C), "block 2")
    p.listen(0.6)
    data = p.flash(APP, 3072)
    p.note(f"flash is block 0, 1, 2: {data == A + B + C}")


def bad_then_eot(p: Probe) -> None:
    sync(p)
    p.send(frame(0, A, bad=True), "block 0 with a wrong CRC")
    p.listen(0.3)
    p.send(b"\x04")
    p.listen(3.0)


def sequence(p: Probe) -> None:
    sync(p)
    p.send(frame(0, A), "block 0")
    p.listen(0.6)
    p.send(frame(0, A), "block 0 again")
    p.listen(0.6)
    p.send(frame(9, B), "block numbered 9")
    p.listen(0.6)
    data = p.flash(APP, 3072)
    names = {A: "0", B: "9", b"\xff" * 1024: "blank"}
    p.note(f"flash: {[names.get(data[i:i + 1024], '?') for i in (0, 1024, 2048)]}")


def short_block(p: Probe) -> None:
    sync(p)
    p.send(frame(0, A)[:500], "first 500 bytes of block 0")
    p.listen(3.0)
    p.send(frame(0, A), "block 0")
    p.listen(1.0)
    p.note(f"flash is block 0: {p.flash(APP, 1024) == A}")


def stray(p: Probe) -> None:
    p.ready()
    p.send(b"Z")
    p.listen(1.2)
    p.send(b"\x04")
    p.listen(3.0)


def eot_boot(p: Probe) -> None:
    """'A' directly after the acknowledge of EOT."""
    image = t.EBOARD_BIN.read_bytes()
    p.ready()
    p.send(b"C")
    p.m.recv_until(b"\x06")
    for i in range(0, len(image), 1024):
        p.m.socks[0].sendall(frame(i // 1024, image[i : i + 1024]))
        p.m.recv_until(b"\x06")
    p.note("stock application downloaded")
    p.send(b"\x04")
    p.m.recv_until(b"\x06")
    p.note("first acknowledge of EOT")
    p.send(b"A")
    p.listen(3.0)
    p.send(b"A")
    p.listen(1.0)


def mid_download(p: Probe) -> None:
    sync(p)
    p.send(frame(0, A), "block 0")
    p.listen(0.6)
    p.send(b"C")
    p.listen(1.0)
    p.send(b"A")
    p.listen(3.0)


def eot_first(p: Probe) -> None:
    sync(p)
    p.send(b"\x04")
    p.listen(4.0)


# probe, does the board start with the stock application in flash
PROBES: dict[str, tuple[Callable[[Probe], None], bool]] = {
    "banner": (banner, False),
    "sync_idle": (sync_idle, False),
    "boot_app": (boot_app, True),
    "boot_empty": (boot_empty, False),
    "good_blocks": (good_blocks, False),
    "erase_range": (erase_range, True),
    "bad_crc": (bad_crc, False),
    "bad_then_eot": (bad_then_eot, False),
    "sequence": (sequence, False),
    "short_block": (short_block, False),
    "stray": (stray, False),
    "eot_boot": (eot_boot, False),
    "mid_download": (mid_download, False),
    "eot_first": (eot_first, False),
}


def run(iap: Path, name: str) -> str:
    body, app = PROBES[name]
    with tempfile.TemporaryDirectory(prefix="ad5m-probe-") as d:
        tmp = Path(d)
        extra = ["-icount", "align=on", *t.IDLE_SKIP]
        extra += ["-gdb", f"unix:{tmp / 'gdb'},server=on,wait=off"]
        m = (t.eboard if app else t.empty_eboard)(tmp, extra, iap=iap)
        p = Probe(m, tmp)
        try:
            body(p)
        except (OSError, AssertionError) as e:
            p.out.append(f"! {type(e).__name__}: {e}")
        finally:
            m.close()
    return "\n".join([f"## {name}", *p.out, ""])


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    names = sys.argv[2:] or list(PROBES)
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        for text in pool.map(lambda n: run(Path(sys.argv[1]), n), names):
            print(text, flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
