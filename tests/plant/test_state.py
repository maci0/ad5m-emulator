"""Save the boards and the plant, load them in a new process, compare."""
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import time

from twin import ENUMS, Twin

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "tests/mcu")]
import child
from gdbremote import GdbRemote

IMG = pathlib.Path(os.environ.get(
    "MCU_IMAGES", pathlib.Path.home() / "Projects/ad5m-decomp-deps/mcu-rebrew"))
KEYS = ("vtime_ns", "pos_x", "pos_y", "pos_z", "temp_hotend", "temp_bed",
        "inputs", "faults")
OFF = ENUMS["AD5M_IN_SWITCHED_OFF"]
procs: list[subprocess.Popen] = []


def start(tmp: str, name: str, *extra: str):
    procs.append(child.start([
        str(ROOT / "build/native/qemu-system-arm"), "-M",
        (f"ad5m-boards,twin={tmp}/{name},"
         f"eboard-app={IMG}/Eboard-20231012.hex,"
         f"eboard-boot={IMG}/ad5mpro_eboard_bootloader.bin"),
        "-kernel", str(IMG / "Mainboard-20230831.bin"), "-display", "none",
        "-monitor", "none", "-serial", "null", "-serial", "null",
        "-icount", "shift=3,sleep=on",
        "-qmp", f"unix:{tmp}/{name}.qmp,server,nowait", *extra]))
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
    return twin, qmp


def migrated(qmp) -> None:
    for _ in range(100):
        st = qmp("query-migrate").get("status")
        assert st != "failed", qmp("query-migrate")
        if st == "completed":
            return
        time.sleep(0.1)
    raise TimeoutError("migration did not complete")


def wait_off(twin: Twin, off: bool) -> None:
    deadline = time.monotonic() + 20
    while bool(twin.state()["inputs"] & OFF) != off:
        assert time.monotonic() < deadline, f"switched off is not {off}"
        time.sleep(0.02)


with tempfile.TemporaryDirectory(dir=ROOT / ".scratch") as tmp:
    try:
        twin, qmp = start(tmp, "a")
        time.sleep(2)
        twin.command("INPUT", 1 << 4, 0)
        twin.command("AMBIENT", f0=40)
        twin.command("FAULT", 1 << 6, 1)
        time.sleep(1)
        qmp("stop")
        a = twin.state()
        qmp("migrate", uri=f"file:{tmp}/state")
        migrated(qmp)
        twin, qmp = start(tmp, "b", "-incoming", f"file:{tmp}/state", "-S")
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

        # PC14 of the mainboard low cuts the supply. It stays cut in a printer
        # that was saved so, and the mains switch starts that one.
        twin, qmp = start(tmp, "c", "-gdb",
                          f"unix:{tmp}/gdb,server=on,wait=off")
        time.sleep(1)
        gdb = GdbRemote(pathlib.Path(tmp) / "gdb", 20)
        for addr, val in ((0x40021018, 0xffff), (0x40011004, 0x43444444)):
            data = val.to_bytes(4, "little").hex()
            assert gdb.call(f"M{addr:x},4:{data}") == "OK"
        gdb.call("D")
        gdb.close()
        wait_off(twin, True)
        off = twin.state()
        time.sleep(1)
        qmp("stop")
        a = twin.state()
        assert a["uart_head"] == off["uart_head"], "a board still sends"
        assert a["vtime_ns"] > off["vtime_ns"], "time stands still"
        qmp("migrate", uri=f"file:{tmp}/off")
        migrated(qmp)
        twin, qmp = start(tmp, "d", "-incoming", f"file:{tmp}/off", "-S")
        migrated(qmp)
        qmp("cont")
        time.sleep(1)
        b = twin.state()
        assert b["inputs"] & OFF and b["uart_head"] == 0, "it runs after a load"
        assert b["vtime_ns"] > a["vtime_ns"], "time stands still after a load"
        twin.command("RESET")
        wait_off(twin, False)
        deadline = time.monotonic() + 20
        while twin.state()["uart_head"] == 0:
            assert time.monotonic() < deadline, "no board starts"
            time.sleep(0.05)
        print("state: switched off, saved, loaded and switched on")
    finally:
        for p in procs:
            child.stop(p)
sys.exit(0)
