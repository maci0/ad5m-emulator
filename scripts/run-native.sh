#!/usr/bin/env bash
# Run the ad5m machine natively. The UART3 console is on stdio; Ctrl-C quits.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

usage() {
    cat <<'EOF'
Usage: scripts/run-native.sh --kernel FILE [options] [-- QEMU arguments]

  --kernel FILE   uImage from the kernel package of an OTA
  --dtb FILE      device tree (default: sunxi.dtb next to the kernel)
                  bootlogo.bmp next to the kernel is the boot logo
  --disk FILE     raw eMMC image; without it the kernel finds no root
  --write         keep changes to the disk (default: discard them)
  --append ARGS   kernel command line instead of the stock one
  --mcus DIR      emulate both controller boards with the images in DIR,
                  an unpacked OTA control package
  --iap FILE      eboard bootloader for --mcus
                  (default: build/iap/eboard_iap_64k.bin, see build-iap.sh)
  --icount OPTS   instruction counting (default: shift=0,sleep=on,align=on);
                  shift=1 for a slower host, see docs/running.md;
                  "off" follows the wall clock, and any host stall then
                  shuts the controller boards down
  --gdb           wait for gdb on 127.0.0.1:1234
  --log FILE      write the console to FILE instead of stdio
  --twin FILE     back the twin region with FILE
  --net           user-mode network on eth0 without a route out
                  (default: no network)
  -h, --help      this text

QEMU selects the binary (default: build/native/qemu-system-arm).
EOF
}

die() { echo "run-native.sh: $*" >&2; exit 2; }

qemu=${QEMU:-$root/build/native/qemu-system-arm}
kernel='' dtb='' disk='' log='' machine=ad5m snapshot=on net=0 mcus=''
iap=$root/build/iap/eboard_iap_64k.bin
icount=shift=0,sleep=on,align=on
args=()

while (($#)); do
    case $1 in
    --kernel | --dtb | --disk | --append | --log | --twin | --mcus | --iap | --icount)
        (($# >= 2)) || die "$1 needs a value"
        case $1 in
        --kernel) kernel=$2 ;;
        --dtb) dtb=$2 ;;
        --disk) disk=$2 ;;
        --append) args+=(-append "$2") ;;
        --log) log=$2 ;;
        --mcus) mcus=$2 ;;
        --iap) iap=$2 ;;
        --icount) icount=$2 ;;
        --twin) machine+=",twin=${2//,/,,}" ;;
        esac
        shift
        ;;
    --write) snapshot=off ;;
    --gdb) args+=(-S -gdb tcp:127.0.0.1:1234) ;;
    --net) net=1 ;;
    -h | --help) usage; exit 0 ;;
    --) shift; break ;;
    *) die "unknown option $1 (see --help)" ;;
    esac
    shift
done

[[ $icount == off ]] || args+=(-icount "$icount")
[[ -n $kernel ]] || die "--kernel FILE is needed (see --help)"
dtb=${dtb:-$(dirname "$kernel")/sunxi.dtb}
[[ -x $qemu ]] || die "$qemu not found: run scripts/build-native.sh"
[[ -r $kernel ]] || die "kernel $kernel not readable"
[[ -r $dtb ]] || die "device tree $dtb not readable"
# U-Boot draws this from partition 1; a direct boot has no U-Boot.
logo=$(dirname "$kernel")/bootlogo.bmp
[[ ! -r $logo ]] || args+=(-global "t113-de.boot-logo=$logo")

if [[ -n $disk ]]; then
    [[ -r $disk ]] || die "disk $disk not readable"
    args+=(-drive "if=sd,index=0,format=raw,snapshot=$snapshot,file=${disk//,/,,}")
fi
if [[ -n $mcus ]]; then
    main_fw=$(find "$mcus" -maxdepth 1 -name 'Mainboard-*.bin' | sort | tail -n 1)
    eboard_fw=$(find "$mcus" -maxdepth 1 -name 'Eboard-*.hex' | sort | tail -n 1)
    [[ -r $main_fw && -r $eboard_fw ]] || die "no MCU images in $mcus"
    [[ -r $iap ]] || die "eboard bootloader $iap not readable (see --iap)"
    machine+=",mainboard-fw=${main_fw//,/,,},eboard-fw=${eboard_fw//,/,,}"
    machine+=",eboard-boot=${iap//,/,,}"
    # Bundles the 100 kHz timer interrupts of both controllers.
    args+=(-global n32g455-tim.burst-us=200)
fi
if ((net)); then
    # No route out: the stock firmware calls vendor clouds.
    args+=(-nic "user,restrict=on,model=emac")
else
    args+=(-nic none)
fi
# This QEMU has no window. Its default is a VNC server, which needs keymaps
# that build-native.sh does not make.
args+=(-display none)
if [[ -n $log ]]; then
    args+=(-serial "file:${log//,/,,}" -monitor none)
else
    args+=(-serial stdio -monitor none)
fi

exec "$qemu" -M "$machine" -kernel "$kernel" -dtb "$dtb" "${args[@]}" "$@"
