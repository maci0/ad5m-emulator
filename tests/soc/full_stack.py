#!/usr/bin/env python3
"""Run the full stock stack until a virtual time and save what it did.

Usage: full_stack.py --disk emmc.img --until 700 --out DIR [options] [T:CMD...]

Writes to DIR: console.log, qemu.err, printer.log (klippy's log, read from the
overlay after the run), deposits.bin (raw Ad5mDepRecord structs, for
tools/verify/compare-motion.ts), screen-<s>.png at each --shot time, and
rate.csv with wall seconds, virtual seconds and executed insns. The disk is
opened through an overlay and is not changed.

Each CMD runs in a root shell on the serial console from virtual second T on.
The stock image has a root password, so they need an image without one. With
--query N klippy is asked for its state and temperatures every N virtual s
through the same shell, because it logs no statistics when idle. The last query
comes 20 s before the end and is followed by sync.
"""
import argparse
import base64
import json
import pathlib
import re
import socket
import subprocess
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "tests/plant")]
import child
from twin import DEP_LEN, Twin

# Partition 7, UDISK, of the stock GPT
UDISK_START = 2840588
UDISK_SECTORS = 12429267
PYTHON = "/opt/Python-3.7.11/bin/python3.7"
QUERY = pathlib.Path(__file__).with_name("klippy_query.py")
LOG = "/logFiles/printer.log"


class Qmp:
    def __init__(self, path: pathlib.Path):
        deadline = time.monotonic() + 20
        while True:
            try:
                self.sock = socket.socket(socket.AF_UNIX)
                self.sock.connect(str(path))
                break
            except OSError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.05)
        self.sock.settimeout(60)
        self.file = self.sock.makefile("rw")
        self.file.readline()
        self.run("qmp_capabilities")

    def run(self, cmd: str, **args):
        self.file.write(json.dumps({"execute": cmd, "arguments": args}) + "\n")
        self.file.flush()
        while True:
            reply = json.loads(self.file.readline())
            if "error" in reply:
                raise RuntimeError(f"{cmd}: {reply['error']['desc']}")
            if "return" in reply:
                return reply["return"]


def touch(qmp: Qmp, x: int, y: int, down: bool) -> None:
    """Press or release the 800x480 panel."""
    events = [{"type": "abs", "data": {"axis": a, "value": v * 32767 // n}}
              for a, v, n in (("x", x, 799), ("y", y, 479))]
    events.append({"type": "btn", "data": {"button": "left", "down": down}})
    qmp.run("input-send-event", events=events)


def save_log(qemu_img: pathlib.Path, disk: pathlib.Path,
             out: pathlib.Path) -> pathlib.Path:
    """Copy klippy's log out of the data partition of a stopped machine."""
    log, part = out / "printer.log", out / "udisk.raw"
    log.unlink(missing_ok=True)
    image = (f"driver=raw,offset={UDISK_START * 512},"
             f"size={UDISK_SECTORS * 512},file.driver=qcow2,"
             f"file.file.driver=file,file.file.filename={disk}")
    subprocess.run([qemu_img, "convert", "-U", "--image-opts", "-O", "raw",
                    image, str(part)], check=True, timeout=120)
    # The machine was switched off: replay the journal. 1 is "corrected".
    subprocess.run(["e2fsck", "-fy", str(part)], timeout=60,
                   capture_output=True, check=False)
    subprocess.run(["debugfs", "-R", f"dump {LOG} {log}", str(part)],
                   check=True, timeout=60, capture_output=True)
    part.unlink()
    return log


def save_deposits(twin: Twin, out: pathlib.Path) -> list[str]:
    """Write the deposition ring; it must not have wrapped."""
    head = twin.state()["dep_head"]
    base = twin.head["off_dep_ring"]
    (out / "deposits.bin").write_bytes(
        twin.map[base:base + min(head, DEP_LEN) * 32])
    return [f"{head} deposits do not fit in the ring"] \
        if head > DEP_LEN else []


def unfinished(virt: float, until: float, code: int | None) -> list[str]:
    """Reasons why the machine did not run until its end, --until."""
    if code is not None:
        return [f"QEMU ended by itself at {virt:.1f} s, exit {code}"]
    if virt < until:
        return [f"cut off by --limit at {virt:.1f} of {until:.1f} s"]
    return []


def verdict(log: str, console: str, asked: bool,
            heaters_off: bool = True) -> list[str]:
    """Reasons why the run does not count, from klippy's log and answers."""
    faults = [f"no '{want}' in klippy's log" for want in (
        "Configured MCU 'mcu'", "Configured MCU 'eboard'") if want not in log]
    faults += re.findall(r"^.*(?:MCU .* shutdown|Timer too close|Lost comm"
                         r"|Transition to shutdown).*$", log, re.MULTILINE)
    stats = re.findall(r"^Stats .*$", log, re.MULTILINE)
    freqs = [int(f) for f in re.findall(r" freq=(\d+)", stats[-1])] \
        if stats else []
    print(f"MCU clocks against the guest clock: {freqs} Hz")
    if len(freqs) != 2 or any(abs(f - 144e6) > 144e6 / 1000 for f in freqs):
        faults.append("an MCU clock is more than 0.1 % off 144 MHz")
    if not asked:
        return faults
    answers = [json.loads(a) for a in
               re.findall(r"^KLIPPY (\{.*\})\s*$", console, re.MULTILINE)]
    states = [a["state"] for a in answers if "state" in a]
    temps = [(a["status"]["extruder"]["temperature"],
              a["status"]["heater_bed"]["temperature"])
             for a in answers if "status" in a]
    print(f"klippy states: {states}\nextruder, bed: {temps}")
    if not states or len(states) != len(temps) or set(states) != {"ready"}:
        faults.append("klippy was not ready at each question")
    if heaters_off and any(not 15 < t < 40 for pair in temps for t in pair):
        faults.append("a temperature is outside 15 to 40 C")
    return faults


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--qemu", default=ROOT / "build/native/qemu-system-arm")
    ap.add_argument("--kernel", required=True)
    ap.add_argument("--dtb", required=True)
    ap.add_argument("--disk", required=True)
    ap.add_argument("--mcus", required=True, help="control-* directory")
    ap.add_argument("--iap", required=True, help="eboard bootloader dump")
    ap.add_argument("--icount", default="shift=1,sleep=off")
    ap.add_argument("--until", type=float, default=700, help="virtual s")
    ap.add_argument("--limit", type=float, default=600, help="wall s")
    ap.add_argument("--shot", type=float, action="append", default=[])
    ap.add_argument("--tap", action="append", default=[],
                    help="T:X,Y, press for 0.3 virtual s at T")
    ap.add_argument("--query", type=float, default=0,
                    help="virtual s between two questions to klippy")
    ap.add_argument("--out", type=pathlib.Path, required=True)
    ap.add_argument("--qemu-arg", action="append", default=[])
    ap.add_argument("cmds", nargs="*")
    o = ap.parse_args()
    # The query script is written at 60 s, the last question comes at the end.
    if o.query and o.until < 85:
        ap.error("--query needs --until 85 or more")

    o.out.mkdir(parents=True, exist_ok=True)
    # scripts/build-native.sh builds both.
    qemu_img = pathlib.Path(o.qemu).with_name("qemu-img")
    disk, sock = o.out / "disk.qcow2", o.out / "qmp.sock"
    twin_file, con = o.out / "twin", o.out / "con.sock"
    for p in (sock, twin_file, con, disk):
        p.unlink(missing_ok=True)
    subprocess.run([qemu_img, "create", "-q", "-f", "qcow2", "-F", "raw",
                    "-b", str(pathlib.Path(o.disk).resolve()), str(disk)],
                   check=True)
    mcus = pathlib.Path(o.mcus)
    machine = ",".join([
        "ad5m", f"twin={twin_file.resolve()}",
        f"mainboard-fw={next(mcus.glob('Mainboard-*.bin'))}",
        f"eboard-fw={next(mcus.glob('Eboard-*.hex'))}",
        f"eboard-boot={o.iap}"])
    args = [str(o.qemu), "-M", machine, "-kernel", o.kernel, "-dtb", o.dtb,
            "-drive", f"if=sd,index=0,format=qcow2,file={disk}",
            "-display", "none", "-monitor", "none", "-nic", "none",
            "-qmp", f"unix:{sock},server=on,wait=off",
            "-serial", f"unix:{con},server=on,wait=off",
            *([] if o.icount == "off" else ["-icount", o.icount]),
            *o.qemu_arg]
    text, state, step = b"", {}, 0
    shots = sorted(o.shot or [o.until - 5])
    cmds = [(float(t), c) for t, _, c in (c.partition(":") for c in o.cmds)]
    if o.query:
        code = base64.b64encode(QUERY.read_bytes()).decode()
        write = f"open('/tmp/q.py','wb').write(base64.b64decode('{code}'))"
        cmds.append((60, f'{PYTHON} -c "import base64;{write}"'))
        at = max(o.query, 61)
        while at < o.until - 20:
            cmds.append((at, f"{PYTHON} /tmp/q.py"))
            at += o.query
        cmds.append((o.until - 20, f"{PYTHON} /tmp/q.py; sync"))
    cmds.sort(key=lambda c: c[0])
    touches = []
    for tap in o.tap:
        at, x, y = (float(v) for v in re.split("[:,]", tap))
        touches += [(at, int(x), int(y), True),
                    (at + 0.3, int(x), int(y), False)]
    touches.sort()
    with open(o.out / "qemu.err", "w") as err:
        q = child.start(args, stdin=subprocess.DEVNULL, stderr=err)
    start = time.monotonic()
    with (open(o.out / "rate.csv", "w") as rate,
          open(o.out / "console.log", "wb") as console):
        try:
            qmp = Qmp(sock)
            serial = socket.socket(socket.AF_UNIX)
            serial.connect(str(con))
            serial.settimeout(0.2)
            twin = Twin(str(twin_file))
            next_row = virt = 0.0
            while q.poll() is None:
                try:
                    data = serial.recv(65536)
                    console.write(data)
                    console.flush()
                    text += data
                except TimeoutError:
                    pass
                wall = time.monotonic() - start
                state = twin.state()
                virt = state["vtime_ns"] / 1e9
                if wall >= next_row:
                    rate.write(f"{wall:.1f},{virt:.3f},"
                               f"{state['insns_total']}\n")
                    rate.flush()
                    next_row = wall + 2
                if touches and virt >= touches[0][0]:
                    touch(qmp, *touches.pop(0)[1:])
                while shots and virt >= shots[0]:
                    name = o.out / f"screen-{shots.pop(0):.0f}.png"
                    qmp.run("screendump", filename=str(name.resolve()),
                            format="png")
                if step == 0 and cmds and b"login:" in text:
                    serial.sendall(b"root\n")
                    step, text = 1, b""
                elif step == 1 and cmds and virt >= cmds[0][0] and \
                        b"# " in text.rpartition(b"\nEND")[2]:
                    serial.sendall(cmds.pop(0)[1].encode() + b'; echo EN""D\n')
                    step, text = 2, b""
                elif step == 2 and b"\nEND" in text:
                    step = 1
                if virt >= o.until or wall >= o.limit:
                    break
            print(f"wall {wall:.0f} s, virtual {virt:.1f} s, "
                  f"{state['insns_total'] / max(virt, 1e-9) / 1e6:.1f} "
                  "M insns/s, "
                  f"exit {q.poll()}")
            faults = unfinished(virt, o.until, q.poll())
        finally:
            child.stop(q, 20)
    lines = ""
    log = save_log(qemu_img, disk, o.out)
    disk.unlink()
    if log.exists():
        lines = log.read_text(errors="replace")
    faults += verdict(lines, (o.out / "console.log").read_text(
        errors="replace"), o.query > 0, not o.tap)
    faults += save_deposits(twin, o.out)
    print("\n".join(faults) if faults else "PASS")
    return bool(faults)



if __name__ == "__main__":
    sys.exit(main())
