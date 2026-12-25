# Boot chain

With an eMMC image and no `-kernel` the machine starts like the printer: boot ROM model, `boot0`
from the eMMC, OP-TEE, U-Boot, then the kernel that U-Boot reads from p1. With
`-kernel` nothing changes: non-secure start, PSCI answered by QEMU.

| Stage | Read from (512-byte sectors) | Console text |
|---|---|---|
| boot ROM model | `boot0` at 16, else 256 | none; refused copies give a QEMU warning |
| `boot0` | TOC1 at 32800, else 24576 | `HELLO! BOOT0 is starting` |
| OP-TEE | in the TOC1 | `OP-TEE version: 53fe17e2-dirty` |
| U-Boot | in the TOC1; environment p2 or p3 | `U-Boot 2018.05-g2a24076-dirty (Apr 18 2025 ...)` |
| logo | `bootlogo.bmp` in p1 | `bmp_name=bootlogo.bmp` |
| kernel | `uImage` and `sunxi.dtb` in p1 | `Starting kernel` |

`boot0` tries sector 32800 first (`UBOOT_START_SECTOR_IN_SDMMC` in
`include/spare_head.h`, `load_image_sdmmc.c`). The package that the partition
notes call the backup, with the U-Boot of April 2025, is the one that runs. The
2023 package at 24576 is the fallback. `index` in `Loading boot-pkg Succeed` is
the copy of `boot0` that runs (0 or 1), not the package.

The stock environment also reads p5 and runs `bootr` before the kernel load.
That step prints nothing on the emulated console. Whether it does anything on a
printer is not known.

The kernel then finds PSCI 1.0 in OP-TEE, starts CPU 1 through it and takes the
screen over from U-Boot (`smooth display screen:0 type:1 mode:4`, seen with
`loglevel=8`). Screenshots show the logo from U-Boot up to the login prompt,
then the UI.

## Time from power on to the home page

Stock chain, both controller boards, settings page opened by touch in the same
run (`tests/bootchain/boot.py --mcu DIR --tap`). Virtual seconds:

| `-icount` | logo | kernel | login | start program | first UI frame | home page | settings page | host s |
|---|---|---|---|---|---|---|---|---|
| `shift=1,sleep=off` | 0.4 | 4.7 | 9.6 | 11.7 | 21.2 | 39.2 | 39.9 | 110 |
| `shift=3,sleep=off` | | 5.0 | 20.0 | 23.2 | 38.8 | 88.0 | 90.1 | 267 |

One run each on a busy host. From login to the home page:

1. The start script and `ffstartup-arm`, about 2 s with `shift=1`.
2. `firmwareExe` until its first picture, about 10 s.
3. "Initialization...", about 18 s. Klippy (`python3.7`) starts and connects to
   both boards in this phase.

Every CPU counts the same instruction clock. At `shift=3`, before the UART and
timer fixes of the SoC branch, the two controllers took 75 to 80 % of all
instructions from the start program to the first UI frame. So a larger shift makes every phase
longer. How the time splits between processes was not measured.

The power-on path does not add to "Initialization...". With the same older code
at `shift=3` the first UI frame came at 109.7 s and the home page at 295.8 s
(186 s apart); with `-kernel` at 101.8 s and 254.5 s (153 s). Those are single
runs, and the difference between them is not explained. The merged code needs
49 s for the same step. The fixes and a controller bootloader that sleeps
instead of spinning came together, so their shares are not known.

Without controller boards `firmwareExe` ends with SIGSEGV after login, with the
stock chain and with the [publishable one](bootchain-own.md).

## Model limits

- `t113-brom.c` contains no code of the real boot ROM. Its download mode (FEL)
  is an endless loop: no USB protocol.
- `t113-dram.c` reports finished training and the self refresh state. No
  timing, no training errors, and no address aliasing, so the size scan of
  `boot0` (off in the stock parameters) would not work.
- `reboot` in Linux goes to OP-TEE (PSCI SYSTEM_RESET), which enables the
  watchdog at `0x07020800`. The register offsets match a layout in the BSP
  watchdog driver. A printer should reset after 0.5 s, the shortest interval;
  the model resets at once. The arm timer keeps counting over a reset, so the
  times U-Boot prints after a reboot continue from the first start.
  It also puts both controllers back to their state at power on, the eboard into
  its bootloader. We know of no line on the board that lets Linux do that, and
  have not tried it on a printer: there the controllers may keep running over a
  `reboot`, until Klipper resets them.
- `ce-legacy`, `spc`, `secure-bus`, `smc`, `r-cpucfg` and `r-spc` are latching
  register stubs. No access is blocked by them.
- `bus-hole` (`0x01000000` to `0x09ffffff`, lowest priority, full boot only)
  reads zero where no device is mapped. `boot0` reads such an address in
  `sunxi_serial_init`.

Two things that look like faults and are not:

- `smc_tee_inform_fdt failed with: -65526` is `0xffff000a`
  (`TEE_ERROR_NOT_SUPPORTED`), the answer of this OP-TEE to a call that only
  the newer U-Boot makes.
- The `optee` node of the device tree never probes. The stock kernel has no
  driver for it: `linaro,optee-tz` is not in the unpacked `uImage`.

## Build

`tools/bootchain/build.sh OUT` builds every part and compares it with the hash
of the stock part. Archives and their hashes are in
`tools/bootchain/sources.tsv`.

`OUT` then holds:

- `boot-area.bin`: the first 36 MiB with zeros where the partition tables go
- `env.bin`: 1 MiB, for p2 and for p3
- `layout.json`: a list of `name`, `file`, `file_offset`, `sector`, `size`,
  `sha256`

`tools/image` has to write each entry of `layout.json`: `size` bytes from
`file_offset` of `file` to `sector`. The entries do not touch the GPT at sector
0 or its copy at 40960. Do not copy `boot-area.bin` as a whole.

The update package has no `boot0`, TOC1 or environment, so none of these bytes
can come from it. It does supply p1: `bootlogo.bmp`, `uImage` and `sunxi.dtb`.

## Licences

Checked in the source files, not legal advice.

| Part | Files | Evidence | Publish |
|---|---|---|---|
| `boot0`, base | `szemzoa/sun8iw20_spl` at `aedc18e7` | No licence file. 298 of 302 C, header and assembly files name a licence, nearly all GPL-2.0+; `config.h`, `stdlib.h`, `string.h` and `commit_info.h` do not | no, see next row |
| `boot0`, DRAM code | `lib-dram/` in the reconstruction patch | Rewritten from the stock binary. `mctl_hal.c` says GPL-2.0+, but who added that is not known. `auto_set_timing_para.S`, `mctl_channel_init.S`, `dqs_gate_detect.S`, `dramc_simple_wr_test.S`, `chip_id_sd.c` and `drivers/sid.c` have no licence | **no** |
| `boot0`, runtime | `lib1funcs.S` of GCC 7.2.0 | GPL-3.0+ with the runtime library exception | yes, with source |
| U-Boot | `CamelShoko/longan-t113-u-boot-2018` at `fc662c13` and patch | GPL-2.0 per `Licenses/README`. `lib/openssl` is old OpenSSL code with its notices removed; that licence and the GPL conflict. `drivers/smc/smc_helps.S` and `cmd/sunxi_dma.c` have no notice | **no** as built; yes with source after `lib/openssl` is taken out |
| OP-TEE, base | `OP-TEE/optee_os` 3.7.0 | BSD-2-Clause, some files BSD-3-Clause, Apache-2.0 and ISC | yes, with notices |
| OP-TEE, vendor parts | `vendor/optee` of `ad5m-decomp` | Rewritten from the stock binary. Allwinner gave no licence. The owner of the reconstruction puts their files under BSD-2-Clause and allows publication (ledger, 2026-12-25) | yes, by that decision, with source |
| OP-TEE, division routines | `standby-src/runtime`, from U-Boot 2018.05 | GPL-2.0-or-later | yes, with source |
| Device trees | `kernel.dts`, `toc.dts`, `toc-backup.dts` | Decompiled from the vendor's DTB, no licence | **no**; `sunxi.dtb` comes from the update package |
| Environment | `environment.txt` | Vendor settings as text, no licence | write our own with the same commands |
| Logo, kernel | p1 | Vendor files | **no**; from the update package |

### What the page can use

1. The published image has no stock `boot0`, TOC1 or environment.
2. Our own loader starts OP-TEE, built from public sources, and that a U-Boot built
   without the files above: [bootchain-own.md](bootchain-own.md). Logo, kernel and
   device tree come from p1. On disks of v0.4.0 and earlier QEMU answers PSCI
   instead of OP-TEE.
3. A visitor's own full image runs its original `boot0`, OP-TEE and U-Boot. The
   file stays in the browser.

The page would say which of the two paths runs.
