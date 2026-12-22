#!/usr/bin/env python3
"""Boot the stock kernel and UI from a local eMMC image and look at the screen.

Usage: tests/display/boot.py IMAGE OUT_DIR [--seconds N] [--tap T:X,Y]...
                             [--shot T]... [--qemu PATH] [--append ARGS]
                             [--after-ui] [--machine PROPS]
                             [-- QEMU_ARGS]

IMAGE comes from tools/image/build_disk.py. It is opened with a temporary
overlay and never written. The kernel, device tree and boot logo are read from its
first partition with mtools. Times are host seconds since the start, or since the
first picture of the UI with --after-ui. --tap goes
through the twin command ring. Vendor bytes stay in OUT_DIR; keep it in
.scratch.

Output: console.log, qemu.log, NNN.png per screendump, twin.bin, and one line
per screendump with fb_seq, the boot stage, the number of colours and the
number of rows that differ from the guest's framebuffer.
"""
import argparse
import json
import mmap
import signal
import socket
import struct
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
P1_OFFSET = 73728 * 512
UI_TIMEOUT = 150
STAGE_UI = 6     # AD5M_STAGE_UI


class Qmp:
    def __init__(self, path, proc):
        for _ in range(100):
            try:
                self.sock = socket.socket(socket.AF_UNIX)
                self.sock.connect(str(path))
                break
            except OSError:
                if proc.poll() is not None:
                    raise SystemExit(f"QEMU exited with {proc.returncode}")
                time.sleep(0.1)
        else:
            raise SystemExit("no QMP connection")
        self.sock.settimeout(20)
        self.file = self.sock.makefile("rw")
        self.file.readline()
        self("qmp_capabilities")

    def __call__(self, command, **args):
        self.file.write(json.dumps({"execute": command, "arguments": args}))
        self.file.flush()
        while True:
            reply = json.loads(self.file.readline())
            if "event" not in reply:
                return reply


class Twin:
    CMD_TOUCH = 1

    def __init__(self, path):
        sys.path.insert(0, str(ROOT / "tests/display"))
        from run import state_offset
        with open(path, "r+b") as f:
            self.mem = mmap.mmap(f.fileno(), 0)
        self.off = state_offset
        self.state, = struct.unpack_from("<I", self.mem, 12)
        self.cmd, = struct.unpack_from("<I", self.mem, 40)

    def get(self, field, fmt="<I"):
        return struct.unpack_from(fmt, self.mem, self.state + self.off(field))[0]

    def touch(self, x, y, down):
        head = self.get("cmd_head")
        struct.pack_into("<IIIIffII", self.mem, self.cmd + head % 256 * 32,
                         self.CMD_TOUCH, x, y, down, 0, 0, 0, 0)
        struct.pack_into("<I", self.mem, self.state + self.off("cmd_head"),
                         head + 1 & 0xFFFFFFFF)


def words(qmp, path, addr, n):
    r = qmp("pmemsave", val=addr, size=n * 4, filename=str(path))
    assert "return" in r, r
    return struct.unpack(f"<{n}I", path.read_bytes())


def guest_frame(qmp, tmp):
    """The UI layer's pixels, found through its registers and page table."""
    pitch, base = words(qmp, tmp, 0x510300C, 2)
    enable, bypass = (words(qmp, tmp, 0x2010000 + r, 1)[0] for r in (0x20, 0x30))
    ttb, = words(qmp, tmp, 0x2010050, 1)
    assert pitch == 3200 and not base & 0xFFF
    pages = []
    for i in range(375):
        va = base + i * 4096
        if enable & 1 and not bypass & 4:
            pde, = words(qmp, tmp, (ttb & ~0x3FFF) + (va >> 20) * 4, 1)
            pte, = words(qmp, tmp, (pde & ~0x3FF) + (va >> 12 & 0xFF) * 4, 1)
            va = pte & ~0xFFF
        pages.append(va)
    data = bytearray()
    i = 0
    while i < len(pages):
        j = i + 1
        while j < len(pages) and pages[j] == pages[i] + (j - i) * 4096:
            j += 1
        qmp("pmemsave", val=pages[i], size=(j - i) * 4096, filename=str(tmp))
        data += tmp.read_bytes()
        i = j
    return bytes(data)


def stale_rows(qmp, twin, tmp):
    """
    Rows of the scanout copy that differ from guest memory. Writes after the
    last frame are legitimately missing, so the best of several stops counts.
    """
    fb, = struct.unpack_from("<I", twin.mem, 44)
    best = None
    for _ in range(6):
        qmp("stop")
        guest, shown = guest_frame(qmp, tmp), twin.mem[fb:fb + 1536000]
        qmp("cont")
        bad = [y for y in range(480)
               if guest[y * 3200:(y + 1) * 3200] != shown[y * 3200:(y + 1) * 3200]]
        if best is None or len(bad) < len(best):
            best = bad
        if not best:
            break
        time.sleep(0.3)
    return best


def main():
    # Unwind on SIGTERM, so that QEMU is stopped too.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    argv = sys.argv[1:]
    extra = []
    if "--" in argv:
        i = argv.index("--")
        argv, extra = argv[:i], argv[i + 1:]
    ap = argparse.ArgumentParser()
    ap.add_argument("image", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--seconds", type=int, default=60)
    ap.add_argument("--tap", action="append", default=[])
    ap.add_argument("--shot", action="append", type=float, default=[])
    ap.add_argument("--append")
    ap.add_argument("--machine", default="",
                    help="more machine properties, as KEY=VALUE,...")
    ap.add_argument("--after-ui", action="store_true")
    ap.add_argument("--qemu", default=ROOT / "build/native/qemu-system-arm")
    a = ap.parse_args(argv)
    a.out.mkdir(parents=True, exist_ok=True)
    twin_path, qmp_path = a.out / "twin.bin", a.out / "qmp"
    for p in (twin_path, qmp_path):
        p.unlink(missing_ok=True)
    for f in ("uImage", "sunxi.dtb", "bootlogo.bmp"):
        if not (a.out / f).exists():
            subprocess.run(["mcopy", "-n", "-i", f"{a.image}@@{P1_OFFSET}",
                            f"::{f}", str(a.out / f)], check=True, timeout=30)
    # The card model wants a power of two; the guest sees unused space.
    disk = a.out / "disk.qcow2"
    subprocess.run([ROOT / "build/native/qemu-img", "create", "-q", "-f",
                    "qcow2", "-F", "raw", "-b", a.image.resolve(), disk, "8G"],
                   check=True, timeout=30)

    events = [(t, "shot", (0, 0)) for t in a.shot] + [(a.seconds, "shot", (0, 0))]
    for tap in a.tap:
        t, _, xy = tap.partition(":")
        x, y = map(int, xy.split(","))
        events += [(float(t), "down", (x, y)), (float(t) + 0.5, "up", (x, y))]
    events.sort(key=lambda e: e[0])

    cmd = [a.qemu, "-M", f"ad5m,twin={twin_path}" + "," * bool(a.machine) + a.machine,
           "-display", "none",
           "-global", f"t113-de.boot-logo={a.out}/bootlogo.bmp",
           "-kernel", a.out / "uImage", "-dtb", a.out / "sunxi.dtb",
           "-drive", f"file={disk},if=sd,format=qcow2,index=0",
           "-serial", f"file:{a.out}/console.log",
           "-qmp", f"unix:{qmp_path},server=on,wait=off",
           "-d", "guest_errors", "-D", a.out / "qemu.log", *extra]
    if a.append:
        cmd += ["-append", a.append]
    start = time.monotonic()
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL)
    try:
        qmp = Qmp(qmp_path, proc)
        twin = Twin(twin_path)
        while a.after_ui and twin.get("boot_stage") < STAGE_UI:
            if time.monotonic() - start > UI_TIMEOUT:
                raise SystemExit(f"no picture after {UI_TIMEOUT} s")
            if proc.poll() is not None:
                raise SystemExit(f"QEMU exited with {proc.returncode}")
            time.sleep(0.5)
        if a.after_ui:
            print(f"picture after {time.monotonic() - start:.1f} s", flush=True)
            start = time.monotonic()
        for t, kind, arg in events:
            while time.monotonic() - start < t:
                if proc.poll() is not None:
                    raise SystemExit(f"QEMU exited with {proc.returncode}")
                time.sleep(0.05)
            if kind != "shot":
                twin.touch(*arg, kind == "down")
                print(f"{t:6.1f} s  {kind} {arg}", flush=True)
                continue
            png = a.out / f"{int(t):03}.png"
            r = qmp("screendump", filename=str(png), format="png")
            fb, = struct.unpack_from("<I", twin.mem, 44)
            pixels = twin.mem[fb:fb + 800 * 480 * 4]
            colours = len(set(struct.unpack("<384000I", pixels)))
            print(f"{t:6.1f} s  {png.name} virtual "
                  f"{twin.get('vtime_ns', '<Q') / 1e9:.1f} s, stage "
                  f"{twin.get('boot_stage')}, fb_seq {twin.get('fb_seq')}, "
                  f"{colours} colours, backlight "
                  f"{twin.get('lcd_backlight', '<f'):.2f}"
                  f"{'' if 'return' in r else ' ' + str(r)}, "
                  f"{len(stale_rows(qmp, twin, a.out / 'mem'))} stale rows",
                  flush=True)
    finally:
        proc.terminate()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()


if __name__ == "__main__":
    main()
