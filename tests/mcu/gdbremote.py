"""A small client of the GDB remote protocol, for breakpoints and registers."""

import re
import socket
from pathlib import Path


class GdbRemote:
    """One stopped CPU. The guest runs only inside run_to()."""

    def __init__(self, path: Path, timeout: float) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(timeout)
        self.sock.connect(str(path))
        self.buf = b""
        self.call("qSupported:xmlRegisters=arm;qXfer:features:read+")
        self.regs: dict[str, int] = {}
        num = 0
        for name in re.findall(r'<xi:include href="([^"]+)"', self.xml("target.xml")):
            for tag in re.findall(r"<reg [^>]*>", self.xml(name)):
                attr = dict(re.findall(r'(\w+)="([^"]*)"', tag))
                num = int(attr.get("regnum", num))
                self.regs[attr["name"]] = num
                num += 1

    def close(self) -> None:
        self.sock.close()

    def _reply(self) -> str:
        while (end := self.buf.find(b"#")) < 0 or len(self.buf) < end + 3:
            data = self.sock.recv(4096)
            if not data:
                raise ConnectionError("QEMU closed the gdb socket")
            self.buf += data
        packet = self.buf[self.buf.index(b"$") + 1 : end]
        self.buf = self.buf[end + 3 :]
        self.sock.sendall(b"+")
        return packet.decode("latin-1")

    def call(self, command: str) -> str:
        data = command.encode()
        self.sock.sendall(b"$%s#%02x" % (data, sum(data) & 0xFF))
        return self._reply()

    def xml(self, name: str) -> str:
        out = ""
        while True:
            part = self.call(f"qXfer:features:read:{name}:{len(out):x},400")
            if part[:1] not in ("m", "l"):
                raise ValueError(f"{name}: {part}")
            out += part[1:]
            if part[0] == "l":
                return out

    def reg(self, name: str) -> int:
        value = bytes.fromhex(self.call(f"p{self.regs[name]:x}"))
        return int.from_bytes(value, "little")

    def word(self, addr: int) -> int:
        value = bytes.fromhex(self.call(f"m{addr:x},4"))
        return int.from_bytes(value, "little")

    def run_to(self, addr: int) -> None:
        """Run until the CPU is about to execute the Thumb insn at addr."""
        if self.call(f"Z1,{addr:x},2") != "OK":
            raise ValueError(f"no breakpoint at {addr:#x}")
        self.call("c")
        if self.reg("pc") != addr:
            raise AssertionError(f"stopped at {self.reg('pc'):#x}, not {addr:#x}")
