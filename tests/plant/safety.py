"""Thermistor faults while a heater is on, under the stock Klipper config.

Run through klippy.sh ("safety" runs all). Each case writes SAFETY_OUT/NAME.csv
with one row per half second of virtual time and prints the time from the
fault, or from the heater being switched on when the fault was there before, to
the shutdown. Run directly, this file lists the cases.

The "tuned" group repeats them with the settings of tuned(), and heats sound
printers with the slow and fast ends of the heat constants.
"""
import csv
import functools
import os
import pathlib
import re
import sys
from collections.abc import Callable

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
    if kind in ("open", "loose"):
        r.twin.command("FAULT", ENUMS[f"AD5M_FAULT_THERM_{heater.upper()}_"
                                      f"{kind.upper()}"], 1)
    else:
        r.qmp("qmp")("qom-set", path="/machine/plant",
                     property=f"{heater}-sensor-loose",
                     value=int(kind.removeprefix("loose")))


def case(heater: str, kind: str, when: str, least: float, most: float,
         r, reason: str = "not heating at expected rate",
         prefix: str = "") -> None:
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

    with open(out / f"{prefix}{heater}-{kind}-{when}.csv", "w", newline="") as f:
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
    print(f"  {prefix}{heater}-{kind}-{when}: {ran}; pwm mean "
          f"{sum(duty) / len(duty):.2f} max {max(duty):.2f}; klipper read "
          f"{after[-1]['klipper_c']} C; plant {after[0]['plant_c']:.0f} C, "
          f"at the end {after[-1]['plant_c']:.0f} C, peak "
          f"{peak['plant_c']:.0f} C at {peak['t'] - start:.0f} s")
    assert stop and least <= stop - start <= most
    assert reason in why
    assert name in why or "ADC" in reason


CASES: dict[str, Callable[..., None]] = {
    f"{heater}-{kind}-{when}": functools.partial(
        case, heater, kind, when, 0, LIMIT_S[when])
    for kind in ("open", "loose") for heater in HEATERS for when in LIMIT_S
}
# A loose sensor near the hot block: ten degrees of warming within 200 s count
# as progress and start the 200 s again, so 200 s is not an upper bound.
CASES["hotend-loose5-before"] = functools.partial(
    case, "hotend", "loose5", "before", 215, 500)



def tuned(config: str) -> str:
    """The stock config with Klipper's default limits for a failed heater.

    printer.cfg has the extruder, printer.base.cfg the bed.
    """
    gain_time = 20 if "[verify_heater extruder]" in config else 60
    for key, value in (("check_gain_time", gain_time), ("heating_gain", 2)):
        config, n = re.subn(rf"(?m)^{key}:.*$", f"{key}: {value}", config)
        assert n == 1, key
    config, n = re.subn(r"(?m)^min_temp: -100$", "min_temp: 0", config)
    assert n == 1
    return config


def idle(heater: str, r) -> None:
    """min_temp 0 sees an open sensor even with the heater off."""
    r.sleep(3)
    assert r.call("info")["state"] == "ready"
    set_fault(r, heater, "open")
    start = r.now()
    while (info := r.call("info"))["state"] == "ready":
        assert r.now() < start + 20
        r.sleep(0.2)
    print(f"  tuned-{heater}-open-idle: shutdown after "
          f"{r.now() - start:.1f} s ({info['state_message'].splitlines()[0]})")
    assert "ADC out of range" in info["state_message"]


# Percent of heater power and heat capacity for the slow and the fast end:
# hotend 91 and 30 s to 200 C at full power, bed 341 and 50 s to 60 C.
ENDS = {("hotend", "slow"): (70, 100), ("hotend", "fast"): (100, 52),
        ("bed", "slow"): (50, 100), ("bed", "fast"): (120, 40)}


def healthy(heater: str, end: str, room: int, goal: int, r) -> None:
    """Heat a sound printer from a room of that temperature.

    The slow bed gains less than 2 C a minute above 98 C in a room of 15 C, so
    the check must stop it. The stock limits do that from a target of 95 C on.
    """
    too_slow = (heater, end, room) == ("bed", "slow", 15)
    name, _, _, t_field, _ = HEATERS[heater]
    qmp = r.qmp("qmp")
    power, mass = ENDS[heater, end]
    for key, value in (("room-temperature", room),
                       (f"{heater}-power", power), (f"{heater}-mass", mass)):
        qmp("qom-set", path="/machine/plant", property=key, value=value)
    r.sleep(5)
    cold = r.query(name)["temperature"]
    assert abs(cold - room) < 1.5, cold
    # The stock idle_timeout of 600 s would turn a slow bed off on its way.
    r.gcode("SET_IDLE_TIMEOUT TIMEOUT=9000")
    script = "M104" if heater == "hotend" else "M140"
    r.gcode(f"{script} S{goal}")
    start, reach, now = r.now(), 0.0, 0.0
    while not reach or now < reach + 60:
        r.sleep(1)
        now = r.now() - start
        info = r.call("info")
        if too_slow and info["state"] == "shutdown":
            print(f"  {heater} {end}, room {room} C: stopped after {now:.0f} s "
                  f"at {r.twin.state()[t_field]:.1f} C, as it must be")
            assert "heater_bed not heating" in info["state_message"]
            return
        assert info["state"] == "ready", \
            f"after {now:.0f} s: {info['state_message'].splitlines()[0]}"
        k = r.query(name)
        assert k["target"] == goal, f"heater off after {now:.0f} s"
        if not reach and k["temperature"] >= goal - 1:
            reach = now
        assert now < 2500
    assert not too_slow
    print(f"  {heater} {end}, room {room} C: {goal} C after {reach:.0f} s, "
          f"no shutdown; plant {r.twin.state()[t_field]:.1f} C")


TUNED: dict[str, Callable[..., None]] = {}
TUNED |= {f"tuned-{heater}-{kind}-{when}": functools.partial(
    case, heater, kind, when, 0,
    30 if when == "hold" or kind == "open" else 1.6 * gain_time,
    reason="ADC out of range" if kind == "open" else
    "not heating at expected rate", prefix="tuned-")
    for kind in ("open", "loose") for when in ("hold", "heating")
    for heater, gain_time in (("hotend", 20), ("bed", 60))}
TUNED |= {f"tuned-{heater}-loose-before": functools.partial(
    case, heater, "loose", "before", 0, 1.6 * gain_time, prefix="tuned-")
    for heater, gain_time in (("hotend", 20), ("bed", 60))}
TUNED["tuned-hotend-loose5-before"] = functools.partial(
    case, "hotend", "loose5", "before", 0, 500, prefix="tuned-")
TUNED |= {f"tuned-{h}-open-idle": functools.partial(idle, h) for h in HEATERS}
TUNED |= {f"tuned-{h}-{end}-{room}": functools.partial(healthy, h, end, room,
                                                      goal)
          for h, goal in (("hotend", 280), ("bed", 110))
          for end in ("slow", "fast") for room in (15, 25)}

if __name__ == "__main__":
    print("\n".join(TUNED if sys.argv[1:] == ["tuned"] else CASES))
