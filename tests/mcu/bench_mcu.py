#!/usr/bin/env python3
"""Idle skip of the N32G455: edge comparison and speed.

edges  Runs the same schedule with the skip off, off again and on, and
       compares every logged edge. Off against off is the noise floor: serial
       bytes arrive at host-dependent virtual times.
speed  Guest insns executed per virtual second and virtual against wall time,
       idle and with X, Y (16,000 steps/s each), Z (400) and E (4,500).

Under icount one insn is 8 ns, so insns = virtual ns / 8, less those the SoC
reports in "idle-skipped-insns".
"""

import argparse
import concurrent.futures
import itertools
import json
import os
import statistics
import sys
import tempfile
import time
from pathlib import Path

import test_mcu as t

INSN_NS = 8
ICOUNT_ARGS: list[str] = []
EDGE_CASES = ["stepper", "pwm", "both_mcus"]
CLOCK = t.CLOCK_HZ
Edge = tuple[str, int, int, tuple[float, ...]]
# oid, step, dir, ticks between steps
XYZ = [(0, "C1", "C0", 9000), (1, "A3", "A2", 9000), (2, "C4", "A7", 360_000)]
FULL = {0: 3000, 1: 3000}  # X and Y at 48,000 steps/s, 600 mm/s
E = [(0, "B14", "B15", 32_000)]


def log(m: t.Machine, first_pin: int) -> list[Edge]:
    out = []
    for line in m.log_path.read_text().splitlines():
        ns, kind, p, *vals = line.split()
        if first_pin <= int(p) < first_pin + 112:
            out.append(
                (kind, int(p) - first_pin, int(ns), tuple(float(v) for v in vals))
            )
    return out


class Board:
    """One MCU of a machine; both share the Machine object."""

    def __init__(self, m: t.Machine, port: int) -> None:
        self.m, self.link = m, (m.socks[port], b"", 0)

    def __enter__(self) -> t.Machine:
        self.m.socks[0], self.m.link, self.m.seq = self.link
        self.m.inbox.clear()
        return self.m

    def __exit__(self, *_: object) -> None:
        self.link = (self.m.socks[0], self.m.link, self.m.seq)


def boards(m: t.Machine) -> list[Board]:
    if len(m.socks) == 1:
        with (main := Board(m, 0)):
            m.identify()
        return [main]
    main, eboard = Board(m, 0), Board(m, 7)
    m.socks.append(m.socks[0])  # close() finds every socket
    with eboard:
        t.eboard_boot(m)
        m.identify()
    with main:
        m.identify()
    return [main, eboard]


def steppers(m: t.Machine, axes: list, start: int, seconds: float) -> None:
    configs = [
        (
            "config_stepper",
            {
                "oid": oid,
                "step_pin": t.pin(step),
                "dir_pin": t.pin(direction),
                "invert_step": 0,
                "step_pulse_ticks": 288,
            },
        )
        for oid, step, direction, _ in axes
    ]
    m.configure(len(axes), *configs)
    for oid, _, _, interval in axes:
        m.send("reset_step_clock", oid=oid, clock=start & 0xFFFFFFFF)
        m.send("set_next_step_dir", oid=oid, dir=1)
        count = min(int(seconds * CLOCK / interval), 65535)
        m.send("queue_step", oid=oid, interval=interval, count=count, add=0)


def uptime(m: t.Machine) -> float:
    u = m.query("uptime", "get_uptime")
    return ((int(u["high"]) << 32) + int(u["clock"])) / CLOCK


# ---- edges ----


def sched_stepper(main: t.Machine, start: int) -> None:
    steppers(main, XYZ, start, 0.5)


def sched_pwm(main: t.Machine, start: int) -> None:
    cfg: t.Params = {
        "oid": 0,
        "pin": t.pin("C9"),
        "cycle_ticks": CLOCK // 1000,
        "value": 51,
        "default_value": 0,
        "max_duration": 0,
    }
    soft: t.Params = {
        "oid": 1,
        "pin": t.pin("C14"),
        "value": 0,
        "default_value": 0,
        "max_duration": 0,
    }
    main.configure(2, ("config_pwm_out", cfg), ("config_digital_out", soft))
    main.send("set_digital_out_pwm_cycle", oid=1, cycle_ticks=CLOCK // 1000)
    for i in range(8):
        at = (start + i * CLOCK // 20) & 0xFFFFFFFF
        main.send("queue_pwm_out", oid=0, clock=at, value=30 * i)
        ticks = CLOCK // 1000 * (i + 1) // 10
        main.send("queue_digital_out", oid=1, clock=at, on_ticks=ticks)
    at = (start + 8 * CLOCK // 20) & 0xFFFFFFFF
    main.send("queue_digital_out", oid=1, clock=at, on_ticks=0)


def edges(job: tuple[str, bool]) -> list[list[Edge]]:
    name, skip = job
    extra = t.IDLE_SKIP if skip else []
    with tempfile.TemporaryDirectory(prefix="ad5m-edges-") as d:
        both = name == "both_mcus"
        m = (t.both if both else t.mainboard)(Path(d), extra)
        try:
            m.deadline = time.monotonic() + 110
            bs = boards(m)
            out = []
            for i, board in enumerate(bs):
                with board:
                    # Whole seconds keep the phase of every periodic timer.
                    start = int(uptime(m) + 1.4)
                    if i:
                        steppers(m, E, start * CLOCK, 0.5)
                    else:
                        (sched_pwm if name == "pwm" else sched_stepper)(
                            m, start * CLOCK
                        )
                    while uptime(m) < start + 0.6:
                        time.sleep(0.05)
                out.append((start, i))
            return [
                [(k, p, ns - s * 10**9, v) for k, p, ns, v in log(m, 112 * i)]
                for s, i in out
            ]
        finally:
            m.close()


def compare(a: list[Edge], b: list[Edge]) -> tuple[int, int]:
    """Edge count and largest time difference in ns, after alignment."""

    def key(e: Edge) -> tuple:
        return e[0], e[1]

    # Setup edges follow the host's commands; only the schedule counts.
    a, b = ([e for e in x if e[2] > x[-1][2] - 6e8] for x in (a, b))
    ga = {k: list(v) for k, v in itertools.groupby(sorted(a, key=key), key)}
    gb = {k: list(v) for k, v in itertools.groupby(sorted(b, key=key), key)}
    diffs = []
    t.check(ga.keys() == gb.keys(), f"pins differ: {ga.keys() ^ gb.keys()}")
    for k, ea in ga.items():
        eb = gb[k]
        t.check(len(ea) == len(eb), f"{k}: {len(ea)} against {len(eb)} edges")
        t.check([e[3] for e in ea] == [e[3] for e in eb], f"{k}: levels differ")
        diffs += [y[2] - x[2] for x, y in zip(ea, eb, strict=True)]
    # The virtual time at which an MCU leaves reset depends on the host. That
    # moves all edges of a run alike.
    shift = statistics.median_low(diffs)
    return len(diffs), max(abs(d - shift) for d in diffs)


def run_edges(names: list[str], jobs: int) -> None:
    todo = [(n, s) for n in names for s in (False, False, True)]
    with concurrent.futures.ThreadPoolExecutor(jobs) as pool:
        res = list(pool.map(edges, todo))
    print("| Case | MCU | Edges | off/off, max ns | off/on, max ns |")
    print("|---|---|---|---|---|")
    for i, name in enumerate(names):
        off, again, on = res[3 * i : 3 * i + 3]
        for board in range(len(off)):
            n, floor = compare(off[board], again[board])
            _, diff = compare(off[board], on[board])
            mcu = "eboard" if board else "mainboard"
            print(f"| {name} | {mcu} | {n} | {floor} | {diff} |")


# ---- speed ----


class Qmp:
    def __init__(self, m: t.Machine, path: Path) -> None:
        self.f = m.connect(path).makefile("rw")
        self.f.readline()
        self.call("qmp_capabilities")

    def call(self, cmd: str, **args: str) -> int:
        self.f.write(json.dumps({"execute": cmd, "arguments": args}) + "\n")
        self.f.flush()
        while "return" not in (r := json.loads(self.f.readline())):
            t.check("error" not in r, str(r))
        return r["return"]


def cpu_seconds(pid: int) -> float:
    f = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(f[11]) + int(f[12])) / os.sysconf("SC_CLK_TCK")


def speed(both: bool, skip: bool, move: bool, seconds: float) -> str:
    extra = t.IDLE_SKIP if skip else []
    with tempfile.TemporaryDirectory(prefix="ad5m-speed-") as d:
        sock = Path(d) / "qmp"
        extra = [*extra, "-qmp", f"unix:{sock},server=on,wait=off"]
        m = (t.both if both else t.mainboard)(Path(d), extra, log=False)
        try:
            bs = boards(m)
            qmp = Qmp(m, sock)
            if move:
                for b, axes in zip(bs, (XYZ, E), strict=False):
                    with b:
                        start = int((uptime(m) + 0.3) * CLOCK)
                        steppers(m, axes, start, 100)
            names = ["mainboard", "eboard"] if both else ["soc"]

            def sample() -> tuple[float, float, float, int]:
                skipped = sum(
                    qmp.call(
                        "qom-get",
                        path=f"/machine/{n}",
                        property="idle-skipped-insns",
                    )
                    for n in (names if skip else [])
                )
                return time.monotonic(), uptime(m), cpu_seconds(m.proc.pid), skipped

            with bs[0]:
                time.sleep(0.5 if move else 0)
                began = sample()
                # A queued move of X lasts 4 s of virtual time.
                while time.monotonic() - began[0] < seconds:
                    time.sleep(0.2)
                    if uptime(m) - began[1] > 2.5:
                        break
                wall, virt, cpu, skipped = (
                    b - a for a, b in zip(began, sample(), strict=True)
                )
        finally:
            m.close()
    insns = (virt * 1e9 / INSN_NS - skipped) / virt / 1e6
    return (
        f"| {2 if both else 1} | {'on' if skip else 'off'} | "
        f"{'X, Y, Z, E' if move and both else 'X, Y, Z' if move else 'idle'} | "
        f"{insns:.1f} | {virt / wall:.2f} | {virt / cpu:.2f} | "
        f"{os.getloadavg()[0]:.0f} |"
    )


def run_speed(seconds: float) -> None:
    print("| MCUs | Skip | Load | M insns / virtual s | Virtual / wall |", end="")
    print(" Virtual / host CPU s | Host load |")
    print("|---|---|---|---|---|---|---|")
    for both, move, skip in itertools.product((False, True), repeat=3):
        print(speed(both, skip, move, seconds), flush=True)


# ---- next to busy Cortex-A7 cores ----


def lateness(log: list[Edge], axes: list, start: int) -> list[float]:
    """How late each step comes against the schedule, less the least late."""
    out = []
    for _, step, _, interval in axes:
        rise = [e[2] for e in log if e[:2] == ("out", t.pin(step)) and e[3] == (1.0,)]
        out += [ns - (start + (i + 1) * interval) / 0.144 for i, ns in enumerate(rise)]
    least = min(out)
    return [x - least for x in out]


def mixed(job: tuple[int, bool, str]) -> str:
    busy, skip, load = job
    move = load != "idle"
    xyz = [(o, s, d, FULL.get(o, n)) for o, s, d, n in XYZ] if load == "full" else XYZ
    with tempfile.TemporaryDirectory(prefix="ad5m-mixed-") as d:
        sock = Path(d) / "qmp"
        extra = [*(t.IDLE_SKIP if skip else []), *ICOUNT_ARGS]
        extra += ["-qmp", f"unix:{sock},server=on,wait=off"]
        m = t.both(Path(d), extra, busy=busy)
        try:
            m.deadline = time.monotonic() + 110
            bs = boards(m)
            qmp = Qmp(m, sock)
            starts = [0, 0]
            if move:
                for i, axes in enumerate((xyz, E)):
                    with bs[i]:
                        starts[i] = int((uptime(m) + 0.3) * CLOCK)
                        steppers(m, axes, starts[i], 100)
            paths = [f"/machine/busy[{i}]" for i in range(busy)]
            paths += [f"/machine/{n}/armv7m/cpu" for n in ("mainboard", "eboard")]

            def sample() -> tuple[float, float, list[int]]:
                n = [
                    qmp.call("qom-get", path=p, property="icount-total") for p in paths
                ]
                for i, soc in enumerate(("mainboard", "eboard")):
                    n[busy + i] -= qmp.call(
                        "qom-get",
                        path=f"/machine/{soc}",
                        property="idle-skipped-insns",
                    )
                return time.monotonic(), uptime(m), n

            with bs[0]:
                while uptime(m) < starts[0] / CLOCK + 0.1:
                    time.sleep(0.05)
                w0, v0, n0 = sample()
                while uptime(m) < v0 + 1:
                    time.sleep(0.05)
                w1, v1, n1 = sample()
        finally:
            m.close()
        late: list[str] = []
        if move:
            for i, axes in enumerate((xyz, E)):
                x = sorted(lateness(log(m, 112 * i), axes, starts[i]))
                late.append(
                    f"{x[len(x) // 2] / 1e3:.2f} / {x[len(x) * 99 // 100] / 1e3:.2f}"
                    f" / {x[-1] / 1e3:.2f}"
                )
    rate = [(b - a) / (v1 - v0) / 1e6 for a, b in zip(n0, n1, strict=True)]
    a7 = " + ".join(f"{x:.1f}" for x in rate[:busy]) or "-"
    return (
        f"| {busy} | {'on' if skip else 'off'} | {load} | "
        f"{a7} | {rate[busy]:.1f} | {rate[busy + 1]:.1f} | "
        f"{' | '.join(late) or '- | -'} | {(v1 - v0) / (w1 - w0):.2f} |"
    )


def run_mixed(jobs: int, skips: list[bool], cores: list[int], loads: list[str]) -> None:
    print("M insns per virtual second; step lateness in us (median / 99 % / max)\n")
    print("| A7 | Skip | MCUs | A7 cores | Mainboard | Eboard |", end="")
    print(" Mainboard late | Eboard late | Virtual / wall |")
    print("|---|---|---|---|---|---|---|---|---|")
    todo = list(itertools.product(cores, skips, loads))
    with concurrent.futures.ThreadPoolExecutor(jobs) as pool:
        for line in pool.map(mixed, todo):
            print(line, flush=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["edges", "speed", "mixed"])
    ap.add_argument("-j", type=int, default=3, help="edge runs in parallel")
    ap.add_argument("-s", type=float, default=3, help="seconds per speed row")
    ap.add_argument("--skip", default="on", help="for mixed: on, off or on,off")
    ap.add_argument("--cores", default="0,1,2", help="for mixed: busy A7 cores")
    ap.add_argument("--icount", help="more -icount options, e.g. align=on")
    ap.add_argument(
        "cases",
        nargs="*",
        help=f"for edges: {EDGE_CASES}; for mixed: idle, print, full",
    )
    opts = ap.parse_args()
    if opts.icount:
        ICOUNT_ARGS.extend(["-icount", opts.icount])
    if opts.what == "mixed":
        run_mixed(
            opts.j,
            [s == "on" for s in opts.skip.split(",")],
            [int(c) for c in opts.cores.split(",")],
            opts.cases or ["idle", "print"],
        )
    elif opts.what == "edges":
        run_edges(opts.cases or EDGE_CASES, opts.j)
    else:
        run_speed(opts.s)
    return 0


if __name__ == "__main__":
    sys.exit(main())
