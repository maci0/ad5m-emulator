#!/usr/bin/env python3
"""The chamber camera with the stock kernel and a root shell.

Usage: tests/usb/test_camera.py IMAGE [--qemu PATH] [--only NAME...]

The machine is that of test_usb.py; the capture program in the guest is
guest_capture.py. It makes the same V4L2 calls as firmwareExe. The groups use
a machine each and run two at a time.

  basic    found  uvcvideo binds, and an idle camera suspends
           exact  pictures of awkward sizes arrive byte for byte
           refuse a bad picture is refused and the waiting one survives
           silent without a picture the stream waits
  restart  stop   a stream that ends in the middle of a picture leaves
                  nothing behind for the next one
           pull   unplugged in the middle of a picture, then plugged in again
  pace     rate   1 and 15 pictures per second of guest time, under -icount
                  with a guest that is not in step with the host
  save     save   snapshots are written with the camera idle and with a picture
                  waiting; the second loads with the stream open. With --resume
                  the rest of the stream then arrives a second time. That needs
                  a machine that runs on after loading a snapshot.
"""
import argparse
import base64
import os
import random
import re
import statistics
import struct
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from hashlib import md5
from itertools import pairwise
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_usb import ROOT, Machine

CAMERA = "/machine/usb-camera"
LIMIT = 640 * 480 * 2
PAYLOAD = 32 * 512 - 2      # picture bytes in one transfer


def picture(size, width=640, height=480, seed=0):
    """Markers of a JPEG file around noise. The kernel does not decode it."""
    head = b"\xff\xd8\xff\xc0" + struct.pack(">HBHHB", 11, 8, height, width, 1)
    head += b"\x01\x11\x00\xff\xda\x00\x02"
    return head + random.Random(seed).randbytes(size - len(head) - 2) + b"\xff\xd9"


class Camera:
    def __init__(self, qemu, image, tmp, *args):
        tmp.mkdir(exist_ok=True)
        self.file = tmp / "frame.jpg"
        self.m = Machine(qemu, image, tmp, "-trace", "usb_packet_state_change",
                         *args)
        data = Path(__file__).with_name("guest_capture.py").read_bytes()
        code = base64.encodebytes(data).decode()
        try:
            self.m.sh(f"base64 -d > /tmp/cap.py <<'EOF'\n{code}EOF\ntrue")
            assert self.m.sh("wc -c < /tmp/cap.py") == str(len(data)), "no program"
        except BaseException:
            self.m.close()
            raise

    def get(self, name):
        return self.m.qmp("qom-get", path=CAMERA, property=name)["return"]

    def set(self, name, value, refused=False):
        reply = self.m.qmp("qom-set", path=CAMERA, property=name, value=value)
        assert refused == ("error" in reply), reply
        return reply

    def show(self, data, refused=False):
        self.file.write_bytes(data)
        return self.set("frame", str(self.file), refused)

    def feed(self, data, seconds=10):
        """Answer the next request for a picture."""
        deadline = time.monotonic() + seconds
        while not self.get("wanted"):
            assert time.monotonic() < deadline, "no picture wanted"
            time.sleep(0.002)
        self.show(data)

    def capture(self, *args):
        self.m.start("PYTHONHOME=/opt/Python-3.7.11 /opt/Python-3.7.11/bin/python3.7 /tmp/cap.py "
                     + " ".join(map(str, args)) + " 2>&1")
        self.m.expect(b"on\r\n", 20)

    def result(self, seconds=20):
        out = self.m.finish(seconds)
        assert self.m.status == 0, out
        return [(float(t), int(n), h) for t, n, h in
                re.findall(r"^(\d+\.\d+) (\d+) (\w{32})\r?$", out, re.MULTILINE)]

    def transfers(self):
        return len(re.findall(rb"bus 0, port 1, ep 1, .*-> complete",
                              self.m.trace.read_bytes()))


def found(c):
    m = c.m
    m.wait("[ -c /dev/video0 ]")
    assert m.sh("cat /sys/bus/usb/devices/1-1/speed") == "480"
    out = m.sh("dmesg | grep uvcvideo")
    assert "Found UVC 1.00 device U0AS01A-0 (ab20:1276)" in out, out
    m.wait("grep -q suspended /sys/bus/usb/devices/1-1/power/runtime_status")
    assert not c.get("streaming") and not c.get("wanted")
    n = m.steps()
    m.sh("sleep 3")
    assert m.steps() - n <= 2, f"{m.steps() - n} controller steps in 3 s"


def exact(c):
    c.set("max-rate", 15)
    sizes = [21, 509, 510, 511, PAYLOAD - 512, PAYLOAD - 1, PAYLOAD,
             PAYLOAD + 1, 2 * PAYLOAD, 50000, LIMIT]
    sent = [picture(n, seed=n) for n in sizes]
    c.capture(len(sent))
    for data in sent:
        c.feed(data)
    got = c.result()
    want = [(len(d), md5(d).hexdigest()) for d in sent]
    assert [g[1:] for g in got] == want, (got, want)
    c.m.wait("true")
    assert not c.get("streaming"), "still streaming after STREAMOFF"


def refuse(c):
    c.set("max-rate", 1)
    first, good = picture(3000, seed=1), picture(3000, seed=2)
    c.capture(2)
    c.feed(first)
    c.show(good)                # waits, it is not due yet
    for bad, why in ((picture(LIMIT + 1), "limit"),
                     (picture(3000, 1280, 720), "1280x720"),
                     (picture(3000, 480, 640), "480x640"),
                     (good[:-2], "complete"), (good[2:], "complete"),
                     (b"", "complete"), (b"\xff\xd8\xff\xd9", "complete")):
        reply = c.show(bad, refused=True)
        assert why in reply["error"]["desc"], (why, reply)
    c.set("frame", f"{c.file}.none", refused=True)
    c.set("max-rate", 0, refused=True)
    got = [g[2] for g in c.result()]
    assert got == [md5(d).hexdigest() for d in (first, good)], got


def silent(c):
    c.show(picture(3000))       # not capturing: dropped
    c.capture(1)
    time.sleep(2.5)
    assert c.get("streaming") and c.get("wanted")
    data = picture(4000)
    c.feed(data)
    got = c.result()
    assert [g[2] for g in got] == [md5(data).hexdigest()], got


def stop(c):
    c.set("max-rate", 30)
    whole = LIMIT // PAYLOAD + 1
    middle = tries = 0
    after, step = 40000, 8000   # us from the first picture to the stop
    while middle < 3:
        assert tries < 25, f"{middle} streams ended in the middle of a picture"
        tries += 1
        i = tries
        c.capture(1, 30, after)
        n = c.transfers()
        c.feed(picture(LIMIT, seed=i))
        c.show(picture(LIMIT, seed=i + 50))
        assert len(c.result()) == 1
        n = c.transfers() - n
        if n % whole:
            middle += 1
        else:                   # before or after the second picture
            step = max(abs(step) // 2, 1000) * (1 if n <= whole else -1)
            after = max(after + step, 0)
        data = [picture(40000 + i, seed=99 + i + k) for k in range(2)]
        c.capture(2, 30)
        for d in data:
            c.feed(d)
        got = [g[1:] for g in c.result()]
        assert got == [(len(d), md5(d).hexdigest()) for d in data], (i, got)
    return f"{middle} of {tries} in the middle"


def pull(c):
    c.set("max-rate", 30)
    middle = 0
    whole = LIMIT // PAYLOAD + 1
    for i in range(4):
        c.capture(99, 30)
        n = c.transfers()
        c.feed(picture(LIMIT, seed=i))
        deadline = time.monotonic() + 20
        while c.transfers() - n < 3:
            assert time.monotonic() < deadline, "no transfers"
        c.set("attached", False)
        middle += (c.transfers() - n) % whole != 0
        assert not c.get("wanted")
        out = c.m.finish(20)
        assert c.m.status != 0 and "No such device" in out, out
        c.m.wait("[ ! -e /dev/video0 ]")
        c.set("attached", True)
        c.m.wait("[ -c /dev/video0 ]")
        assert not c.get("streaming")
        data = picture(40000, seed=i)
        c.capture(1)
        c.feed(data)
        got = c.result()
        assert got[0][1:] == (len(data), md5(data).hexdigest()), got
    assert middle, "never unplugged in the middle of a picture"
    return f"{middle} of 4 in the middle"


def rate(c):
    report = []
    for want, count in ((1, 6), (15, 30)):
        c.set("max-rate", want)
        c.capture(count)
        t0 = time.monotonic()
        for i in range(count):
            c.feed(picture(50000, seed=i), 30)
        got = c.result(60)
        host = (time.monotonic() - t0) / (count - 1)
        assert len(got) == count
        steps = [b[0] - a[0] for a, b in pairwise(got)]
        mean = statistics.mean(steps)
        report.append(f"{want}/s: every {mean * 1000:.0f} ms of guest time, "
                      f"{host * 1000:.0f} ms of host time")
        assert abs(mean * want - 1) < 0.1, steps
    return "; ".join(report)


def save(c, resume=False):
    m = c.m
    node, = [n["node-name"] for n in m.qmp("query-named-block-nodes")["return"]
             if n["drv"] == "qcow2"]

    def snapshot(action, tag):
        reply = m.qmp(f"snapshot-{action}", **{
            "job-id": "s", "tag": tag, "vmstate": node, "devices": [node]})
        assert "return" in reply, reply
        deadline = time.monotonic() + 40
        while (job := m.qmp("query-jobs")["return"][0])["status"] != "concluded":
            assert time.monotonic() < deadline, job
            time.sleep(0.05)
        assert "error" not in job, job
        m.qmp("job-dismiss", id="s")

    snapshot("save", "idle")
    assert m.sh("echo alive") == "alive"
    data = [picture(LIMIT, seed=i) for i in range(2)]
    want = [md5(d).hexdigest() for d in data]
    c.capture(2)
    c.feed(data[0])
    c.show(data[1])             # waits for its time
    m.qmp("stop")
    snapshot("save", "waiting")
    m.qmp("cont")
    assert [g[2] for g in c.result()] == want
    m.qmp("stop")
    snapshot("load", "waiting")
    assert c.get("streaming")
    if resume:
        m.qmp("cont")
        got = [g[2] for g in c.result()]
        assert got and got == want[-len(got):], got


GROUPS = {"basic": (found, exact, refuse, silent), "restart": (stop, pull),
          "pace": (rate,), "save": (save,)}


def group(name, a, tmp):
    args = ("-icount", "shift=1") if name == "pace" else ()
    failed, lines = 0, []
    c = Camera(a.qemu, a.image, tmp, *args)
    try:
        for case in GROUPS[name]:
            t0 = time.monotonic()
            try:
                note = save(c, a.resume) if case is save else case(c)
                lines.append(f"ok    {name}.{case.__name__} "
                             f"({time.monotonic() - t0:.1f} s) {note or ''}")
            except (AssertionError, TimeoutError, RuntimeError) as e:
                failed += 1
                lines.append(f"FAIL  {name}.{case.__name__}: {e!r}")
                break               # the console may be busy
    finally:
        c.m.close()
    print("\n".join(lines), flush=True)
    return failed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("image", type=Path)
    ap.add_argument("--qemu", default=ROOT / "build/native/qemu-system-arm")
    ap.add_argument("--only", nargs="*", choices=GROUPS, default=list(GROUPS))
    ap.add_argument("--resume", action="store_true")
    a = ap.parse_args()
    with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as d, \
            ThreadPoolExecutor(2) as pool:
        jobs = [pool.submit(group, n, a, Path(d) / n) for n in a.only]
        try:
            return any([j.result() for j in jobs])  # noqa: C419, every group has to finish
        except BaseException:
            pool.shutdown(wait=False, cancel_futures=True)
            Machine.stop_all()
            raise


if __name__ == "__main__":
    sys.exit(main())
