#!/usr/bin/env python3
"""A tuning trial of Forge-X from arming to the way back. Run by hand.

    tests/tuning/trial.py DISK WORK_DIR SETTINGS [MACHINE [QEMU_ARGS...]]

DISK is a qcow2 file with Forge-X, as forge.py leaves it; it is not written.
SETTINGS is a list as extra-ram:on,cpu:1392,emmc:100 with at least two entries,
the values those of `t113-profilectl list`; HS52 is hs52 with emmc=hs200 and 50
with emmc=legacy. The steps are those of Recovery (overclocking_profiles.py).
For every setting but the last: arm, start, verify, test, accept, start; the
ones accepted before stay. Then arm the last, cut the power in its trial start,
and find the others again; discard, restore stock, start. MACHINE are more
options of the machine, for example emmc=hs200.
"""

import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from printer import QEMU_IMG, Printer
from state import CLOCK, EMMC, python

SEEN = (
    "cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq",
    "grep -E 'clock:|timing|voltage' /sys/kernel/debug/mmc0/ios",
    "cat /sys/class/thermal/thermal_zone*/temp",
    "head -1 /proc/meminfo",
)
KEYS = (
    "boot_state", "hardware", "family", "candidate_present", "candidate_phase",
    "candidate_cpu_hz", "candidate_emmc_mhz", "confirmed_cpu_hz", "confirmed_emmc_mhz",
    "confirmed_extra_ram", "loaded_cpu_profile", "loaded_emmc_mhz", "loaded_extra_ram",
    "runtime_cpu_hz",
    "runtime_cpu_limit_hz", "runtime_emmc_hz", "runtime_timing", "runtime_voltage",
)


def snapshot(p: Printer) -> dict[str, str]:
    status, text = p.tool("snapshot")
    if status:
        raise RuntimeError(f"snapshot: {text}")
    return dict(line.split("=", 1) for line in text.splitlines() if "=" in line)


def tell(p: Printer, what: str) -> dict[str, str]:
    now = snapshot(p)
    print(f"\n== {what}, {p.now():.0f} s, host {time.monotonic() - p.began:.0f} s")
    print(" ".join(f"{k}={now[k]}" for k in KEYS if k in now))
    for command in SEEN:
        print("  " + "; ".join(p.sh(command)[1].split("\n")).strip("; "))
    sys.stdout.flush()
    return now


def do(p: Printer, arguments: str) -> None:
    status, text = p.tool(f"--apply {arguments}", 400)
    print(f"$ {arguments}: {status}\n{text}", flush=True)
    if status:
        raise RuntimeError(arguments)


def restart(p: Printer) -> None:
    p.sh("sync")
    p.reset()
    p.login()
    p.sleep(30)


def expect(now: dict[str, str], **wanted: str) -> None:
    for key, value in wanted.items():
        if now.get(key) != value:
            raise RuntimeError(f"{key} is {now.get(key)}, not {value}")


def confirmed(axis: str, value: str) -> tuple[str, str]:
    """What the snapshot says once a setting is accepted."""
    if axis == "cpu":
        return "confirmed_cpu_hz", f"{value}000000"
    if axis == "emmc":
        return "confirmed_emmc_mhz", "50" if value in ("hs52", "ddr52") else value
    return "confirmed_extra_ram", value


def main() -> None:
    disk, work = (Path(a).resolve() for a in sys.argv[1:3])
    settings = [tuple(s.split(":")) for s in sys.argv[3].split(",")]
    if len(settings) < 2 or {a for a, _ in settings} - {"cpu", "emmc", "extra-ram"}:
        sys.exit(__doc__)
    machine, extra = (sys.argv[4] if len(sys.argv) > 4 else ""), tuple(sys.argv[5:])
    work.mkdir(parents=True)
    cmd = [QEMU_IMG, "create", "-q", "-f", "qcow2", "-F", "qcow2", "-b", disk]
    subprocess.run([*cmd, work / "disk.qcow2"], check=True)
    with Printer(work, machine, extra) as p:
        p.ask("cont")
        p.login()
        p.sleep(30)
        do(p, "migrate-state /data/.t113-profilectl")
        for question in "detect", "status", "doctor":
            print(f"$ {question}: {p.tool(question)[1]}")
        stock = tell(p, "stock")
        expect(stock, boot_state="clean-stock", candidate_present="no")
        kept: dict[str, str] = {}
        for axis, value in settings[:-1]:
            do(p, f"test {axis} {value}")
            expect(tell(p, f"{axis} {value} armed"), candidate_present="yes")
            restart(p)
            tell(p, "trial start")
            do(p, "verify")
            key, wanted = confirmed(axis, value)
            if axis == "cpu":
                python(p, f"TARGET_HZ = {wanted}\n{CLOCK}", 1200)
            if axis == "emmc":
                python(p, EMMC, 1200)
            do(p, "enable")
            restart(p)
            kept[key] = wanted
            expect(tell(p, "accepted"), candidate_present="no", **kept)
        do(p, "test {} {}".format(*settings[-1]))
        restart(p)
        tell(p, "{} {}, trial start".format(*settings[-1]))
        p.reset()
        p.login()
        p.sleep(30)
        expect(tell(p, "after the power cut"), candidate_present="yes", **kept)
        do(p, "cancel")
        do(p, "rollback")
        restart(p)
        now = tell(p, "stock again")
        same = {key: stock[key] for key in kept}
        expect(now, boot_state="clean-stock", candidate_present="no", **same)
        print(f"passed, {p.now():.0f} s, host {time.monotonic() - p.began:.0f} s")


if __name__ == "__main__":
    main()
