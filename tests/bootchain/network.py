#!/usr/bin/env python3
"""Boot a complete image with the isolated network and show who talks to whom.

Usage: tests/bootchain/network.py IMAGE OUT_DIR --mcu DIR --iap FILE
           [--area DIR] [--inspect] [--route] [--seconds N] [--after V] [--tap X,Y]... [--port N]...

Boots like boot.py up to the settings page and does each --tap. V virtual seconds
later it probes each --port of the printer (default 8898 and 8899) through a
forward on 127.0.0.1 and stops. These taps switch Ethernet on:
--tap 265,81 --tap 240,213 --tap 700,151. OUT_DIR gets console.log, a picture
after each step and net.pcap; it holds vendor bytes, so keep it in .scratch.

--inspect and --route work on a copy of IMAGE in OUT_DIR with more init scripts. Every
10 virtual seconds one prints eth0, the listening sockets and the state of
Klipper on the console.

--route also gives the guest the router and the name server that the isolated
network does not announce. Without them the firmware sends nothing past the
port; with them each attempt is in net.pcap, and none gets an answer.

The network option is not configurable: restrict=on, no route out. The stock
firmware calls vendor clouds.
"""

import argparse
import socket
import sys
import time
from pathlib import Path

from boot import Screen, copy_with_files, make_overlay, mcu_props
from machine import ROOT, Machine

ROUTE = """#!/bin/sh
(while sleep 1; do
[ -s /etc/resolv.conf ] || echo nameserver 10.0.2.3 > /etc/resolv.conf
ifconfig eth0 | grep -q "inet addr" && ! route -n | grep -q ^0.0.0.0 &&
route add default gw 10.0.2.2
done) > /dev/null 2>&1 &
"""
INSPECT = """#!/bin/sh
(while sleep 10; do
echo "INSPECT $(cut -d' ' -f1 /proc/uptime)"
ifconfig eth0 | grep -v HWaddr
echo "carrier $(cat /sys/class/net/eth0/carrier 2>&1)"
netstat -lntu
LD_LIBRARY_PATH=/opt/Python-3.7.11/lib /opt/Python-3.7.11/bin/python3.7 /klippy_query.py 2>&1 | tail -n 2 | cut -c1-200
done) > /dev/console 2>&1 &
"""

HTTP = b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
# The G-code port wants a line; M119 only reads the end stops.
REQUESTS = {8899: b"~M119\r\n"}


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def probe(guest: int, host: int) -> str:
    """Ask one service. The forward accepts even when the guest does not."""
    try:
        with socket.create_connection(("127.0.0.1", host), 5) as s:
            s.settimeout(8)
            s.sendall(REQUESTS.get(guest, HTTP))
            data = s.recv(200)
            return f"{len(data)} bytes: {data[:80]!r}" if data else "closed"
    except TimeoutError:
        return "no answer"
    except OSError as e:
        return f"closed ({e.strerror})"


def main() -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("image", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--mcu", type=Path, required=True)
    ap.add_argument("--iap", type=Path, required=True)
    ap.add_argument("--area", type=Path)
    ap.add_argument("--inspect", action="store_true")
    ap.add_argument("--route", action="store_true")
    ap.add_argument("--seconds", type=float, default=150)
    ap.add_argument("--after", type=float, default=30)
    ap.add_argument("--tap", action="append", default=[])
    ap.add_argument("--port", type=int, action="append", default=[])
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    if a.inspect or a.route:
        query = (ROOT / "tests/soc/klippy_query.py").read_text()
        files = {"/etc/init.d/S99inspect": INSPECT, "/klippy_query.py": query}
        if a.route:
            files["/etc/init.d/S99route"] = ROUTE
        a.image = copy_with_files(a.image, a.out / "disk.img", files)
    drive, fmt = a.image, "raw"
    if a.area:
        drive, fmt = a.out / "disk.qcow2", "qcow2"
        make_overlay(a.image, a.area, drive)
    twin = a.out / "twin.bin"
    twin.unlink(missing_ok=True)
    ports = {guest: free_port() for guest in a.port or (8898, 8899)}
    nic = "user,id=lan,model=emac,restrict=on"
    for guest, host in ports.items():
        nic += f",hostfwd=tcp:127.0.0.1:{host}-:{guest}"
    pcap = f"filter-dump,id=dump,netdev=lan,file={a.out / 'net.pcap'}"
    machine = f"twin={twin},{mcu_props(a.mcu)},eboard-boot={a.iap}"
    extra = ("-nic", nic, "-object", pcap)
    with Machine(a.out, drive, machine, extra, fmt, snapshot=True) as m:
        m.qmp("query-status")
        screen = Screen(twin)
        end = m.start + a.seconds

        def event(name: str) -> None:
            now = time.monotonic() - m.start
            print(f"{now:6.1f} s {screen.times()}  {name}", flush=True)

        def virtual() -> float:
            return screen.get("vtime_ns", "<Q") / 1e9

        def until(what: str, ready) -> None:
            while not ready():
                if time.monotonic() > end or m.proc.poll() is not None:
                    m.shot("last.png")
                    raise SystemExit(f"no {what}: {m.errors()[-300:]}")
                time.sleep(0.2)
            event(what)

        until("login", lambda: "login:" in m.text())
        until("home page", lambda: screen.page() == "home")
        screen.tap("settings")
        until("settings page", lambda: screen.page() == "settings")
        for i, spot in enumerate(a.tap):
            screen.tap_at(*map(int, spot.split(",")))
            then = virtual() + 2
            until(f"tap {spot}", lambda then=then: virtual() > then)
            m.shot(f"tap{i}.png")
        ready = virtual()
        until("end of the wait", lambda: virtual() > ready + a.after)
        for guest, host in ports.items():
            event(f"port {guest}: {probe(guest, host)}")
        m.shot("end.png")
        print(m.errors(), end="")
    return 0


if __name__ == "__main__":
    sys.exit(main())
