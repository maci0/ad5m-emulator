# Publishable boot path

`tools/bootchain/own/build.sh OUT` builds a boot area without any file whose
licence is unclear: our own loader and environment, and U-Boot from the GPL
source the stock one was built from. No vendor file is read. `OUT` has the
layout of `tools/bootchain/build.sh` (`boot-area.bin`, `env.bin`,
`layout.json`), so `tools/image/build_disk.py --boot-area OUT` takes both. It
also gets `licences.md`; the committed copy is
[bootchain-own-licences.md](bootchain-own-licences.md).

The page can use it for the image it builds. A full image that a visitor brings
keeps its own `boot0`, OP-TEE and U-Boot, and the machine treats it as before.

| Stage | Read from | Console text |
|---|---|---|
| boot ROM model | sector 16, else 256 | none |
| loader | package at sector 32800, else 24576 | `ad5m-emulator loader` |
| U-Boot | in the package; environment p2 or p3 | `U-Boot 2018.05` |
| logo | stock `bootlogo.bmp` in p1 | `LCD open finish` |
| kernel | stock `uImage` and `sunxi.dtb` in p1 | `Starting kernel` |

## Loader

`loader.c` and `start.S`, about 1.5 KB. It sets up UART3, gives the DRAM
controller its start command, reads the package from the eMMC by CPU access,
checks its sum, copies U-Boot to its address and jumps. Its sources are named in
the file; nothing comes from `lib-dram/` or from the other files without a clear
licence.

**It works only in the emulator.** It programs no DRAM timing. A real board
would not get past it.

## PSCI

Linux needs PSCI to start CPU 1 and to reboot. QEMU answers it. The other
choice was upstream OP-TEE with a T113 platform.

- QEMU has the PSCI code and direct boot uses it already. The change is one
  file, `t113-brom.c`, 78 lines added.
- OP-TEE has no T113 platform. It would need one for the GIC, CPU power, the
  watchdog and the memory split, and one more binary to publish. The stock
  kernel uses nothing else of it.

The loader carries the text `ad5m-qemu-fw` at offset 0x30 of its header, which
the eGON format leaves unused. For an image with that text the boot ROM model
acts as the secure firmware: non-secure start, interrupts non-secure, PSCI by
SMC. Without it the start stays secure and QEMU answers no PSCI call. The choice
is made again at every reset.

What this path does not show: OP-TEE's messages, its watchdog reset, and the
secure state.

## U-Boot

`CamelShoko/longan-t113-u-boot-2018` at `fc662c13`, with `u-boot.patch`,
`u-boot.config` and our device tree `ad5m.dts`.

| Left out | Used by | Instead |
|---|---|---|
| `lib/openssl` | signature checks of secure boot (`sunxi_verify_os`, `sunxi_verify_embed_signature`, `sunxi_verify_rotpk_hash`, `sunxi_certif_verify_itself`) | nothing; `CONFIG_SUNXI_SECURE_BOOT` is off. With the emulator's fuse value (`secure enable bit: 0`) the stock U-Boot skips the kernel check too; a printer's fuse was not read |
| `drivers/smc/smc_helps.S` | calls into OP-TEE (`sunxi_smc_call_optee`, `smc_tee_*`), secure storage, key box | nothing; there is no OP-TEE. `arm_smccc_smc` for the rest is U-Boot's own `smccc-call.S` |
| `cmd/sunxi_dma.c` | the test command `sunxi_dma` | nothing |
| `board/sunxi/sunxi_challenge.c` | a pointer in the U-Boot header | the field is zero; the loader does not read it |

The patch also:

- compiles the write, verify and erase code of the flashing mode only with that
  mode (`cmd/sunxi_flash.c`, `sdmmc.c`),
- makes `bootm KERNEL - FDT` use the device tree it is given. The vendor's
  `bootm` ignores that argument and passes U-Boot's own copy. The stock
  environment works because it loads `sunxi.dtb` over that copy, at an address
  that fits one build only,
- copies `boot_disp` and `boot_fb0` into that tree. `sunxi.dtb` has the
  framebuffer address of the stock U-Boot in it. The kernel frees that memory
  after it took over the logo, and with the wrong address it reports
  `Bad page state`.

Commands that disappear, compared with the U-Boot of April 2025: `bootr`,
`chpart`, `efex`, `fastboot`, `memtester`, `mtdparts`, `pbread`, `pst`,
`screen_char`, `set_working_fdt`, `sprite_test`, `sunxi_dma`, `sunxi_so`,
`timer_test`, `timer_test1`, `ubi`, `ubifsload`, `ubifsls`, `ubifsmount`,
`ubifsumount`, `uburn`, and `sunxi_flash write`. 53 of 74 remain. So there is
no flashing over USB and no NAND.

`env.txt` is ours. It has the kernel arguments that the stock kernel and root
file system need, and loads kernel and tree from p1 by name.

## Licences

`licences.py` runs at the end of each build. It takes the source files from the
debug information of the linked U-Boot and the headers from the compiler's
dependency files, and ends the build when one of the files above is among them.

- Files without a notice of their own are under GPL-2.0 by
  `Licenses/README`. In a separate comparison, 82 of the 84 such files had
  the content of upstream U-Boot v2018.05. The other two, `lib/vsprintf.c` and
  `include/exports.h`, are upstream files with changes.
- No prebuilt object is linked, libgcc neither. The source archive itself holds
  some that this build never reads: Allwinner's `libnand-sun50iw3p1`,
  `libnand-sun8iw7p1`, `libnand-sun8iw15p1`, `libnand-sun8iw18p1`,
  `libhdmi_sun50iw1` and `libhdmi_sun8iw11`, objects of libgcc in
  `arch/arm/lib/soft_fp_from_gcc/`, and six small test programs of binman. It
  must not be published unchanged; a cut archive takes its place.
- Publishing the binary needs its source next to it: the U-Boot archive named
  in `tools/bootchain/sources.tsv`, cut as said above, and `tools/bootchain/own/`.

Checked in the source files, not legal advice.

## Checks

`tests/bootchain/test_bootchain.py OwnBoot` with `AD5M_DISK` and `AD5M_OWN_AREA`
compares the logo on the screen with `bootlogo.bmp`, boots to login, and reboots
to a second login.
