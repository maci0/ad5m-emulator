#!/usr/bin/env python3
"""Gate G3: both stock MCU images on the emulated N32G455.

    uv run tests/mcu/test_mcu.py [-j JOBS] [-v] [CASE ...]

Every case starts its own QEMU on unix sockets and has its own time limit.
Inputs, read-only (override with the environment variable):
    AD5M_QEMU       build/native/qemu-system-arm
    AD5M_MCU_DIR    directory with the stock MCU images
    AD5M_DECOMP     ad5m-decomp checkout, for identify_dict.json
    AD5M_IAP        eboard bootloader (default: built from firmware/eboard_iap)
    AD5M_FACTORY_IAP  factory bootloader dump; without it the factory_* cases
                    are skipped
"""

import argparse
import concurrent.futures
import contextlib
import fcntl
import functools
import itertools
import json
import operator
import os
import select
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import traceback
import zlib
from collections.abc import Callable, Sequence
from pathlib import Path

from gdbremote import GdbRemote

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests"))
import child

HOME = Path.home()
QEMU = Path(os.environ.get("AD5M_QEMU", ROOT / "build/native/qemu-system-arm"))
MCU_DIR = Path(
    os.environ.get("AD5M_MCU_DIR", HOME / "Projects/ad5m-decomp-deps/mcu-rebrew")
)
DECOMP = Path(os.environ.get("AD5M_DECOMP", HOME / "Projects/ad5m-decomp"))
IAP = Path(os.environ.get("AD5M_IAP", ROOT / "build/iap/eboard_iap_64k.bin"))
FACTORY_IAP = Path(
    os.environ.get("AD5M_FACTORY_IAP", MCU_DIR / "ad5mpro_eboard_bootloader.bin")
)
MAINBOARD = MCU_DIR / "Mainboard-20230831.bin"
EBOARD = MCU_DIR / "Eboard-20231012.hex"
EBOARD_BIN = MCU_DIR / "Eboard-20231012.bin"
DICT = DECOMP / "lab/mcu-rebrew/src/mcu_boot/identify_dict.json"

# A case may use this much host CPU time in QEMU. A busy host only makes it
# slower; the second limit ends a machine that waits forever.
CASE_TIMEOUT = 50.0
CASE_WALL_LIMIT = 80.0
IDLE_SKIP = ["-global", "n32g455-soc.idle-skip=on"]
ICOUNT = ["-icount", "shift=3,sleep=on"]
EXTRA_ARGS: list[str] = []  # for every QEMU started
CLOCK_HZ = 144_000_000
FLASH = 0x08000000
FLASH_SIZE = 512 * 1024
SRAM = 0x20000000
# periodic_event() in Klipper's sched.c wakes all tasks at multiples of this.
WAKE_CLOCKS = CLOCK_HZ // 10
UNREAD_CLOCKS = 7 * CLOCK_HZ
Params = dict[str, int | bytes]


def pin(name: str) -> int:
    return (ord(name[0]) - ord("A")) * 16 + int(name[1:])


def check(cond: bool, what: str) -> None:
    if not cond:
        raise AssertionError(what)


# ---- Klipper protocol (klippy/msgproto.py, src/command.c) ----


def crc16(buf: bytes) -> int:
    crc = 0xFFFF
    for data in buf:
        data ^= crc & 0xFF
        data ^= (data & 0x0F) << 4
        crc = ((data << 8) | (crc >> 8)) ^ (data >> 4) ^ (data << 3)
        crc &= 0xFFFF
    return crc


def vlq(v: int) -> bytes:
    out = []
    if v >= 0xC000000 or v < -0x4000000:
        out.append((v >> 28) & 0x7F | 0x80)
    if v >= 0x180000 or v < -0x80000:
        out.append((v >> 21) & 0x7F | 0x80)
    if v >= 0x3000 or v < -0x1000:
        out.append((v >> 14) & 0x7F | 0x80)
    if v >= 0x60 or v < -0x20:
        out.append((v >> 7) & 0x7F | 0x80)
    out.append(v & 0x7F)
    return bytes(out)


def unvlq(buf: bytes, pos: int) -> tuple[int, int]:
    c = buf[pos]
    pos += 1
    v = c & 0x7F
    if (c & 0x60) == 0x60:
        v |= -0x20
    while c & 0x80:
        c = buf[pos]
        pos += 1
        v = (v << 7) | (c & 0x7F)
    return v, pos


class Message:
    def __init__(self, fmt: str, msgid: int) -> None:
        words = fmt.split()
        self.name = words[0]
        self.msgid = msgid & 0x7F
        self.fields = [tuple(w.split("=")) for w in words[1:]]

    def encode(self, args: Params) -> bytes:
        check({n for n, _ in self.fields} == set(args), f"{self.name}: arguments")
        out = bytes([self.msgid])
        for name, _ in self.fields:
            val = args[name]
            if isinstance(val, bytes):
                out += bytes([len(val)]) + val
            else:
                out += vlq(val)
        return out

    def decode(self, buf: bytes, pos: int) -> tuple[Params, int]:
        out: Params = {}
        for name, kind in self.fields:
            if kind.endswith("s"):
                n = buf[pos]
                out[name] = buf[pos + 1 : pos + 1 + n]
                pos += 1 + n
            else:
                val, pos = unvlq(buf, pos)
                out[name] = val if kind in ("%i", "%hi") else val & 0xFFFFFFFF
        return out, pos


class Machine:
    """One QEMU with its serial links and pin log."""

    def __init__(
        self,
        tmp: Path,
        machine: str,
        *args: str,
        ports: int = 1,
        log: bool = True,
        soc: str = "soc",
    ) -> None:
        self.deadline = time.monotonic() + CASE_WALL_LIMIT
        self.log_path = tmp / "pins"
        socks = [tmp / f"serial{i}" for i in range(ports)]
        pin_log = f",pin-log={self.log_path}" if log else ""
        cmd = [
            str(QEMU),
            *("-M", machine + f",analog=0.25{pin_log}"),
            *ICOUNT,
            *("-display", "none", "-monitor", "none", "-nodefaults"),
            *("-qtest", f"unix:{tmp / 'qtest'},server=on,wait=off"),
            *("-qtest-log", "none"),
        ]
        for s in socks:
            cmd += ["-serial", f"unix:{s},server=on,wait=on"]
        self.err = open(tmp / "stderr", "w+")  # noqa: SIM115 (closed in close)
        self.socks: list[socket.socket] = []
        self.proc = child.start(
            [*cmd, *EXTRA_ARGS, *args], stdin=subprocess.DEVNULL, stderr=self.err
        )
        try:
            for s in socks:
                self.socks.append(self.connect(s))
        except BaseException:
            self.close()
            raise
        self.qtest_path = tmp / "qtest"
        self.soc = soc
        self.link = b""
        self.seq = 0
        self.resent = 0
        self.inbox: list[tuple[str, Params]] = []
        self.messages = {
            0: Message("identify_response offset=%u data=%.*s", 0),
        }
        self.commands = {"identify": Message("identify offset=%u count=%c", 1)}

    def close(self) -> None:
        for s in self.socks:
            s.close()
        child.stop(self.proc, 5)
        self.err.close()

    def cpu_seconds(self) -> float:
        try:
            stat = Path(f"/proc/{self.proc.pid}/stat").read_text()
        except OSError:
            return 0.0
        user, system = stat.rsplit(")", 1)[1].split()[11:13]
        return (int(user) + int(system)) / os.sysconf("SC_CLK_TCK")

    def left(self, limit: float | None = None) -> float:
        left = min(self.deadline - time.monotonic(), CASE_TIMEOUT - self.cpu_seconds())
        if left <= 0:
            raise TimeoutError(f"case limit, {self.cpu_seconds():.0f} s of host CPU")
        return left if limit is None else min(left, limit)

    def connect(self, path: Path) -> socket.socket:
        while True:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                s.connect(str(path))
                return s
            except OSError:
                s.close()
                if self.proc.poll() is not None:
                    self.err.seek(0)
                    raise RuntimeError(f"QEMU exited: {self.err.read()}") from None
                self.left()
                time.sleep(0.02)

    # -- raw serial --

    def recv(self, port: int = 0) -> bytes:
        s = self.socks[port]
        if not select.select([s], [], [], self.left())[0]:
            raise TimeoutError(f"no data on serial{port}")
        data = s.recv(4096)
        check(bool(data), "QEMU closed the serial link")
        return data

    def recv_until(self, want: bytes, port: int = 0) -> bytes:
        data = b""
        while want not in data:
            data += self.recv(port)
        return data

    # -- Klipper link --

    def pump(self, limit: float) -> bool:
        """Read once and queue messages. Return True on a frame with our seq."""
        if not select.select([self.socks[0]], [], [], self.left(limit))[0]:
            return False
        self.link += self.recv()
        acked = False
        while len(self.link) >= 5:
            n = self.link[0]
            if not 5 <= n <= 64 or self.link[1] & 0xF0 != 0x10:
                self.link = self.link[1:]
                continue
            if len(self.link) < n:
                break
            frame, crc = self.link[: n - 3], self.link[n - 3 : n - 1]
            if self.link[n - 1] != 0x7E or struct.pack(">H", crc16(frame)) != crc:
                self.link = self.link[1:]
                continue
            self.link = self.link[n:]
            acked |= frame[1] & 0x0F == self.seq
            pos = 2
            while pos < len(frame):
                msg = self.messages.get(frame[pos])
                if msg is None:
                    break
                args, pos = msg.decode(frame, pos + 1)
                if msg.name in ("shutdown", "is_shutdown"):
                    raise AssertionError(f"MCU shut down: {args}")
                self.inbox.append((msg.name, args))
        return acked

    def frame(self, name: str, **args: int | bytes) -> bytes:
        body = self.commands[name].encode(args)
        frame = bytes([len(body) + 5, 0x10 | self.seq]) + body
        self.seq = (self.seq + 1) & 0x0F
        return frame + struct.pack(">H", crc16(frame)) + b"\x7e"

    def send(self, name: str, **args: int | bytes) -> None:
        frame = self.frame(name, **args)
        while True:
            self.socks[0].sendall(frame)
            retry = time.monotonic() + 3.0
            while time.monotonic() < retry:
                if self.pump(0.5):
                    return
            self.resent += 1

    def wait(self, name: str, limit: float | None = None) -> Params:
        end = time.monotonic() + self.left(limit)
        while True:
            for i, (n, args) in enumerate(self.inbox):
                if n == name:
                    del self.inbox[i]
                    return args
            if time.monotonic() > end:
                raise TimeoutError(f"no {name}")
            self.pump(0.5)

    def query(self, reply: str, command: str, **args: int | bytes) -> Params:
        self.inbox = [m for m in self.inbox if m[0] != reply]
        self.send(command, **args)
        return self.wait(reply)

    def identify(self) -> dict:
        # Pick up the sequence number the MCU expects, as klippy does.
        blob = b""
        while True:
            r = self.query("identify_response", "identify", offset=len(blob), count=40)
            check(r["offset"] == len(blob), "identify offset")
            data = r["data"]
            assert isinstance(data, bytes)
            blob += data
            if len(data) < 40:
                break
        info = json.loads(zlib.decompress(blob))
        self.commands = {
            f.split()[0]: Message(f, i) for f, i in info["commands"].items()
        }
        self.messages = {i & 0x7F: Message(f, i) for f, i in info["responses"].items()}
        return info

    def clock(self) -> int:
        val = self.query("clock", "get_clock")["clock"]
        assert isinstance(val, int)
        return val

    # -- pins --

    def pins(self, kind: str, name: str) -> list[tuple[int, list[float]]]:
        """Logged events of a pin as (virtual ns, values)."""
        text = self.log_path.read_text()
        out = []
        for line in text[: text.rfind("\n") + 1].splitlines():
            t, k, p, *vals = line.split()
            if k == kind and int(p) == pin(name):
                out.append((int(t), [float(v) for v in vals]))
        return out

    def wait_pins(self, kind: str, name: str, n: int) -> list[tuple[int, list[float]]]:
        while len(ev := self.pins(kind, name)) < n:
            self.left()
            self.pump(0.05)
        return ev

    def drive(self, name: str, level: int) -> None:
        self.set_input("pin-in", pin(name), level)

    def set_input(self, name: str, n: int, level: int) -> None:
        with self.connect(self.qtest_path) as s:
            s.sendall(f"set_irq_in /machine/{self.soc} {name} {n} {level}\n".encode())
            s.settimeout(self.left(10))
            check(s.recv(64).startswith(b"OK"), "qtest set_irq_in")

    def readl(self, addr: int) -> int:
        with self.connect(self.qtest_path) as s:
            s.sendall(f"readl {addr:#x}\n".encode())
            s.settimeout(self.left(10))
            return int(s.recv(64).split()[1], 16)

    def write(self, addr: int, data: bytes) -> None:
        with self.connect(self.qtest_path) as s:
            s.sendall(f"write {addr:#x} {len(data):#x} 0x{data.hex()}\n".encode())
            s.settimeout(self.left(10))
            check(s.recv(64).startswith(b"OK"), "qtest write")

    def configure(self, oids: int, *config: tuple[str, Params]) -> None:
        self.send("allocate_oids", count=oids)
        for name, args in config:
            self.send(name, **args)
        self.send("finalize_config", crc=0x1234)
        r = self.query("config", "get_config")
        check(r["is_config"] == 1 and r["crc"] == 0x1234, f"config: {r}")


def mainboard(
    tmp: Path, extra: Sequence[str] = (), ports: int = 1, log: bool = True
) -> Machine:
    args = ("-kernel", str(MAINBOARD), *extra)
    return Machine(tmp, "ad5m-mainboard", *args, ports=ports, log=log)


def eboard(
    tmp: Path, extra: Sequence[str] = (), app: Path = EBOARD, iap: Path | None = None
) -> Machine:
    args = ("-bios", str(iap or IAP), "-kernel", str(app), *extra)
    return Machine(tmp, "ad5m-eboard", *args)


def both(
    tmp: Path,
    extra: Sequence[str] = (),
    log: bool = True,
    busy: int = 0,
    soc: str = "soc",
) -> Machine:
    args = ("-bios", str(IAP), "-kernel", str(MAINBOARD), *extra)
    return Machine(
        tmp,
        f"ad5m-mcus,eboard-app={EBOARD},busy-cores={busy}",
        *args,
        ports=8,
        log=log,
        soc=soc,
    )


def eboard_boot(m: Machine) -> None:
    m.recv_until(b"Ready.\r\n")
    m.socks[0].sendall(b"A")
    m.recv_until(b"\x06")


def warm_reset(m: Machine) -> bytes:
    """Reset through the firmware; return all bytes up to its new start."""
    m.socks[0].sendall(m.frame("reset"))
    m.seq = 0
    m.link = b""
    # The acknowledge comes first. A command sent before "starting" is lost.
    frame = bytes(
        [6, 0x10, next(i for i, x in m.messages.items() if x.name == "starting")]
    )
    return m.recv_until(frame + struct.pack(">H", crc16(frame)) + b"\x7e")


def check_dict(info: dict) -> None:
    want = json.loads(DICT.read_text())
    check(info == want, "identify dictionary differs from identify_dict.json")


def uptime(m: Machine) -> int:
    """Clocks since the start; get_uptime counts the wraps of the counter."""
    up = m.query("uptime", "get_uptime")
    return (int(up["high"]) << 32) + int(up["clock"])


# ---- cases ----


def case_mainboard_identify(tmp: Path, m: Machine) -> str:
    info = m.identify()
    check_dict(info)
    r = m.query("config", "get_config")
    check(r["is_config"] == 0 and r["is_shutdown"] == 0, f"config: {r}")
    return f"{len(info['commands'])} commands, dictionary equal"


def case_eboard_identify(tmp: Path, m: Machine) -> str:
    """Bootloader handshake, identify, and a warm reset past the bootloader."""
    eboard_boot(m)
    check_dict(m.identify())
    before = uptime(m)
    check(b"Ready" not in warm_reset(m), "bootloader stayed after a warm reset")
    after = uptime(m)
    check(after < before, f"uptime {before} before the reset, {after} after it")
    check_dict(m.identify())
    # The bootloader takes the flag back: the next reset stays in it.
    hang(m)
    m.recv_until(b"Ready.\r\n")
    return "handshake, dictionary equal, one warm reset skips the bootloader"


def case_clock(tmp: Path, m: Machine, up_for: int = 0) -> str:
    """Two edges 14.4 M clocks apart must be 100 ms of virtual time apart.

    The board first runs for more than `up_for` virtual seconds.
    """
    m.identify()
    while uptime(m) <= up_for * CLOCK_HZ:
        time.sleep(0.05)
    p = pin("C14")
    m.configure(
        1,
        (
            "config_digital_out",
            {"oid": 0, "pin": p, "value": 0, "default_value": 0, "max_duration": 0},
        ),
    )
    up = uptime(m)
    # A board that runs ahead of the host needs more time for the commands.
    start = up + (5 * CLOCK_HZ if up_for else CLOCK_HZ // 4)
    for i, on in enumerate((1, 0, 1)):
        m.send(
            "queue_digital_out",
            oid=0,
            clock=(start + i * CLOCK_HZ // 10) & 0xFFFFFFFF,
            on_ticks=on,
        )
    ev = m.wait_pins("out", "C14", 3)
    check([v[0] for _, v in ev] == [1, 0, 1], f"levels: {ev}")
    gaps = [ev[i + 1][0] - ev[i][0] for i in range(2)]
    check(all(abs(g - 100_000_000) < 5_000 for g in gaps), f"gaps in ns: {gaps}")
    check(m.pins("oe", "C14")[0][0] < ev[0][0], "driven before enabled")
    # The clock counts from the reset at virtual time 0, less the start of the
    # firmware. A wrap too many or too few is 29.8 s.
    boot = ev[0][0] / 1e9 - start / CLOCK_HZ
    check(0 <= boot < 10, f"uptime {up / CLOCK_HZ:.3f} s is {boot:.3f} s off")
    return f"up {up / CLOCK_HZ:.1f} s, 14.4 M clocks took {gaps} ns, boot {boot:.4f} s"


def run_steps(
    m: Machine, step: str, edges: int, *commands: tuple[str, Params]
) -> list[tuple[int, list[float]]]:
    """Queue moves and return their step edges, none moved by a woken task.

    While a task is awake, SysTick_Handler puts off a timer that is due within
    2 us, a step or the end of its pulse, by 5 us (TIMER_DEFER_REPEAT_TICKS in
    Klipper's armcm_timer.c). A received command wakes a task, and so does
    periodic_event() every 100 ms. So the moves lie between two of these events,
    and the board must have handled all commands before the first step. If the
    host was too slow for that, the moves run again with more time.
    """
    for lead in (1, 4, 8):
        have, resent = len(m.pins("out", step)), m.resent
        event = uptime(m) // WAKE_CLOCKS + 10 * lead + 1
        start = event * WAKE_CLOCKS + CLOCK_HZ // 1000
        m.send("reset_step_clock", oid=0, clock=start & 0xFFFFFFFF)
        for name, args in commands:
            m.send(name, oid=0, **args)
        left = start - uptime(m)
        ev = m.wait_pins("out", step, have + edges)[have:]
        check(ev[-1][0] - ev[0][0] < 98_000_000, "moves longer than 98 ms")
        # A frame sent twice may arrive again while the steps run.
        if left > CLOCK_HZ // 100 and m.resent == resent:
            return ev
    raise TimeoutError("commands reached the board after the first step")


def config_stepper(m: Machine, step: str, dir_: str) -> None:
    args: Params = {
        "oid": 0,
        "step_pin": pin(step),
        "dir_pin": pin(dir_),
        "invert_step": 0,
        "step_pulse_ticks": 288,
    }
    m.configure(1, ("config_stepper", args))


def case_stepper(tmp: Path, m: Machine, step: str = "C1", dir_: str = "C0") -> str:
    """X stepper of the stock config: PC1 step, PC0 dir."""
    m.identify()
    config_stepper(m, step, dir_)
    ev = run_steps(
        m,
        step,
        1200,
        ("set_next_step_dir", {"dir": 1}),
        ("queue_step", {"interval": 14400, "count": 500, "add": 0}),
        ("set_next_step_dir", {"dir": 0}),
        ("queue_step", {"interval": 28800, "count": 100, "add": -100}),
    )
    time.sleep(0.2)
    runs, extra = divmod(len(m.pins("out", step)), 1200)
    check(not extra, "extra step edges")
    check([v[0] for _, v in ev] == [1, 0] * 600, "step levels do not alternate")
    rise = [t for t, v in ev if v[0] == 1]
    gaps = [b - a for a, b in itertools.pairwise(rise[:500])]
    check(abs(rise[499] - rise[0] - 499 * 100_000) < 5_000, "average step rate")
    check(max(abs(g - 100_000) for g in gaps) < 15_000, f"jitter: {max(gaps)}")
    widths = [ev[i + 1][0] - ev[i][0] for i in range(0, 1200, 2)]
    check(min(widths) >= 2_000, f"pulse shorter than 2 us: {min(widths)}")
    # interval_n = 28800 - 100 n: the ramp ends at 18900 clocks.
    ramp = rise[599] - rise[500]
    want = sum(28800 - 100 * n for n in range(1, 100)) * 1e9 / CLOCK_HZ
    check(abs(ramp - want) < 15_000, f"ramp {ramp} ns, expected {want}")
    dirs = [v[0] for _, v in m.pins("out", dir_)]
    check(dirs == [1, 0] * runs, f"dir edges: {dirs}")
    pos = m.query("stepper_position", "stepper_get_position", oid=0)
    check(pos["pos"] == 400 * runs, f"position after {runs} runs: {pos}")
    jitter = max(abs(g - 100_000) for g in gaps)
    return f"1200 edges, 10 kHz, worst jitter {jitter} ns, position {pos['pos']}"


def case_step_at_wake(tmp: Path, m: Machine, step: str = "C1", dir_: str = "C0") -> str:
    """The firmware delays a step due just after periodic_event().

    This shows where the event lies, which run_steps() relies on.
    """
    m.identify()
    config_stepper(m, step, dir_)
    late = []
    for i, after in enumerate((100, CLOCK_HZ // 1000)):
        due = (uptime(m) // WAKE_CLOCKS + 11) * WAKE_CLOCKS + after
        m.send("reset_step_clock", oid=0, clock=(due - 14400) & 0xFFFFFFFF)
        m.send("queue_step", oid=0, interval=14400, count=3, add=0)
        ev = m.wait_pins("out", step, 6 * (i + 1))[6 * i :]
        late.append(ev[0][0] + 100_000 - ev[2][0])
    check(4_000 < late[0] < 7_000, f"0.7 us after the event: {late[0]} ns late")
    check(abs(late[1]) < 1_000, f"1 ms after the event: {late[1]} ns late")
    return f"0.7 us after the event {late[0]} ns late, 1 ms after it {late[1]} ns"


def case_eboard_step_at_wake(tmp: Path, m: Machine) -> str:
    eboard_boot(m)
    return case_step_at_wake(tmp, m, "B14", "B15")


def tim_burst(us: int) -> list[str]:
    return ["-global", f"n32g455-tim.burst-us={us}"]


def step_edges(m: Machine, step: str = "C1", dir_: str = "C0") -> list[int]:
    """Times of step edges relative to the first one: 10 kHz, then 24.5 kHz.

    The second is the extruder pulling back at 37 mm/s in the stock print.
    """
    case_stepper(Path(), m, step, dir_)
    slow = m.pins("out", step)[-1200:]
    pull: tuple[str, Params] = (
        "queue_step",
        {"interval": 5880, "count": 2000, "add": 0},
    )
    fast = run_steps(m, step, 4000, pull)
    return [t - part[0][0] for part in (slow, fast) for t, _ in part]


def compare_step_edges(exact: list[int], burst: list[int]) -> str:
    worst = max(abs(a - b) for a, b in zip(exact, burst, strict=True))
    # One run of the tick handler may be in progress when a step is due.
    check(worst < 1_000, f"a step edge moved by {worst} ns")
    return f"{len(exact)} edges at most {worst} ns apart with burst-us 0 and 200"


def case_stepper_burst(tmp: Path, m: Machine) -> str:
    """burst-us=200 leaves the step times alone: `m` runs without it."""
    exact = step_edges(m)
    (tmp / "burst").mkdir()
    other = mainboard(tmp / "burst", tim_burst(200))
    try:
        return compare_step_edges(exact, step_edges(other))
    finally:
        other.close()


def case_eboard_stepper_burst(tmp: Path, m: Machine) -> str:
    """The same for the extruder of the stock config: PB14 step, PB15 dir."""
    eboard_boot(m)
    m.identify()
    exact = step_edges(m, "B14", "B15")
    (tmp / "burst").mkdir()
    other = eboard(tmp / "burst", tim_burst(200))
    try:
        eboard_boot(other)
        return compare_step_edges(exact, step_edges(other, "B14", "B15"))
    finally:
        other.close()


# Counters of TIM4_IRQHandler in the stock images: seconds modulo 60 and
# 1/100000 s. From the literals at 0x08005938 and, on the eboard, 0x08014b8c.
TICK_SEC = 0x2000018C
TICK_SUBSEC = 0x20000190
MAIN_TICKS = (TICK_SEC, TICK_SUBSEC)
EBOARD_TICKS = (0x2000011C, 0x20000120)
TICK_CLOCKS = CLOCK_HZ // 100_000
TIM4 = 0x40000800
TIM4_VECTOR = 16 + 30
# Any of these makes the timer more than a source of update interrupts:
# offset, value, value of the running firmware
TIM4_OTHER_USES = {
    "a compare channel": (0x20, 0x1, 0x0),
    "trigger output": (0x04, 0x20, 0x0),
    "slave mode": (0x08, 0x4, 0x0),
    "a DMA request": (0x0C, 0x101, 0x1),
}


def tick_lag(
    tmp: Path, m: Machine, clocks: int, ticks_at: tuple[int, int] = MAIN_TICKS
) -> tuple[int, list[int]]:
    """Watch the tick for a time; return its count and how far it lagged.

    The machine is stopped for each sample, so that both clocks match.
    """
    first = count = passed = 0
    lags: list[int] = []
    while len(lags) < 20 or passed < clocks:
        g = GdbRemote(tmp / "gdb", m.left(10))
        cyc = g.word(0xE0001004)
        sec = g.word(ticks_at[0]) & 0xFF
        ticks = sec * 100_000 + g.word(ticks_at[1])
        g.call("D")
        g.close()
        if not lags:
            first, base = cyc, ticks
        passed = (cyc - first) & 0xFFFFFFFF
        count = (ticks - base) % 6_000_000
        lags.append(passed // TICK_CLOCKS - count)
        time.sleep(0.02)
    return count, lags


def poke_stopped(g: GdbRemote, words: dict[int, int]) -> None:
    for addr, val in words.items():
        data = val.to_bytes(4, "little").hex()
        check(g.call(f"M{addr:x},4:{data}") == "OK", f"write {addr:#x}")


def poke(tmp: Path, m: Machine, words: dict[int, int]) -> None:
    """Write words into the running machine and let it settle."""
    g = GdbRemote(tmp / "gdb", m.left(10))
    poke_stopped(g, words)
    g.call("D")
    g.close()
    time.sleep(0.05)


def case_tick(tmp: Path, m: Machine, burst: int) -> str:
    """No update interrupt is lost over one virtual second."""
    m.identify()
    count, lags = tick_lag(tmp, m, CLOCK_HZ)
    spread = max(lags) - min(lags)
    # The first sample may itself lag, so the bound holds both ways.
    check(spread <= max(burst // 10, 1) + 1, f"ticks lost: {lags}")
    if not burst:
        return f"{count} interrupts, never more than {spread} behind"
    check(spread > 2, f"no bursts: {lags}")
    # ETRSEL alone does nothing; the stock eboard firmware leaves it set.
    poke(tmp, m, {TIM4 + 0x04: 0x100})
    lags = tick_lag(tmp, m, CLOCK_HZ // 5)[1]
    check(max(lags) - min(lags) > 2, f"no bursts with ETRSEL: {lags}")
    for use, (reg, value, normal) in TIM4_OTHER_USES.items():
        for val, exact in ((value, True), (normal, False)):
            poke(tmp, m, {TIM4 + reg: val})
            lags = tick_lag(tmp, m, CLOCK_HZ // 5)[1]
            check(
                (max(lags) - min(lags) <= 2) == exact,
                f"{use} {'set' if exact else 'cleared'}: {lags}",
            )
    return f"{count} interrupts, up to {spread} together; single in four other uses"


def case_eboard_tick_burst(tmp: Path, m: Machine) -> str:
    """The eboard firmware as it sets up its timer gets bursts, loses no tick."""
    eboard_boot(m)
    m.identify()
    count, lags = tick_lag(tmp, m, CLOCK_HZ, EBOARD_TICKS)
    spread = max(lags) - min(lags)
    check(2 < spread <= 21, f"no bursts, or ticks lost: {lags}")
    return f"{count} interrupts, up to {spread} together"


def tick_skip(tmp: Path, on: bool) -> list[str]:
    return [
        *tim_burst(200),
        *("-global", f"n32g455-soc.tick-skip={'on' if on else 'off'}"),
        *("-qmp", f"unix:{tmp / 'qmp'},server=on,wait=off"),
    ]


def qmp(tmp: Path, m: Machine, *commands: tuple[str, dict[str, str]]) -> object:
    """What the last command returns."""
    with m.connect(tmp / "qmp") as s, s.makefile("rw") as f:
        s.settimeout(m.left(10))
        f.readline()
        got = {}
        for name, args in (("qmp_capabilities", {}), *commands):
            f.write(json.dumps({"execute": name, "arguments": args}) + "\n")
            f.flush()
            while "return" not in (got := json.loads(f.readline())):
                check("error" not in got, f"{name}: {got}")
        return got["return"]


def ticks_skipped(tmp: Path, m: Machine) -> int:
    path = {"path": f"/machine/{m.soc}", "property": "ticks-skipped"}
    skipped = qmp(tmp, m, ("qom-get", path))
    assert isinstance(skipped, int)
    return skipped


def case_tick_skip(tmp: Path, m: Machine, on: bool) -> str:
    """Of the 20 ticks of a burst 18 are charged, not executed.

    SysTick counts all the time: a clock read there that the insn may not do
    ends QEMU with "Bad icount read".
    """
    m.identify()
    began, first = uptime(m), ticks_skipped(tmp, m)
    while (now := uptime(m)) - began < 3 * CLOCK_HZ:
        time.sleep(0.01)
    share = (ticks_skipped(tmp, m) - first) / ((now - began) / (CLOCK_HZ / 100_000))
    check(0.8 < share < 1 if on else share == 0, f"skipped {share:.3f} of the ticks")
    return f"{share:.2f} of the ticks skipped"


def case_tick_one_shot(tmp: Path, m: Machine) -> str:
    """With burst-us=200 a one-shot still interrupts once, after one period."""
    m.identify()
    # No interrupt may be owed from a burst when the one-shot starts.
    poke(tmp, m, {TIM4 + 0x20: 1})
    time.sleep(0.05)
    # Nor may the CPU be stopped in the handler or with the flag raised.
    while True:
        g = GdbRemote(tmp / "gdb", m.left(10))
        if not g.word(TIM4 + 0x10) & 1 and not g.reg("xpsr") & 0x1FF:
            break
        g.call("D")
        g.close()
        time.sleep(0.003)
    ctrl1 = g.word(TIM4)
    poke_stopped(g, {TIM4 + 0x20: 0, TIM4: ctrl1 | 0x8})
    start, before = g.word(0xE0001004), g.word(TICK_SUBSEC)
    g.run_to(g.word(g.word(0xE000ED08) + 4 * TIM4_VECTOR) & ~1)
    late = (g.word(0xE0001004) - start) & 0xFFFFFFFF
    g.call("D")
    g.close()
    time.sleep(0.1)
    g = GdbRemote(tmp / "gdb", m.left(10))
    count = (g.word(TICK_SUBSEC) - before) % 100_000
    running = g.word(TIM4) & 1
    g.call("D")
    g.close()
    check(late <= 2 * TICK_CLOCKS, f"one-shot after {late} clocks")
    check(count == 1 and not running, f"{count} interrupts, enabled {running}")
    return f"one interrupt after {late} clocks, then stopped"


def case_adc(tmp: Path, m: Machine) -> str:
    """Bed thermistor PC3 on ADC2; the test machine feeds 0.25 VREF."""
    m.identify()
    m.configure(1, ("config_analog_in", {"oid": 0, "pin": pin("C3")}))
    m.send(
        "query_analog_in",
        oid=0,
        clock=(m.clock() + CLOCK_HZ // 10) & 0xFFFFFFFF,
        sample_ticks=CLOCK_HZ // 1000,
        sample_count=8,
        rest_ticks=CLOCK_HZ // 10,
        min_value=0,
        max_value=0xFFFF,
        range_check_count=4,
    )
    vals = [m.wait("analog_in_state")["value"] for _ in range(2)]
    check(vals == [8 * 1024] * 2, f"values: {vals}")
    return "8 samples sum to 8192"


def case_pwm(tmp: Path, m: Machine) -> str:
    """Hardware PWM on PC9 (TIM3 channel 4) reaches the PWM sink."""
    m.identify()
    m.configure(
        1,
        (
            "config_pwm_out",
            {
                "oid": 0,
                "pin": pin("C9"),
                "cycle_ticks": CLOCK_HZ // 1000,
                "value": 51,
                "default_value": 0,
                "max_duration": 0,
            },
        ),
    )
    start = m.clock() + CLOCK_HZ // 5
    m.send("queue_pwm_out", oid=0, clock=start & 0xFFFFFFFF, value=204)
    ev = m.wait_pins("pwm", "C9", 2)
    while ev[-1][1][0] < 0.79:
        m.left()
        time.sleep(0.05)
        ev = m.pins("pwm", "C9")
    check(any(abs(v[0] - 0.2) < 1e-3 for _, v in ev), f"no 20 % duty: {ev}")
    check(abs(ev[-1][1][0] - 0.8) < 1e-3, f"final duty: {ev[-1]}")
    check(not m.pins("out", "C9"), "carrier leaked to pin-out")
    return f"duty 0.2 then 0.8 at {ev[-1][1][1]:.1f} Hz"


def case_tmcuart(tmp: Path, m: Machine) -> str:
    """The single-wire pin PC2 must turn around for the TMC2209 reply."""
    m.identify()
    p = pin("C2")
    m.configure(
        1,
        (
            "config_tmcuart",
            {
                "oid": 0,
                "rx_pin": p,
                "pull_up": 1,
                "tx_pin": p,
                "bit_time": CLOCK_HZ // 40000,
            },
        ),
    )
    start = len(m.pins("oe", "C2"))
    # Read IFCNT with start and stop bits, as extras/tmc_uart.py sends it.
    msg = bytes([0xF5, 0x00, 0x02])
    crc = 0
    for b in msg:
        for _ in range(8):
            crc = (crc << 1) ^ 0x07 if (crc >> 7) ^ (b & 1) else crc << 1
            crc &= 0xFF
            b >>= 1
    bits = "".join("0" + f"{b:08b}"[::-1] + "1" for b in [*msg, crc])
    data = bytes(int(bits[i : i + 8][::-1], 2) for i in range(0, 40, 8))
    r = m.query("tmcuart_response", "tmcuart_send", oid=0, write=data, read=10)
    check(r["read"] == b"", f"reply from nobody: {r}")
    oe = [v[0] for _, v in m.pins("oe", "C2")[start:]]
    check(oe == [0, 1], f"pin-oe while reading: {oe}")
    check(len(m.pins("out", "C2")) > 10, "no bits on the wire")
    return "pin-oe drops for the reply window"


def case_sensor_uarts(tmp: Path, m: Machine) -> str:
    """UART4 and UART5: DMA both ways and the idle interrupt."""
    m.identify()
    # The load cell gets "H7 " at boot. The air sensor is polled every 200 ms
    # with ten bytes that start "12" (uart4_tx_buf) from DMA2 channel 5.
    m.recv_until(b"H7 ", 4)
    m.recv_until(b"12" + bytes(8), 3)
    m.configure(
        4,
        (
            "config_digital_out",
            {
                "oid": 3,
                "pin": pin("G2"),
                "value": 0,
                "default_value": 0,
                "max_duration": 0,
            },
        ),
        ("config_spi_without_cs", {"oid": 0}),
        ("config_thermocouple", {"oid": 1, "spi_oid": 0, "thermocouple_type": 1}),
        ("config_thermocouple", {"oid": 2, "spi_oid": 0, "thermocouple_type": 2}),
    )
    start = m.clock() + CLOCK_HZ // 10
    for oid in (1, 2):
        m.send(
            "query_thermocouple",
            oid=oid,
            clock=start & 0xFFFFFFFF,
            rest_ticks=CLOCK_HZ // 10,
            min_value=0,
            max_value=0xFFFFFFFF,
            max_invalid_count=0,
        )
    # Chip type 1 reports the second number of the load cell's H7 line, type 2
    # the air sensor word as tenths of a degree on a PT100 (thermocouple.c).
    tvoc = 291
    ratio = 1 + 0.0039083 * (tvoc // 10) - 5.775e-7 * (tvoc // 10) ** 2
    want = {1: 345 << 12, 2: int(ratio * 32768 / 4.3 + 0.5) << 1}
    frame = bytes([0xFF, 0x86, 0, 0, tvoc >> 8, tvoc & 0xFF, 0, 0])
    m.socks[3].sendall(frame + bytes([-sum(frame[1:]) & 0xFF]))
    m.socks[4].sendall(b"xxxxxxxxH7 12 345 6 \r\n")
    got: dict[int | bytes, int | bytes] = {}
    end = time.monotonic() + 15
    while got != want:
        check(time.monotonic() < end, f"sensor values {got}, expected {want}")
        r = m.wait("thermocouple_result", 5)
        got[r["oid"]] = r["value"]
    # The answer restarts the "H7 " poll. Setting PG2 sends "H1 "
    # (gpio_out_write in ff_gpio_write.c).
    m.recv_until(b"H7 ", 4)
    m.send("update_digital_out", oid=3, value=1)
    m.recv_until(b"H1 ", 4)
    return f"load cell 345 and air sensor {tvoc} decoded, H7 and H1 sent"


def case_unread_uart(tmp: Path, m: Machine) -> str:
    """A sensor UART nobody reads must not stall the machine."""
    # The air sensor poll sends 50 bytes/s; a socket holds about 280 of them.
    m.identify()
    while (up := int(m.query("uptime", "get_uptime")["clock"])) < UNREAD_CLOCKS:
        time.sleep(0.1)
    return f"alive after {up / CLOCK_HZ:.1f} s"


def case_power_button(tmp: Path, m: Machine) -> str:
    """A PC15 falling edge latches through EXTI15 (button 0)."""
    m.identify()
    m.configure(
        1,
        ("config_buttons", {"oid": 0, "button_count": 1}),
        ("buttons_add", {"oid": 0, "pos": 0, "pin": pin("C15"), "pull_up": 1}),
    )
    m.drive("C15", 1)
    m.send(
        "buttons_query",
        oid=0,
        clock=(m.clock() + CLOCK_HZ // 10) & 0xFFFFFFFF,
        rest_ticks=CLOCK_HZ // 500,
        retransmit_count=50,
        invert=1,
    )
    try:
        early = m.wait("buttons_state", 1.0)
    except TimeoutError:
        early = None
    check(early is None, f"event before the edge: {early}")
    m.drive("C15", 0)
    m.drive("C15", 1)
    r = m.wait("buttons_state")
    check(r["state"] == b"\x00", f"state: {r}")
    return "edge latched after the pin was released"


def hang(m: Machine) -> None:
    """Hang the firmware in Default_Handler until the IWDG resets the chip."""
    # NVIC: enable the unused WWDG interrupt, then make it pending.
    m.send("debug_write", order=2, addr=0xE000E100, val=1)
    m.socks[0].sendall(m.frame("debug_write", order=2, addr=0xE000E200, val=1))


def case_watchdog(tmp: Path, m: Machine) -> str:
    """The IWDG must reset a hung chip."""
    eboard_boot(m)
    m.identify()
    hang(m)
    m.recv_until(b"Ready.\r\n")
    return "reset into the bootloader"


def case_both_mcus(tmp: Path, m: Machine) -> str:
    """Two SoCs in one machine keep separate memories, clocks and resets."""
    # The eboard first: its banners would fill a socket that nobody reads.
    main_link = (m.socks[0], m.link, m.seq)
    m.socks[0], m.link, m.seq = m.socks[7], b"", 0
    eboard_boot(m)
    check_dict(m.identify())
    eboard_link = (m.socks[0], m.link, m.seq)
    m.socks[0], m.link, m.seq = main_link
    check_dict(m.identify())
    main_link = (m.socks[0], m.link, m.seq)
    m.socks[0], m.link, m.seq = eboard_link
    warm_reset(m)
    m.identify()
    eboard_up = m.query("uptime", "get_uptime")
    m.socks[7] = m.socks[0]
    m.socks[0], m.link, m.seq = main_link
    main_up = m.query("uptime", "get_uptime")
    up = [(int(u["high"]) << 32) + int(u["clock"]) for u in (main_up, eboard_up)]
    check(up[0] > up[1] + CLOCK_HZ // 20, f"mainboard was reset too: {up}")
    return "both dictionaries equal, eboard reset leaves the mainboard running"


def case_skip_refused(tmp: Path, m: Machine) -> str:
    """idle-skip needs exactly one idle loop; the skip itself is not needed."""
    image = MAINBOARD.read_bytes()
    loop = bytes.fromhex("002bf9d1")  # cmp r3, #0; bne to the irq_poll() call
    tail = bytes.fromhex("95f90830")  # ldrsb.w r3, [r5, #8]
    check(image.count(tail + loop) == 1, "test image")
    other = tmp / "other.bin"
    other.write_bytes(image.replace(tail + loop, tail + bytes.fromhex("002bf8d1")))
    cmd = [str(QEMU), "-M", "ad5m-mainboard", "-display", "none", "-nodefaults"]
    r = subprocess.run(
        [*cmd, "-kernel", str(other), *IDLE_SKIP],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    check(r.returncode == 1, f"exit status {r.returncode}")
    check("occurs 0 times in flash, expected once" in r.stderr, r.stderr)
    return "a changed loop stops the start with a message"


def crc_xmodem(data: bytes) -> int:
    crc = 0
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = (crc << 1) ^ 0x1021 if crc & 0x8000 else crc << 1
        crc &= 0xFFFF
    return crc


LATE = "byte not read in time"
GUEST_LOG = "guest-errors"
# 128 ns per insn: about the 8 MHz HSI the bootloader runs from.
HSI_SPEED = ["-icount", "shift=7"]


def guest_log(tmp: Path) -> list[str]:
    return ["-d", "guest_errors", "-D", str(tmp / GUEST_LOG)]


def late_bytes(tmp: Path) -> int:
    return (tmp / GUEST_LOG).read_text().count(LATE)


def download(m: Machine, bad: int | None = None, limit: int | None = None) -> int:
    """Send the first `limit` blocks of the stock application.

    Block `bad` goes first with a wrong CRC.
    """
    image = EBOARD_BIN.read_bytes()
    m.recv_until(b"Ready.\r\n")
    m.socks[0].sendall(b"C")
    m.recv_until(b"\x06")
    blocks = [image[i : i + 1024] for i in range(0, len(image), 1024)][:limit]
    for seq, block in enumerate(blocks):
        data = block.ljust(1024, b"\xff")
        head = struct.pack("<BBH", 1, seq & 0xFF, len(block))
        crc = crc_xmodem(data)
        if seq == bad:
            m.socks[0].sendall(head + data + struct.pack("<H", crc ^ 1))
            r = m.recv()
            check(set(r) == {0x15}, f"block {seq} with a wrong CRC: {r!r}")
        m.socks[0].sendall(head + data + struct.pack("<H", crc))
        r = m.recv()
        # NAK repeats until the next good block.
        while seq == bad and not r.strip(b"\x15"):
            r = m.recv()
        r = r.lstrip(b"\x15") if seq == bad else r
        check(r == b"\x06", f"block {seq}: {r!r}")
    m.socks[0].sendall(b"\x04")
    m.recv_until(b"\x06")
    return len(blocks)


def case_iap_flash(tmp: Path, m: Machine) -> str:
    """After EOT the bootloader resets the chip, so 'A' comes later."""
    n = download(m, bad=5)
    check(late_bytes(tmp) == 0, f"{late_bytes(tmp)} bytes read too late")
    eboard_boot(m)
    check_dict(m.identify())
    return f"{n} blocks programmed, one after a CRC error; application answers"


def case_iap_nak_once(tmp: Path, m: Machine) -> str:
    """The build option for a line that damages bytes: one NAK per bad block."""
    download(m, limit=1)
    m.recv_until(b"Ready.\r\n")
    m.socks[0].sendall(b"C")
    m.recv_until(b"\x06")
    m.socks[0].sendall(struct.pack("<BBH", 1, 0, 1024) + bytes(1024) + b"\x01\x00")
    check(m.recv() == b"\x15", "reply to a wrong CRC")
    quiet = not select.select([m.socks[0]], [], [], 0.5)[0]
    check(quiet, "more bytes after NAK")
    return "one NAK for a wrong CRC"


def case_iap_hsi(tmp: Path, m: Machine) -> str:
    """A short download at the instruction rate of the board."""
    n = download(m, bad=2, limit=4)
    check(late_bytes(tmp) == 0, f"{late_bytes(tmp)} bytes read too late")
    return f"{n} blocks back to back at 128 ns per insn, every byte read in time"


def case_iap_invalid(tmp: Path, m: Machine) -> str:
    """'A' is acknowledged before the bootloader looks at the image."""
    m.recv_until(b"Ready.\r\n")
    m.socks[0].sendall(b"A")
    data = b""
    while data.count(b"\x06") < 3:
        data += m.recv()
    check(data.endswith(b"\x06\x06\x06"), f"{data!r}")
    return "'A' acknowledged over and over, nothing started"


def case_iap_jump(tmp: Path, m: Machine) -> str:
    """At the jump no interrupt is enabled, pending or masked, as after reset."""
    entry = struct.unpack("<I", EBOARD_BIN.read_bytes()[4:8])[0] & ~1
    m.recv_until(b"Ready.\r\n")
    g = GdbRemote(tmp / "gdb", m.left())
    try:
        m.socks[0].sendall(b"A")
        g.run_to(entry)
        got = {n: g.reg(n) for n in ("primask", "faultmask", "basepri", "control")}
        for i in range(3):
            got[f"ISER{i}"] = g.word(0xE000E100 + 4 * i)
            got[f"ISPR{i}"] = g.word(0xE000E200 + 4 * i)
        got["ICSR pending"] = g.word(0xE000ED04) & 0x17FFF1FF
        got["SysTick CSR"] = g.word(0xE000E010) & 0x10003
        got["USART1 CTRL1"] = g.word(0x4001380C)
        vtor, sp = g.word(0xE000ED08), g.reg("sp")
    finally:
        g.close()
    check(not any(got.values()), f"{ {k: hex(v) for k, v in got.items() if v} }")
    check((vtor, sp) == (0x08010000, 0x20020000), f"VTOR {vtor:#x} SP {sp:#x}")
    return f"{', '.join(got)}: 0"


def slow_wait_iap(tmp: Path, before_wfi: str) -> Path:
    """Build a bootloader with 240 insns (31 us) between test and WFI."""
    spin = "for (volatile int i = 0; i < 40; i++) {}"
    return build_iap(
        tmp / "iap", f"-DIAP_BEFORE_WFI()=do {{ {spin} {before_wfi} }} while (0)"
    )


def case_iap_fast_host(tmp: Path, m: Machine) -> str:
    """A block that comes while the bootloader still erases the application.

    The model never shows a busy flash. The stop makes the host as fast as
    can be, whatever the load.
    """
    m.recv_until(b"Ready.\r\n")
    g = GdbRemote(tmp / "gdb", m.left(10))
    check(g.call("Z2,40022004,4") == "OK", "no watchpoint on FLASH_KEY")
    m.socks[0].sendall(b"C")
    g.call("c")
    data = EBOARD_BIN.read_bytes()[:1024]
    crc = struct.pack("<H", crc_xmodem(data))
    m.socks[0].sendall(struct.pack("<BBH", 1, 0, 1024) + data + crc)
    left = struct.pack("i", 1)
    while any(left):  # until QEMU has all of it
        m.left()
        time.sleep(0.01)
        left = fcntl.ioctl(m.socks[0], termios.TIOCOUTQ, left)
    g.call("z2,40022004,4")
    g.call("D")
    g.close()
    m.recv_until(b"\x06\x06")
    check(late_bytes(tmp) == 0, f"{late_bytes(tmp)} bytes read too late")
    return "a block during the erase, every byte read in time"


def case_iap_wakeup(tmp: Path, m: Machine) -> str:
    """A byte that arrives between the flag test and WFI ends the WFI."""
    n = download(m, limit=3)
    check(late_bytes(tmp) == 0, f"{late_bytes(tmp)} bytes read too late")
    return f"{n} blocks with a wide gap before WFI, every byte read in time"


def case_iap_wakeup_control(tmp: Path, m: Machine) -> str:
    """The check above finds a fault: here only SysTick ends the WFI."""
    download(m, limit=3)
    late = late_bytes(tmp)
    check(late > 100, "no late byte found")
    return f"faulty bootloader detected, {late} bytes read too late"


def case_factory_dma_off(tmp: Path, m: Machine) -> str:
    """DMA takes a byte that came while its channel was off.

    The factory bootloader enables the RXDNE interrupt but leaves the byte to
    DMA1 channel 5, which its handler turns off for a while. A byte left in
    RXDNE would interrupt for ever.
    """
    cfg = 0x40020058
    m.recv_until(b"Ready.\r\n")
    g = GdbRemote(tmp / "gdb", m.left(10))
    on = g.word(cfg)
    check(on & 1 == 1, f"channel 5 is off: {on:#x}")
    g.call(f"M{cfg:x},4:{(on & ~1).to_bytes(4, 'little').hex()}")
    g.call("D")
    g.close()
    # Two bytes: the second one waits, so the line does not get idle.
    m.socks[0].sendall(b"BB")
    while True:
        g = GdbRemote(tmp / "gdb", m.left(10))
        if g.word(0x40013800) & 0x20:
            break
        g.call("D")
        g.close()
        time.sleep(0.02)
    g.call(f"M{cfg:x},4:{on.to_bytes(4, 'little').hex()}")
    check(g.word(0x40013800) & 0x20 == 0, "RXDNE stays set")
    g.call("D")
    g.close()
    while select.select([m.socks[0]], [], [], 0)[0]:
        m.recv()
    m.recv_until(b"Ready.\r\n")
    m.recv_until(b"Ready.\r\n")
    return "two late bytes taken, banners go on"


def crc_words(data: bytes) -> int:
    """CRC-32/MPEG-2 over little-endian words, as the CRC unit computes it."""
    crc = 0xFFFFFFFF
    for (word,) in struct.iter_unpack("<I", data):
        crc ^= word
        for _ in range(32):
            crc = (crc << 1) ^ (0x104C11DB7 if crc >> 31 else 0)
    return crc


def rom_call(m: Machine, cmd: int, param: int = 0, data: bytes = b"") -> int:
    """One request to the ROM loader; return its status word."""
    frame = struct.pack("<BBBBHI", 0xAA, 0x55, cmd, 0, len(data), param) + data
    m.socks[0].sendall(frame + bytes([functools.reduce(operator.xor, frame)]))
    r = b""
    while len(r) < 6 or len(r) < 9 + int.from_bytes(r[4:6], "little"):
        r += m.recv()
    # After a reset the application may have spoken already.
    size = 9 + int.from_bytes(r[4:6], "little")
    r, m.link = r[:size], r[size:]
    check(r[:4] == frame[:4], f"reply head {r[:4].hex()}")
    check(functools.reduce(operator.xor, r) == 0, f"checksum of {r.hex()}")
    return int.from_bytes(r[-3:-1], "big")


def enter_rom(m: Machine) -> None:
    m.set_input("boot0", 0, 1)
    m.set_input("nrst", 0, 0)
    m.set_input("nrst", 0, 1)
    m.set_input("boot0", 0, 0)


def rom_info(m: Machine) -> bytes:
    """The first reply of the ROM loader after enter_rom()."""
    # The reset runs after the pin change; until then the request is lost. The
    # application may send its stats message before it, every 5 s.
    info = bytes.fromhex("aa551000000000000000ef")
    r = b""
    while (at := r.find(info[:4])) < 0:
        m.socks[0].sendall(info)
        while r.find(info[:4]) < 0 and select.select(
                [m.socks[0]], [], [], m.left(0.5))[0]:
            r += m.recv()
    if at:
        print(f"note: {at} bytes of the application before the reply")
    r = r[at:]
    while len(r) < 40:
        r += m.recv()
    return r


def case_mainboard_rom(tmp: Path, m: Machine) -> str:
    """BOOT0 and NRST start the ROM loader, which programs an empty chip."""
    image = MAINBOARD.read_bytes()
    image = image.ljust(-(-len(image) // 16) * 16, b"\xff")
    enter_rom(m)
    r = rom_info(m)
    check(r[37:39] == b"\xa0\x00", f"chip information: {r.hex()}")
    check(rom_call(m, 0x30, 256 << 16) == 0xA000, "erase")
    zeros = bytes(16)
    block = zeros + image[:128]
    r = rom_call(m, 0x31, FLASH, block + bytes(4))
    check(r == 0xB038, f"block with a wrong CRC: {r:#x}")
    for i in range(0, len(image), 128):
        data = image[i : i + 128]
        block = zeros + data + struct.pack("<I", crc_words(data))
        r = rom_call(m, 0x31, FLASH + i, block)
        check(r == 0xA000, f"program {i:#x}: {r:#x}")
    where = zeros + struct.pack("<II", FLASH, len(image))
    check(rom_call(m, 0x32, crc_words(image), where) == 0xA000, "check")
    check(rom_call(m, 0x32, crc_words(image) ^ 1, where) == 0xB038, "bad check")
    check(rom_call(m, 0x50) == 0xA000, "reset")
    check_dict(m.identify())
    return f"{len(image)} bytes programmed, application answers after the reset"


def rom_write_page(m: Machine, page: int, new: bytes) -> None:
    check(rom_call(m, 0x30, 1 << 16 | page // 2048) == 0xA000, "erase")
    for i in range(0, 2048, 128):
        data = new[i : i + 128]
        block = bytes(16) + data + struct.pack("<I", crc_words(data))
        check(rom_call(m, 0x31, FLASH + page + i, block) == 0xA000, "program")


def case_rom_new_code(tmp: Path, m: Machine) -> str:
    """After the ROM loader the core runs the new flash, not translated old code.

    The new image is the old one with an endless loop at its entry.
    """
    check_dict(m.identify())
    while select.select([m.socks[0]], [], [], m.left(0.3))[0]:
        m.recv()
    old = MAINBOARD.read_bytes()
    entry = struct.unpack_from("<I", old, 4)[0] - 1 - FLASH
    page = entry // 2048 * 2048
    enter_rom(m)
    rom_info(m)
    new = bytearray(old[page : page + 2048].ljust(2048, b"\xff"))
    struct.pack_into("<H", new, entry - page, 0xE7FE)
    rom_write_page(m, page, bytes(new))
    check(rom_call(m, 0x50) == 0xA000, "reset")
    m.link, m.seq = b"", 0
    try:
        m.deadline = time.monotonic() + 5
        m.identify()
    except TimeoutError:
        return f"entry at {FLASH + entry:#x} replaced, the core stays in the loop"
    raise AssertionError("the application answers although its entry is a loop")


# In the stock mainboard image: the handler of TIM4 (see n32g455-tick.c), which
# calls TIM_ClrIntPendingBit() on another page of the flash.
TICK_HANDLER = 0x58E8
TICK_CLEAR = 0x7608
# At the end of the image, reached from there: does what it did and counts the
# tick once more.
#   ldr r3, [r0, #16]; bic.w r1, r3, r1; str r1, [r0, #16]; ldr r3, [pc, #8]
#   ldr r1, [r3]; adds r1, #1; str r1, [r3]; bx lr; .word TICK_SUBSEC
TICK_TWICE = struct.pack(
    "<10HI", 0x6903, 0xEA23, 0x0101, 0x6101, 0x4B02, 0x6819, 0x3101, 0x6019,
    0x4770, 0xBF00, TICK_SUBSEC)


def branch(at: int, to: int) -> bytes:
    """b.w, less than 1 MB forward."""
    off = to - at - 4
    return struct.pack("<HH", 0xF000 | off >> 12, 0xB800 | off >> 1 & 0x7FF)


def tick_rate(tmp: Path, m: Machine) -> tuple[float, int]:
    """What a tick adds to the counter of the handler, and the ticks skipped."""
    m.identify()
    before = ticks_skipped(tmp, m)
    samples = []
    for _ in range(2):
        g = GdbRemote(tmp / "gdb", m.left(10))
        cyc, sec, sub = (g.word(a) for a in (0xE0001004, *MAIN_TICKS))
        samples.append((cyc, (sec & 0xFF) * 100_000 + sub))
        g.call("D")
        g.close()
        end = uptime(m) + CLOCK_HZ
        while len(samples) == 1 and uptime(m) < end:
            time.sleep(0.01)
    (c0, t0), (c1, t1) = samples
    ticks = ((c1 - c0) & 0xFFFFFFFF) / TICK_CLOCKS
    return (t1 - t0) % 6_000_000 / ticks, ticks_skipped(tmp, m) - before


def case_tick_new_code(tmp: Path, m: Machine) -> str:
    """No tick is charged for code that is not the known one any more.

    The ROM loader changes one page at a time, so what was translated from the
    other pages stays, over the reset too.
    """
    old = MAINBOARD.read_bytes().ljust(FLASH_SIZE, b"\xff")
    end = -(-len(MAINBOARD.read_bytes()) // 2048) * 2048
    called = bytearray(old)
    called[TICK_CLEAR : TICK_CLEAR + 4] = branch(TICK_CLEAR, end)
    called[end : end + len(TICK_TWICE)] = TICK_TWICE
    handler = bytearray(old)
    # adds r3, #1 of the counter becomes adds r3, #2
    check(handler[TICK_HANDLER + 28 : TICK_HANDLER + 30] == b"\x01\x33", "handler")
    handler[TICK_HANDLER + 28] = 2
    steps = (("as it was", old, 1), ("called function", called, 2),
             ("written back", old, 1), ("handler", handler, 2),
             ("written back again", old, 1))
    now, told = old, []
    for name, new, per_tick in steps:
        if new is not now:
            enter_rom(m)
            rom_info(m)
            for page in range(0, FLASH_SIZE, 2048):
                data = bytes(new[page : page + 2048])
                if data != now[page : page + 2048]:
                    rom_write_page(m, page, data)
            check(rom_call(m, 0x50) == 0xA000, "reset")
            m.link, m.seq, now = b"", 0, new
        rate, skipped = tick_rate(tmp, m)
        told.append(f"{name} {rate:.2f}")
        check(abs(rate - per_tick) < 0.05, f"{name}: a tick counts {rate:.2f}")
        check((skipped > 0) == (per_tick == 1), f"{name}: {skipped} skipped")
    return ", ".join(told)


def case_tick_debugger(tmp: Path, m: Machine) -> str:
    """A debugger writes the flash past its registers, in the running board."""
    check(abs(tick_rate(tmp, m)[0] - 1) < 0.05, "a tick does not count once")
    end = -(-len(MAINBOARD.read_bytes()) // 2048) * 2048
    g = GdbRemote(tmp / "gdb", m.left(10))
    for at, data in ((end, TICK_TWICE), (TICK_CLEAR, branch(TICK_CLEAR, end))):
        check(g.call(f"M{FLASH + at:x},{len(data):x}:{data.hex()}") == "OK", "write")
    g.call("D")
    g.close()
    rate, skipped = tick_rate(tmp, m)
    check(abs(rate - 2) < 0.05 and not skipped, f"counts {rate:.2f}, {skipped} skipped")
    return f"a tick counts {rate:.2f} with the new function"


def flash_unlocked(m: Machine, page: int, new: bytes) -> None:
    """Erase and program a page as the guest does, without the lock after it."""
    regs = 0x40022000
    for reg, val in ((0x04, 0x45670123), (0x04, 0xCDEF89AB), (0x10, 2),
                     (0x14, FLASH + page), (0x10, 0x42), (0x10, 1)):
        m.write(regs + reg, struct.pack("<I", val))
    m.write(FLASH + page, new)


def migrated(tmp: Path, m: Machine) -> None:
    while True:
        got = qmp(tmp, m, ("query-migrate", {}))
        assert isinstance(got, dict)
        if got.get("status") == "completed":
            return
        check(got.get("status") != "failed", f"{got}")
        m.left()
        time.sleep(0.02)


def case_tick_saved(tmp: Path, m: Machine) -> str:
    """A save between a flash write and its lock, loaded by another QEMU.

    What the write has changed is not in the state. Until the lock and after it
    a tick counts what the code in the flash says.
    """
    check(abs(tick_rate(tmp, m)[0] - 1) < 0.05, "a tick does not count once")
    old = MAINBOARD.read_bytes()
    end = -(-len(old) // 2048) * 2048
    page = TICK_CLEAR // 2048 * 2048
    was = old[page : page + 2048].ljust(2048, b"\xff")
    new = bytearray(was)
    struct.pack_into("<4s", new, TICK_CLEAR - page, branch(TICK_CLEAR, end))
    qmp(tmp, m, ("stop", {}))
    flash_unlocked(m, end, TICK_TWICE)
    flash_unlocked(m, page, bytes(new))
    qmp(tmp, m, ("migrate", {"uri": f"file:{tmp / 'state'}"}))
    migrated(tmp, m)
    other = tmp / "b"
    other.mkdir()
    b = gdb_mainboard(
        other, [*tick_skip(other, on=True), "-incoming", f"file:{tmp / 'state'}"]
    )
    try:
        migrated(other, b)
        b.seq = m.seq
        qmp(other, b, ("cont", {}))
        rate, skipped = tick_rate(other, b)
        check(abs(rate - 2) < 0.05 and not skipped, f"{rate:.2f}, {skipped} skipped")
        qmp(other, b, ("stop", {}))
        flash_unlocked(b, page, was)
        qmp(other, b, ("cont", {}))
        rate = tick_rate(other, b)[0]
        check(abs(rate - 1) < 0.05, f"written back: {rate:.2f}")
        # The handler may be translated without the hook now: then all ticks run.
        b.write(0x40022010, struct.pack("<I", 0x80))
        rate = tick_rate(other, b)[0]
        check(abs(rate - 1) < 0.05, f"locked: {rate:.2f}")
    finally:
        b.close()
    return "a tick counts 2 after the load, 1 when written back"


# charge.S beside this file, assembled.
CHARGE = bytes.fromhex(
    "00200020bf000008bd000008bd000008bd000008bd000008bd000008"
    "bd000008bd000008bd000008bd000008bd000008bd000008bd000008"
    "bd0000082b010008bd000008bd000008bd000008bd000008bd000008"
    "bd000008bd000008bd000008bd000008bd000008bd000008bd000008"
    "bd000008bd000008bd000008bd000008bd000008bd000008bd000008"
    "bd000008bd000008bd000008bd000008bd000008bd000008bd000008"
    "bd000008bd000008bd000008bd0000085d010008fee772b61e4d0020"
    "a86028616861a8611c49042008601c491c4808601c494ff000400860"
    "1b494ff0804008601a494f20c8620120c860194a40f23f6353600023"
    "93600723136040f6c413013bfdd1086062b649f640400138fdd172b6"
    "ff232b7200f009f895f90830002bf9d1f0e7044800210172704762b6"
    "00bf72b670470000000200201c10024008ed00e00000000820ed00e0"
    "00e100e00008004010e000e008b51248012100f027f800b908bd0121"
    "0e4800f02df80e4a0e49136801338b4204d81360bde8084000f028b8"
    "00000000000000000000000000000000000000000000000000000000"
    "000000000008004010020020ffffff7f0369828913ea010092b203d0"
    "0a4214bf01200020704700bf036923ea01010161704700bf0a4b1b78"
    "3bb10a4a0a49136801338b4288bf094b1360094b09491a6801321a60"
    "1a688a4284bf00221a6070470c02002014020020ffffff7f00000000"
    "18020020ffffff7f"
)


def booking_board(tmp: Path, on: bool = True) -> Machine:
    """charge.S on both boards. Without input from the host each run is the same."""
    tmp.mkdir(exist_ok=True)
    code, none = tmp / "charge", tmp / "none"
    code.write_bytes(CHARGE.ljust(len(CHARGE) + 256, b"\0"))
    none.write_bytes(bytes(16))  # the eboard has no application
    args = ["-bios", str(code), "-kernel", str(code), *IDLE_SKIP, *tick_skip(tmp, on)]
    clock = ["-icount", "shift=0,sleep=on,catchup=on"]
    board = f"ad5m-mcus,eboard-app={none}"
    return Machine(tmp, board, *args, *clock, ports=8, log=False, soc="mainboard")


def usual_leads(tmp: Path, m: Machine) -> tuple[int, ...]:
    """The leads of the CPUs of both boards, as most saves have them."""
    seen = []
    for i in range(15):
        state = tmp / f"state{i}"
        qmp(tmp, m, ("stop", {}), ("migrate", {"uri": f"file:{state}"}))
        migrated(tmp, m)
        # Name, instance, version, index of the next CPU, leads of the CPUs
        name, data = b"tcg-rr-position", state.read_bytes()
        seen.append(struct.unpack_from(">12x2q", data, data.index(name) + len(name)))
        state.unlink()
        qmp(tmp, m, ("cont", {}))
        time.sleep(0.01)
    return max(seen, key=lambda x: sum(near(x, y) for y in seen))


def near(a: tuple[int, ...], b: tuple[int, ...]) -> bool:
    """Less than the 45 insns of a tick apart: that much depends on the stop."""
    return all(abs(x - y) < 45 for x, y in zip(a, b, strict=True))


def case_tick_booking(tmp: Path, m: Machine) -> str:
    """Charged ticks do not move the place where QEMU books what has run.

    After a burst charge.S runs more than 65535 insns, so that the counter is
    refilled before the idle loop. The lead that a CPU gets there decides which
    board runs first later, and tells where the refill was.
    """
    leads = usual_leads(tmp, m)
    skipped = ticks_skipped(tmp, m)
    check(skipped > 1000, f"{skipped} ticks charged")
    other = tmp / "off"
    off = booking_board(other, on=False)
    try:
        want = usual_leads(other, off)
        check(ticks_skipped(other, off) == 0, "ticks charged with tick-skip=off")
    finally:
        off.close()
    check(near(leads, want), f"leads {leads}, {want} with every tick executed")
    return f"{skipped} ticks charged, leads {leads}, {want} without"


def discard(s: socket.socket) -> None:
    with contextlib.suppress(OSError):
        while s.recv(4096):
            pass


def case_rom_idle(tmp: Path, m: Machine) -> str:
    """BOOT0 and NRST while the application is halted in its idle loop."""
    # The bootloader of the eboard never idles, so the mainboard does halt.
    # Its banners would fill a socket that nobody reads.
    threading.Thread(target=discard, args=(m.socks[7],), daemon=True).start()
    check_dict(m.identify())
    # It gets to the loop. A fast one never falls silent: stats every 5 s.
    time.sleep(0.3)
    # With both loaders running no core may run. A mainboard that does so
    # stops QEMU when it finds the eboard awake in its idle loop. That needs a
    # reset right after the halt: about one run in three catches the fault.
    for m.soc in ("mainboard", "eboard"):
        enter_rom(m)
    time.sleep(0.2)
    m.set_input("nrst", 0, 0)
    m.set_input("nrst", 0, 1)
    m.soc, m.link, m.seq = "mainboard", b"", 0
    return case_mainboard_rom(tmp, m)


# irq_poll() of Klipper: cpsie i; nop; cpsid i; bx lr. IDLE_COUNTED does the
# same and counts its calls.
#   ldr r1, [pc, #12]; ldr r2, [r1]; adds r2, #1; str r2, [r1]
#   cpsie i; nop; cpsid i; bx lr; .word IDLE_COUNT
IRQ_POLL = bytes.fromhex("62b600bf72b67047")
IDLE_COUNT = SRAM + 0x18000  # in the pool for moves, unused before a config
IDLE_COUNTED = struct.pack("<4H", 0x4903, 0x680A, 0x3201, 0x600A) + IRQ_POLL
IDLE_COUNTED += struct.pack("<I", IDLE_COUNT)


def idle_both(tmp: Path) -> Machine:
    """The timers of the eboard end slices of the idle mainboard."""
    return both(
        tmp,
        [
            *IDLE_SKIP,
            *("-qmp", f"unix:{tmp / 'qmp'},server=on,wait=off"),
            *("-gdb", f"unix:{tmp / 'gdb'},server=on,wait=off"),
        ],
        soc="mainboard",
    )


def idle_images() -> tuple[bytes, bytes, int]:
    """The flash as it is, with a counting irq_poll(), and where that is."""
    image = MAINBOARD.read_bytes()
    check(image.count(IRQ_POLL) == 1, "irq_poll() is not there once")
    at, end = image.index(IRQ_POLL), -(-len(image) // 2048) * 2048
    old = image.ljust(FLASH_SIZE, b"\xff")
    new = bytearray(old)
    new[at : at + 4] = branch(at, end)
    new[end : end + len(IDLE_COUNTED)] = IDLE_COUNTED
    return old, bytes(new), at


def main_word(tmp: Path, m: Machine, addr: int) -> int:
    """A word in the memory of the mainboard."""
    dump = tmp / "word"
    where = {"val": addr, "size": 4, "filename": str(dump), "cpu-index": 0}
    qmp(tmp, m, ("memsave", where))
    return int.from_bytes(dump.read_bytes(), "little")


def check_idle(tmp: Path, m: Machine, known: bool) -> str:
    """Rounds of the loop are charged only if its code is the known one."""
    m.identify()
    path = {"path": "/machine/mainboard", "property": "idle-skipped-insns"}
    was = qmp(tmp, m, ("qom-get", path)), main_word(tmp, m, IDLE_COUNT), uptime(m)
    time.sleep(0.5)
    now = qmp(tmp, m, ("qom-get", path)), main_word(tmp, m, IDLE_COUNT), uptime(m)
    skipped, calls, clocks = (
        int(str(b)) - int(str(a)) for a, b in zip(was, now, strict=True)
    )
    told = f"{skipped} insns charged, {calls} calls in {clocks} clocks"
    if known:
        check(skipped > 0 and calls == 0, told)
    else:
        check(skipped == 0 and calls > clocks // 1000, told)
    return told


def case_idle_new_code(tmp: Path, m: Machine) -> str:
    """The ROM loader changes only the function that the idle loop calls.

    The page of the loop stays translated, over the reset too.
    """
    old, new, _ = idle_images()
    threading.Thread(target=discard, args=(m.socks[7],), daemon=True).start()
    check_idle(tmp, m, known=True)
    now, told = old, ""
    for image in (new, old):
        enter_rom(m)
        rom_info(m)
        for page in range(0, FLASH_SIZE, 2048):
            data = image[page : page + 2048]
            if data != now[page : page + 2048]:
                rom_write_page(m, page, data)
        check(rom_call(m, 0x50) == 0xA000, "reset")
        m.link, m.seq, now = b"", 0, image
        told = check_idle(tmp, m, known=image is old)
    return told


def case_idle_debugger(tmp: Path, m: Machine) -> str:
    """A debugger writes that function in the running board, and back."""
    old, new, at = idle_images()
    threading.Thread(target=discard, args=(m.socks[7],), daemon=True).start()
    check_idle(tmp, m, known=True)
    end = new.index(IDLE_COUNTED)
    told = []
    for image, known in ((new, False), (old, True)):
        # The CPU may not stand on, nor a handler return to, the second half of
        # the insn that is written. An interrupt in irq_poll() returns there.
        while True:
            g = GdbRemote(tmp / "gdb", m.left(10))
            if not g.reg("xpsr") & 0x1FF and g.reg("pc") != FLASH + at + 2:
                break
            g.call("D")
            g.close()
            time.sleep(0.003)
        for where, size in ((end, len(IDLE_COUNTED)), (at, 4)):
            data = image[where : where + size]
            if where == end and known:
                continue
            command = f"M{FLASH + where:x},{size:x}:{data.hex()}"
            check(g.call(command) == "OK", "write")
        g.call("D")
        g.close()
        told.append(check_idle(tmp, m, known))
    return "; ".join(told)


def empty_mainboard(tmp: Path) -> Machine:
    app = tmp / "empty"
    app.write_bytes(b"\xff" * 4)
    return Machine(tmp, "ad5m-mainboard", "-kernel", str(app))


def empty_eboard(
    tmp: Path, extra: Sequence[str] = (), iap: Path | None = None
) -> Machine:
    app = tmp / "empty"
    app.write_bytes(b"")
    return eboard(tmp, extra, app, iap)


def hsi_eboard(tmp: Path, iap: Path | None = None) -> Machine:
    return empty_eboard(tmp, [*HSI_SPEED, *guest_log(tmp)], iap)


def gdb_eboard(
    tmp: Path, iap: Path | None = None, extra: Sequence[str] = ()
) -> Machine:
    gdb = ("-gdb", f"unix:{tmp / 'gdb'},server=on,wait=off")
    return eboard(tmp, [*gdb, *extra], iap=iap)


def gdb_empty_eboard(tmp: Path, extra: Sequence[str] = ()) -> Machine:
    gdb = ("-gdb", f"unix:{tmp / 'gdb'},server=on,wait=off")
    return empty_eboard(tmp, [*gdb, *extra])


def gdb_mainboard(tmp: Path, extra: Sequence[str] = ()) -> Machine:
    gdb = ("-gdb", f"unix:{tmp / 'gdb'},server=on,wait=off")
    return mainboard(tmp, [*gdb, *extra], log=False)


# At FLASH: the vectors of the stack, the reset and SysTick, then
#   reset: ldr r0, =0xE0001000; ldr r2, =0xE000E010; mov.w r4, #0x20000000
#          movs r1, #1; str r1, [r0]            DWT_CTRL
#          movw r1, #7999; str r1, [r2, #4]     1 ms of the 8 MHz HSI
#          movs r1, #0; str r1, [r2, #8]; str r1, [r4]; str r1, [r4, #4]
#          ldr r6, [r0, #4]; movs r1, #7; str r1, [r2]
#   1:     wfi; b 1b
#   tick:  ldr r1, [r0, #4]                     DWT_CYCCNT
#          subs r2, r1, r6; mov r6, r1; ldr r3, [r4]; cmp r2, r3
#          bls 2f; str r2, [r4]                 longest gap
#   2:     ldr r3, [r4, #4]; adds r3, #1; str r3, [r4, #4]; bx lr
SLEEPER = struct.pack(
    "<16I", 0x20002000, FLASH + 0x41, *[0] * 13, FLASH + 0x65
) + bytes.fromhex(
    "0e480f4a4ff000540121016041f63f71516000219160216061604668"
    "0721116030bffde741688a1b0e4623689a4200d92260636801336360"
    "704700bf001000e010e000e0"
)


def sleeper(tmp: Path, *clock: str) -> Machine:
    app = tmp / "sleeper"
    app.write_bytes(SLEEPER)
    return Machine(tmp, "ad5m-mainboard", "-kernel", str(app), *clock)


def case_late_idle(tmp: Path, m: Machine) -> str:
    """A core that sleeps between ticks gets each on time, however late the host.

    Every pause leaves the host behind at the end of an idle period.
    """
    gap, ticks = SRAM, SRAM + 4
    for _ in range(5):
        seen = m.readl(ticks)
        while m.readl(ticks) < seen + 5:
            m.left()
            time.sleep(0.01)
        os.kill(m.proc.pid, signal.SIGSTOP)
        time.sleep(0.02)
        os.kill(m.proc.pid, signal.SIGCONT)
    seen = m.readl(ticks)
    while m.readl(ticks) < seen + 5:
        m.left()
        time.sleep(0.01)
    late = m.readl(gap) - 8000
    check(late < 80, f"a tick of 1 ms came {late / 8:.0f} us late")
    return f"{m.readl(ticks)} ticks, none late"


def fast_mainboard(tmp: Path) -> Machine:
    """A board that runs ahead of the wall clock while it is idle."""
    return mainboard(tmp, [*IDLE_SKIP, "-icount", "shift=1,sleep=off"])


Case = tuple[Callable[[Path], Machine], Callable[[Path, Machine], str]]
CASES: dict[str, Case] = {
    "iap_flash": (lambda tmp: empty_eboard(tmp, guest_log(tmp)), case_iap_flash),
    "iap_nak_once": (
        lambda tmp: empty_eboard(tmp, iap=build_iap(tmp / "iap", "-DIAP_NAK_ONCE=1")),
        case_iap_nak_once,
    ),
    "iap_hsi": (hsi_eboard, case_iap_hsi),
    "iap_invalid": (empty_eboard, case_iap_invalid),
    "iap_jump": (gdb_eboard, case_iap_jump),
    "iap_fast_host": (
        lambda tmp: gdb_empty_eboard(tmp, [*HSI_SPEED, *guest_log(tmp)]),
        case_iap_fast_host,
    ),
    "iap_wakeup": (
        lambda tmp: hsi_eboard(tmp, slow_wait_iap(tmp, "")),
        case_iap_wakeup,
    ),
    "iap_wakeup_control": (
        lambda tmp: hsi_eboard(tmp, slow_wait_iap(tmp, "NVIC_ICER1 = NVIC1_USART1;")),
        case_iap_wakeup_control,
    ),
    "factory_flash": (
        lambda tmp: empty_eboard(tmp, guest_log(tmp), FACTORY_IAP),
        case_iap_flash,
    ),
    "factory_invalid": (
        lambda tmp: empty_eboard(tmp, iap=FACTORY_IAP),
        case_iap_invalid,
    ),
    "factory_dma_off": (
        lambda tmp: gdb_eboard(tmp, FACTORY_IAP),
        case_factory_dma_off,
    ),
    "factory_identify": (
        lambda tmp: eboard(tmp, iap=FACTORY_IAP),
        case_eboard_identify,
    ),
    "both_mcus": (both, case_both_mcus),
    "eboard_identify": (eboard, case_eboard_identify),
    "watchdog": (eboard, case_watchdog),
    "mainboard_identify": (mainboard, case_mainboard_identify),
    "mainboard_rom": (empty_mainboard, case_mainboard_rom),
    "rom_new_code": (mainboard, case_rom_new_code),
    "rom_idle": (
        # The loop halts the core only if another one can run.
        lambda tmp: both(tmp, IDLE_SKIP, soc="mainboard"),
        case_rom_idle,
    ),
    "idle_new_code": (idle_both, case_idle_new_code),
    "idle_debugger": (idle_both, case_idle_debugger),
    "clock": (mainboard, case_clock),
    "clock_up_30": (fast_mainboard, lambda tmp, m: case_clock(tmp, m, 30)),
    "clock_up_60": (fast_mainboard, lambda tmp, m: case_clock(tmp, m, 60)),
    "stepper": (mainboard, case_stepper),
    "step_at_wake": (mainboard, case_step_at_wake),
    "eboard_step_at_wake": (eboard, case_eboard_step_at_wake),
    "stepper_burst": (lambda tmp: mainboard(tmp, tim_burst(0)), case_stepper_burst),
    "tick": (
        lambda tmp: gdb_mainboard(tmp, tim_burst(0)),
        lambda tmp, m: case_tick(tmp, m, 0),
    ),
    "tick_burst": (
        lambda tmp: gdb_mainboard(tmp, tim_burst(200)),
        lambda tmp, m: case_tick(tmp, m, 200),
    ),
    "tick_skip": (
        lambda tmp: mainboard(tmp, tick_skip(tmp, on=True)),
        lambda tmp, m: case_tick_skip(tmp, m, on=True),
    ),
    "eboard_tick_skip": (
        lambda tmp: eboard(tmp, tick_skip(tmp, on=True)),
        lambda tmp, m: (eboard_boot(m), case_tick_skip(tmp, m, on=True))[1],
    ),
    "tick_new_code": (
        lambda tmp: gdb_mainboard(tmp, tick_skip(tmp, on=True)),
        case_tick_new_code,
    ),
    "tick_debugger": (
        lambda tmp: gdb_mainboard(tmp, tick_skip(tmp, on=True)),
        case_tick_debugger,
    ),
    "tick_booking": (booking_board, case_tick_booking),
    "tick_saved": (
        lambda tmp: gdb_mainboard(tmp, tick_skip(tmp, on=True)),
        case_tick_saved,
    ),
    "tick_skip_off": (
        lambda tmp: mainboard(tmp, tick_skip(tmp, on=False)),
        lambda tmp, m: case_tick_skip(tmp, m, on=False),
    ),
    "eboard_stepper_burst": (
        lambda tmp: eboard(tmp, tim_burst(0)),
        case_eboard_stepper_burst,
    ),
    "eboard_tick_burst": (
        lambda tmp: gdb_eboard(tmp, extra=tim_burst(200)),
        case_eboard_tick_burst,
    ),
    "tick_one_shot": (
        # Without align an idle machine runs ahead and fills the unread link.
        lambda tmp: gdb_mainboard(
            tmp, [*tim_burst(200), "-icount", "shift=1,sleep=on,align=on"]
        ),
        case_tick_one_shot,
    ),
    "adc": (mainboard, case_adc),
    "pwm": (mainboard, case_pwm),
    "tmcuart": (mainboard, case_tmcuart),
    "sensor_uarts": (lambda tmp: mainboard(tmp, ports=5), case_sensor_uarts),
    "unread_uart": (lambda tmp: mainboard(tmp, ports=5), case_unread_uart),
    "late_idle": (sleeper, case_late_idle),
    "late_idle_align": (
        lambda tmp: sleeper(tmp, "-icount", "shift=0,sleep=on,align=on"),
        case_late_idle,
    ),
    "skip_refused": (mainboard, case_skip_refused),
    "power_button": (mainboard, case_power_button),
}


def run(name: str, verbose: bool) -> tuple[bool, str]:
    start, body = CASES[name]
    began = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="ad5m-mcu-") as d:
        try:
            m = start(Path(d))
            try:
                note = body(Path(d), m)
            finally:
                m.close()
            ok = True
        except Exception as e:  # noqa: BLE001 (a failed case is reported)
            ok = False
            note = traceback.format_exc() if verbose else f"{type(e).__name__}: {e}"
    return (
        ok,
        f"{'ok  ' if ok else 'FAIL'} {name} ({time.monotonic() - began:.1f} s): {note}",
    )


def build_iap(out: Path, *cflags: str) -> Path:
    r = subprocess.run(
        [str(ROOT / "scripts/build-iap.sh"), str(out), *cflags],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
        timeout=600,  # the first run fetches the toolchain
    )
    check(r.returncode == 0, f"build-iap.sh: {r.stderr}")
    return out / "eboard_iap_64k.bin"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("-j", type=int, default=4, help="cases in parallel")
    ap.add_argument("-v", action="store_true", help="show tracebacks")
    ap.add_argument("--idle-skip", action="store_true", help="skip idle loops")
    ap.add_argument("--burst-us", type=int, metavar="N", help="bundle timer ticks")
    ap.add_argument("--no-icount", action="store_true", help="follow wall time")
    ap.add_argument("cases", nargs="*", metavar="CASE", help=", ".join(CASES))
    opts = ap.parse_args()
    if opts.no_icount:
        ICOUNT.clear()
    if opts.idle_skip:
        EXTRA_ARGS.extend(IDLE_SKIP)
    if opts.burst_us is not None:
        EXTRA_ARGS.extend(tim_burst(opts.burst_us))
    names = opts.cases or list(CASES)
    if bad := [n for n in names if n not in CASES]:
        ap.error(f"unknown case: {', '.join(bad)}")
    if "AD5M_IAP" not in os.environ:
        build_iap(IAP.parent)
    if not FACTORY_IAP.exists():
        for n in [n for n in names if n.startswith("factory_")]:
            print(f"skip {n}: no factory bootloader at {FACTORY_IAP}")
            names.remove(n)
    for f in (QEMU, MAINBOARD, EBOARD, EBOARD_BIN, DICT, IAP):
        if not f.exists():
            print(f"missing input: {f}", file=sys.stderr)
            return 2
    began = time.monotonic()
    failed = 0
    with concurrent.futures.ThreadPoolExecutor(opts.j) as pool:
        jobs = [pool.submit(run, n, opts.v) for n in names]
        for job in concurrent.futures.as_completed(jobs):
            ok, line = job.result()
            failed += not ok
            print(line, flush=True)
    print(
        f"{len(names) - failed}/{len(names)} passed in {time.monotonic() - began:.1f} s"
    )
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
