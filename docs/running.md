# Running the machine on your computer

## One file

    chmod +x ad5m-emulator
    ./ad5m-emulator

`ad5m-emulator` is in the [release](https://github.com/maci0/ad5m-emulator/releases),
with its SHA-256 in the notes. It runs on Linux on x86-64, needs nothing
installed, and prints the address of the page. Choose "Live machine" there.
Ctrl-C ends it. More under [As one executable](#as-one-executable).

## From a clone

    bun install --frozen-lockfile --cwd web
    scripts/build-native.sh
    bun tools/local.ts

The last command gets what it needs, writes the disk, starts the official
firmware in the native QEMU and prints the address of the page that shows it.
Ctrl-C ends all of it. `bun tools/local.ts 5.1.9` starts that firmware instead of
5.2.0.

`bun tools/local.ts --browser` needs no `build-native.sh`: it serves the page of
the public site from this computer, and QEMU runs as WebAssembly in the browser.
Choose "Live machine" there. Before that the page shows its simulated run; the
recording of the public site is not included.

| Part | From | Size |
|---|---|---|
| recipe and base pack | release named in `web/src/disk/published-packs.json` | 45 MB |
| eboard bootloader; with `--browser` also QEMU | same release | 66 kB; 6 MB |
| official package | FlashForge's server, else the public archive, or `--ota FILE` | 69 MB |
| disk, only for the native QEMU | written from the above | 209 MB |

- Everything is kept in `build/local`, about 330 MB. Size and SHA-256 are checked
  at every start, and a file that is damaged or half written is made again. When
  all are there, nothing is asked from the network. Delete the directory to start
  over.
- The check of the disk covers its data, not the parts that are empty.
- While the list of published files is empty, `--release DIR` names a directory
  made by `tools/verify/packs.ts stage`.
- All servers listen on 127.0.0.1 only. The machine has no network.
- `--port N` sets the port of the page. The settings below are those of
  `live.ts`, which takes the disk too:
  `bun tools/bridge/live.ts build/local/disk-5.2.0.img --mcus build/local/control-5.2.0 --iap build/local/eboard_iap_64k.bin --flash-boot`.

### As one executable

    scripts/build-local.sh

writes `build/ad5m-emulator`, 55 MB: `bun tools/local.ts --browser` as one file
for Linux on x86-64, with the built page and `published-packs.json` as they are
at that moment. It takes the same options, `--browser` apart, and needs neither
git nor Bun.

- Its files go to `${XDG_CACHE_HOME:-$HOME/.cache}/ad5m-emulator/local`, about
  120 MB. It asks for 500 MB of free space.
- `--licences` prints the licences. The file contains Bun, so as a whole it is
  under the GPL version 3 or later.
- The same source, list and Bun 1.5.0 give the same bytes, in any directory.
- It is compiled to machine code by `bun compile --trim`, which Bun calls
  experimental. `EXECUTABLE=build/ad5m-emulator bun test tools/local.test.ts`
  tests the file.
- `bun compile` builds only for the system it runs on. Other systems are not
  tried.

### Packages for the native build

Each list was tried in a container of that release: clone, these packages,
`scripts/build-native.sh`. With 3 cores the build takes 2 to 3 minutes; it
downloads the source of QEMU, 184 MB, once. As root:

Debian 13 and Ubuntu 24.04:

    apt-get install --no-install-recommends git ca-certificates curl unzip xz-utils \
        patch build-essential ninja-build pkg-config python3-venv flex bison \
        libglib2.0-dev libpixman-1-dev libpng-dev libslirp-dev

Fedora 43:

    dnf install git curl unzip xz patch gcc make ninja-build pkgconf-pkg-config \
        python3 flex bison diffutils glib2-devel pixman-devel libpng-devel \
        libslirp-devel

Arch Linux:

    pacman -S --needed git curl unzip base-devel ninja python glib2 glib2-devel \
        pixman libpng libslirp

`curl` and `unzip` are also what the installer of Bun needs. The containers built
QEMU only; the machine itself ran on Arch-based CachyOS, x86-64. Other
distributions, other processors, macOS and Windows were not tried.

## With an image of your own

Needed: the QEMU build (`scripts/build-native.sh`), the eboard bootloader
(`scripts/build-iap.sh`), an eMMC image from `tools/image`, and an unpacked OTA
package for the kernel and the controller images. No vendor file is in the
repository. One command runs the printer and shows it in the browser: the 3D
view, the display with touch, the instruments and the plastic.

    scripts/build-native.sh
    scripts/build-iap.sh
    tools/bootchain/own/build.sh build/bootchain-own
    bun install --frozen-lockfile --cwd web
    bun tools/bridge/live.ts DISK.img --mcus CONTROL_DIR

Open the address that the last command prints. Ctrl-C ends QEMU, the bridge and
the page server. `DISK.img` and `CONTROL_DIR` are the same as below; changes to
the disk are discarded.

- The machine starts from power on with the boot area of
  [bootchain-own.md](bootchain-own.md). `--flash-boot` uses the boot chain that
  the image holds, `--direct` or `--kernel FILE` starts the kernel without one.
- The page names the machine "Live machine, native" and shows its own time and
  how many of its seconds pass per second. Below 1 the host is too slow for real
  time; the printer does not notice.
- When the machine ends or the connection is lost, the page says so over the last
  picture.
- The page can be opened late or reloaded: the bridge keeps the plastic and the
  console text from before.
- Page and bridge listen on 127.0.0.1 only. The address holds a token that allows
  control of the machine, so do not pass it on. The page takes it out of the
  address bar and keeps it for the tab. A page from any other address, the
  public site included, does not connect.
- `--attach FILE` shows a machine that already runs, given the file of
  `run-native.sh --twin FILE`. Tested with `tools/bridge/fake-twin.c` only.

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
| `shift=0,sleep=on,align=on` | Virtual time follows executed instructions and does not run ahead of the wall clock | Default of `run-native.sh` and `live.ts` |
| `shift=1,sleep=on,align=on` | The same with half the instructions per virtual second | A slower host |
| `shift=1,sleep=off` | As fast as the host can, idle time is skipped | Tests; default of `full_stack.py` |
| `off` | Virtual time is the wall clock | Boot without controller boards |

- `shift=N`: one instruction takes 2^N ns. `shift=0` gives 1000 M and `shift=1`
  500 M instructions per virtual second, shared by both A7 cores and both
  controllers. With larger values Klipper gets less CPU time: the guest was 95,
  91 and about 51 % idle on the home screen at shift 1, 2 and 3.
- At `shift=1` the chamber light stays off after the start, though its button on
  the screen is blue. The stock UI switches the light on about 14.5 s after it
  starts Klipper, without asking whether Klipper is ready; here Klipper needs
  about a second longer and refuses the command. The first press on the button
  then only changes the button, the second turns the light on. At `shift=0` the
  light comes on by itself. So it does on a real printer, as far as its logs
  tell: in both starts looked at, Klipper refused no command at the time the
  light was switched on.
- A host on which the page stays below 1 can choose
  `--icount shift=1,sleep=on,align=on`. It then loses the light at the start. No
  such host was measured.
- With `--mcus` both commands set `-global n32g455-tim.burst-us=200`, which
  bundles the 100 kHz timer interrupts of the controllers. Append
  `-- -global n32g455-tim.burst-us=0` to `run-native.sh` to switch it off.
- `align=on` prints "The guest is now late by ... seconds" when the host is too
  slow. The guest then falls behind the wall clock. Its own time stays
  consistent, so the controllers and Klipper do not notice.
- With `off` a pause of the host reaches the guest. Klipper then loses the
  controllers and shuts them down.

Virtual seconds per wall second with the page open, on a Ryzen 9 9950X with other
work running. QEMU of `92b6061`, image of 5.2.0, `burst-us=200`, `sleep=on,align=on`.
Home is 60 s on the home page, print is 120 s from the first plastic on. The
lowest value is that of a 5 s step, the load the one-minute average at the end of
each window:

| Setting | Run | Home, settled | Home, lowest | Print, mean | Print, lowest | Light after the start | Load, home / print |
|---|---|---|---|---|---|---|---|
| `shift=0` | 1 | 1.00 | 1.00 | 1.00 | 0.90 | on | 5 / 6, 5 |
| `shift=1` | 2 | 1.00 | 1.00 | 1.00 | 0.99 | off | 3 / 3, 3 |
| `shift=1` | 3 | 1.00 | 1.00 | 1.00 | 0.97 | off | 2 / 3, 3 |
| `shift=0` | 5 | 1.00 | 1.00 | 1.00 | 0.99 | on | 6 / 2, 3 |
| `shift=0` | 6 | 1.00 | 1.00 | 1.00 | 0.92 | on | 2 / 5, 9 |

Both settings keep real time here. After a slow step the machine catches up in
the next one, and its time never stood still for more than 41 ms. `align=on`
hides spare speed, so the table does not say how much slower a host may be. Run 4
has no print; see the ledger.

A service such as `ananicy-cpp` can put `bun` into the idle scheduling class at
nice 16, and a QEMU that `live.ts` starts can inherit both, so that other work
goes first; this puts the QEMU with process number `PID` back, as root where the
nice limit (`ulimit -e`) is below 20:

    chrt --all-tasks --other --pid 0 PID
    renice -n 0 $(ls /proc/PID/task)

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
