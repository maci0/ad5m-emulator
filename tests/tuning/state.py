#!/usr/bin/env python3
"""What Forge-X's tuning tool and its tests say about the machine. Run by hand.

    tests/tuning/state.py DIR [ask] [clock] [emmc] [page]

DIR is what forge.py left. It is not written: the run gets a disk on top of it
in DIR-state. ask: the questions Recovery puts when its page HARDWARE TUNING
opens, and what the kernel says. clock: the speeds that Forge-X's test of the
CPU measures. emmc: its whole test of the eMMC. page: a picture of the page.
"""

import base64
import shutil
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from printer import QEMU_IMG, STATE, Printer

ROOT = str(Path(STATE).parent)
TEST = """
import json, sys, time
sys.path.insert(0, "/opt/config/mod/.py")
import overclocking_tests as t
def run(work):
    began = time.monotonic()
    try:
        while True:
            next(work)
    except StopIteration as end:
        print(json.dumps(end.value), round(time.monotonic() - began, 1), "s", flush=True)
"""
CLOCK = """
print("points", t.cpu_points())
run(t.cpu_test(TARGET_HZ, 20))
"""
EMMC = f"""
run(t.run("emmc-prepare", "{ROOT}"))
run(t.run("emmc-integrity", "{ROOT}"))
"""
KERNEL = (
    "cat /sys/kernel/debug/mmc0/ios",
    "grep -E 'pll-cpux|cpu|pll-periph0|mmc0' /sys/kernel/debug/clk/clk_summary",
    "ls /sys/devices/system/cpu/cpu0/cpufreq",
    "head -3 /proc/meminfo; nproc; cat /proc/cmdline",
    "cat /sys/class/thermal/thermal_zone*/temp",
    "dmesg | grep -i -E 'mmc|regulator|cpufreq|thermal'",
    "which fw_printenv; ls -la /opt/uboot /etc/fw_env.config",
)
TOOL = ("detect", "status", "doctor", "list cpu", "list emmc", "extra-ram-support")


def python(p: Printer, code: str, limit: float) -> None:
    """The tests run in the base system, as in Recovery."""
    packed = base64.b64encode((TEST + code).encode()).decode()
    print(p.sh(f"echo {packed} | python3 -m base64 -d | python3 -", limit)[1], flush=True)


def main() -> None:
    base, wanted = Path(sys.argv[1]).resolve(), sys.argv[2:] or ["ask"]
    work = base.with_name(base.name + "-state")
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir()
    cmd = [QEMU_IMG, "create", "-q", "-f", "qcow2", "-F", "qcow2"]
    subprocess.run([*cmd, "-b", base / "disk.qcow2", work / "disk.qcow2"], check=True)
    with Printer(work) as p:
        p.ask("cont")
        p.login()
        p.sleep(60)
        if "ask" in wanted:
            for command in KERNEL:
                print(f"$ {command}\n{p.sh(command)[1]}", flush=True)
            for command in TOOL:
                status, text = p.tool(command)
                print(f"$ t113-profilectl {command}: {status}\n{text}", flush=True)
        if "clock" in wanted:
            python(p, "TARGET_HZ = None\n" + CLOCK, 400)
        if "emmc" in wanted:
            python(p, EMMC, 1200)
        if "page" in wanted:
            p.sh("touch /opt/config/mod/BOOT_FLAG_SKIP; sync")
            p.reset()
            p.sleep(100)
            p.shot("recovery")
        print(f"{p.now():.0f} s, host {time.monotonic() - p.began:.0f} s")


if __name__ == "__main__":
    main()
