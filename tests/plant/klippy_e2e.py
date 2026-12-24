"""Drive ad5m-boards with the real Klipper host and check the plant.

usage: klippy_e2e.py SCENARIO...   (see SCENARIOS, and safety.py)
home, print and probe are run by guest_motion.py.

KLIPPER is a Klipper tree whose chelper builds for this host, KLIPPY_PYTHON
its interpreter, AD5M_CONFIG the stock config directory, MCU_IMAGES the
directory with the MCU images, GX a sliced file. Nothing here is copied into
the repository. QEMU runs under -icount (ICOUNT=off for wall-clock time) and
Klipper on the same virtual clock through vclock.c, built as VCLOCK. A copy of
the config gets the pty paths, nothing else changes.
"""
import json
import math
import mmap
import os
import pathlib
import re
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import tty
from collections.abc import Callable

import safety
from twin import Twin

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests"))
import child

# Klipper's clock error times the homing speed is the homing error.
PERIOD_NS = int(os.environ.get("PERIOD_NS", "100000"))
# How far the emulator may run ahead of Klipper. This does not protect homing
# with two MCUs, which needs an answer within 25 ms (TRSYNC_TIMEOUT in
# klippy/mcu.py); see GUEST_ONLY. A limit of 15 ms did not prevent that and cost
# most of the speed.
LAG_NS = int(os.environ.get("LAG_NS", "150000000"))


class Rig:
    def __init__(self, name: str, icount: str):
        self.dir = pathlib.Path(tempfile.mkdtemp(prefix=f"e2e-{name}.",
                                                 dir=ROOT / ".scratch"))
        images = pathlib.Path(os.environ["MCU_IMAGES"])
        config = pathlib.Path(os.environ["AD5M_CONFIG"])
        for f in ("printer.cfg", "printer.base.cfg"):
            text = (config / f).read_text()
            text = text.replace("/dev/ttyS1", str(self.dir / "eboard"))
            text = text.replace("/dev/ttyS5", str(self.dir / "main"))
            text = text.replace("path: /data/", f"path: {self.dir}")
            if name.startswith("tuned-"):
                text = safety.tuned(text)
            (self.dir / f).write_text(text)
        self.procs = []
        self.qemu = self.spawn("qemu", [
            os.environ.get("QEMU", str(ROOT / "build/native/qemu-system-arm")),
            "-M", (f"ad5m-boards,twin={self.dir}/twin,"
                   f"eboard-app={images}/Eboard-20231012.hex,"
                   f"eboard-boot={images}/ad5mpro_eboard_bootloader.bin"),
            "-global", f"ad5m-twin.period-ns={PERIOD_NS}",
            "-global", "n32g455-soc.idle-skip="
                       + os.environ.get("IDLE_SKIP", "on"),
            "-kernel", str(images / "Mainboard-20230831.bin"),
            "-qmp", f"unix:{self.dir}/qmp,server,nowait",
            "-qmp", f"unix:{self.dir}/governor,server,nowait",
            "-display", "none", "-monitor", "none", "-d", "guest_errors,unimp",
            "-chardev", f"pty,id=m,path={self.dir}/main",
            "-chardev", f"pty,id=e,path={self.dir}/eboard",
            "-serial", "chardev:m", "-serial", "chardev:e",
            *([] if icount == "off" else ["-icount", f"{icount},sleep=on"])])
        try:
            self.twin = Twin(str(self.dir / "twin"), timeout=10)
            self.start_eboard()
            (self.dir / "beat").write_bytes(bytes(8))
            with open(self.dir / "beat", "r+b") as f:
                self.beat = mmap.mmap(f.fileno(), 8)
            self.closing = False
            self.governor = threading.Thread(target=self.govern, daemon=True)
            self.governor.start()
            self.klippy = self.spawn("klippy", [
                os.environ["KLIPPY_PYTHON"],
                os.environ["KLIPPER"] + "/klippy/klippy.py",
                str(self.dir / "printer.cfg"),
                "-l", str(self.dir / "klippy.log"),
                "-a", str(self.dir / "uds"),
                # The default, /tmp/printer, is shared by every instance.
                "-I", str(self.dir / "tty")],
                {"LD_PRELOAD": os.environ["VCLOCK"],
                 "AD5M_TWIN": f"{self.dir}/twin",
                 "AD5M_BEAT": f"{self.dir}/beat",
                 "AD5M_TWIN_PERIOD": str(PERIOD_NS)})
        except BaseException:
            for p in self.procs:        # nobody calls close() yet
                child.stop(p, 5)
            raise
        self.sock = None
        self.buf = b""
        self.next_id = 0
        self.output: list[str] = []
        self.dumps: list[dict] = []

    def spawn(self, name: str, argv: list[str],
              env: dict[str, str] | None = None) -> subprocess.Popen:
        with open(self.dir / f"{name}.out", "wb") as out:
            p = child.start(argv, stdout=out, stderr=out,
                            stdin=subprocess.DEVNULL,
                            env={**os.environ, **(env or {})})
        self.procs.append(p)
        return p

    def start_eboard(self) -> None:
        """Leave the eboard bootloader as the stock boot does: 'A' -> ACK
        (ad5m-decomp docs/board-notes/eboard-iap-bootloader.md, 3.3)."""
        fd = os.open(self.dir / "eboard", os.O_RDWR | os.O_NOCTTY)
        tty.setraw(fd)
        deadline = time.monotonic() + 30
        got = b""
        while time.monotonic() < deadline:
            if select.select([fd], [], [], 0.5)[0]:
                got += os.read(fd, 4096)
            if b"\x06" in got:
                os.close(fd)
                return
            # It takes 'A' only as a frame of one byte, so send one per banner.
            if got.endswith(b"Ready.\r\n"):
                got = b""
                os.write(fd, b"A")
        os.close(fd)
        raise TimeoutError("the eboard bootloader did not answer")

    def qmp(self, name: str):
        """Return a function that runs commands on one of the QMP sockets."""
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(60)
        s.connect(str(self.dir / name))
        f = s.makefile("rw")
        f.readline()

        def run(cmd: str, **args):
            f.write(json.dumps({"execute": cmd, "arguments": args}) + "\n")
            f.flush()
            while True:
                line = f.readline()
                if not line:
                    raise ConnectionError("QEMU has gone")
                reply = json.loads(line)
                if "error" in reply:
                    raise RuntimeError(reply["error"]["desc"])
                if "return" in reply:
                    return reply["return"]
        run("qmp_capabilities")
        return run

    def govern(self) -> None:
        """Pause the emulator while Klipper lags behind its clock.

        Klipper sends heater updates 0.3 s ahead. When a busy host does not run
        it for that long, the MCU would shut down with "Timer too close".
        """
        run = self.qmp("governor")
        beat = memoryview(self.beat).cast("q")
        paused = False
        try:
            while not self.closing:
                lag = self.twin.vtime() - beat[0]
                if beat[0] and paused != (lag > LAG_NS):
                    paused = not paused
                    run("stop" if paused else "cont")
                time.sleep(0.002)
        except OSError:
            pass                        # QEMU ended before the test did

    def close(self, keep: bool) -> None:
        self.closing = True
        self.governor.join(10)
        for p in reversed(self.procs):
            child.stop(p, 5)
        if keep:
            print(f"logs kept in {self.dir}")
        else:
            shutil.rmtree(self.dir)

    def call(self, method: str, timeout: float = 60, **params) -> dict:
        if self.sock is None:
            deadline = time.monotonic() + 15
            while True:
                s = socket.socket(socket.AF_UNIX)
                try:
                    s.connect(str(self.dir / "uds"))
                    break
                except OSError:
                    s.close()
                    if time.monotonic() > deadline:
                        raise
                    time.sleep(0.1)
            self.sock = s
            self.call("gcode/subscribe_output",
                      response_template={"output": 1})
        self.next_id += 1
        rid = self.next_id
        self.sock.sendall(json.dumps({"id": rid, "method": method,
                                      "params": params}).encode() + b"\x03")
        deadline = self.now() + timeout
        while True:
            while b"\x03" in self.buf:
                raw, self.buf = self.buf.split(b"\x03", 1)
                msg = json.loads(raw)
                if "output" in msg:
                    self.output.append(msg["params"]["response"])
                elif "dump" in msg:
                    self.dumps.append(msg["params"])
                elif msg.get("id") == rid:
                    if "error" in msg:
                        raise RuntimeError(msg["error"]["message"])
                    return msg["result"]
            if not select.select([self.sock], [], [], 0.2)[0]:
                if self.now() > deadline or self.qemu.poll() is not None:
                    raise TimeoutError(f"{method} {params} took over "
                                       f"{timeout} s")
                continue
            data = self.sock.recv(65536)
            if not data:
                raise RuntimeError("klippy closed the socket")
            self.buf += data

    def gcode(self, script: str, timeout: float = 60) -> None:
        self.call("gcode/script", timeout, script=script)

    def query(self, name: str) -> dict:
        r = self.call("objects/query", objects={name: None})
        return r["status"][name]

    def wait(self, what: str, cond, timeout: float) -> float:
        start = self.now()
        while not cond():
            if self.now() - start > timeout:
                raise TimeoutError(f"{what}: not within {timeout} s")
            time.sleep(0.05)
        return self.now() - start

    def now(self) -> float:
        return self.twin.state()["vtime_ns"] / 1e9

    def sleep(self, seconds: float) -> None:
        """Let virtual time pass; give up when the emulator stands still."""
        end = self.now() + seconds
        deadline = time.monotonic() + 30 * seconds + 10
        while self.now() < end:
            if time.monotonic() > deadline:
                raise TimeoutError("virtual time stands still")
            time.sleep(0.005)

    def ready(self) -> None:
        deadline = time.monotonic() + 120
        while True:
            info = self.call("info")
            if info["state"] == "ready":
                return
            if info["state"] != "startup" or time.monotonic() > deadline:
                raise RuntimeError(f"{info['state']}: "
                                   f"{info['state_message']}")
            time.sleep(0.2)

    def pos(self) -> tuple[float, float, float]:
        s = self.twin.state()
        return s["pos_x"], s["pos_y"], s["pos_z"]

    def at(self, want: tuple[float, float, float], tol: float) -> float:
        """M400 returns when the moves are queued up, so let them finish."""
        self.gcode("M400")
        self.sleep(0.3)
        err = max(abs(a - b) for a, b in zip(self.pos(), want))
        assert err <= tol, f"plant at {self.pos()}, commanded {want}"
        return err


def home(r: Rig) -> None:
    first = r.pos()
    assert max(abs(first[i] - h) for i, h in enumerate((110, 110, 220))) > 1
    r.gcode("G28", 60)
    homed = r.query("toolhead")
    assert homed["homed_axes"] == "xyz", homed
    x, y, z = homed["position"][:3]
    print(f"  G28 from {[round(v, 1) for v in first]}: klipper "
          f"{x:.3f} {y:.3f} {z:.3f}, plant {[round(v, 4) for v in r.pos()]}")
    r.at((x, y, z), 0.05)
    for p in ((0, 0, 200), (-100, 60, 190), (100, -60, 180)):
        r.gcode(f"G90\nG1 X{p[0]} Y{p[1]} Z{p[2]} F18000")
        print(f"  move to {p}: error {r.at(p, 0.05):.4f} mm")
    assert r.twin.state()["motor_stalled"] == 0
    tmc = "\n".join(r.output)
    r.gcode("DUMP_TMC STEPPER=stepper_x")
    assert "DRV_STATUS" in "\n".join(r.output)[len(tmc):]


def heat(r: Rig, heater: str, script: str, goal: float, limit: float,
         field: str) -> None:
    r.gcode(script)
    start = r.now()
    peak = 0.0
    while peak < goal - 1:
        assert r.now() - start < limit, f"{heater}: {peak} C after {limit} s"
        peak = max(peak, r.query(heater)["temperature"])
        r.sleep(0.25)
    took = r.now() - start
    while r.now() < start + took + 15:
        peak = max(peak, r.query(heater)["temperature"])
        r.sleep(0.25)
    end, plant = r.query(heater)["temperature"], r.twin.state()[field]
    print(f"  {heater} at {goal} C after {took:.0f} s, peak {peak:.1f}, 15 s "
          f"later klipper reads {end}, plant {plant:.1f}")
    assert abs(end - goal) < 3 and peak < goal + 6 and abs(end - plant) < 6


def hotend(r: Rig) -> None:
    heat(r, "extruder", "M104 S200", 200, 100, "temp_hotend")


def bed(r: Rig) -> None:
    heat(r, "heater_bed", "M140 S50", 50, 180, "temp_bed")


def path_distance(p, segs) -> float:
    best = math.inf
    for (ax, ay, az), (bx, by, bz) in segs:
        if abs(p[2] - bz) > 0.05:
            continue
        dx, dy = bx - ax, by - ay
        n = dx * dx + dy * dy
        t = 0 if n == 0 else min(1, max(0, ((p[0] - ax) * dx
                                            + (p[1] - ay) * dy) / n))
        best = min(best, math.hypot(p[0] - ax - t * dx, p[1] - ay - t * dy))
    return best


def read_gx(count: int) -> list[str]:
    data = pathlib.Path(os.environ["GX"]).read_bytes()
    start = int.from_bytes(data[0x18:0x1c], "little")
    lines = [re.sub(r";.*", "", x).strip() for x in data[start:].decode(
        "utf-8", "replace").splitlines()]
    # The bed has its own scenario, and the nozzle is hot before the start.
    return [x for x in lines if x and not x.startswith(
        ("M190", "M104", "M73"))][:count]


def follow(lines: list[str], pos: list[float]):
    """Return the moves, the last position and the filament.

    The moves are those that extrude and the travels next to them: pressure
    advance smooths the extruder over 40 ms (pressure_advance_smooth_time), so
    it starts up to 20 ms before a line and stops as much after it.
    """
    extruded, moves, rel_e, filament = 0.0, [], False, 0.0
    travel, printed = None, False
    for line in lines:
        w = {k: float(v) for k, v in re.findall(r"\b([XYZE])(-?[\d.]+)", line)}
        if line in ("M82", "M83"):
            rel_e = line == "M83"
        elif line.startswith("G92"):
            extruded = w.get("E", extruded)
        elif re.match(r"G1\b", line):
            new = [w.get(a, pos[i]) for i, a in enumerate("XYZ")]
            if "E" in w:
                de = w["E"] if rel_e else w["E"] - extruded
                extruded = w["E"]
                filament += de
            else:
                de = 0.0
            if new != pos:
                move = (tuple(pos), tuple(new))
                if de > 0:
                    moves += [travel, move] if travel else [move]
                    travel = None
                else:
                    if printed:
                        moves.append(move)
                    travel = move
                printed = de > 0
            pos = new
    return moves, tuple(pos), filament


def off_path(recs: list[tuple], moves) -> list[float]:
    """Distance of each printed line's end and middle from the moves."""
    off, last = [0.0], None
    for d in recs:
        point = d[:3]
        if d[7] & 1 and not d[7] & 2 and last:     # extruding, joined
            mid = [(a + b) / 2 for a, b in zip(last, point)]
            off += [path_distance(point, moves), path_distance(mid, moves)]
        last = point
    return off


def print_part(r: Rig) -> None:
    lines = read_gx(PRINT_LINES)
    # Input shaping moves the real path off the commanded one by design, so it
    # is off for the comparison.
    r.gcode("SET_INPUT_SHAPER SHAPER_FREQ_X=0 SHAPER_FREQ_Y=0\nM104 S220\nG28",
            90)
    r.gcode("G1 X0 Y0 Z10 F6000\nM109 S220\nG92 E0", 120)
    first = r.twin.state()
    moves, end, filament = follow(lines, [0.0, 0.0, 10.0])
    began = r.now()
    for i in range(0, len(lines), 20):
        r.gcode("\n".join(lines[i:i + 20]), 60)
    err = r.at(end, 0.05)
    s = r.twin.state()
    pushed = s["filament_mm"] - first["filament_mm"]
    recs = r.twin.deposits(first["dep_head"])
    off = off_path(recs, moves)
    print(f"  {len(lines)} lines in {r.now() - began:.0f} s, "
          f"{len(recs)} deposits, worst {max(off):.4f} mm off the path, "
          f"end error {err:.4f} mm, filament {pushed:.2f} of "
          f"{filament:.2f} mm")
    assert recs and max(off) <= 0.05
    assert abs(pushed - filament) < 0.1
    assert s["motor_stalled"] == 0 and r.query("webhooks")["state"] == "ready"


PRINT_LINES = 260


def wait_shutdown(r: Rig, timeout: float) -> str:
    end = r.now() + timeout
    while r.now() < end:
        info = r.call("info")
        if info["state"] == "shutdown":
            return info["state_message"].splitlines()[0]
        r.sleep(0.1)
    raise TimeoutError(f"no shutdown within {timeout} s")


def faults(r: Rig) -> None:
    from twin import ENUMS
    before = r.query("extruder")["temperature"]
    r.twin.command("FAULT", ENUMS["AD5M_FAULT_THERM_HOTEND_SHORT"], 1)
    why = wait_shutdown(r, 10)
    print(f"  shorted hotend thermistor at {before:.1f} C: {why}")
    r.twin.command("FAULT", ENUMS["AD5M_FAULT_THERM_HOTEND_SHORT"], 0)
    r.gcode("FIRMWARE_RESTART")
    r.sleep(2)
    assert r.sock
    r.sock.close()
    r.sock = None
    r.ready()
    r.twin.command("FAULT", ENUMS["AD5M_FAULT_EBOARD_UART_CUT"], 1)
    print(f"  eboard line cut: {wait_shutdown(r, 20)}")


def open_sensor(r: Rig) -> None:
    from twin import ENUMS
    r.twin.command("FAULT", ENUMS["AD5M_FAULT_THERM_HOTEND_OPEN"], 1)
    r.sleep(5)
    info = r.call("info")
    print(f"  open hotend thermistor: {info['state']}, klipper reads "
          f"{r.query('extruder')['temperature']} C")


def adxl(r: Rig) -> None:
    r.gcode("ACCELEROMETER_QUERY")
    out = [x for x in r.output if "accelerometer values" in x]
    print(f"  {out[-1]}")
    x, y, z = (float(v) for v in re.findall(r"-?\d+\.\d+", out[-1])[:3])
    assert abs(math.sqrt(x * x + y * y + z * z) - 9806) < 1500


def tare(r: Rig) -> int:
    """Send "H1" until the load cell confirms, as the stock UI does.

    One request can go without an answer. The mainboard also asks for the
    weight every 200 ms ("H7"). When the answer to H1 follows that weight
    without a pause, both are one burst on UART5, and UART5_IRQHandler() looks
    only at its start. checkLevelPinStatus() in firmwareExe therefore makes ten
    attempts of two requests each, with these pauses.
    """
    for attempt in range(1, 11):
        for value in (0, 1, 0, 1):
            r.gcode(f"SET_PIN PIN=level_h1 VALUE={value}")
            r.sleep(0.5)
        if r.query("gcode_button check_level_pin")["state"] == "PRESSED":
            return attempt
        r.sleep(1)
    raise AssertionError("no answer to level_h1 in ten attempts")


def sensors(r: Rig) -> None:
    from twin import ENUMS

    def filament() -> bool:
        return r.query("filament_switch_sensor e0_sensor")["filament_detected"]

    r.gcode("DUMP_TMC STEPPER=stepper_x REGISTER=MSCNT")
    # The chip stands in the middle of a microstep, here of 16 units.
    assert "mscnt=8" in "\n".join(r.output), r.output
    r.gcode("DUMP_TMC STEPPER=extruder REGISTER=IOIN")
    # Klipper starts with the pin low, which pushes filament.
    ioin = [line for line in r.output if "IOIN" in line]
    assert ioin and "dir=1" not in ioin[-1], ioin
    r.wait("filament seen", filament, 3)
    r.twin.command("INPUT", ENUMS["AD5M_IN_FILAMENT"], 0)
    r.wait("runout", lambda: not filament(), 3)
    r.twin.command("INPUT", ENUMS["AD5M_IN_FILAMENT"], 1)
    r.wait("filament back", filament, 3)
    tare(r)
    r.gcode("SET_PIN PIN=level_h1 VALUE=0\nSET_PIN PIN=level_clear VALUE=1")
    r.wait("level_clear", lambda: r.query(
        "gcode_button check_level_pin")["state"] == "RELEASED", 5)
    r.gcode("SET_FAN_SPEED FAN=chamber_fan SPEED=0.5\nM106 S128\n"
            "SET_LED LED=chamber_led WHITE=1\n"
            "SET_SERVO SERVO=my_servo ANGLE=115")
    r.sleep(1.5)
    s = r.twin.state()
    print(f"  weight {r.query('temperature_sensor weightValue')}, "
          f"tvoc {r.query('temperature_sensor tvocValue')}, fan part "
          f"{s['fan_part']:.2f} chamber {s['fan_chamber']:.2f} led "
          f"{s['led_chamber']:.2f} servo {s['servo_deg']:.1f}")
    print(f"  duty of PC6 is {s['fan_chamber']:.4f}")
    assert abs(s["fan_part"] - 0.5) < 0.05
    assert abs(s["fan_chamber"] - 0.5) < 0.05
    assert s["led_chamber"] > 0.95 and abs(s["servo_deg"] - 115) < 2

    def button() -> str:
        return r.query("gcode_button btn_power")["state"]
    r.twin.command("INPUT", ENUMS["AD5M_IN_POWER_BTN"], 1)
    r.wait("power button", lambda: button() == "PRESSED", 3)
    r.twin.command("INPUT", ENUMS["AD5M_IN_POWER_BTN"], 0)
    r.gcode("SET_PIN PIN=clear_power_off VALUE=1")
    r.wait("button cleared", lambda: button() == "RELEASED", 3)
    r.gcode("SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=45")
    r.wait("warm bed", lambda: r.twin.state()["temp_bed"] > 35, 60)
    r.gcode("SET_PIN PIN=power_off VALUE=0")
    switched_off(r)


def switched_off(r: Rig) -> None:
    """PC14 has cut the supply: dark, but the heat in the bed still moves. The
    button starts the boards again."""
    from twin import ENUMS
    off, button = ENUMS["AD5M_IN_SWITCHED_OFF"], ENUMS["AD5M_IN_POWER_BTN"]

    def is_off() -> bool:
        return bool(r.twin.state()["inputs"] & off)

    assert r.twin.state()["features"] & ENUMS["AD5M_FEATURE_POWER"]
    r.wait("switched off", is_off, 3)
    r.sleep(3)
    a = r.twin.state()
    r.sleep(3)
    b = r.twin.state()
    print(f"  off: {b['power_w']:.2f} W, bed {a['temp_bed']:.2f} to "
          f"{b['temp_bed']:.2f} C in "
          f"{(b['vtime_ns'] - a['vtime_ns']) / 1e9:.1f} s")
    dark = {k: b[k] for k in ("power_w", "led_chamber", "motor_enabled",
                              "fan_part", "fan_chamber", "duty_bed")}
    assert max(dark.values()) < 0.01, dark
    assert b["temp_bed"] > 30 and b["temp_bed"] != a["temp_bed"]
    r.twin.command("INPUT", button, 1)
    r.wait("on by the button", lambda: not is_off(), 3)
    r.wait("electronics that draw power",
           lambda: r.twin.state()["power_w"] > 5, 10)


def probe(r: Rig) -> None:
    """The nozzle trips the load cell board on a bed that is tilted by hand."""
    from twin import ENUMS
    r.twin.command("BED_TILT", f0=0.4, f1=0.0)
    r.gcode("G28\nSET_PIN PIN=level_h1 VALUE=1\nG90", 120)
    z = {}
    for x in (-80, 80):
        r.gcode(f"G1 Z6 F1500\nG1 X{x} Y0 F12000\nPROBE", 120)
        out = [x for x in r.output if "probe at" in x or "Result" in x]
        z[x] = float(re.findall(r"-?\d+\.\d+", out[-1])[-1])
        print(f"  {out[-1].strip()}")
    print(f"  height difference over 160 mm: {z[80] - z[-80]:.3f} mm")
    r.gcode(f"G1 Z{z[80] - 0.2:.3f} F300\nM400", 60)
    r.sleep(1.5)
    grams = r.query("temperature_sensor weightValue")["temperature"]
    plant = r.twin.state()["weight_g"]
    print(f"  0.2 mm below the trip: klipper reads {grams} g, "
          f"plant {plant:.0f}")
    assert grams > 100 and abs(grams - plant) < 20
    r.gcode("G1 Z20 F1500\nM400", 60)
    r.twin.command("FAULT", ENUMS["AD5M_FAULT_AXIS_BLOCKED"], 1)
    r.gcode("G1 X-80 Y-60 F12000\nM400", 60)
    r.sleep(0.2)
    at = r.pos()
    print(f"  blocked axis: commanded -80 -60, plant {at[0]:.2f} {at[1]:.2f}")
    assert abs(z[80] - z[-80]) > 0.1
    assert max(abs(at[0] + 80), abs(at[1] + 60)) > 1
    assert r.query("webhooks")["state"] == "ready"


def power(r: Rig) -> None:
    """The mains switch while filament is pushed, heaters and fans on."""
    from twin import ENUMS
    door, clog = ENUMS["AD5M_IN_DOOR_CLOSED"], ENUMS["AD5M_FAULT_NOZZLE_CLOG"]
    r.gcode("SET_FAN_SPEED FAN=fanM106 SPEED=1\nM104 S220\nM140 S50\n"
            "SET_FAN_SPEED FAN=chamber_fan SPEED=1\n"
            "SET_LED LED=chamber_led WHITE=1", 120)
    r.wait("nozzle at 200", lambda: r.twin.state()["temp_hotend"] > 200, 150)
    r.twin.command("INPUT", door, 0)
    r.twin.command("FAULT", clog, 1)
    # An axis would have to be homed, which a busy host makes fail.
    r.gcode("M83\nG1 E30 F180")
    r.sleep(1.5)
    a = r.twin.state()
    assert a["motor_enabled"] and a["power_w"] > 20 and a["fan_part"] > 0.9, a
    assert a["led_chamber"] > 0.9 and a["fan_chamber"] > 0.9, a
    assert max(map(abs, a["motor_step_hz"])) > 100, a["motor_step_hz"]
    assert a["features"] & ENUMS["AD5M_FEATURE_RESTART"]
    r.twin.command("RESET")
    r.wait("the reset", lambda: r.twin.state()["motor_enabled"] == 0, 0.5)
    b = r.twin.state()
    r.sleep(2)
    c = r.twin.state()
    # Duties are low-passed over 100 ms.
    for k in ("fan_part", "fan_chamber", "led_chamber", "duty_hotend",
              "duty_bed", "motor_enabled"):
        assert c[k] < 1e-3, f"{k}: {a[k]}, {b[k]}, {c[k]}"
    assert max(map(abs, c["motor_step_hz"])) == 0, c["motor_step_hz"]
    pushed = b["filament_mm"] - a["filament_mm"]
    assert 0 <= pushed < 2, pushed
    for k in ("pos_x", "pos_y", "pos_z", "filament_mm", "motor_steps",
              "inputs", "faults"):
        assert b[k] == c[k], f"{k}: {b[k]} became {c[k]}"
    for k in ("pos_x", "pos_y", "pos_z", "inputs", "faults"):
        assert a[k] == b[k], f"{k}: {a[k]} became {b[k]}"
    assert not c["inputs"] & door and c["faults"] == clog
    assert c["dep_head"] >= a["dep_head"] and c["vtime_ns"] > a["vtime_ns"]
    assert a["temp_hotend"] - 15 < c["temp_hotend"] < b["temp_hotend"] + 3
    assert abs(c["temp_bed"] - a["temp_bed"]) < 3
    print(f"  cut at {a['power_w']:.0f} W: nozzle {a['temp_hotend']:.1f}, "
          f"2 s later {c['temp_hotend']:.1f}; filament "
          f"{pushed:.2f} mm further")


SCENARIOS: dict[str, Callable[[Rig], None]] = {
    "probe": probe, "home": home, "hotend": hotend, "bed": bed,
    "print": print_part, "faults": faults, "open": open_sensor,
    "adxl": adxl, "sensors": sensors, "power": power}


# Both MCUs share the instruction budget: 125 MIPS at shift 3, 62 at shift 4.
# Less runs faster; Klipper shuts down when an MCU cannot keep up.
ICOUNT = {"print": "shift=4", "power": "shift=5", "hotend": "shift=5", "bed": "shift=5",
          "sensors": "shift=4", "faults": "shift=4", "adxl": "shift=4"}

# These home. A busy host delays Klipper past the 25 ms that allows, so they run
# in guest_motion.py only.
GUEST_ONLY = ("home", "print", "probe")

SCENARIOS |= safety.CASES
SCENARIOS |= safety.TUNED
ICOUNT |= dict.fromkeys(safety.CASES | safety.TUNED, "shift=5")


def main() -> int:
    # Let the finally below stop the emulator when timeout(1) ends this.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    if homing := [name for name in sys.argv[1:] if name in GUEST_ONLY]:
        print(f"{' '.join(homing)}: run by tests/plant/guest_motion.py",
              file=sys.stderr)
        return 2
    failed = 0
    for name in sys.argv[1:]:
        created = time.monotonic()
        r = Rig(name, os.environ.get("ICOUNT", ICOUNT.get(name, "shift=3")))
        ok = False
        try:
            began = time.monotonic()
            r.ready()
            up = time.monotonic() - began
            SCENARIOS[name](r)
            ok = True
            print(f"ok {name} (ready after {up:.1f} s, "
                  f"{time.monotonic() - began:.0f} s in all, virtual/wall "
                  f"{r.now() / (time.monotonic() - created):.2f})")
        except Exception as e:  # noqa: BLE001, the next scenario still runs
            print(f"FAIL {name}: {type(e).__name__}: {e}")
            failed += 1
        finally:
            r.close(keep=not ok)
        sys.stdout.flush()
    return min(failed, 1)


if __name__ == "__main__":
    sys.exit(main())
