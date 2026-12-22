"""Build and run sweep_runaway.c, and print the ranges of the outcome.

The constants of the heat model are not measured, so the peak temperature is
given for every set of constants that fits a stated constraint. With "verify"
it counts false alarms of Klipper's check instead, for the stock settings and
for check_gain_time 20 (bed 60) with heating_gain 2.
"""
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / ".scratch/sweep"
COLS = ("tu", "swing", "up", "before", "heating", "hold", "steady", "tcr",
        "rad", "watts", "capacity")
SHOW = {"up": "s to 200 C / 60 C at full power",
        "before": "peak, 202 s from cold",
        "heating": "peak, 200 s from just below target",
        "hold": "peak, 4 s from target",
        "steady": "never switched off"}


CHECKS = {"hotend": ("25>220", "15>220", "25>280", "15>280"),
          "bed": ("25>60", "15>60", "25>110", "15>110")}
# Steady temperature at full power of a unit that reaches its rated maximum,
# 280 C and 110 C, with a little to spare.
HEALTHY = {"hotend": 300, "bed": 120}


def false_alarms(heater: str) -> None:
    """Does Klipper's check stop a healthy printer while it heats up?"""
    procs = [subprocess.Popen([str(OUT / "sweep"), heater, str(seed), "2000",
                               "verify"], stdout=subprocess.PIPE, text=True)
             for seed in range(1, 5)]
    rows = []
    for p in procs:
        text, _ = p.communicate(timeout=300)
        assert p.returncode == 0
        rows += [[float(v) for v in line.split(",")]
                 for line in text.splitlines()]
    good = [r for r in rows if r[1] >= HEALTHY[heater] and
            (heater == "bed" or 30 <= r[0] <= 90)]
    ups = sorted(r[0] for r in good)
    print(f"{heater}: {len(good)} healthy sets, {ups[0]:.0f}..{ups[-1]:.0f} s "
          f"to {200 if heater == 'hotend' else 60} C at full power")
    for i in range(8):
        trips = sum(r[2 + i] > 0 for r in good)
        weak = [r[1] for r in rows if r[2 + i] > 0]
        print(f"  {'stock  ' if i < 4 else 'changed'} "
              f"{CHECKS[heater][i % 4]:7} C: {trips} false alarms; the "
              f"strongest heater it stops levels off at "
              f"{max(weak, default=0):.0f} C")


def runs(heater: str) -> list[dict[str, float]]:
    sets = "1500" if heater == "hotend" else "8000"
    procs = [subprocess.Popen([str(OUT / "sweep"), heater, str(seed), sets],
                              stdout=subprocess.PIPE, text=True)
             for seed in range(1, 5)]
    rows = []
    for p in procs:
        text, _ = p.communicate(timeout=300)
        assert p.returncode == 0
        rows += [dict(zip(COLS, map(float, line.split(","), strict=True),
                          strict=True)) for line in text.splitlines()]
    return rows


def show(title: str, rows: list[dict[str, float]]) -> None:
    print(f"  {title}: {len(rows)} sets")
    for key, text in SHOW.items():
        v = sorted(r[key] for r in rows)
        if v:
            low, mid, high = (v[int(p * (len(v) - 1))]
                              for p in (0.05, 0.5, 0.95))
            print(f"    {text:36} {low:5.0f} {mid:5.0f} {high:5.0f}   "
                  f"(all {v[0]:.0f}..{v[-1]:.0f})")


def near(r: dict[str, float], tu: float, swing: float) -> bool:
    return abs(r["tu"] / tu - 1) <= 0.2 and abs(r["swing"] / swing - 1) <= 0.2


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    over = ROOT / "qemu/overlay"
    subprocess.run(["gcc", "-std=gnu11", "-O2", "-Wall",
                    f"-I{ROOT}/tests/plant/shim", f"-I{over}/include",
                    f"-I{over}/hw/arm/ad5m",
                    f"{ROOT}/tests/plant/sweep_runaway.c", "-lm", "-o",
                    str(OUT / "sweep")], check=True)
    if sys.argv[1:] == ["verify"]:
        false_alarms("hotend")
        false_alarms("bed")
        return
    print("5 %, 50 % and 95 % of the sets, degrees C")
    # The nozzle is rated for 280 C and the bed for 110 C.
    hot = [r for r in runs("hotend") if r["steady"] >= 300]
    print("hotend")
    show("30..50 s to 200 C (vendor claim: 35 s)",
         [r for r in hot if 30 <= r["up"] <= 50])
    show("50..90 s to 200 C (as the plant now)",
         [r for r in hot if 50 < r["up"] <= 90])
    show("stock PID oscillation, within 20 %",
         [r for r in hot if near(r, 20.70, 19.4)])
    show("30..90 s, element resistance rising 0.2..0.4 %/K",
         [r for r in hot if 30 <= r["up"] <= 90 and r["tcr"] >= 0.002])
    bed = [r for r in runs("bed") if r["steady"] >= 115]
    print("bed")
    show("all", bed)
    show("stock PID oscillation, within 20 %",
         [r for r in bed if near(r, 13.20, 11.9)])


if __name__ == "__main__":
    main()
