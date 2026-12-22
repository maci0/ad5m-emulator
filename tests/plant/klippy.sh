#!/usr/bin/env bash
# Run the Klipper end-to-end scenarios, three at a time. Each keeps about
# two host threads busy. Arguments select scenarios.
# KLIPPER defaults to .scratch/klipper, a copy of /opt/klipper from the factory
# archive, whose c_helper.so is built for the printer; delete that file from the
# copy and this script builds one for the host. KLIPPY_PYTHON needs cffi,
# pyserial, greenlet, jinja2<3.1 and markupsafe<2.1.
# home, print and probe run in guest_motion.py: a busy host cannot delay Klipper.
# They still work here by name, but sometimes fail with "Communication timeout".
# See klippy_e2e.py for the inputs; the defaults are the ones in docs/PLAN.md.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
scratch=$root/.scratch
export KLIPPER=${KLIPPER:-$scratch/klipper}
export KLIPPY_PYTHON=${KLIPPY_PYTHON:-$scratch/klippy-env/bin/python}
export AD5M_CONFIG=${AD5M_CONFIG:-$scratch/factory/opt/config}
export GX=${GX:-$scratch/factory/data/Cube-PLA-Test.gx}
export MCU_IMAGES=${MCU_IMAGES:-$HOME/Projects/ad5m-decomp-deps/mcu-rebrew}
# Same sources and flags as the disabled build step in chelper/__init__.py.
helper=$KLIPPER/klippy/chelper
if [[ ! -f $helper/c_helper.so ]]; then
    gcc -mfpmath=sse -msse2 -g -O2 -shared -fPIC -flto -fwhole-program \
        -fno-use-linker-plugin -o "$helper/c_helper.so" "$helper"/*.c
fi
export VCLOCK=$scratch/vclock.so
gcc -shared -fPIC -O2 -Wall -Wextra -I"$root/qemu/overlay/include" \
    -o "$VCLOCK" "$root/tests/plant/vclock.c"
# "safety" is a group of its own: about 40 virtual minutes, one CSV per case in
# SAFETY_OUT. "tuned" does the same with changed limits in the config.
export SAFETY_OUT=${SAFETY_OUT:-$scratch/safety}
limit=${LIMIT:-1500}      # wall s for one scenario
if [[ ${1:-} == safety || ${1:-} == tuned ]]; then
    export PERIOD_NS=${PERIOD_NS:-1000000}      # nothing homes here
    mapfile -t cases < <(python3 "$root/tests/plant/safety.py" "$1")
    limit=3000
    set -- "${cases[@]}"
fi
[[ $# -gt 0 ]] || set -- bed hotend faults open sensors adxl
printf '%s\n' "$@" | xargs -P "${PARALLEL:-3}" -I{} \
    timeout "$limit" python3 "$root/tests/plant/klippy_e2e.py" {}
