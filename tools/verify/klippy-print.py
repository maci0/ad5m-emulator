"""Print the start of a sliced file with the stock Klipper on ad5m-boards,
input shaping on as in the stock config, and save the deposition records.

usage: klippy-print.py OUT_DIR [--lines 260] [--plan]

Writes OUT_DIR/deposits.bin (raw Ad5mDepRecord structs) and OUT_DIR/print.gcode,
the commands that were sent. --plan also saves Klipper's own list of planned
moves as plan.json; it is for finding the cause of a difference, and the
comparison does not read it. Needs the environment of tests/plant/klippy.sh.
SPDX-License-Identifier: GPL-2.0-or-later
"""

import argparse
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "tests/plant"))
from klippy_e2e import Rig, read_gx
from twin import DEP_LEN

START = ["G90", "M82", "G92 E0", "G1 X0 Y0 Z10 F6000", "M400"]


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("out", type=pathlib.Path)
    p.add_argument("--lines", type=int, default=260)
    p.add_argument("--plan", action="store_true")
    a = p.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    lines = read_gx(a.lines)
    rig = Rig("shaped", "shift=4")
    ok = False
    try:
        rig.ready()
        rig.gcode("M104 S220\nG28", 90)
        rig.gcode("G1 Z10 F6000\nM109 S220", 120)
        if a.plan:
            rig.call(
                "motion_report/dump_trapq",
                name="toolhead",
                response_template={"dump": 1},
            )
        head = rig.twin.state()["dep_head"]
        # In one script, so that Klipper always sees the moves that follow.
        script = START + lines + ["M400"]
        rig.gcode("\n".join(script), 600)
        rig.sleep(1)
        rig.query("webhooks")
        n = rig.twin.state()["dep_head"] - head
        if n > DEP_LEN:
            raise RuntimeError(f"{n} records do not fit the ring")
        base = rig.twin.head["off_dep_ring"]
        with open(a.out / "deposits.bin", "wb") as f:
            for i in range(head, head + n):
                at = base + i % DEP_LEN * 32
                f.write(rig.twin.map[at : at + 32])
        (a.out / "print.gcode").write_text("\n".join(script) + "\n")
        if a.plan:
            (a.out / "plan.json").write_text(
                json.dumps([m for d in rig.dumps for m in d["data"]])
            )
        shaper = rig.query("configfile")["settings"]["input_shaper"]
        print(f"{len(lines)} lines, {n} records, shaper {shaper}")
        ok = True
    finally:
        rig.close(keep=not ok)


if __name__ == "__main__":
    main()
