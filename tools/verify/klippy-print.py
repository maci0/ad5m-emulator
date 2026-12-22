"""Print a sliced file with the stock Klipper on ad5m-boards, input shaping on
as in the stock config, and save the deposition records.

usage: klippy-print.py OUT_DIR [--lines N] [--config-add FILE] [--mesh PROFILE]
                       [--z-offset MM] [--plan]

Prints $GX as firmwareExe does: M23, M26 to the end of the header, M24. With
--lines it prints only the first N lines, from OUT_DIR/print.gcode. The config
that Klipper reads is in OUT_DIR, with the text of --config-add at its end;
--mesh loads a profile from it. Writes OUT_DIR/deposits.bin, raw Ad5mDepRecord
structs. --plan also saves Klipper's own list of planned moves as plan.json; it
is for finding the cause of a difference, and the comparison does not read it.
Needs the environment of tests/plant/klippy.sh.
SPDX-License-Identifier: GPL-2.0-or-later
"""

import argparse
import json
import os
import pathlib
import shutil
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "tests/plant"))
from klippy_e2e import Rig
from twin import DEP_LEN


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("out", type=pathlib.Path)
    p.add_argument("--lines", type=int)
    p.add_argument("--config-add", type=pathlib.Path)
    p.add_argument("--mesh")
    p.add_argument("--z-offset", type=float, default=0)
    p.add_argument("--plan", action="store_true")
    a = p.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    source = pathlib.Path(os.environ["GX"])
    start = int.from_bytes(source.read_bytes()[0x18:0x1C], "little")
    if a.lines:
        body = source.read_bytes()[start:].splitlines(keepends=True)
        source, start = a.out / "print.gcode", 0
        source.write_bytes(b"".join(body[: a.lines]))
    for name in ("printer.base.cfg", "printer.cfg"):
        shutil.copyfile(pathlib.Path(os.environ["AD5M_CONFIG"]) / name, a.out / name)
    if a.config_add:
        with open(a.out / "printer.cfg", "a") as f:
            f.write("\n" + a.config_add.read_text())
    os.environ["AD5M_CONFIG"] = str(a.out)

    rig = Rig("shaped", "shift=4")
    ok = False
    try:
        rig.ready()
        shutil.copyfile(source, rig.dir / source.name)
        rig.gcode("M104 S220\nM140 S50\nG28", 90)
        rig.gcode("G90\nG1 X0 Y0 Z10 F6000\nM109 S220\nM190 S50", 400)
        if a.mesh:
            rig.gcode(f"BED_MESH_PROFILE LOAD={a.mesh}")
            loaded = rig.query("bed_mesh")["profile_name"]
            if loaded != a.mesh:
                raise RuntimeError(f"mesh {a.mesh} is not loaded: {loaded!r}")
        rig.gcode(f"SET_GCODE_OFFSET Z={a.z_offset:.3f} MOVE=1\nM400")
        rig.sleep(1)
        if a.plan:
            rig.call(
                "motion_report/dump_trapq",
                name="toolhead",
                response_template={"dump": 1},
            )
        head = rig.twin.state()["dep_head"]
        rig.gcode(f"M23 /{source.name}\nM26 S{start}\nM24")

        def done() -> bool:
            state = rig.query("print_stats")
            if state["state"] == "error":
                raise RuntimeError(state["message"])
            return state["state"] == "complete"

        took = rig.wait("print", done, 1200)
        rig.gcode("M400")
        rig.sleep(1)
        n = rig.twin.state()["dep_head"] - head
        if n > DEP_LEN:
            raise RuntimeError(f"{n} records do not fit the ring")
        base = rig.twin.head["off_dep_ring"]
        with open(a.out / "deposits.bin", "wb") as f:
            for i in range(head, head + n):
                at = base + i % DEP_LEN * 32
                f.write(rig.twin.map[at : at + 32])
        if a.plan:
            (a.out / "plan.json").write_text(
                json.dumps([m for d in rig.dumps for m in d["data"]])
            )
        shaper = rig.query("configfile")["settings"]["input_shaper"]
        print(f"{n} records in {took:.0f} s, shaper {shaper}")
        ok = True
    finally:
        rig.close(keep=not ok)


if __name__ == "__main__":
    main()
