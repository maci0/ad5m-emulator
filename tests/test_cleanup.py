#!/usr/bin/env python3
"""The tests leave no process behind, however they end.

Usage: tests/test_cleanup.py IMAGE [--qemu PATH] [CASE...]

  term-X   test X gets SIGTERM while its machine runs: it ends, and so do QEMU
           and every other process below it. Some also remove their
           temporary directory, see ENDS_WITH
  kill-X   the same with SIGKILL
  stuck    a child that does not act on SIGTERM ends too
  setup-X  an error after the machine started, before the test can close it

No disk overlay may stay in TMPDIR either. IMAGE comes from
tools/image/build_disk.py. One machine runs at a time. Without these the cases
that need them are skipped:
    MCU_IMAGES      directory with the stock MCU images
    AD5M_IAP        eboard bootloader (default: build/iap/eboard_iap_64k.bin)
    AD5M_CONTROL, AD5M_ROOTFS       for stock_flash, see there
    KLIPPER, KLIPPY_PYTHON, AD5M_CONFIG, VCLOCK     for klippy_e2e, see there
    AD5M_AREA       boot area, for bootchain-disk
"""
import argparse
import contextlib
import functools
import io
import os
import runpy
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from unittest import mock

# QEMU writes to files here while its machine runs, and a busy disk holds it up.
if "TMPDIR" not in os.environ and os.access("/dev/shm", os.W_OK):
    os.environ["TMPDIR"] = tempfile.tempdir = "/dev/shm"

TESTS = Path(__file__).resolve().parent
ROOT = TESTS.parent
sys.path[:0] = [str(TESTS / d) for d in
                ("", "usb", "display", "soc", "mcu", "plant")]
import child
from boot import P1_OFFSET

MCUS = Path(os.environ.get(
    "MCU_IMAGES", Path.home() / "Projects/ad5m-decomp-deps/mcu-rebrew"))
IAP = Path(os.environ.get("AD5M_IAP", ROOT / "build/iap/eboard_iap_64k.bin"))
KLIPPER = ("KLIPPER", "KLIPPY_PYTHON", "AD5M_CONFIG", "VCLOCK")
FLASHER = ("AD5M_CONTROL", "AD5M_ROOTFS")
# These unwind on SIGTERM and remove their temporary directory. unittest would
# take a SystemExit for a failed case and go on with the next one.
ENDS_WITH = {"usb/test_usb.py": 143, "usb/test_camera.py": 143,
             "bootchain/test_bootchain.py": -signal.SIGINT}


def scripts(a, tmp):
    """Name: arguments, what they need, and the process to wait for."""
    kernel = ["--kernel", tmp / "uImage", "--dtb", tmp / "sunxi.dtb",
              "--disk", a.image]
    full = [*kernel, "--mcus", MCUS, "--iap", IAP]
    out, qemu = tmp / "out", "qemu-system"
    mcus = (MCUS, IAP)
    return {
        "usb": (["usb/test_usb.py", a.image, "--qemu", a.qemu], (), qemu),
        "camera": (["usb/test_camera.py", a.image, "--qemu", a.qemu,
                    "--only", "basic"], (), qemu),
        "display": (["display/run.py", a.qemu], (), qemu),
        "display-boot": (["display/boot.py", a.image, out, "--qemu", a.qemu],
                         (), qemu),
        "soc-boot": (["soc/test_soc.py",
                      "Boot.test_stock_kernel_reaches_login"], (), qemu),
        "soc-script": (["soc/test_soc.py",
                        "Boot.test_start_script_shows_the_console"], (), qemu),
        "emac": (["soc/test_emac.py", "Fuzz"], (), qemu),
        "full_stack": (["soc/full_stack.py", *full, "--out", out,
                        "--qemu", a.qemu], mcus, qemu),
        "stall_hunt": (["soc/stall_hunt.py", *kernel, "--out", out,
                        "--qemu", a.qemu], (), qemu),
        "test_mcu": (["mcu/test_mcu.py", "-j", "1", "stepper"], mcus, qemu),
        "bench_mcu": (["mcu/bench_mcu.py", "edges", "-j", "1", "stepper"],
                      mcus, qemu),
        "iap_probe": (["mcu/iap_probe.py", IAP, "banner"], mcus, qemu),
        "mcu_update": (["mcu/mcu_update.py", IAP], mcus, qemu),
        "stock_flash": (["mcu/stock_flash.py", IAP], (*mcus, *FLASHER),
                        "IAPCommand"),
        "klippy_e2e": (["plant/klippy_e2e.py", "sensors"], (MCUS, *KLIPPER),
                       "klippy.py"),
        "guest_motion": (["plant/guest_motion.py", *full, "--qemu", a.qemu],
                         mcus, qemu),
        "test_state": (["plant/test_state.py"], (MCUS,), qemu),
        "ui_faults": (["plant/ui_faults.py", "bed-open-target", out, *full,
                       "--qemu", a.qemu], mcus, qemu),
        "bootchain": (["bootchain/test_bootchain.py", "RomCase"], (), qemu),
        "bootchain-disk": (["bootchain/test_bootchain.py",
                            "FullBoot.test_reset_to_login"], ("AD5M_AREA",),
                           qemu),
        "bootchain-boot": (["bootchain/boot.py", a.image, out, "--kernel", tmp],
                           (), qemu),
    }


def missing(needs):
    return [str(n) for n in needs
            if not (n.exists() if isinstance(n, Path) else os.environ.get(n))]


def below(pid):
    """Every process below pid."""
    pids = []
    for path in Path(f"/proc/{pid}/task").glob("*/children"):
        with contextlib.suppress(OSError):
            for found in path.read_text().split():
                pids += [int(found), *below(found)]
    return pids


def alive(pid):
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        return False
    return stat.rsplit(")", 1)[1].split()[0] != "Z"


def arguments(pid):
    try:
        return Path(f"/proc/{pid}/cmdline").read_text().split("\0")
    except OSError:
        return []


def catches_sigterm(pid):
    try:
        status = Path(f"/proc/{pid}/status").read_text()
    except OSError:
        return False
    mask = int(status.partition("SigCgt:")[2].split()[0], 16)
    return bool(mask >> signal.SIGTERM - 1 & 1)


def running(test, want):
    """The processes below the test, once QEMU has its signal handlers."""
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline and test.poll() is None:
        pids = below(test.pid)
        machines = [p for p in pids if "qemu-system" in (arguments(p) or [""])[0]]
        if any(want in arg for p in pids for arg in arguments(p)) and \
                machines and all(map(catches_sigterm, machines)):
            return pids
        time.sleep(0.02)
    raise AssertionError(f"no {want} started, status {test.poll()}")


def gone(pids, tmp):
    deadline = time.monotonic() + 5
    try:
        while left := [p for p in pids if alive(p)]:
            assert time.monotonic() < deadline, \
                f"still runs: {[arguments(p)[:1] for p in left]}"
            time.sleep(0.05)
        assert not list(Path(tmp).glob("vl.*")), "disk overlay left"
    finally:
        for pid in filter(alive, pids):
            os.kill(pid, signal.SIGKILL)


def kept_directory(pids):
    """The directory in .scratch that some tests keep; QEMU's twin is in it."""
    for arg in (arg for pid in pids for arg in arguments(pid)):
        _, found, path = arg.partition(",twin=")
        folder = Path(path.partition(",")[0]).parent
        if found and folder.parent == ROOT / ".scratch":
            return folder
    return None


def ends(script, want, sig, env, tmp):
    pids, folder = [], None
    test = subprocess.Popen(
        [sys.executable, TESTS / script[0], *script[1:]],
        env={**env, "TMPDIR": tmp}, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        pids = running(test, want)
        folder = kept_directory(pids)
        test.send_signal(sig)
        status = test.wait(20)
        gone(pids, tmp)
        if sig == signal.SIGTERM and script[0] in ENDS_WITH:
            assert status == ENDS_WITH[script[0]], status
            assert not os.listdir(tmp), os.listdir(tmp)
    finally:
        pids = pids or below(test.pid)
        test.kill()
        test.wait(10)
        for pid in filter(alive, pids):
            os.kill(pid, signal.SIGKILL)
        if folder:
            shutil.rmtree(folder, ignore_errors=True)


def stuck(tmp):
    """As QEMU in a long clock_step: SIGTERM does not end it."""
    deaf = ("import signal, time; signal.signal(signal.SIGTERM, "
            "signal.SIG_IGN); print(flush=True); time.sleep(60)")
    runner = (
        "import child, subprocess, sys\n"
        "child.GRACE = 1.0\n"
        f"p = child.start([sys.executable, '-c', {deaf!r}],"
        " stdout=subprocess.PIPE)\n"
        "p.stdout.readline()\n"
        "print(p.pid, flush=True)\n"
        "p.wait()")
    test = subprocess.Popen(
        [sys.executable, "-c", runner],
        env={**os.environ, "PYTHONPATH": str(TESTS)},
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True)
    pids = []
    try:
        pids = [int(test.stdout.readline()), *below(test.pid)]
        test.kill()
        gone(pids, tmp)
    finally:
        test.kill()
        test.wait(10)
        for pid in filter(alive, pids):
            os.kill(pid, signal.SIGKILL)


def late(*_, **__):
    """The error, once the machine had time to open its disk."""
    time.sleep(1)
    raise RuntimeError("setup")


def setups(a, inputs):
    """Name: what it needs, what raises the error, and the failing call."""
    kernel = {"kernel": str(inputs / "uImage"),
              "dtb": str(inputs / "sunxi.dtb"), "disk": str(a.image)}
    connect = mock.patch("socket.socket", type(
        "NoConnection", (socket.socket,), {"connect": late}))

    def camera(tmp):
        import test_camera
        sh = test_camera.Machine.sh
        with mock.patch.object(
                test_camera.Machine, "sh", lambda m, command, *rest:
                late() if "cap.py" in command else sh(m, command, *rest)):
            test_camera.Camera(a.qemu, a.image, tmp)

    def display(tmp):
        import run
        with mock.patch.object(run, "QEMU", str(a.qemu)), \
                mock.patch.object(run.Machine, "qmp", late):
            run.Machine(tmp)

    def emac(tmp):
        import test_emac
        with mock.patch.object(test_emac.Net, "r", late):
            test_emac.Net()

    def full_stack(tmp):
        import full_stack
        args = [v for k, value in kernel.items() for v in ("--" + k, value)]
        args += ["--mcus", str(MCUS), "--iap", str(IAP), "--qemu", str(a.qemu)]
        # Its time is no number.
        with mock.patch("sys.argv", ["", *args, "--out", str(tmp / "out"),
                                     "--tap", "setup"]):
            full_stack.main()

    def test_mcu(tmp):
        import test_mcu
        with connect:
            test_mcu.mainboard(tmp)

    def mcu_update(tmp):
        import mcu_update
        with connect, mock.patch.object(
                mcu_update, "KERNEL", inputs / "uImage"), \
                mock.patch.object(mcu_update, "DISK", a.image):
            mcu_update.Printer(tmp, IAP)

    def klippy_e2e(tmp):
        import klippy_e2e
        with mock.patch.object(klippy_e2e, "ROOT", tmp), \
                mock.patch("threading.Thread", late):
            klippy_e2e.Rig("sensors", "shift=4")

    def guest_motion(tmp):
        import guest_motion
        options = argparse.Namespace(**kernel, mcus=MCUS, iap=IAP,
                                     qemu=str(a.qemu), icount="shift=1,sleep=off")
        with mock.patch.object(guest_motion, "ROOT", tmp), \
                mock.patch.object(guest_motion.Guest, "login", late):
            guest_motion.Guest(options)

    def test_state(tmp):
        with connect:
            runpy.run_path(str(TESTS / "plant/test_state.py"), run_name="__main__")

    return {
        camera: (), display: (), emac: (), full_stack: (MCUS, IAP),
        test_mcu: (MCUS,), mcu_update: (IAP,), klippy_e2e: (MCUS, *KLIPPER),
        guest_motion: (MCUS, IAP), test_state: (MCUS,)}


def setup(call, tmp):
    (tmp / ".scratch").mkdir()
    with mock.patch("tempfile.tempdir", str(tmp)), \
            mock.patch.dict(os.environ, TMPDIR=str(tmp)), \
            contextlib.redirect_stdout(io.StringIO()):
        try:
            call(tmp)
        except Exception as e:  # noqa: BLE001, a wrong one fails the case
            assert "setup" in str(e), repr(e)
        else:
            raise AssertionError("the setup did not fail")
        finally:
            for watch in child.guards.values():  # They end with what they watch.
                with contextlib.suppress(subprocess.TimeoutExpired):
                    watch.wait(5)
            left = [p for p in below(os.getpid()) if alive(p)]
            names = [arguments(p)[:1] for p in left]
            for pid in left:
                os.kill(pid, signal.SIGKILL)
    assert not left, f"still runs: {names}"
    assert not list(tmp.glob("vl.*")), "disk overlay left"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("image", type=Path)
    ap.add_argument("--qemu", default=ROOT / "build/native/qemu-system-arm")
    ap.add_argument("cases", nargs="*")
    a = ap.parse_args()
    failed = ran = 0
    with tempfile.TemporaryDirectory() as d:
        inputs = Path(d)
        for name in ("uImage", "sunxi.dtb"):
            subprocess.run(["mcopy", "-n", "-i", f"{a.image}@@{P1_OFFSET}",
                            f"::{name}", inputs / name], check=True, timeout=30)
        env = {**os.environ, "QEMU": str(a.qemu), "AD5M_QEMU": str(a.qemu),
               "AD5M_KERNEL": str(inputs / "uImage"), "AD5M_DISK": str(a.image),
               "AD5M_IAP": str(IAP), "MCU_IMAGES": str(MCUS)}
        os.environ.update(env)
        cases = {"stuck": ((), stuck)}
        for name, (script, needs, want) in scripts(a, inputs).items():
            for kind, sig in (("term", signal.SIGTERM), ("kill", signal.SIGKILL)):
                cases[f"{kind}-{name}"] = needs, functools.partial(
                    ends, script, want, sig, env)
        for call, needs in setups(a, inputs).items():
            cases[f"setup-{call.__name__}"] = needs, functools.partial(setup, call)
        if unknown := set(a.cases) - set(cases):
            ap.error(f"no case {', '.join(sorted(unknown))}; "
                     f"there are {', '.join(cases)}")
        for name in a.cases or cases:
            needs, case = cases[name]
            if absent := missing(needs):
                print(f"skip  {name}: needs {', '.join(absent)}", flush=True)
                continue
            ran += 1
            try:
                with tempfile.TemporaryDirectory() as tmp:
                    case(Path(tmp))
                print(f"ok    {name}", flush=True)
            except (AssertionError, subprocess.TimeoutExpired) as e:
                failed += 1
                print(f"FAIL  {name}: {e}", flush=True)
    print(f"{ran - failed} of {ran} passed")
    return failed != 0


if __name__ == "__main__":
    sys.exit(main())
