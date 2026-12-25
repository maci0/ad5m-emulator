"""Print klippy's state and temperatures. full-stack.ts runs it in the guest."""
import json
import socket

OBJECTS = {"extruder": ["temperature"], "heater_bed": ["temperature"],
           "print_stats": ["state"], "toolhead": ["homed_axes"],
           "mcu": ["last_stats"], "mcu eboard": ["last_stats"]}

s = socket.socket(socket.AF_UNIX)
s.settimeout(10)
s.connect("/tmp/uds")
for method, params in (("info", {}), ("objects/query", {"objects": OBJECTS})):
    s.sendall(json.dumps({"id": 1, "method": method,
                          "params": params}).encode() + b"\x03")
    data = b""
    while not data.endswith(b"\x03"):
        data += s.recv(4096)
    print("KLIPPY " + json.dumps(json.loads(data[:-1].decode())["result"]))
