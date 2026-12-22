"""Thermistor faults while a heater is on, under the stock Klipper config.

Run through klippy.sh ("safety" runs all). Each case writes SAFETY_OUT/NAME.csv
with one row per half second of virtual time and prints the time from the
fault, or from the heater being switched on when the fault was there before, to
the shutdown. Run directly, this file lists the cases.
"""
import csv
import functools
import os
import pathlib

from twin import ENUMS

#            klipper object, command, target, reached, twin fields
HEATERS = {
    "hotend": ("extruder", "M104 S220", 220, "temp_hotend", "duty_hotend"),
    "bed": ("heater_bed", "M140 S60", 60, "temp_bed", "duty_bed"),
}
STEP_S = 0.5
AFTER_S = 15
# verify_heater allows check_gain_time = 200 s without a gain of 10 C.
LIMIT_S = {"before": 215, "hold": 30, "heating": 215}


def set_fault(r, heater: str, kind: str) -> None:
    if kind == "open":
        r.twin.command("FAULT",
                       ENUMS[f"AD5M_FAULT_THERM_{heater.upper()}_OPEN"], 1)
    else:
        percent = int(kind.removeprefix("loose") or 0)
        r.qmp("qmp")("qom-set", path="/machine/plant",
                     property=f"{heater}-sensor-loose", value=percent)


def case(heater: str, kind: str, when: str, least: float, most: float,
         r) -> None:
    name, script, target, t_field, d_field = HEATERS[heater]
    out = pathlib.Path(os.environ["SAFETY_OUT"])
    out.mkdir(exist_ok=True)
    rows = []

    def sample() -> dict:
        k = r.query(name)
        s = r.twin.state()
        rows.append({"t": s["vtime_ns"] / 1e9, "klipper_c": k["temperature"],
                     "klipper_target": k["target"],
                     "klipper_pwm": k["power"], "pin_duty": s[d_field],
                     "plant_c": s[t_field]})
        return rows[-1]

    if when == "before":
        set_fault(r, heater, kind)
        r.sleep(3)
        r.gcode(script)
        start = r.now()
    else:
        r.gcode(script)
        goal = target - 1 if when == "hold" else (target + 25) / 2
        while sample()["klipper_c"] < goal:
            r.sleep(STEP_S)
        if when == "hold":
            end = r.now() + 20
            while sample()["t"] < end:
                r.sleep(STEP_S)
        set_fault(r, heater, kind)
        start = r.now()

    why, stop = "", None
    while True:
        row = sample()
        if stop is None:
            info = r.call("info")
            if info["state"] == "shutdown":
                why = info["state_message"].splitlines()[0]
                stop = row["t"]
        if row["t"] > (stop + AFTER_S if stop else start + most):
            break
        r.sleep(STEP_S)

    with open(out / f"{heater}-{kind}-{when}.csv", "w", newline="") as f:
        w = csv.DictWriter(f, ["since_fault", *rows[0]])
        w.writeheader()
        for row in rows:
            w.writerow({"since_fault": round(row["t"] - start, 3),
                        **{k: round(v, 3) for k, v in row.items()}})
    after = [x for x in rows if start <= x["t"] <= (stop or rows[-1]["t"])]
    peak = max(rows, key=lambda x: x["plant_c"])
    duty = [x["klipper_pwm"] for x in after]
    ran = f"shutdown after {stop - start:.1f} s ({why})" if stop else \
        f"NO shutdown in {most} s"
    print(f"  {heater}-{kind}-{when}: {ran}; pwm mean "
          f"{sum(duty) / len(duty):.2f} max {max(duty):.2f}; klipper read "
          f"{after[-1]['klipper_c']} C; plant {after[0]['plant_c']:.0f} C, "
          f"at the end {after[-1]['plant_c']:.0f} C, peak "
          f"{peak['plant_c']:.0f} C at {peak['t'] - start:.0f} s")
    assert stop and least <= stop - start <= most
    assert name in why and "not heating at expected rate" in why


CASES = {
    f"{heater}-{kind}-{when}": functools.partial(
        case, heater, kind, when, 0, LIMIT_S[when])
    for kind in ("open", "loose") for heater in HEATERS for when in LIMIT_S
}
# A loose sensor near the hot block: ten degrees of warming within 200 s count
# as progress and start the 200 s again, so 200 s is not an upper bound.
CASES["hotend-loose5-before"] = functools.partial(
    case, "hotend", "loose5", "before", 215, 500)

if __name__ == "__main__":
    print("\n".join(CASES))
