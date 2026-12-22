# Running the machine natively

Needed: the QEMU build (`scripts/build-native.sh`), the eboard bootloader
(`scripts/build-iap.sh`), an eMMC image from `tools/image`, and an unpacked OTA
package for the kernel and the controller images. No vendor file is in the
repository.

## By hand

    scripts/run-native.sh --disk DISK.img --mcus CONTROL_DIR

`CONTROL_DIR` is the unpacked control package with `Mainboard-*.bin` and
`Eboard-*.hex`. The kernel, device tree and boot logo come from `--kernel` and
the files next to it. The UART3 console is on the terminal; Ctrl-C quits.
Changes to the disk are discarded unless `--write` is given. Without `--mcus`
no controller board answers. `--help` lists the other options.

This starts the kernel directly. For the start from power on, with `boot0`,
OP-TEE and U-Boot, see [bootchain.md](bootchain.md).

## Clock settings

`--icount` sets how virtual time passes. It takes QEMU's `-icount` options.

| Setting | Effect | Use |
|---|---|---|
| `shift=1,sleep=on,align=on` | Virtual time follows executed instructions and does not run ahead of the wall clock | Default of `run-native.sh` |
| `shift=1,sleep=off` | As fast as the host can, idle time is skipped | Tests; default of `full_stack.py` |
| `off` | Virtual time is the wall clock | Boot without controller boards |

- `shift=N`: one instruction takes 2^N ns. `shift=1` gives 500 M instructions
  per virtual second, shared by both A7 cores and both controllers. With larger
  values Klipper gets less CPU time: the guest was 95, 91 and about 51 % idle on
  the home screen at shift 1, 2 and 3.
- `align=on` prints "The guest is now late by ... seconds" when the host is too
  slow. The guest then falls behind the wall clock. Its own time stays
  consistent, so the controllers and Klipper do not notice.
- With `off` a pause of the host reaches the guest. Klipper then loses the
  controllers and shuts them down.

Judge a run by its virtual time, not by the wall clock.
[performance.md](performance.md) shows where the host time goes.

An idle controller halts and leaves its instructions to the other CPUs. The
machine property `idle-skip` (default on) does that. `-M ad5m,idle-skip=off`
makes the controllers spin like the hardware.

## Unattended runs

`tests/soc/full_stack.py` runs the stock software until a virtual time and
judges it:

    tests/soc/full_stack.py --kernel uImage --dtb sunxi.dtb --disk DISK.img \
        --mcus CONTROL_DIR --iap build/iap/eboard_iap_64k.bin \
        --until 300 --limit 900 --query 60 --shot 290 --out .scratch/run

- `--until` is in virtual seconds, `--limit` in wall seconds.
- `--shot T` saves the screen, `--tap T:X,Y` touches it.
- `--query N` asks klippy for its state every N virtual seconds, and `T:CMD`
  runs a command. Both need an image without a root password.
- The disk is opened through an overlay and is not changed.

It prints `PASS`, or the reasons why the run does not count, and exits with 0 or
1. A run passes when Klipper configured both controllers, logged no shutdown and
measures both clocks within 0.1 % of 144 MHz. With `--query` it must also be
ready at each question, and without `--tap` both heaters must read 15 to 40 °C.
The header of the script lists the files it writes. `deposits.bin` goes to
`tools/verify/compare-motion.ts` ([path-comparison.md](path-comparison.md)).

## Known open point

The kernel once stopped printing at about 3.2 s of its own time, in a run
without `-icount`. The cause is not known. It did not come back in about 80
boots. `tests/soc/stall_hunt.py` boots repeatedly and saves the CPU state when
the console stays quiet.
