"""Reader and command writer for a file-backed twin region.

Field offsets come from twin_state.h, so this follows layout changes.
"""
import mmap
import pathlib
import re
import struct
import time

HEADER = (pathlib.Path(__file__).resolve().parents[2]
          / "qemu/overlay/include/hw/ad5m/twin_state.h")
CTYPES = {"uint8_t": "B", "uint16_t": "H", "uint32_t": "I", "uint64_t": "Q",
          "int64_t": "q", "float": "f", "double": "d", "char": "s"}
DEP_LEN = 65536
CMD_LEN = 256


def parse_structs(text: str) -> dict[str, dict[str, tuple[int, str]]]:
    """Return {struct: {field: (offset, struct-format)}} with C alignment."""
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.DOTALL)
    out = {}
    for body, name in re.findall(r"typedef struct \w+ \{(.*?)\} (\w+);",
                                 text, re.DOTALL):
        offset, fields = 0, {}
        for ctype, field, count in re.findall(
                r"(\w+)\s+(\w+)(?:\[(\d+)\])?;", body):
            code = CTYPES[ctype]
            size = struct.calcsize(code)
            offset = (offset + size - 1) & -size
            fields[field] = (offset, f"<{count}{code}")
            offset += size * int(count or 1)
        out[name] = fields
    return out


TEXT = HEADER.read_text()
STRUCTS = parse_structs(TEXT)
ENUMS = {k: eval_ if not s else eval_ << int(s)
         for k, eval_, s in ((k, int(v), s) for k, v, s in re.findall(
             r"(AD5M_\w+) = (\d+)(?: << (\d+))?,", TEXT))}


class Twin:
    def __init__(self, path: str, timeout: float = 10.0):
        deadline = time.monotonic() + timeout
        while True:
            try:
                with open(path, "r+b") as f:
                    self.map = mmap.mmap(f.fileno(), 8 << 20)
                if self.map[:4] == b"AD5M"[::-1] or \
                        self.map[:4] == struct.pack("<I", 0x4d354441):
                    break
            except (OSError, ValueError):
                pass
            if time.monotonic() > deadline:
                raise TimeoutError(f"no twin region in {path}")
            time.sleep(0.02)
        self.head = {k: self._get("Ad5mTwinHeader", 0, k)
                     for k in STRUCTS["Ad5mTwinHeader"]}

    def _get(self, kind: str, base: int, field: str):
        off, fmt = STRUCTS[kind][field]
        v = struct.unpack_from(fmt, self.map, base + off)
        return v[0] if len(v) == 1 else v

    def vtime(self) -> int:
        return self._get("Ad5mTwinState", self.head["off_state"], "vtime_ns")

    def state(self) -> dict:
        base = self.head["off_state"]
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            seq = self._get("Ad5mTwinState", base, "seq")
            if seq & 1:         # the writer may be off the CPU on a busy host
                time.sleep(0.0005)
                continue
            out = {k: self._get("Ad5mTwinState", base, k)
                   for k in STRUCTS["Ad5mTwinState"]}
            if self._get("Ad5mTwinState", base, "seq") == seq:
                return out
        raise RuntimeError("the twin state never settled")

    def command(self, op: str, *args: int, f0: float = 0, f1: float = 0,
                wait: float = 2.0) -> None:
        base = self.head["off_state"]
        off, fmt = STRUCTS["Ad5mTwinState"]["cmd_head"]
        head = self._get("Ad5mTwinState", base, "cmd_head")
        a = (list(args) + [0, 0, 0])[:3]
        struct.pack_into("<IIIIffII", self.map, self.head["off_cmd_ring"]
                         + head % CMD_LEN * 32,
                         ENUMS["AD5M_CMD_" + op], *a, f0, f1, 0, 0)
        struct.pack_into(fmt, self.map, base + off, (head + 1) & 0xffffffff)
        deadline = time.monotonic() + wait
        while self._get("Ad5mTwinState", base, "cmd_tail") != head + 1:
            if time.monotonic() > deadline:
                raise TimeoutError(f"command {op} was not consumed")
            time.sleep(0.002)

    def dram(self) -> dict[int, int]:
        """Recent transfers per block of 32 KiB, for blocks that have any."""
        base = self.head["off_dram_heat"]
        return {i: n for i, n in enumerate(self.map[base:base + 4096]) if n}

    def deposits(self, start: int = 0) -> list[tuple]:
        base = self.head["off_dep_ring"]
        head = self._get("Ad5mTwinState", self.head["off_state"], "dep_head")
        return [struct.unpack_from("<ffffffIHH", self.map,
                                   base + i % DEP_LEN * 32)
                for i in range(max(start, head - DEP_LEN), head)]
