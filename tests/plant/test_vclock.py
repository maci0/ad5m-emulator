#!/usr/bin/env python3
"""poll() under vclock.c waits in virtual time. No emulator: a thread writes a
twin region whose clock runs at four times the speed of the wall clock.

    python3 tests/plant/test_vclock.py vclock.so
"""
import os
import struct
import subprocess
import sys
import tempfile
import threading
import time

from twin import STRUCTS

SPEED = 4
WAIT_MS = 200
# Without the wait in virtual time each try takes SPEED times WAIT_MS. A single
# try once took 4121 ms on a host at load 200. That a thread did not get the CPU
# is an assumption; it was not caught in the act.
LIMIT_MS = 2 * WAIT_MS
TRIES = 5
STATE = 0x1000
CHILD = f"""
import select, time
now = lambda: time.clock_gettime(time.CLOCK_MONOTONIC_RAW)
now(); time.sleep(0.05)
best = 1e9
for _ in range({TRIES}):
    start = now()
    select.poll().poll({WAIT_MS})
    best = min(best, (now() - start) * 1000)
    if best < {LIMIT_MS}:
        break
print(best)
"""


def main() -> int:
    with tempfile.NamedTemporaryFile() as f:
        f.truncate(8 << 20)
        off, fmt = STRUCTS["Ad5mTwinHeader"]["off_state"]
        os.pwrite(f.fileno(), struct.pack(fmt, STATE), off)
        off, fmt = STRUCTS["Ad5mTwinState"]["vtime_ns"]
        done = threading.Event()

        def run() -> None:
            start = time.monotonic_ns()
            while not done.wait(0.0005):
                now = (time.monotonic_ns() - start) * SPEED
                os.pwrite(f.fileno(), struct.pack(fmt, now), STATE + off)

        clock = threading.Thread(target=run)
        clock.start()
        try:
            out = subprocess.run(
                [sys.executable, "-c", CHILD], check=True, timeout=20,
                stdout=subprocess.PIPE, text=True,
                env={**os.environ, "LD_PRELOAD": os.path.abspath(sys.argv[1]),
                     "AD5M_TWIN": f.name}).stdout
        finally:
            done.set()
            clock.join()
    took = float(out)
    ok = WAIT_MS <= took < LIMIT_MS
    print(f"{'ok' if ok else 'FAIL'} vclock: a wait of {WAIT_MS} ms took "
          f"{took:.0f} ms of virtual time")
    return not ok


if __name__ == "__main__":
    sys.exit(main())
