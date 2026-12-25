# Publishable boot path

`tools/bootchain/own/build.sh OUT` builds a boot area without any file whose
licence is unclear: our own loader and environment, and U-Boot from the GPL
source the stock one was built from. No vendor file is read. `OUT` has the
layout of `tools/bootchain/build.sh` (`boot-area.bin`, `env.bin`,
`layout.json`), so `tools/image/build-disk.ts --boot-area OUT` takes both. With
`--optee FILE` it has OP-TEE too, see below. It
also gets `licences.md`; the committed copy is
[bootchain-own-licences.md](bootchain-own-licences.md).

The published disks have it, and the page starts them from it. A full image that a visitor brings
keeps its own `boot0`, OP-TEE and U-Boot, and the machine treats it as before.

| Stage | Read from | Console text |
|---|---|---|
| boot ROM model | sector 16, else 256 | none |
| loader | package at sector 32800, else 24576 | `ad5m-emulator loader` |
| OP-TEE | in the package | its own messages, `OP-TEE version: 53fe17e2-dirty` |
| U-Boot | in the package; environment p2 or p3 | `U-Boot 2018.05` |
| logo | stock `bootlogo.bmp` in p1 | `LCD open finish` |
| kernel | stock `uImage` and `sunxi.dtb` in p1 | `Starting kernel` |

## Loader

`loader.c` and `start.S`, about 2 KB. It sets up UART3, programs the CCU PLLs
and bus dividers from the T113 hardware power-on reset state (24 MHz HOSC up to
1008 MHz CPU, 1200 MHz PERIPH0 2x, 200 MHz AHB, 100 MHz APB0), gives the DRAM
controller its start command, switches eMMC to 4-bit 25 MHz, reads the package
from the eMMC by CPU access, checks its sum, sets `secureos_exist = 1` when
built with OP-TEE, copies U-Boot to its address and jumps. Its sources are
named in the file; nothing comes from `lib-dram/` or from the other files
without a clear licence. The header carries `ad5m-ccu-init` at offset `0x40` so
`t113-brom.c` knows to start the CCU at its hardware reset defaults while
keeping post-boot defaults for `-kernel` direct boot and older disks.

**It works only in the emulator.** It programs no DRAM timing. A real board
would not get past it.

## OP-TEE

The published boot area has OP-TEE, because Forge-X's Extra RAM needs it: its
tool looks for the program on the disk, changes the split of the memory in it and
checks its MD5. `tools/bootchain/own/optee.sh OUT` builds it:

- optee_os 3.7.0 from its public archive, with the patches and files in
  `vendor/optee` of `ad5m-decomp` at `ae6640a3`, and Linaro GCC 5.3.1. No file of
  the printer is read.
- The result is equal to the OP-TEE in the printer, 300,248 bytes, SHA-256
  `7ccd7a54`. That was the aim of the reconstruction: its files were rewritten from
  that program until the result was the same. It is not a clean-room work.
- The owner of the project and of `ad5m-decomp` decided on 2026-12-25 that it may
  be published with its sources, and that files there without a licence line are
  under BSD-2-Clause. Allwinner gave no licence. See the ledger,
  [provenance.md](provenance.md).
- The script also writes the licence list and the source archive.

The loader starts it in the secure state with the chip's data in its header, as
`boot0` does. OP-TEE then starts U-Boot in the non-secure state and answers PSCI:
it starts CPU 1 and resets through the watchdog. `poweroff` in Linux ends in
`SYSTEM_OFF`, which this OP-TEE does not carry out, so Linux halts and the machine
stays on, as on the printer. The power button of the printer switches the supply
off through a pin and works with and without OP-TEE.

An area built without `--optee` has QEMU answer PSCI, as the disks of v0.4.0 and
earlier do. Its loader carries the text `ad5m-qemu-fw` at offset 0x30 of its
header, which the eGON format leaves unused. For an image with that text the boot
ROM model acts as the secure firmware: non-secure start, interrupts non-secure,
PSCI by SMC. Without it the start stays secure and QEMU answers no PSCI call. The
choice is made again at every reset. Disks, links and saved machines of before
have the text and stay as they are.

## U-Boot

`CamelShoko/longan-t113-u-boot-2018` at `fc662c13`, with `u-boot.patch`,
`u-boot.config` and our device tree `ad5m.dts`.

| Left out | Used by | Instead |
|---|---|---|
| `lib/openssl` | signature checks of secure boot (`sunxi_verify_os`, `sunxi_verify_embed_signature`, `sunxi_verify_rotpk_hash`, `sunxi_certif_verify_itself`) | nothing; `CONFIG_SUNXI_SECURE_BOOT` is off. With the emulator's fuse value (`secure enable bit: 0`) the stock U-Boot skips the kernel check too; a printer's fuse was not read |
| `drivers/smc/smc_helps.S` | calls into OP-TEE (`sunxi_smc_call_optee`, `smc_tee_*`), secure storage, key box | nothing: U-Boot asks OP-TEE for nothing. `arm_smccc_smc` for the rest is U-Boot's own `smccc-call.S` |
| `cmd/sunxi_dma.c` | the test command `sunxi_dma` | nothing |
| `board/sunxi/sunxi_challenge.c` | a pointer in the U-Boot header | the field is zero; the loader does not read it |

The patch also:

- compiles the write, verify and erase code of the flashing mode only with that
  mode (`cmd/sunxi_flash.c`, `sdmmc.c`),
- waits for `sunxi_get_lcd_op_finished()` with WFI inside `env_load()` before
  loading the environment, so `bootlogo.bmp` is on screen during the 3 s
  `bootdelay` as on the printer,
- prints the stock USB-burn probe lines and sleeps 800 ms with WFI in
  `board_late_init()` without flashing,
- runs eMMC at 4-bit 25 MHz (`HSSDR52/SDR25`) and suppresses expected SD-probe
  CMD8/CMD55 timeout messages,
- makes `bootm KERNEL - FDT` use the device tree it is given. The vendor's
  `bootm` ignores that argument and passes U-Boot's own copy. The stock
  environment works because it loads `sunxi.dtb` over that copy, at an address
  that fits one build only,
- copies `boot_disp` and `boot_fb0` into that tree. `sunxi.dtb` has the
  framebuffer address of the stock U-Boot in it. The kernel frees that memory
  after it took over the logo, and with the wrong address it reports
  `Bad page state`.

Commands that disappear, compared with the U-Boot of April 2025: `bootr` (see
below),
`chpart`, `efex`, `fastboot`, `memtester`, `mtdparts`, `pbread`, `pst`,
`screen_char`, `set_working_fdt`, `sprite_test`, `sunxi_dma`, `sunxi_so`,
`timer_test`, `timer_test1`, `ubi`, `ubifsload`, `ubifsls`, `ubifsmount`,
`ubifsumount`, `uburn`, and `sunxi_flash write`. 53 of 74 remain. So there is
no flashing over USB and no NAND.

### Environment

`env.txt` carries the 26 non-personal variables of the stock environment
(personal fields `mac`, `wifi_mac`, `bt_mac`, `specialstr` stay empty, and
`earlycon` matches the stock `0x05000000` address). `setargs_mmc`, `boot_dsp0`
and `boot_uImage` are an interface: the hardware tuning of Forge-X compares
those three with the lines that Forge-X publishes in
`.bin/tools/overclocking/profiles/source/stock-uboot.env`, and refuses any
other text. `bootcmd` runs them in this order; the tool saves its own start in
its place. `bootr` is a stub in both stock and own U-Boot (`CONFIG_XTENSA_DSP`
is unset). `fw_printenv` and `fw_setenv` in the base system reach the same
environment at p2 and p3.

`bootdelay` is 3, as on the printer: U-Boot waits 3 s for a key. Any key sent since
power on stops it at its prompt too, so none is lost. Disks up to v1.2.0 have 0 and
do not wait.

A delay of 1 ms or more, and the wait for the panel, sleep (WFI) until U-Boot's own
timer ends them. The vendor's `__udelay` reads the ARM counter in a loop, and an
emulator pays for each read. The loop still runs after the sleep, so no delay is
shorter than before. The sleep is left out where interrupts are off or both timers
are in use.

| `reset` at U-Boot's prompt to "Starting kernel", 5.1.9 | `bootdelay` 0 | `bootdelay` 3 |
|---|---:|---:|
| Chromium, the vendor's loop | 2.6 to 3.8 s | 61.2 to 63.1 s |
| Chromium, now | 1.4 to 2.5 s | 1.6 to 1.7 s |
| Firefox, now | 1.4 to 2.6 s | 1.7 to 2.0 s |

Two or three starts each on one rented computer, with the emulator of v1.1.1. The
page skips the time in which the processor sleeps until Klipper is ready, so the
3 s pass on the printer's clock and hardly on the visitor's. Three starts each in
turns in Chromium, from power on to "The printer is ready": 1:46, 1:46 and 1:48
with 0, and 1:49, 1:49 and 1:46 with 3. The native emulator with
`shift=0,sleep=on,align=on` waits in real time: 3.5 s from the question to the
kernel.

### Console

The vendor's U-Boot waits for an empty transmitter before each character, by
reading the UART's status about 7,000 times. An emulator pays for each of these
reads. Ours fills the 256 bytes of the FIFO and then sleeps until the UART's own
interrupt says that it is empty. The interrupt is masked in the CPU at that moment;
on ARM that delays the handler and not the wake-up, so it works on a real processor
too. Where interrupts are off, and in the loader, a short loop runs between the
reads. The FIFO is drained before the kernel starts.

| 5.2.0, native | before | now |
|---|---:|---:|
| Device reads before the kernel | 26.2 million | 1.75 million |
| Real time to the kernel, `shift=0,sleep=on,align=on` | 8.5 to 8.8 s | 1.8 s |
| Real time to login, same options | 23.7 to 24.1 s | 16.9 to 18.0 s |
| Clock of U-Boot at "Starting kernel" | 0.366 s | 0.328 s |

Three starts each in turns on a rented computer. 1.1 of the 1.75 million reads are
OP-TEE's own messages, whose bytes are fixed. The text on the console is the same
except for the durations in two lines "bytes read in".

### Reserved memory

U-Boot adds two entries to the device tree that Linux gets: the tree itself and
the picture on the display. The regions of the secure firmware are in
`sunxi.dtb`. The tuning tool refuses a tree with another entry in that range,
with "The live RAM reservations differ". `CONFIG_SUNXI_MALLOC_LEN` is set to
`0x369b000` so the 1,536,000 B boot logo buffer lands at `0x448ee000`
(`/memreserve/ 0x448ee000 0x177000`, `disp_reserve=1536000,0x448ee000`,
`boot_fb0="448ee000,..."`), matching the stock U-Boot and accepted by Forge-X's
`t113-profilectl` RAM check.

## Licences

`licences.ts` runs at the end of each build. It takes the source files from the
debug information of the linked U-Boot, and the headers and other files that they
include from the compiler's dependency files. It ends the build when one of the
files above is among them, or when a file has a notice that the script does not know.

- Files without a notice of their own are under GPL-2.0 by
  `Licenses/README`. In a separate comparison, 82 of the 84 such files had
  the content of upstream U-Boot v2018.05. The other two, `lib/vsprintf.c` and
  `include/exports.h`, are upstream files with changes.
- No prebuilt object is linked, libgcc neither.
- Publishing the binary needs its source next to it: the cut archive below and
  `tools/bootchain/own/`.
- `optee-licences.ts` does the same for OP-TEE. Its files are under BSD-2-Clause,
  BSD-3-Clause, Apache-2.0, ISC, MIT-CMU, in the public domain (`bget.c`) and, for the division routines in the standby
  program, GPL-2.0-or-later. Each keeps its own.
- OP-TEE has the public half of the test key `keys/default_ta.pem` of optee_os in
  it, as the printer's has. The private half is public too.

Checked in the source files, not legal advice.

## Source archive

`uboot-src.zip` (`d4233e9c`) must not be published as it is. `source.ts` makes
`u-boot-2018.05-fc662c13f3fd-cut.tar.bz2` (`d5d15089`) from it, and `build.sh`
builds from that. If the cut archive is not in the cache, `build.sh` makes it;
with it, the original is not needed. The same input gives the same bytes (Python
3.12 and 3.14). `source-removed.tsv` names what goes and why; `REMOVED.tsv` in
the archive lists all 256 files with size and SHA-256. All other files are
unchanged.

| Left out | Why |
|---|---|
| 6 Allwinner libraries, libgcc objects, 6 binman test programs | prebuilt, no source |
| `lib/openssl`, `drivers/smc/smc_helps.S`, `cmd/sunxi_dma.c` | licence unclear |
| `rtl8363_nb` (driver and headers), `cmd/rtl8363.c` | Realtek: "only under an authorized license" |
| `arch/x86/dts/microcode` | Intel microcode as numbers, no reverse engineering |
| `xhci-rcar-r8a779x_usb3_v3.h`, `r8152_fw.c`, `MCD_tasks.c` | firmware of Renesas, Realtek and Freescale as numbers |
| 25 files marked `SPDX: Intel` | the archive has no text of that licence |
| `configs.tar`, key files, fonts, pictures, `tools/logos` | binary or logo, not used |

`sunxi_challenge.c` was never in the archive; only the vendor's Makefile names
it. `drivers/net/Kconfig` read a file of the Realtek driver, so `u-boot.patch`
removes that line.

How the 13,734 files were searched:

- **Binaries under any name:** by content, every file with control characters.
  40 files.
- **Notices:** the phrases of `NOTICE` in `source.ts`, such as "proprietary software of", "authorized license
  from" and "not be distributed", on the text without comment marks and line
  breaks. With the binaries 155 files. Seven matches in the cut archive do not
  restrict the file; `source.ts` names them with the reason. 21 files that are
  not UTF-8 were searched for Chinese notices: none.
- **Firmware as numbers:** 704 number tables in C, header and device tree files,
  decoded to bytes and read by entropy and by name. 649 remain: checksum and
  cipher tables, display, pin and clock tables, logos under the GPL.

The first two run in `source.ts` each time; it writes nothing if one finds a
file that the table does not name. `tests/bootchain/source.test.ts` has the
control: the known files are found in the original, and planted samples too. The
number tables were searched once, by a script that is not in this repository,
with the 15 Intel microcode files as control; firmware in a small table or in
another form can be missed.
`source.ts --find ARCHIVE` lists the matches. `hdmi2/hdmi_core/api/hdcp.c` has
number constants under a GPL-2.0 notice and stays.

`optee-source.ts` makes `optee-3.7.0-ad5m-decomp-ae6640a3.tar.bz2` (`74ab4d36`,
4,610,345 bytes): optee_os as released and unpacked, and the 122 files of
`ad5m-decomp` that the build uses. It runs the same searches for binaries and
notices. The build works from this archive alone, plus the compiler.

## Checks

`bun test tests/bootchain/bootchain.test.ts -t "our boot chain"` with `AD5M_DISK` and `AD5M_OWN_AREA`
compares the logo on the screen with `bootlogo.bmp`, boots to login, reboots to a
second login, stops U-Boot with an early key, lets the watchdog bite and powers off.
It takes areas with and without OP-TEE.
