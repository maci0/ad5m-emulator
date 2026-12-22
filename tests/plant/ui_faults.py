#!/usr/bin/env python3
"""Thermistor faults on the full machine, operated by touch.

Usage: ui_faults.py CASE OUT FULL_STACK_ARGS...

CASE is {hotend,bed}-{open,loose}-{target,print}. The fault is set on the idle
home screen; then a target is set on the temperature tile, or the test print is
started. FULL_STACK_ARGS are --kernel, --dtb, --disk, --mcus and --iap, see
tests/soc/full_stack.py, which runs the machine. OUT gets its files, state.csv
(one row per virtual second) and the screens 1-fault, 2-after and 3-end.

An open sensor must leave both heaters off. A loose one (reads the air) must
heat until Klipper stops it. The text on the screens is for the reader to check.
"""
import csv
import pathlib
import signal
import subprocess
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/soc"))
from full_stack import Qmp, touch  # noqa: E402

from twin import ENUMS, Twin  # noqa: E402

TILE = {"hotend": (735, 80), "bed": (735, 185)}
KEYPAD_OK = (250, 398)
PRINT = ((40, 176), (180, 200), (430, 404))    # files, first file, start
FAULT_AT = 60                                  # virtual s, home screen is up
OPEN_S = 60                                    # watch an open sensor this long
LOOSE_S = 260                                  # check_gain_time 200, and more
BED_FIRST_S = 160                              # a print heats the bed first
FIELDS = ("temp_hotend", "temp_bed", "duty_hotend", "duty_bed", "faults")


def main() -> int:
    name, out = sys.argv[1], pathlib.Path(sys.argv[2]).resolve()
    heater, kind, how = name.split("-")
    watch = OPEN_S if kind == "open" else LOOSE_S
    if name == "hotend-loose-print":
        watch += BED_FIRST_S
    out.mkdir(parents=True, exist_ok=True)
    sock = out / "q2"
    for old in (sock, out / "twin"):
        old.unlink(missing_ok=True)
    with open(out / "full_stack.out", "w") as log:
        machine = subprocess.Popen(
            [sys.executable, str(ROOT / "tests/soc/full_stack.py"),
             "--out", str(out), "--until", str(FAULT_AT + watch + 40),
             "--limit", "1500", "--query", "5000", "--qemu-arg=-qmp",
             f"--qemu-arg=unix:{sock},server=on,wait=off", *sys.argv[3:]],
            stdout=log, stderr=log)
    rows: list[dict[str, float]] = []
    try:
        qmp = Qmp(sock)
        twin = Twin(str(out / "twin"))

        def until(t: float) -> None:
            """Wait for a virtual time and log the state once a second."""
            while (now := twin.vtime() / 1e9) < t:
                if machine.poll() is not None:
                    raise RuntimeError("the machine has gone")
                if not rows or now >= rows[-1]["t"] + 1:
                    s = twin.state()
                    rows.append({"t": now} | {f: s[f] for f in FIELDS})
                time.sleep(0.02)

        def wait(s: float) -> None:
            until(twin.vtime() / 1e9 + s)

        def tap(at: tuple[int, int]) -> None:
            touch(qmp, *at, True)
            wait(0.3)
            touch(qmp, *at, False)
            wait(2)

        def shot(label: str) -> None:
            qmp.run("screendump", filename=str(out / f"{label}.png"),
                    format="png")

        until(FAULT_AT)
        if kind == "open":
            twin.command("FAULT", ENUMS[f"AD5M_FAULT_THERM_{heater.upper()}"
                                        "_OPEN"], 1)
        else:
            qmp.run("qom-set", path="/machine/plant",
                    property=f"{heater}-sensor-loose", value=0)
        wait(6)
        shot("1-fault")
        for at in (TILE[heater], KEYPAD_OK) if how == "target" else PRINT:
            tap(at)
        begin = twin.vtime() / 1e9
        wait(3)
        shot("2-after")
        until(begin + watch)
        shot("3-end")
    finally:
        if sys.exc_info()[0]:
            machine.send_signal(signal.SIGINT)      # it then stops QEMU
        machine.wait(600)
    with open(out / "state.csv", "w", newline="") as f:
        w = csv.DictWriter(f, rows[0].keys())
        w.writeheader()
        w.writerows(rows)
    duty = f"duty_{heater}"
    on = [r["t"] for r in rows if r[duty] > 0.01]
    print(f"{name}: {duty} max {max(r[duty] for r in rows):.2f}, on "
          f"{on[-1] - on[0] if on else 0:.0f} s, peak "
          f"{max(r[f'temp_{heater}'] for r in rows):.0f} C")
    klippy = (out / "printer.log").read_text(errors="replace")
    stopped = "not heating at expected rate" in klippy
    assert "Configured MCU 'eboard'" in klippy
    if kind == "open":
        assert not [r for r in rows if r["duty_hotend"] or r["duty_bed"]]
        assert not stopped
    else:
        assert stopped and rows[-1][duty] < 0.01
    print(f"ok {name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
