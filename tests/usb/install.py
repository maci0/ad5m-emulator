#!/usr/bin/env python3
"""Install packages from a USB stick in the full machine. Run by hand.

    tests/usb/install.py IMAGE WORK_DIR PACKAGE...

IMAGE comes from tools/image/build_disk.py and is not written; WORK_DIR gets
the changed disk (disk.qcow2), the console and a picture per step. Vendor bytes
stay there, so keep it in .scratch.

For each PACKAGE, as a visitor does it: the stick goes in, the printer is
switched on, installs, and comes to rest; the stick is pulled, the power is
cut, and the printer starts until Klipper has both controllers. A stock
package lets that start flash both controllers and restart by itself. An empty
file named REMOVE_MOD is Forge-X's way to remove it.

"Comes to rest" is a picture that stands still for 40 virtual seconds. Look at
the pictures: a red one of an installer that gave up stands still too.

A line per step: virtual seconds, host seconds, load, MB of changes.
AD5M_AREA: boot area, default build/bootchain-own. AD5M_MCU_DIR: directory
with Mainboard-20230831.bin and Eboard-20231012.hex.
Needs mtools, dosfstools and sfdisk (Debian: fdisk, else util-linux).
"""

import argparse
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / d) for d in ("tests", "tests/display", "tests/plant")]
import child
from boot import Qmp
from twin import Twin

BUILD = ROOT / "build/native"
AREA = Path(os.environ.get("AD5M_AREA", ROOT / "build/bootchain-own"))
MCUS = Path(
    os.environ.get("AD5M_MCU_DIR", Path.home() / "Projects/ad5m-decomp-deps/mcu-rebrew")
)
STICK = "/machine/usb-stick"
FRAME = 800 * 480 * 4
STILL_S = 40
INSTALL_S = 900  # virtual
START_S = 300
STAGE_UI, STAGE_KLIPPER = 6, 7
OK_BUTTON = 400, 340


def make_stick(package: Path, out: Path) -> None:
    mib = max(64, package.stat().st_size // 2**20 * 5 // 4 + 40)
    with open(out, "wb") as f:
        f.truncate(mib << 20)
    subprocess.run(["sfdisk", "-q", out], input=b"2048,,c\n", check=True)
    size = str((mib - 1) * 1024)
    cmd = ["mkfs.fat", "-F", "32", "--offset", "2048", out, size]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)
    subprocess.run(["mcopy", "-i", f"{out}@@1M", package, "::"], check=True)


class Printer:
    """A machine on work/disk.qcow2, or on the raw file `raw`."""

    def __init__(
        self,
        work: Path,
        raw: Path | None = None,
        qemu: Path = BUILD / "qemu-system-arm",
    ) -> None:
        self.work, self.disk = work, raw or work / "disk.qcow2"
        self.began, self.shots = time.monotonic(), 0
        for name in ("twin", "qmp"):
            (work / name).unlink(missing_ok=True)
        fw = f"mainboard-fw={MCUS}/Mainboard-20230831.bin"
        fw += f",eboard-fw={MCUS}/Eboard-20231012.hex"
        fw += f",eboard-boot={ROOT}/build/iap/eboard_iap_64k.bin"
        cmd = [qemu, "-M", f"ad5m,twin={work}/twin,{fw}"]
        cmd += ["-global", "n32g455-tim.burst-us=200"]
        cmd += ["-icount", "shift=1,sleep=off", "-display", "none", "-nic", "none"]
        kind = "raw,discard=unmap" if raw else "qcow2"
        cmd += ["-drive", f"file={self.disk},if=sd,index=0,format={kind}"]
        # A socket without a reader would stop the guest at the first full FIFO.
        cmd += ["-serial", f"file:{work}/console.log", "-monitor", "none"]
        cmd += ["-qmp", f"unix:{work}/qmp,server=on,wait=off", "-S"]
        self.proc = child.start(cmd, stdin=subprocess.DEVNULL)
        self.qmp = Qmp(work / "qmp", self.proc)
        self.twin = Twin(str(work / "twin"))

    def close(self) -> None:
        # The mapping of the qcow2 file is complete only after a normal end.
        child.stop(self.proc, 60)

    def now(self) -> float:
        if self.proc.poll() is not None:
            raise RuntimeError(f"QEMU ended with {self.proc.returncode}")
        return self.twin.vtime() / 1e9

    def ask(self, command: str, **args: object) -> None:
        reply = self.qmp(command, **args)
        if "error" in reply:
            raise RuntimeError(f"{command}: {reply['error']['desc']}")

    def plug(self, stick: Path) -> None:
        self.ask("qom-set", path=STICK, property="image", value=str(stick))
        self.ask("qom-set", path=STICK, property="plugged", value=True)

    def pull(self) -> None:
        self.ask("qom-set", path=STICK, property="plugged", value=False)

    def rest(self) -> None:
        """Until the picture of the running system stands still."""
        at = self.twin.head["off_fb"]
        start = since = self.now()
        last = b""
        while (now := self.now()) - since < STILL_S:
            if now - start > INSTALL_S:
                raise TimeoutError(f"no rest within {INSTALL_S} virtual s")
            # Every 997th byte; 0xf0 ignores a slow fade.
            view = self.twin.map[at : at + FRAME : 997]
            picture = bytes(b & 0xF0 for b in view)
            if picture != last or self.twin.state()["boot_stage"] < STAGE_UI:
                last, since = picture, now
            time.sleep(0.2)

    def klipper(self) -> None:
        start = tapped = self.now()
        while (stage := self.twin.state()["boot_stage"]) < STAGE_KLIPPER:
            now = self.now()
            if now - start > START_S:
                raise TimeoutError(f"no Klipper within {START_S} virtual s")
            # 5.1.8 without a printer.cfg asks for levelling before it starts
            # Klipper, and waits for this button.
            if stage == STAGE_UI and now - tapped > 30:
                tapped = now
                self.twin.command("TOUCH", *OK_BUTTON, 1)
                while self.now() < now + 0.2:
                    time.sleep(0.02)
                self.twin.command("TOUCH", *OK_BUTTON, 0)
            time.sleep(0.2)
        ready = self.now()
        while self.now() < ready + 15:
            time.sleep(0.2)

    def report(self, what: str) -> None:
        self.shots += 1
        picture = self.work / f"{self.shots:02}.png"
        shown = str(picture)
        reply = self.qmp("screendump", filename=str(picture), format="png")
        if "error" in reply:
            if reply["error"]["class"] != "CommandNotFound":
                raise RuntimeError(f"screendump: {reply['error']['desc']}")
            # The published QEMU has none.
            shown = "no picture: this QEMU has no screendump"
        wall = time.monotonic() - self.began
        mb = self.disk.stat().st_blocks * 512 / 1e6
        print(
            f"{what}: v={self.now():.0f} s, host {wall:.0f} s, load "
            f"{os.getloadavg()[0]:.0f}, {mb:.0f} MB changed, {shown}",
            flush=True,
        )


def main() -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("image", type=Path)
    ap.add_argument("work", type=Path)
    ap.add_argument("package", type=Path, nargs="+")
    opts = ap.parse_args()
    work = opts.work.resolve()
    work.mkdir(parents=True)
    tool = [sys.executable, ROOT / "tools/bootchain/bootarea.py", "overlay"]
    tool += ["--area", AREA, "--qemu-io", BUILD / "qemu-io"]
    tool += ["--qemu-img", BUILD / "qemu-img", opts.image.resolve()]
    subprocess.run([*tool, work / "disk.qcow2"], check=True)
    sticks = [work / f"stick{i}.img" for i in range(len(opts.package))]
    for package, stick in zip(opts.package, sticks, strict=True):
        make_stick(package, stick)
    p = Printer(work)
    try:
        for i, (package, stick) in enumerate(zip(opts.package, sticks, strict=True)):
            p.plug(stick)
            if i == 0:
                p.ask("cont")
            else:
                p.twin.command("RESET")
            p.rest()
            p.report(f"{package.name}, installed")
            p.pull()
            p.twin.command("RESET")
            p.klipper()
            p.report(f"{package.name}, started")
    except (RuntimeError, TimeoutError) as e:
        print(f"FAIL {e}; console: {work}/console.log")
        if p.proc.poll() is None:
            p.report("state at the failure")
        return 1
    finally:
        p.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
