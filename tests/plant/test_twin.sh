#!/usr/bin/env bash
# Twin region: mapping, publication, and commands with the VM running, idle
# and stopped. Needs build/native/qemu-system-arm and MCU_IMAGES. Extra
# arguments go to QEMU, for example -icount shift=3,sleep=on.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
tmp=$(mktemp -d "$root/.scratch/twin.XXXXXX")
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; rm -rf "$tmp"' EXIT
img=${MCU_IMAGES:-$HOME/Projects/ad5m-decomp-deps/mcu-rebrew}
"$root/build/native/qemu-system-arm" -M "ad5m-boards,twin=$tmp/twin,\
eboard-app=$img/Eboard-20231012.hex,\
eboard-boot=$img/ad5mpro_eboard_bootloader.bin" \
    -kernel "$img/Mainboard-20230831.bin" -display none \
    -serial null -serial null -monitor none -qmp "unix:$tmp/qmp,server,nowait" "$@" &
pid=$!
timeout 30 python3 - "$tmp" "$root/tests/plant" <<'PY'
import json, socket, sys, time
sys.path.insert(0, sys.argv[2])
from twin import Twin
t = Twin(sys.argv[1] + "/twin", timeout=3)
assert t.head["abi"] == 1 and t.head["region_size"] == 8 << 20, t.head
a = t.state(); time.sleep(1); b = t.state()
assert b["vtime_ns"] - a["vtime_ns"] > 100_000_000, "state is not published"
t.command("NOP"); t.command("TOUCH", 10, 20, 1); t.command("TOUCH", 10, 20, 0)
s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1] + "/qmp")
f = s.makefile("rw")
def qmp(name):
    f.write(json.dumps({"execute": name}) + "\n"); f.flush()
    while True:
        r = json.loads(f.readline())
        if "return" in r: return r["return"]
        assert "error" not in r, r
f.readline(); qmp("qmp_capabilities"); qmp("stop")
c = t.state(); time.sleep(0.1); d = t.state()
assert c["vtime_ns"] == d["vtime_ns"], "time runs while stopped"
t.command("NOP")          # consumed although the VM is stopped
qmp("cont"); time.sleep(0.1)
assert t.state()["vtime_ns"] > d["vtime_ns"]
qmp("quit")
print("twin region: ok")
PY
