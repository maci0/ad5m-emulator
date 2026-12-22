#!/usr/bin/env python3
"""Boot the stock kernel again and again and capture a boot that stops.

Usage: stall_hunt.py --kernel uImage --dtb sunxi.dtb --disk emmc.img \
                     --out DIR [--boots 20] [-- QEMU arguments]

A boot is stalled when the console prints nothing for --quiet wall seconds
before the login prompt, and again for that long after its state was read. The
state is read twice, one second apart, through the gdb stub: CPU and generic
timer registers, stacks, SMHC, UART3 and DMAC. Exits 1 if a boot stalled.
"""
import argparse
import pathlib
import socket
import subprocess
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]
# T113-S3 user manual, memory map. The GIC is missing: QEMU's model needs a
# running CPU for each access and crashes on one from the gdb stub.
REGIONS = {
    "smhc0": (0x04020000, 40), "smhc2": (0x04022000, 40),
    "uart3": (0x02500C00, 34), "dmac": (0x03002000, 16),
}


def capture(sock: pathlib.Path, dest: pathlib.Path) -> None:
    script = ["set pagination off", "set confirm off", "set architecture armv7",
              f"target remote {sock.resolve()}", "info threads"]
    for cpu in (1, 2):
        script += [f"thread 1.{cpu}", "info registers", "info all-registers",
                   "x/96wx $sp"]
    script.append("maintenance packet Qqemu.PhyMemMode:1")
    for name, (addr, words) in REGIONS.items():
        script += [f"echo \\n== {name}\\n", f"x/{words}wx {addr:#x}"]
    script += ["maintenance packet Qqemu.PhyMemMode:0", "detach"]
    args = ["gdb", "-q", "-nx", "-batch"]
    for line in script:
        args += ["-ex", line]
    with open(dest, "w") as f:
        subprocess.run(args, stdout=f, stderr=subprocess.STDOUT, timeout=30,
                       check=False)


def boot(o: argparse.Namespace, n: int) -> str:
    gdb, con = o.out / f"gdb-{n}", o.out / f"con-{n}"
    for p in (gdb, con):
        p.unlink(missing_ok=True)
    with open(o.out / f"boot-{n}.err", "w") as err:
        q = subprocess.Popen(
            [str(o.qemu), "-M", "ad5m", "-kernel", o.kernel, "-dtb", o.dtb,
             "-drive", f"if=sd,index=0,format=raw,snapshot=on,file={o.disk}",
             "-display", "none", "-monitor", "none", "-nic", "none",
             "-gdb", f"unix:{gdb},server=on,wait=off",
             "-serial", f"unix:{con},server=on,wait=on", *o.qemu_args],
            stdin=subprocess.DEVNULL, stderr=err)
    text, captured, slow = b"", -1, ""
    try:
        start = time.monotonic()
        while True:
            s = socket.socket(socket.AF_UNIX)
            try:
                s.connect(str(con))
                break
            except OSError:
                s.close()
                if time.monotonic() - start > 20:
                    return "QEMU did not start"
                time.sleep(0.05)
        s.settimeout(0.5)
        last = time.monotonic()
        while b"login:" not in text:
            if q.poll() is not None:
                return f"QEMU exited with {q.returncode}"
            try:
                data = s.recv(65536)
            except TimeoutError:
                data = b""
            now = time.monotonic()
            if data:
                text, last = text + data, now
            elif now - last > o.quiet:
                if captured == len(text):
                    return "STALL"
                for i in (1, 2):
                    capture(gdb, o.out / f"stall-{n}.{i}")
                    time.sleep(1)
                captured, slow, last = len(text), " after a pause", now
            if now - start > o.limit:
                return "limit reached while still printing"
        return "ok" + slow
    finally:
        (o.out / f"boot-{n}.log").write_bytes(text)
        q.terminate()
        try:
            q.wait(10)
        except subprocess.TimeoutExpired:
            q.kill()
            q.wait()


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--qemu", default=ROOT / "build/native/qemu-system-arm")
    ap.add_argument("--kernel", required=True)
    ap.add_argument("--dtb", required=True)
    ap.add_argument("--disk", required=True)
    ap.add_argument("--out", type=pathlib.Path, required=True)
    ap.add_argument("--boots", type=int, default=20)
    ap.add_argument("--first", type=int, default=0)
    ap.add_argument("--quiet", type=float, default=20, help="wall s")
    ap.add_argument("--limit", type=float, default=120, help="wall s")
    ap.add_argument("qemu_args", nargs="*")
    o = ap.parse_args()
    o.out.mkdir(parents=True, exist_ok=True)
    bad = 0
    for n in range(o.first, o.first + o.boots):
        began = time.monotonic()
        result = boot(o, n)
        bad += not result.startswith("ok")
        print(f"{n}: {result} ({time.monotonic() - began:.0f} s)", flush=True)
    return bool(bad)


if __name__ == "__main__":
    sys.exit(main())
