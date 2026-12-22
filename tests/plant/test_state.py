"""Save the boards and the plant, load them in a new process, compare."""
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import time

from twin import Twin

ROOT = pathlib.Path(__file__).resolve().parents[2]
IMG = pathlib.Path(os.environ.get(
    "MCU_IMAGES", pathlib.Path.home() / "Projects/ad5m-decomp-deps/mcu-rebrew"))
KEYS = ("vtime_ns", "pos_x", "pos_y", "pos_z", "temp_hotend", "temp_bed",
        "inputs", "faults")


def start(tmp: str, name: str, *extra: str):
    p = subprocess.Popen([
        str(ROOT / "build/native/qemu-system-arm"), "-M",
        (f"ad5m-boards,twin={tmp}/{name},"
         f"eboard-app={IMG}/Eboard-20231012.hex,"
         f"eboard-boot={IMG}/ad5mpro_eboard_bootloader.bin"),
        "-kernel", str(IMG / "Mainboard-20230831.bin"), "-display", "none",
        "-monitor", "none", "-serial", "null", "-serial", "null",
        "-icount", "shift=3,sleep=on",
        "-qmp", f"unix:{tmp}/{name}.qmp,server,nowait", *extra])
    twin = Twin(f"{tmp}/{name}", timeout=10)
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(20)
    s.connect(f"{tmp}/{name}.qmp")
    f = s.makefile("rw")

    def qmp(cmd: str, **args):
        f.write(json.dumps({"execute": cmd, "arguments": args}) + "\n")
        f.flush()
        while True:
            r = json.loads(f.readline())
            assert "error" not in r, r
            if "return" in r:
                return r["return"]
    f.readline()
    qmp("qmp_capabilities")
    return p, twin, qmp


def migrated(qmp) -> None:
    for _ in range(100):
        st = qmp("query-migrate").get("status")
        assert st != "failed", qmp("query-migrate")
        if st == "completed":
            return
        time.sleep(0.1)
    raise TimeoutError("migration did not complete")


with tempfile.TemporaryDirectory(dir=ROOT / ".scratch") as tmp:
    procs = []
    try:
        p, twin, qmp = start(tmp, "a")
        procs.append(p)
        time.sleep(2)
        twin.command("INPUT", 1 << 4, 0)
        twin.command("AMBIENT", f0=40)
        twin.command("FAULT", 1 << 6, 1)
        time.sleep(1)
        qmp("stop")
        a = twin.state()
        qmp("migrate", uri=f"file:{tmp}/state")
        migrated(qmp)
        p, twin, qmp = start(tmp, "b", "-incoming", f"file:{tmp}/state", "-S")
        procs.append(p)
        migrated(qmp)
        qmp("cont")
        time.sleep(0.5)
        qmp("stop")
        b = twin.state()
        for k in KEYS[1:]:
            assert abs(a[k] - b[k]) < 0.05, f"{k}: {a[k]} became {b[k]}"
        assert b["vtime_ns"] > a["vtime_ns"], "the clock did not go on"
        assert abs(b["temp_ambient"] - 40) < 1e-6
        print("state: saved, loaded and running on")
    finally:
        for p in procs:
            p.terminate()
            p.wait(10)
sys.exit(0)
