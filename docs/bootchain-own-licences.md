# Source files of the published boot area

Written by `tools/bootchain/own/licences.py` during the build. The U-Boot
files are links to the unchanged source at commit `fc662c13f3fd`; the
changes are in `u-boot.patch`.

| Licence | Sources | Headers and other included files |
|---|---|---|
| GPL-2.0+ | 137 | 186 |
| GPL-2.0 | 62 | 101 |
| GPL-2.0, no notice in the file | 18 | 66 |
| GPL-2.0-or-later | 7 | 13 |
| Zlib | 2 | 10 |
| GPL-2.0-or-later OR BSD-2-Clause | 0 | 11 |
| eCos-2.0 | 2 | 2 |
| BSD-2-Clause | 1 | 3 |
| public domain | 0 | 3 |
| LGPL-2.1+ | 1 | 1 |
| GPL-2.0+ OR BSD-2-Clause | 2 | 0 |
| LGPL-2.1-or-later | 1 | 1 |
| Beerware | 1 | 1 |
| BSD | 0 | 1 |
| BSD-3-Clause | 0 | 1 |
| GPL-2.0 OR IBM-pibs | 0 | 1 |
| LGPL-2.1 | 0 | 1 |

## Ours

| File | Licence |
|---|---|
| [loader.c](../tools/bootchain/own/loader.c) | GPL-2.0-or-later |
| [loader.ld](../tools/bootchain/own/loader.ld) | GPL-2.0-or-later |
| [start.S](../tools/bootchain/own/start.S) | GPL-2.0-or-later |
| [ad5m.dts](../tools/bootchain/own/ad5m.dts) | GPL-2.0-or-later |
| [env.txt](../tools/bootchain/own/env.txt) | GPL-2.0-or-later |
| [u-boot.patch](../tools/bootchain/own/u-boot.patch) | GPL-2.0, changes to U-Boot |

## U-Boot sources

| File | Licence |
|---|---|
| [arch/arm/cpu/armv7/cache_v7.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/cpu/armv7/cache_v7.c) | GPL-2.0+ |
| [arch/arm/cpu/armv7/cache_v7_asm.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/cpu/armv7/cache_v7_asm.S) | GPL-2.0+ |
| [arch/arm/cpu/armv7/cp15.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/cpu/armv7/cp15.c) | GPL-2.0+ |
| [arch/arm/cpu/armv7/cpu.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/cpu/armv7/cpu.c) | GPL-2.0+ |
| [arch/arm/cpu/armv7/lowlevel_init.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/cpu/armv7/lowlevel_init.S) | GPL-2.0+ |
| [arch/arm/cpu/armv7/smccc-call.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/cpu/armv7/smccc-call.S) | GPL-2.0 |
| [arch/arm/cpu/armv7/spare_head.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/cpu/armv7/spare_head.c) | GPL-2.0-or-later |
| [arch/arm/cpu/armv7/start.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/cpu/armv7/start.S) | GPL-2.0+ |
| [arch/arm/cpu/armv7/sunxi/timer.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/cpu/armv7/sunxi/timer.c) | GPL-2.0+ |
| [arch/arm/cpu/armv7/syslib.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/cpu/armv7/syslib.c) | GPL-2.0+ |
| [arch/arm/lib/bootm-fdt.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/bootm-fdt.c) | GPL-2.0+ |
| [arch/arm/lib/bootm.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/bootm.c) | GPL-2.0+ |
| [arch/arm/lib/cache-cp15.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/cache-cp15.c) | GPL-2.0+ |
| [arch/arm/lib/cache.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/cache.c) | GPL-2.0+ |
| [arch/arm/lib/crt0.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/crt0.S) | GPL-2.0+ |
| [arch/arm/lib/div0.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/div0.c) | GPL-2.0+ |
| [arch/arm/lib/interrupts.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/interrupts.c) | GPL-2.0+ |
| [arch/arm/lib/lib1funcs.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/lib1funcs.S) | GPL-2.0+ |
| [arch/arm/lib/memcpy.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/memcpy.S) | GPL-2.0 |
| [arch/arm/lib/memset.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/memset.S) | GPL-2.0 |
| [arch/arm/lib/psci-dt.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/psci-dt.c) | GPL-2.0+ |
| [arch/arm/lib/relocate.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/relocate.S) | GPL-2.0+ |
| [arch/arm/lib/reset.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/reset.c) | GPL-2.0+ |
| [arch/arm/lib/sections.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/sections.c) | GPL-2.0+ |
| [arch/arm/lib/setjmp.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/setjmp.S) | GPL-2.0+ |
| [arch/arm/lib/stack.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/stack.c) | GPL-2.0+ |
| [arch/arm/lib/uldivmod.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/uldivmod.S) | GPL-2.0 |
| [arch/arm/lib/vectors.S](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/lib/vectors.S) | GPL-2.0+ |
| [arch/arm/mach-sunxi/board.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/mach-sunxi/board.c) | GPL-2.0+ |
| [arch/arm/mach-sunxi/clock.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/mach-sunxi/clock.c) | GPL-2.0+ |
| [arch/arm/mach-sunxi/clock_sun8iw20.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/mach-sunxi/clock_sun8iw20.c) | GPL-2.0+ |
| [arch/arm/mach-sunxi/cpu_info.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/mach-sunxi/cpu_info.c) | GPL-2.0+ |
| [arch/arm/mach-sunxi/gic.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/mach-sunxi/gic.c) | GPL-2.0-or-later |
| [arch/arm/mach-sunxi/pinmux.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/mach-sunxi/pinmux.c) | GPL-2.0+ |
| [arch/arm/mach-sunxi/rsb.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/mach-sunxi/rsb.c) | GPL-2.0+ |
| [arch/arm/mach-sunxi/rtc.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/mach-sunxi/rtc.c) | GPL-2.0+ |
| [board/sunxi/board.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/board/sunxi/board.c) | GPL-2.0+ |
| [board/sunxi/board_common.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/board/sunxi/board_common.c) | GPL-2.0+ |
| [board/sunxi/board_helper.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/board/sunxi/board_helper.c) | GPL-2.0+ |
| [board/sunxi/sunxi_bootargs.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/board/sunxi/sunxi_bootargs.c) | GPL-2.0+ |
| [board/sunxi/sys_config.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/board/sunxi/sys_config.c) | GPL-2.0-or-later |
| [board/sunxi/sys_partition.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/board/sunxi/sys_partition.c) | GPL-2.0+ |
| [cmd/bdinfo.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/bdinfo.c) | GPL-2.0+ |
| [cmd/blk_common.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/blk_common.c) | GPL-2.0+ |
| [cmd/boot.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/boot.c) | GPL-2.0+ |
| [cmd/bootm.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/bootm.c) | GPL-2.0+ |
| [cmd/console.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/console.c) | GPL-2.0+ |
| [cmd/echo.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/echo.c) | GPL-2.0+ |
| [cmd/fat.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/fat.c) | GPL-2.0+ |
| [cmd/fdt.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/fdt.c) | GPL-2.0+ |
| [cmd/flash.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/flash.c) | GPL-2.0+ |
| [cmd/gpt.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/gpt.c) | GPL-2.0+ |
| [cmd/help.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/help.c) | GPL-2.0+ |
| [cmd/itest.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/itest.c) | GPL-2.0+ |
| [cmd/load.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/load.c) | GPL-2.0+ |
| [cmd/mem.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/mem.c) | GPL-2.0+ |
| [cmd/misc.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/misc.c) | GPL-2.0+ |
| [cmd/mmc.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/mmc.c) | GPL-2.0+ |
| [cmd/nvedit.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/nvedit.c) | GPL-2.0+ |
| [cmd/part.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/part.c) | GPL-2.0+ |
| [cmd/pcmcia.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/pcmcia.c) | GPL-2.0+ |
| [cmd/setexpr.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/setexpr.c) | GPL-2.0+ |
| [cmd/source.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/source.c) | GPL-2.0+ |
| [cmd/sunxi_bootr.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/sunxi_bootr.c) | GPL-2.0+ |
| [cmd/sunxi_flash.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/sunxi_flash.c) | GPL-2.0+ |
| [cmd/version.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/cmd/version.c) | GPL-2.0+ |
| [common/autoboot.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/autoboot.c) | GPL-2.0+ |
| [common/board_f.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/board_f.c) | GPL-2.0+ |
| [common/board_info.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/board_info.c) | GPL-2.0+ |
| [common/board_r.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/board_r.c) | GPL-2.0+ |
| [common/bootm.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/bootm.c) | GPL-2.0+ |
| [common/bootm_os.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/bootm_os.c) | GPL-2.0+ |
| [common/cli.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/cli.c) | GPL-2.0+ |
| [common/cli_readline.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/cli_readline.c) | GPL-2.0+ |
| [common/cli_simple.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/cli_simple.c) | GPL-2.0+ |
| [common/command.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/command.c) | GPL-2.0+ |
| [common/console.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/console.c) | GPL-2.0+ |
| [common/dlmalloc.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/dlmalloc.c) | GPL-2.0+ |
| [common/exports.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/exports.c) | GPL-2.0, no notice in the file |
| [common/fdt_support.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/fdt_support.c) | GPL-2.0+ |
| [common/hash.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/hash.c) | GPL-2.0+ |
| [common/image-android.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/image-android.c) | GPL-2.0+ |
| [common/image-fdt.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/image-fdt.c) | GPL-2.0+ |
| [common/image.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/image.c) | GPL-2.0+ |
| [common/init/board_init.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/init/board_init.c) | GPL-2.0+ |
| [common/iomux.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/iomux.c) | GPL-2.0+ |
| [common/main.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/main.c) | GPL-2.0+ |
| [common/memsize.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/memsize.c) | GPL-2.0+ |
| [common/s_record.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/s_record.c) | GPL-2.0+ |
| [common/splash.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/splash.c) | GPL-2.0-or-later |
| [common/stdio.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/stdio.c) | GPL-2.0+ |
| [common/xyzModem.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/common/xyzModem.c) | eCos-2.0 |
| [disk/part.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/disk/part.c) | GPL-2.0+ |
| [disk/part_dos.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/disk/part_dos.c) | GPL-2.0+ |
| [disk/part_efi.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/disk/part_efi.c) | GPL-2.0+ |
| [drivers/block/blk_legacy.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/block/blk_legacy.c) | GPL-2.0+ |
| [drivers/clk/sunxi/clk-sun8iw20.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/clk/sunxi/clk-sun8iw20.c) | GPL-2.0 |
| [drivers/clk/sunxi/clk.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/clk/sunxi/clk.c) | GPL-2.0-or-later |
| [drivers/clk/sunxi/clk_factor.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/clk/sunxi/clk_factor.c) | GPL-2.0 |
| [drivers/clk/sunxi/clk_fixed_factor.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/clk/sunxi/clk_fixed_factor.c) | GPL-2.0+ |
| [drivers/clk/sunxi/clk_fixed_rate.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/clk/sunxi/clk_fixed_rate.c) | GPL-2.0 |
| [drivers/clk/sunxi/clk_periph.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/clk/sunxi/clk_periph.c) | GPL-2.0 |
| [drivers/crypto/fsl/sec.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/crypto/fsl/sec.c) | GPL-2.0+ |
| [drivers/dma/sunxi_dma.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/dma/sunxi_dma.c) | GPL-2.0-or-later |
| [drivers/input/input.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/input/input.c) | GPL-2.0+ |
| [drivers/input/key_matrix.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/input/key_matrix.c) | GPL-2.0+ |
| [drivers/mmc/host/sunxi_mmc_host_common.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/host/sunxi_mmc_host_common.c) | GPL-2.0+ |
| [drivers/mmc/host/sunxi_mmc_host_tm0.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/host/sunxi_mmc_host_tm0.c) | GPL-2.0+ |
| [drivers/mmc/host/sunxi_mmc_host_tm1.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/host/sunxi_mmc_host_tm1.c) | GPL-2.0+ |
| [drivers/mmc/host/sunxi_mmc_host_tm4.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/host/sunxi_mmc_host_tm4.c) | GPL-2.0+ |
| [drivers/mmc/host/sunxi_mmc_host_tm5.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/host/sunxi_mmc_host_tm5.c) | GPL-2.0+ |
| [drivers/mmc/mmc.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/mmc.c) | GPL-2.0+ |
| [drivers/mmc/mmc_legacy.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/mmc_legacy.c) | GPL-2.0+ |
| [drivers/mmc/mmc_write.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/mmc_write.c) | GPL-2.0+ |
| [drivers/mmc/sunxi_mmc.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/sunxi_mmc.c) | GPL-2.0+ |
| [drivers/mmc/sunxi_mmc_interface.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/sunxi_mmc_interface.c) | GPL-2.0+ |
| [drivers/mmc/sunxi_mmc_tuning.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/sunxi_mmc_tuning.c) | GPL-2.0+ |
| [drivers/pwm/sunxi_pwm.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/pwm/sunxi_pwm.c) | GPL-2.0-or-later |
| [drivers/rtc/date.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/rtc/date.c) | GPL-2.0+ |
| [drivers/serial/ns16550.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/serial/ns16550.c) | GPL-2.0, no notice in the file |
| [drivers/serial/serial.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/serial/serial.c) | GPL-2.0+ |
| [drivers/serial/serial_ns16550.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/serial/serial_ns16550.c) | GPL-2.0+ |
| [drivers/sunxi_crypto/sunxi_efuse.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/sunxi_crypto/sunxi_efuse.c) | GPL-2.0+ |
| [drivers/sunxi_flash/mmc/sdmmc.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/sunxi_flash/mmc/sdmmc.c) | GPL-2.0+ |
| [drivers/sunxi_flash/sunxi_flash.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/sunxi_flash/sunxi_flash.c) | GPL-2.0+ |
| [drivers/video/sunxi/bootGUI/boot_gui.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/boot_gui.c) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/canvas_utils.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/canvas_utils.c) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/dev_manage.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/dev_manage.c) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/fb_con.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/fb_con.c) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/grallocator.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/grallocator.c) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/hdmi_manage.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/hdmi_manage.c) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/video_hal.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/video_hal.c) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/video_misc_hal.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/video_misc_hal.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_capture.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_capture.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_device.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_device.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_display.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_display.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_edp.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_edp.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_features.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_features.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_hdmi.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_hdmi.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_lcd.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_lcd.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_manager.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_manager.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_private.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_private.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_smart_backlight.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_smart_backlight.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_tv.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_tv.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_vdevice.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_vdevice.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_vga.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_vga.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x//de_dsi.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x//de_dsi.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x//de_feat.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x//de_feat.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_ase.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_ase.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_bws.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_bws.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_ccsc.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_ccsc.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_clock.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_clock.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_dcsc.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_dcsc.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_enhance.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_enhance.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_fcc.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_fcc.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_fce.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_fce.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_gsu.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_gsu.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_hal.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_hal.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_lcd_sun50iw10.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_lcd_sun50iw10.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_lti.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_lti.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_peak.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_peak.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_rtmx.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_rtmx.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_scaler_table.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_scaler_table.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_smbl.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_smbl.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_vep_table.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_vep_table.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_vsu.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_vsu.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_wb.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_wb.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/disp_al.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/disp_al.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/dev_disp.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/dev_disp.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/disp_sys_intf.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/disp_sys_intf.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/lcd/default_panel.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/lcd/default_panel.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/lcd/lcd_source.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/lcd/lcd_source.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/lcd/panels.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/lcd/panels.c) | GPL-2.0 |
| [drivers/video/sunxi/logo_display/cmd_sunxi_bmp.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/logo_display/cmd_sunxi_bmp.c) | GPL-2.0 |
| [env/attr.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/env/attr.c) | GPL-2.0+ |
| [env/callback.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/env/callback.c) | GPL-2.0+ |
| [env/common.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/env/common.c) | GPL-2.0+ |
| [env/env.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/env/env.c) | GPL-2.0+ |
| [env/flags.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/env/flags.c) | GPL-2.0+ |
| [env/sunxi_flash.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/env/sunxi_flash.c) | GPL-2.0+ |
| [fs/fat/fat_write.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/fs/fat/fat_write.c) | GPL-2.0+ |
| [fs/fs.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/fs/fs.c) | GPL-2.0 |
| [fs/fs_internal.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/fs/fs_internal.c) | GPL-2.0 |
| [lib/charset.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/charset.c) | GPL-2.0+ |
| [lib/crc16.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/crc16.c) | eCos-2.0 |
| [lib/crc32.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/crc32.c) | Zlib |
| [lib/crc7.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/crc7.c) | GPL-2.0 |
| [lib/crc8.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/crc8.c) | GPL-2.0+ |
| [lib/ctype.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/ctype.c) | GPL-2.0+ |
| [lib/display_options.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/display_options.c) | GPL-2.0+ |
| [lib/div64.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/div64.c) | GPL-2.0, no notice in the file |
| [lib/errno.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/errno.c) | GPL-2.0, no notice in the file |
| [lib/fdtdec.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/fdtdec.c) | GPL-2.0+ |
| [lib/fdtdec_common.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/fdtdec_common.c) | GPL-2.0+ |
| [lib/gunzip.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/gunzip.c) | GPL-2.0+ |
| [lib/hang.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/hang.c) | GPL-2.0+ |
| [lib/hashtable.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/hashtable.c) | LGPL-2.1+ |
| [lib/hexdump.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/hexdump.c) | GPL-2.0+ |
| [lib/initcall.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/initcall.c) | GPL-2.0+ |
| [lib/ldiv.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/ldiv.c) | GPL-2.0+ |
| [lib/libfdt/fdt.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/libfdt/fdt.c) | GPL-2.0, no notice in the file |
| [lib/libfdt/fdt_addresses.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/libfdt/fdt_addresses.c) | GPL-2.0, no notice in the file |
| [lib/libfdt/fdt_empty_tree.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/libfdt/fdt_empty_tree.c) | GPL-2.0, no notice in the file |
| [lib/libfdt/fdt_overlay.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/libfdt/fdt_overlay.c) | GPL-2.0, no notice in the file |
| [lib/libfdt/fdt_region.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/libfdt/fdt_region.c) | GPL-2.0+ OR BSD-2-Clause |
| [lib/libfdt/fdt_ro.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/libfdt/fdt_ro.c) | GPL-2.0+ OR BSD-2-Clause |
| [lib/libfdt/fdt_rw.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/libfdt/fdt_rw.c) | GPL-2.0, no notice in the file |
| [lib/libfdt/fdt_strerror.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/libfdt/fdt_strerror.c) | GPL-2.0, no notice in the file |
| [lib/libfdt/fdt_sw.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/libfdt/fdt_sw.c) | GPL-2.0, no notice in the file |
| [lib/libfdt/fdt_wip.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/libfdt/fdt_wip.c) | GPL-2.0, no notice in the file |
| [lib/linux_compat.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/linux_compat.c) | GPL-2.0, no notice in the file |
| [lib/linux_string.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/linux_string.c) | GPL-2.0, no notice in the file |
| [lib/list_sort.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/list_sort.c) | GPL-2.0, no notice in the file |
| [lib/lmb.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/lmb.c) | GPL-2.0+ |
| [lib/membuff.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/membuff.c) | GPL-2.0+ |
| [lib/net_utils.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/net_utils.c) | GPL-2.0+ |
| [lib/panic.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/panic.c) | GPL-2.0, no notice in the file |
| [lib/qsort.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/qsort.c) | LGPL-2.1-or-later |
| [lib/rand.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/rand.c) | GPL-2.0+ |
| [lib/rc4.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/rc4.c) | GPL-2.0+ |
| [lib/slre.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/slre.c) | Beerware |
| [lib/string.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/string.c) | GPL-2.0, no notice in the file |
| [lib/strmhz.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/strmhz.c) | GPL-2.0+ |
| [lib/strto.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/strto.c) | GPL-2.0+ |
| [lib/tables_csum.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/tables_csum.c) | GPL-2.0+ |
| [lib/time.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/time.c) | GPL-2.0+ |
| [lib/uuid.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/uuid.c) | GPL-2.0+ |
| [lib/vsprintf.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/vsprintf.c) | GPL-2.0, no notice in the file |
| [lib/zlib/zlib.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/zlib.c) | Zlib |
| [net/arp.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/arp.c) | GPL-2.0 |
| [net/checksum.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/checksum.c) | BSD-2-Clause |
| [net/eth_common.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/eth_common.c) | GPL-2.0+ |
| [net/eth_legacy.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/eth_legacy.c) | GPL-2.0+ |
| [net/net.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/net.c) | GPL-2.0 |

## U-Boot headers and other included files

| File | Licence |
|---|---|
| [arch/arm/include/asm/arch-sunxi/clock.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/clock.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/clock_sun8iw20.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/clock_sun8iw20.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/cpu.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/cpu.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/cpu_ncat_v2.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/cpu_ncat_v2.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/display.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/display.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/dma.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/dma.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/dram.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/dram.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/efuse.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/efuse.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/gic.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/gic.h) | GPL-2.0-or-later |
| [arch/arm/include/asm/arch-sunxi/gpio.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/gpio.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/gtbus.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/gtbus.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/mmc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/mmc.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/prcm.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/prcm.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/pwm.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/pwm.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/rsb.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/rsb.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/rtc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/rtc.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/sid_sun8iw20.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/sid_sun8iw20.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/spl.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/spl.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/sys_proto.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/sys_proto.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/timer.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/timer.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/tzpc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/tzpc.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/usb_phy.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/usb_phy.h) | GPL-2.0+ |
| [arch/arm/include/asm/arch-sunxi/watchdog.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/arch-sunxi/watchdog.h) | GPL-2.0+ |
| [arch/arm/include/asm/armv7.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/armv7.h) | GPL-2.0+ |
| [arch/arm/include/asm/assembler.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/assembler.h) | GPL-2.0 |
| [arch/arm/include/asm/barriers.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/barriers.h) | GPL-2.0+ |
| [arch/arm/include/asm/bitops.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/bitops.h) | GPL-2.0, no notice in the file |
| [arch/arm/include/asm/bootm.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/bootm.h) | GPL-2.0+ |
| [arch/arm/include/asm/byteorder.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/byteorder.h) | GPL-2.0, no notice in the file |
| [arch/arm/include/asm/cache.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/cache.h) | GPL-2.0+ |
| [arch/arm/include/asm/global_data.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/global_data.h) | GPL-2.0+ |
| [arch/arm/include/asm/gpio.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/gpio.h) | GPL-2.0, no notice in the file |
| [arch/arm/include/asm/io.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/io.h) | GPL-2.0 |
| [arch/arm/include/asm/linkage.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/linkage.h) | GPL-2.0, no notice in the file |
| [arch/arm/include/asm/memory.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/memory.h) | GPL-2.0 |
| [arch/arm/include/asm/opcodes-sec.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/opcodes-sec.h) | GPL-2.0 |
| [arch/arm/include/asm/opcodes-virt.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/opcodes-virt.h) | GPL-2.0+ |
| [arch/arm/include/asm/opcodes.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/opcodes.h) | GPL-2.0 |
| [arch/arm/include/asm/posix_types.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/posix_types.h) | GPL-2.0 |
| [arch/arm/include/asm/proc-armv/ptrace.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/proc-armv/ptrace.h) | GPL-2.0 |
| [arch/arm/include/asm/proc-armv/system.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/proc-armv/system.h) | GPL-2.0 |
| [arch/arm/include/asm/psci.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/psci.h) | GPL-2.0 |
| [arch/arm/include/asm/ptrace.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/ptrace.h) | GPL-2.0, no notice in the file |
| [arch/arm/include/asm/sections.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/sections.h) | GPL-2.0+ |
| [arch/arm/include/asm/secure.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/secure.h) | GPL-2.0, no notice in the file |
| [arch/arm/include/asm/setup.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/setup.h) | GPL-2.0 |
| [arch/arm/include/asm/spin_table.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/spin_table.h) | GPL-2.0+ |
| [arch/arm/include/asm/spl.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/spl.h) | GPL-2.0+ |
| [arch/arm/include/asm/string.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/string.h) | GPL-2.0, no notice in the file |
| [arch/arm/include/asm/system.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/system.h) | GPL-2.0, no notice in the file |
| [arch/arm/include/asm/types.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/types.h) | GPL-2.0, no notice in the file |
| [arch/arm/include/asm/u-boot-arm.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/u-boot-arm.h) | GPL-2.0+ |
| [arch/arm/include/asm/u-boot.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/u-boot.h) | GPL-2.0+ |
| [arch/arm/include/asm/unaligned.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/unaligned.h) | GPL-2.0, no notice in the file |
| [arch/arm/include/asm/unified.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/unified.h) | GPL-2.0 |
| [arch/arm/include/asm/utils.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/arch/arm/include/asm/utils.h) | GPL-2.0+ |
| [board/sunxi/board_helper.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/board/sunxi/board_helper.h) | GPL-2.0+ |
| [board/sunxi/sunxi_serial.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/board/sunxi/sunxi_serial.h) | GPL-2.0 |
| [disk/part_dos.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/disk/part_dos.h) | GPL-2.0+ |
| [drivers/clk/sunxi/clk-sun8iw20.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/clk/sunxi/clk-sun8iw20.h) | GPL-2.0 |
| [drivers/clk/sunxi/clk-sun8iw20_tbl.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/clk/sunxi/clk-sun8iw20_tbl.c) | GPL-2.0 |
| [drivers/clk/sunxi/clk_factor.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/clk/sunxi/clk_factor.h) | GPL-2.0 |
| [drivers/clk/sunxi/clk_periph.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/clk/sunxi/clk_periph.h) | GPL-2.0 |
| [drivers/mmc/host/sunxi_mmc_host_common.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/host/sunxi_mmc_host_common.h) | GPL-2.0+ |
| [drivers/mmc/host/sunxi_mmc_host_tm0.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/host/sunxi_mmc_host_tm0.h) | GPL-2.0+ |
| [drivers/mmc/host/sunxi_mmc_host_tm1.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/host/sunxi_mmc_host_tm1.h) | GPL-2.0+ |
| [drivers/mmc/host/sunxi_mmc_host_tm4.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/host/sunxi_mmc_host_tm4.h) | GPL-2.0+ |
| [drivers/mmc/host/sunxi_mmc_host_tm5.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/host/sunxi_mmc_host_tm5.h) | GPL-2.0+ |
| [drivers/mmc/mmc_def.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/mmc_def.h) | GPL-2.0+ |
| [drivers/mmc/mmc_private.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/mmc_private.h) | GPL-2.0+ |
| [drivers/mmc/sunxi_mmc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/mmc/sunxi_mmc.h) | GPL-2.0+ |
| [drivers/pwm/sunxi_pwm.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/pwm/sunxi_pwm.h) | GPL-2.0 |
| [drivers/sunxi_flash/flash_interface.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/sunxi_flash/flash_interface.h) | GPL-2.0+ |
| [drivers/video/sunxi/bootGUI/canvas_utils.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/canvas_utils.h) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/de_drv_v3.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/de_drv_v3.h) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/dev_manage.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/dev_manage.h) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/fb_con.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/fb_con.h) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/hdmi_manage.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/hdmi_manage.h) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/video_hal.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/video_hal.h) | GPL-2.0 |
| [drivers/video/sunxi/bootGUI/video_misc_hal.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/bootGUI/video_misc_hal.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/bsp_display.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/bsp_display.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_capture.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_capture.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_device.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_device.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_display.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_display.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_edp.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_edp.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_features.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_features.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_hdmi.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_hdmi.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_lcd.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_lcd.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_manager.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_manager.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_private.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_private.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_smart_backlight.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_smart_backlight.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_tv.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_tv.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_vdevice.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_vdevice.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/disp_vga.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/disp_vga.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/include.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/include.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_ase_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_ase_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_bws_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_bws_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_clock.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_clock.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_csc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_csc.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_csc_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_csc_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_dsi.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_dsi.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_dsi.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_dsi.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_dsi_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_dsi_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_enhance.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_enhance.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_fcc_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_fcc_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_fce_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_fce_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_feat.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_feat.c) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_feat.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_feat.h) | GPL-2.0-or-later |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_gsu_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_gsu_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_hal.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_hal.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_lcd.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_lcd.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_lcd_type_sun50iw10.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_lcd_type_sun50iw10.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_lti_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_lti_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_peak_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_peak_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_rtmx.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_rtmx.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_rtmx_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_rtmx_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_scaler.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_scaler.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_scaler_table.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_scaler_table.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_smbl.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_smbl.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_smbl_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_smbl_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_vep_table.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_vep_table.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_vsu_type.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_vsu_type.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_wb.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/de_wb.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/disp_al.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/de/lowlevel_v2x/disp_al.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/dev_disp.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/dev_disp.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/disp_sys_intf.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/disp_sys_intf.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/lcd/default_panel.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/lcd/default_panel.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/lcd/lcd_source.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/lcd/lcd_source.h) | GPL-2.0 |
| [drivers/video/sunxi/disp2/disp/lcd/panels.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/drivers/video/sunxi/disp2/disp/lcd/panels.h) | GPL-2.0 |
| [fs/fat/fat.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/fs/fat/fat.c) | GPL-2.0+ |
| [include/_exports.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/_exports.h) | GPL-2.0, no notice in the file |
| [include/android_ab.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/android_ab.h) | BSD-2-Clause |
| [include/android_image.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/android_image.h) | BSD-2-Clause |
| [include/android_misc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/android_misc.h) | GPL-2.0-or-later |
| [include/api.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/api.h) | GPL-2.0+ |
| [include/asm-generic/bitops/__ffs.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/asm-generic/bitops/__ffs.h) | GPL-2.0, no notice in the file |
| [include/asm-generic/bitops/__fls.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/asm-generic/bitops/__fls.h) | GPL-2.0, no notice in the file |
| [include/asm-generic/bitops/fls.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/asm-generic/bitops/fls.h) | GPL-2.0, no notice in the file |
| [include/asm-generic/bitops/fls64.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/asm-generic/bitops/fls64.h) | GPL-2.0, no notice in the file |
| [include/asm-generic/bitsperlong.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/asm-generic/bitsperlong.h) | GPL-2.0, no notice in the file |
| [include/asm-generic/global_data.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/asm-generic/global_data.h) | GPL-2.0+ |
| [include/asm-generic/gpio.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/asm-generic/gpio.h) | GPL-2.0+ |
| [include/asm-generic/io.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/asm-generic/io.h) | GPL-2.0+ |
| [include/asm-generic/sections.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/asm-generic/sections.h) | GPL-2.0+ |
| [include/asm-generic/u-boot.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/asm-generic/u-boot.h) | GPL-2.0+ |
| [include/asm-offsets.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/asm-offsets.h) | GPL-2.0, no notice in the file |
| [include/ata.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/ata.h) | GPL-2.0+ |
| [include/autoboot.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/autoboot.h) | GPL-2.0+ |
| [include/axp_pmic.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/axp_pmic.h) | GPL-2.0+ |
| [include/bcd.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/bcd.h) | LGPL-2.1-or-later |
| [include/binman_sym.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/binman_sym.h) | GPL-2.0+ |
| [include/blk.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/blk.h) | GPL-2.0+ |
| [include/bmp_layout.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/bmp_layout.h) | GPL-2.0+ |
| [include/boot_fit.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/boot_fit.h) | GPL-2.0+ |
| [include/boot_gui.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/boot_gui.h) | GPL-2.0 |
| [include/bootm.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/bootm.h) | GPL-2.0+ |
| [include/bootretry.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/bootretry.h) | GPL-2.0+ |
| [include/bootstage.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/bootstage.h) | GPL-2.0+ |
| [include/btrfs.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/btrfs.h) | GPL-2.0+ |
| [include/bzlib.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/bzlib.h) | BSD |
| [include/charset.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/charset.h) | GPL-2.0+ |
| [include/cli.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/cli.h) | GPL-2.0+ |
| [include/cli_hush.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/cli_hush.h) | GPL-2.0+ |
| [include/clk.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/clk.h) | GPL-2.0+ |
| [include/clk/clk.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/clk/clk.h) | GPL-2.0 |
| [include/clk/clk_plat.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/clk/clk_plat.h) | GPL-2.0 |
| [include/command.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/command.h) | GPL-2.0+ |
| [include/common.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/common.h) | GPL-2.0+ |
| [include/compiler.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/compiler.h) | GPL-2.0, no notice in the file |
| [include/configs/sun8iw20p1.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/configs/sun8iw20p1.h) | GPL-2.0+ |
| [include/configs/sunxi-common.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/configs/sunxi-common.h) | GPL-2.0+ |
| [include/console.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/console.h) | GPL-2.0+ |
| [include/cpu.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/cpu.h) | GPL-2.0+ |
| [include/crc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/crc.h) | eCos-2.0 |
| [include/debug_uart.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/debug_uart.h) | GPL-2.0+ |
| [include/display_options.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/display_options.h) | GPL-2.0+ |
| [include/div64.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/div64.h) | GPL-2.0, no notice in the file |
| [include/dm.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm.h) | GPL-2.0+ |
| [include/dm/device-internal.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm/device-internal.h) | GPL-2.0+ |
| [include/dm/device.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm/device.h) | GPL-2.0+ |
| [include/dm/fdtaddr.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm/fdtaddr.h) | GPL-2.0+ |
| [include/dm/of.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm/of.h) | GPL-2.0+ |
| [include/dm/of_extra.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm/of_extra.h) | GPL-2.0+ |
| [include/dm/ofnode.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm/ofnode.h) | GPL-2.0+ |
| [include/dm/platdata.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm/platdata.h) | GPL-2.0+ |
| [include/dm/read.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm/read.h) | GPL-2.0+ |
| [include/dm/root.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm/root.h) | GPL-2.0+ |
| [include/dm/uclass-id.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm/uclass-id.h) | GPL-2.0+ |
| [include/dm/uclass.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/dm/uclass.h) | GPL-2.0+ |
| [include/efi.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/efi.h) | GPL-2.0, no notice in the file |
| [include/efi_api.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/efi_api.h) | GPL-2.0, no notice in the file |
| [include/efi_loader.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/efi_loader.h) | GPL-2.0+ |
| [include/efuse_map.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/efuse_map.h) | GPL-2.0+ |
| [include/elf.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/elf.h) | BSD-3-Clause |
| [include/env_attr.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/env_attr.h) | GPL-2.0+ |
| [include/env_callback.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/env_callback.h) | GPL-2.0+ |
| [include/env_default.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/env_default.h) | GPL-2.0+ |
| [include/env_flags.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/env_flags.h) | GPL-2.0+ |
| [include/environment.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/environment.h) | GPL-2.0+ |
| [include/errno.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/errno.h) | GPL-2.0+ |
| [include/exports.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/exports.h) | GPL-2.0, no notice in the file |
| [include/ext4fs.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/ext4fs.h) | GPL-2.0 |
| [include/ext_common.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/ext_common.h) | GPL-2.0+ |
| [include/fastlogo.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/fastlogo.h) | GPL-2.0 |
| [include/fat.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/fat.h) | GPL-2.0+ |
| [include/fdt.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/fdt.h) | GPL-2.0, no notice in the file |
| [include/fdt_support.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/fdt_support.h) | GPL-2.0+ |
| [include/fdtdec.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/fdtdec.h) | GPL-2.0+ |
| [include/flash.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/flash.h) | GPL-2.0+ |
| [include/fpga.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/fpga.h) | GPL-2.0+ |
| [include/fs.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/fs.h) | GPL-2.0 |
| [include/grallocator.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/grallocator.h) | GPL-2.0 |
| [include/hash.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/hash.h) | GPL-2.0+ |
| [include/hexdump.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/hexdump.h) | GPL-2.0+ |
| [include/hw_sha.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/hw_sha.h) | GPL-2.0+ |
| [include/i2c.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/i2c.h) | GPL-2.0+ |
| [include/ide.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/ide.h) | GPL-2.0+ |
| [include/image.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/image.h) | GPL-2.0+ |
| [include/init.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/init.h) | GPL-2.0+ |
| [include/initcall.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/initcall.h) | GPL-2.0+ |
| [include/input.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/input.h) | GPL-2.0+ |
| [include/inttypes.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/inttypes.h) | GPL-2.0+ |
| [include/iomux.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/iomux.h) | GPL-2.0+ |
| [include/iotrace.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/iotrace.h) | GPL-2.0+ |
| [include/irq_func.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/irq_func.h) | GPL-2.0+ |
| [include/key_matrix.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/key_matrix.h) | GPL-2.0+ |
| [include/lcd.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/lcd.h) | GPL-2.0+ |
| [include/lcd_console.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/lcd_console.h) | GPL-2.0+ |
| [include/libata.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/libata.h) | GPL-2.0+ |
| [include/linker_lists.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linker_lists.h) | GPL-2.0+ |
| [include/linux/arm-smccc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/arm-smccc.h) | GPL-2.0 |
| [include/linux/bitops.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/bitops.h) | GPL-2.0, no notice in the file |
| [include/linux/bug.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/bug.h) | GPL-2.0, no notice in the file |
| [include/linux/build_bug.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/build_bug.h) | GPL-2.0, no notice in the file |
| [include/linux/byteorder/generic.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/byteorder/generic.h) | GPL-2.0, no notice in the file |
| [include/linux/byteorder/little_endian.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/byteorder/little_endian.h) | GPL-2.0, no notice in the file |
| [include/linux/byteorder/swab.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/byteorder/swab.h) | GPL-2.0, no notice in the file |
| [include/linux/compat.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/compat.h) | GPL-2.0 |
| [include/linux/compiler-gcc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/compiler-gcc.h) | GPL-2.0, no notice in the file |
| [include/linux/compiler.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/compiler.h) | GPL-2.0, no notice in the file |
| [include/linux/crc7.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/crc7.h) | GPL-2.0, no notice in the file |
| [include/linux/crc8.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/crc8.h) | GPL-2.0+ |
| [include/linux/ctype.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/ctype.h) | GPL-2.0, no notice in the file |
| [include/linux/delay.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/delay.h) | GPL-2.0+ |
| [include/linux/err.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/err.h) | GPL-2.0, no notice in the file |
| [include/linux/errno.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/errno.h) | GPL-2.0, no notice in the file |
| [include/linux/ethtool.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/ethtool.h) | GPL-2.0, no notice in the file |
| [include/linux/input.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/input.h) | GPL-2.0 |
| [include/linux/kernel.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/kernel.h) | GPL-2.0 |
| [include/linux/libfdt.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/libfdt.h) | GPL-2.0 |
| [include/linux/libfdt_env.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/libfdt_env.h) | GPL-2.0, no notice in the file |
| [include/linux/linkage.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/linkage.h) | GPL-2.0+ |
| [include/linux/linux_string.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/linux_string.h) | GPL-2.0, no notice in the file |
| [include/linux/list.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/list.h) | GPL-2.0, no notice in the file |
| [include/linux/list_sort.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/list_sort.h) | GPL-2.0, no notice in the file |
| [include/linux/log2.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/log2.h) | GPL-2.0+ |
| [include/linux/lzo.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/lzo.h) | GPL-2.0, no notice in the file |
| [include/linux/math64.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/math64.h) | GPL-2.0, no notice in the file |
| [include/linux/mdio.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/mdio.h) | GPL-2.0 |
| [include/linux/mii.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/mii.h) | GPL-2.0, no notice in the file |
| [include/linux/mtd/aw-spinand.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/mtd/aw-spinand.h) | GPL-2.0 |
| [include/linux/mtd/bbm.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/mtd/bbm.h) | GPL-2.0+ |
| [include/linux/mtd/flashchip.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/mtd/flashchip.h) | GPL-2.0+ |
| [include/linux/mtd/mtd.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/mtd/mtd.h) | GPL-2.0+ |
| [include/linux/mtd/rawnand.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/mtd/rawnand.h) | GPL-2.0+ |
| [include/linux/poison.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/poison.h) | GPL-2.0, no notice in the file |
| [include/linux/posix_types.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/posix_types.h) | GPL-2.0, no notice in the file |
| [include/linux/printk.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/printk.h) | GPL-2.0+ |
| [include/linux/sizes.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/sizes.h) | GPL-2.0 |
| [include/linux/stddef.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/stddef.h) | GPL-2.0, no notice in the file |
| [include/linux/string.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/string.h) | GPL-2.0, no notice in the file |
| [include/linux/stringify.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/stringify.h) | GPL-2.0, no notice in the file |
| [include/linux/typecheck.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/typecheck.h) | GPL-2.0, no notice in the file |
| [include/linux/types.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/types.h) | GPL-2.0, no notice in the file |
| [include/linux/unaligned/be_byteshift.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/unaligned/be_byteshift.h) | GPL-2.0, no notice in the file |
| [include/linux/unaligned/generic.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/unaligned/generic.h) | GPL-2.0, no notice in the file |
| [include/linux/unaligned/le_byteshift.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/linux/unaligned/le_byteshift.h) | GPL-2.0, no notice in the file |
| [include/lmb.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/lmb.h) | GPL-2.0+ |
| [include/log.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/log.h) | GPL-2.0+ |
| [include/lzma/LzmaDec.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/lzma/LzmaDec.h) | GPL-2.0+ |
| [include/lzma/LzmaTools.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/lzma/LzmaTools.h) | GPL-2.0+ |
| [include/lzma/LzmaTypes.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/lzma/LzmaTypes.h) | GPL-2.0+ |
| [include/malloc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/malloc.h) | public domain |
| [include/mapmem.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/mapmem.h) | GPL-2.0 |
| [include/memalign.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/memalign.h) | GPL-2.0+ |
| [include/membuff.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/membuff.h) | GPL-2.0+ |
| [include/menu.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/menu.h) | GPL-2.0+ |
| [include/miiphy.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/miiphy.h) | GPL-2.0 OR IBM-pibs |
| [include/mmc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/mmc.h) | GPL-2.0+ |
| [include/mtd/mtd-abi.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/mtd/mtd-abi.h) | GPL-2.0+ |
| [include/nand.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/nand.h) | GPL-2.0 |
| [include/net.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/net.h) | GPL-2.0 |
| [include/net/tftp.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/net/tftp.h) | GPL-2.0, no notice in the file |
| [include/ns16550.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/ns16550.h) | GPL-2.0, no notice in the file |
| [include/of_live.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/of_live.h) | GPL-2.0+ |
| [include/onenand_uboot.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/onenand_uboot.h) | GPL-2.0 |
| [include/os.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/os.h) | GPL-2.0+ |
| [include/part.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/part.h) | GPL-2.0+ |
| [include/part_efi.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/part_efi.h) | GPL-2.0+ |
| [include/pci.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/pci.h) | GPL-2.0+ |
| [include/pci_ids.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/pci_ids.h) | GPL-2.0, no notice in the file |
| [include/pcmcia.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/pcmcia.h) | GPL-2.0+ |
| [include/phy.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/phy.h) | GPL-2.0+ |
| [include/post.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/post.h) | GPL-2.0+ |
| [include/power/regulator.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/power/regulator.h) | GPL-2.0+ |
| [include/private_boot0.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/private_boot0.h) | GPL-2.0+ |
| [include/private_toc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/private_toc.h) | GPL-2.0-or-later |
| [include/private_uboot.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/private_uboot.h) | GPL-2.0-or-later |
| [include/pwm.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/pwm.h) | GPL-2.0+ |
| [include/rc4.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/rc4.h) | GPL-2.0+ |
| [include/relocate.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/relocate.h) | GPL-2.0+ |
| [include/rtc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/rtc.h) | GPL-2.0+ |
| [include/rtc_def.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/rtc_def.h) | GPL-2.0+ |
| [include/s_record.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/s_record.h) | GPL-2.0+ |
| [include/sandboxfs.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sandboxfs.h) | GPL-2.0 |
| [include/scsi.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/scsi.h) | GPL-2.0+ |
| [include/search.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/search.h) | LGPL-2.1+ |
| [include/securestorage.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/securestorage.h) | GPL-2.0+ |
| [include/serial.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/serial.h) | GPL-2.0, no notice in the file |
| [include/slre.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/slre.h) | Beerware |
| [include/smc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/smc.h) | GPL-2.0+ |
| [include/spare_head.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/spare_head.h) | GPL-2.0+ |
| [include/spi.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/spi.h) | GPL-2.0+ |
| [include/spl.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/spl.h) | GPL-2.0+ |
| [include/splash.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/splash.h) | GPL-2.0-or-later |
| [include/sprite_download.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sprite_download.h) | GPL-2.0-or-later |
| [include/sprite_verify.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sprite_verify.h) | GPL-2.0-or-later |
| [include/status_led.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/status_led.h) | GPL-2.0+ |
| [include/stdio.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/stdio.h) | GPL-2.0, no notice in the file |
| [include/stdio_dev.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/stdio_dev.h) | GPL-2.0+ |
| [include/stdlib.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/stdlib.h) | GPL-2.0+ |
| [include/sunxi-ir.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi-ir.h) | GPL-2.0+ |
| [include/sunxi_advert.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_advert.h) | GPL-2.0 |
| [include/sunxi_bmp.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_bmp.h) | GPL-2.0 |
| [include/sunxi_board.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_board.h) | GPL-2.0-or-later |
| [include/sunxi_display2.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_display2.h) | GPL-2.0 |
| [include/sunxi_flash.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_flash.h) | GPL-2.0-or-later |
| [include/sunxi_image_verifier.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_image_verifier.h) | GPL-2.0+ |
| [include/sunxi_keybox.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_keybox.h) | GPL-2.0+ |
| [include/sunxi_logo_display.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_logo_display.h) | GPL-2.0 |
| [include/sunxi_mbr.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_mbr.h) | GPL-2.0-or-later |
| [include/sunxi_metadata.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_metadata.h) | GPL-2.0 |
| [include/sunxi_nand.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_nand.h) | GPL-2.0-or-later |
| [include/sunxi_power/axp.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_power/axp.h) | GPL-2.0+ |
| [include/sunxi_power/power_manage.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_power/power_manage.h) | GPL-2.0+ |
| [include/sunxi_verify_boot_info.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sunxi_verify_boot_info.h) | GPL-2.0-or-later |
| [include/sy8106a.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sy8106a.h) | GPL-2.0+ |
| [include/sys_partition.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/sys_partition.h) | GPL-2.0+ |
| [include/tee/optee.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/tee/optee.h) | BSD-2-Clause |
| [include/time.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/time.h) | GPL-2.0+ |
| [include/timer.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/timer.h) | GPL-2.0+ |
| [include/timestamp.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/timestamp.h) | GPL-2.0+ |
| [include/trace.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/trace.h) | GPL-2.0+ |
| [include/u-boot/crc.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/u-boot/crc.h) | GPL-2.0+ |
| [include/u-boot/md5.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/u-boot/md5.h) | GPL-2.0, no notice in the file |
| [include/u-boot/sha1.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/u-boot/sha1.h) | LGPL-2.1 |
| [include/u-boot/sha256.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/u-boot/sha256.h) | GPL-2.0, no notice in the file |
| [include/u-boot/zlib.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/u-boot/zlib.h) | Zlib |
| [include/ubifs_uboot.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/ubifs_uboot.h) | GPL-2.0+ |
| [include/uuid.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/uuid.h) | GPL-2.0+ |
| [include/version.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/version.h) | GPL-2.0+ |
| [include/video.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/video.h) | GPL-2.0, no notice in the file |
| [include/vsprintf.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/vsprintf.h) | GPL-2.0+ |
| [include/vxworks.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/vxworks.h) | GPL-2.0+ |
| [include/watchdog.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/watchdog.h) | GPL-2.0+ |
| [include/xilinx.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/xilinx.h) | GPL-2.0+ |
| [include/xyzModem.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/include/xyzModem.h) | eCos-2.0 |
| [lib/libfdt/libfdt_internal.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/libfdt/libfdt_internal.h) | GPL-2.0, no notice in the file |
| [lib/lzma/LzmaDec.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/lzma/LzmaDec.h) | public domain |
| [lib/lzma/LzmaTools.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/lzma/LzmaTools.h) | GPL-2.0+ |
| [lib/lzma/Types.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/lzma/Types.h) | public domain |
| [lib/zlib/adler32.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/adler32.c) | Zlib |
| [lib/zlib/inffast.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/inffast.c) | Zlib |
| [lib/zlib/inffast.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/inffast.h) | Zlib |
| [lib/zlib/inffixed.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/inffixed.h) | GPL-2.0, no notice in the file |
| [lib/zlib/inflate.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/inflate.c) | Zlib |
| [lib/zlib/inflate.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/inflate.h) | Zlib |
| [lib/zlib/inftrees.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/inftrees.c) | Zlib |
| [lib/zlib/inftrees.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/inftrees.h) | Zlib |
| [lib/zlib/zlib.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/zlib.h) | GPL-2.0, no notice in the file |
| [lib/zlib/zutil.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/zutil.c) | Zlib |
| [lib/zlib/zutil.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/lib/zlib/zutil.h) | Zlib |
| [net/arp.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/arp.h) | GPL-2.0 |
| [net/bootp.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/bootp.h) | GPL-2.0, no notice in the file |
| [net/cdp.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/cdp.h) | GPL-2.0 |
| [net/eth_internal.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/eth_internal.h) | GPL-2.0+ |
| [net/link_local.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/link_local.h) | GPL-2.0 |
| [net/nfs.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/nfs.h) | GPL-2.0+ |
| [net/ping.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/ping.h) | GPL-2.0 |
| [net/rarp.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/net/rarp.h) | GPL-2.0+ |
| [scripts/dtc/libfdt/fdt.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/fdt.c) | GPL-2.0-or-later OR BSD-2-Clause |
| [scripts/dtc/libfdt/fdt.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/fdt.h) | GPL-2.0-or-later OR BSD-2-Clause |
| [scripts/dtc/libfdt/fdt_addresses.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/fdt_addresses.c) | GPL-2.0-or-later OR BSD-2-Clause |
| [scripts/dtc/libfdt/fdt_empty_tree.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/fdt_empty_tree.c) | GPL-2.0-or-later OR BSD-2-Clause |
| [scripts/dtc/libfdt/fdt_overlay.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/fdt_overlay.c) | GPL-2.0, no notice in the file |
| [scripts/dtc/libfdt/fdt_rw.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/fdt_rw.c) | GPL-2.0-or-later OR BSD-2-Clause |
| [scripts/dtc/libfdt/fdt_strerror.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/fdt_strerror.c) | GPL-2.0-or-later OR BSD-2-Clause |
| [scripts/dtc/libfdt/fdt_sw.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/fdt_sw.c) | GPL-2.0-or-later OR BSD-2-Clause |
| [scripts/dtc/libfdt/fdt_wip.c](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/fdt_wip.c) | GPL-2.0-or-later OR BSD-2-Clause |
| [scripts/dtc/libfdt/libfdt.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/libfdt.h) | GPL-2.0-or-later OR BSD-2-Clause |
| [scripts/dtc/libfdt/libfdt_env.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/libfdt_env.h) | GPL-2.0-or-later OR BSD-2-Clause |
| [scripts/dtc/libfdt/libfdt_internal.h](https://github.com/CamelShoko/longan-t113-u-boot-2018/blob/fc662c13f3fde9d8bda1a2ad3fc53ff827f92576/scripts/dtc/libfdt/libfdt_internal.h) | GPL-2.0-or-later OR BSD-2-Clause |

## OP-TEE

Written by `tools/bootchain/own/optee_licences.py`. optee_os 3.7.0 with the
[patches and files of ad5m-decomp](https://github.com/maci0/ad5m-decomp/tree/ae6640a3bdf45433b723dfb6fa3a4b0652950b20/vendor/optee). Those were rewritten
from the program in the printer until the result was the same, byte for byte.
A licence line in these files comes from the owner of that repository, not from
Allwinner; so does BSD-2-Clause for the files without a line. Each file stays
under its own licence. GPL-2.0-or-later is `lib1funcs.S` of U-Boot in the standby
code, a program of its own that OP-TEE copies to SRAM. The complete source goes
with the release.

| Licence | From | Files |
|---|---|---|
| BSD-2-Clause | optee_os | 415 |
| BSD-2-Clause, by the owner of the reconstruction | reconstruction | 59 |
| BSD-2-Clause | optee_os, changed | 45 |
| BSD-3-Clause | optee_os | 18 |
| BSD-2-Clause | reconstruction | 16 |
| BSD-2-Clause | optee_os, later commit | 11 |
| Apache-2.0 | optee_os | 10 |
| GPL-2.0+, belongs to lib1funcs.S | reconstruction | 5 |
| BSD-2-Clause, no notice in the file | optee_os | 3 |
| MIT-CMU | optee_os | 2 |
| ISC | optee_os | 1 |
| BSD-2-Clause AND BSD-3-Clause | optee_os | 1 |
| public domain | optee_os | 1 |
| GPL-2.0+ | reconstruction | 1 |

| File | From | Licence |
|---|---|---|
| core/arch/arm/include/arm.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/arm32.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/arm32_macros.S | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/abort.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/cache_helpers.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/delay.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/early_ta.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/generic_boot.h | optee_os, changed | BSD-2-Clause |
| core/arch/arm/include/kernel/linker.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/misc.h | optee_os, changed | BSD-2-Clause |
| core/arch/arm/include/kernel/mutex.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/pm_stubs.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/pseudo_ta.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/spinlock.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/tee_l2cc_mutex.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/thread.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/thread_defs.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/time_source.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/tlb_helpers.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/tz_ssvce_def.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/tz_ssvce_pl310.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/unwind.h | optee_os | MIT-CMU |
| core/arch/arm/include/kernel/user_ta.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/vfp.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/kernel/wait_queue.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/mm/core_memprot.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/mm/core_mmu.h | optee_os, changed | BSD-2-Clause |
| core/arch/arm/include/mm/generic_ram_layout.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/mm/mobj.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/mm/pgt_cache.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/mm/tee_pager.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/sm/optee_smc.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/sm/psci.h | optee_os | BSD-2-Clause, no notice in the file |
| core/arch/arm/include/sm/sm.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/sm/std_smc.h | optee_os | BSD-2-Clause, no notice in the file |
| core/arch/arm/include/sm/tee_mon.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/sm/teesmc_opteed.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/sm/teesmc_opteed_macros.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/smccc.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/tee/arch_svc.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/tee/entry_fast.h | optee_os | BSD-2-Clause |
| core/arch/arm/include/tee/entry_std.h | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/abort.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/kernel/cache_helpers_a32.S | optee_os | BSD-3-Clause |
| core/arch/arm/kernel/delay.c | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/generic_boot.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/kernel/generic_entry_a32.S | optee_os, changed | BSD-2-Clause |
| core/arch/arm/kernel/misc_a32.S | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/mutex.c | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/mutex_lockdep.h | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/pm_stubs.c | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/proc_a32.S | optee_os | BSD-3-Clause |
| core/arch/arm/kernel/pseudo_ta.c | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/ree_fs_ta.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/kernel/secstor_ta.c | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/spin_lock_a32.S | optee_os | BSD-3-Clause |
| core/arch/arm/kernel/spin_lock_debug.c | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/tee_time.c | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/tee_time_arm_cntpct.c | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/thread.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/kernel/thread_a32.S | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/thread_optee_smc.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/kernel/thread_optee_smc_a32.S | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/thread_private.h | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/tlb_helpers_a32.S | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/trace_ext.c | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/unwind_arm32.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/kernel/unwind_private.h | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/user_ta.c | optee_os | BSD-2-Clause |
| core/arch/arm/kernel/wait_queue.c | optee_os | BSD-2-Clause |
| core/arch/arm/mm/core_mmu.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/mm/core_mmu_private.h | optee_os | BSD-2-Clause |
| core/arch/arm/mm/core_mmu_v7.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/mm/mobj.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/mm/mobj_dyn_shm.c | optee_os | BSD-2-Clause |
| core/arch/arm/mm/pgt_cache.c | optee_os | BSD-2-Clause |
| core/arch/arm/mm/tee_mm.c | optee_os | BSD-2-Clause |
| core/arch/arm/mm/tee_mmu.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/plat-sun8iw20p1/arisc_wakeup.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/cpu_control.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/cpu_off.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/cpu_suspend.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/handlers.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/header.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/header_entry.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/main.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/mmu.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/platform_config.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/psci_identification.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/reset.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/reset_late.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/standby-state.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/standby_state.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/sunxi_can.h | reconstruction | BSD-2-Clause |
| core/arch/arm/plat-sun8iw20p1/sunxi_can_smc.c | reconstruction | BSD-2-Clause |
| core/arch/arm/plat-sun8iw20p1/suspend.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/system_reset.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/system_suspend.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/type.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/plat-sun8iw20p1/warm_boot.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/arch/arm/sm/psci-helper.S | optee_os | BSD-2-Clause |
| core/arch/arm/sm/psci.c | optee_os | BSD-2-Clause |
| core/arch/arm/sm/sm.c | optee_os | BSD-2-Clause |
| core/arch/arm/sm/sm_a32.S | optee_os | BSD-2-Clause |
| core/arch/arm/sm/sm_private.h | optee_os | BSD-2-Clause |
| core/arch/arm/sm/std_smc.c | optee_os | BSD-2-Clause |
| core/arch/arm/tee/arch_svc.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/tee/arch_svc_a32.S | optee_os | BSD-2-Clause |
| core/arch/arm/tee/arch_svc_private.h | optee_os | BSD-2-Clause |
| core/arch/arm/tee/cache.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/tee/entry_fast.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/tee/entry_std.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/tee/init.c | optee_os, changed | BSD-2-Clause |
| core/arch/arm/tee/svc_cache.c | optee_os, changed | BSD-2-Clause |
| core/crypto/aes-cts.c | optee_os | BSD-2-Clause |
| core/crypto/aes-gcm-ghash-tbl.c | optee_os | Apache-2.0 |
| core/crypto/aes-gcm-private.h | optee_os | BSD-2-Clause |
| core/crypto/aes-gcm-sw.c | optee_os | BSD-2-Clause |
| core/crypto/aes-gcm.c | optee_os | BSD-2-Clause |
| core/crypto/cbc-mac.c | optee_os | BSD-2-Clause |
| core/crypto/crypto.c | optee_os, changed | BSD-2-Clause |
| core/crypto/rng_fortuna.c | optee_os | BSD-2-Clause |
| core/crypto/signed_hdr.c | optee_os | BSD-2-Clause |
| core/crypto/sm3-hash.c | optee_os, later commit | BSD-2-Clause |
| core/crypto/sm3-hmac.c | optee_os, later commit | BSD-2-Clause |
| core/crypto/sm3.c | optee_os, later commit | BSD-2-Clause |
| core/crypto/sm3.h | optee_os, later commit | BSD-2-Clause |
| core/crypto/sm4-cbc.c | optee_os, later commit | BSD-2-Clause |
| core/crypto/sm4-ctr.c | optee_os, later commit | BSD-2-Clause |
| core/crypto/sm4-ecb.c | optee_os, later commit | BSD-2-Clause |
| core/crypto/sm4.c | optee_os, later commit | BSD-2-Clause |
| core/crypto/sm4.h | optee_os, later commit | BSD-2-Clause |
| core/drivers/hash_install_asm.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/drivers/secure_bus.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/drivers/serial8250_uart.c | optee_os | BSD-2-Clause |
| core/drivers/smc_asm.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/drivers/sunxi_can.c | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_can.h | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_can_drv.c | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_ce.c | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_dump.c | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_efuse.c | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_efuse.h | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_gic.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| core/drivers/sunxi_hash.c | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_keybox.c | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_smc_drm.c | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_smc_drm_info.c | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_smc_ops.c | reconstruction | BSD-2-Clause |
| core/drivers/sunxi_ta_preprocess.c | reconstruction | BSD-2-Clause |
| core/include/bench.h | optee_os | BSD-2-Clause |
| core/include/console.h | optee_os | BSD-2-Clause |
| core/include/crypto/crypto.h | optee_os, changed | BSD-2-Clause |
| core/include/crypto/crypto_impl.h | optee_os, changed | BSD-2-Clause |
| core/include/crypto/internal_aes-gcm.h | optee_os | BSD-2-Clause |
| core/include/drivers/serial.h | optee_os | BSD-2-Clause |
| core/include/drivers/serial8250_uart.h | optee_os | BSD-2-Clause |
| core/include/initcall.h | optee_os | BSD-2-Clause |
| core/include/io.h | optee_os, changed | BSD-2-Clause |
| core/include/keep.h | optee_os | BSD-2-Clause |
| core/include/kernel/asan.h | optee_os | BSD-2-Clause |
| core/include/kernel/chip_services.h | optee_os | BSD-2-Clause |
| core/include/kernel/dt.h | optee_os | BSD-2-Clause |
| core/include/kernel/handle.h | optee_os | BSD-2-Clause |
| core/include/kernel/huk_subkey.h | optee_os | BSD-2-Clause |
| core/include/kernel/interrupt.h | optee_os | BSD-2-Clause |
| core/include/kernel/lockdep.h | optee_os | BSD-2-Clause |
| core/include/kernel/msg_param.h | optee_os | BSD-2-Clause |
| core/include/kernel/panic.h | optee_os | BSD-2-Clause |
| core/include/kernel/refcount.h | optee_os | BSD-2-Clause |
| core/include/kernel/tee_common.h | optee_os | BSD-2-Clause |
| core/include/kernel/tee_common_otp.h | optee_os | BSD-2-Clause |
| core/include/kernel/tee_misc.h | optee_os | BSD-2-Clause |
| core/include/kernel/tee_ta_manager.h | optee_os | BSD-2-Clause |
| core/include/kernel/tee_time.h | optee_os | BSD-2-Clause |
| core/include/kernel/trace_ta.h | optee_os | BSD-2-Clause |
| core/include/kernel/user_ta_store.h | optee_os | BSD-2-Clause |
| core/include/kernel/virtualization.h | optee_os | BSD-2-Clause |
| core/include/mm/file.h | optee_os | BSD-2-Clause |
| core/include/mm/fobj.h | optee_os | BSD-2-Clause |
| core/include/mm/tee_mm.h | optee_os | BSD-2-Clause |
| core/include/mm/tee_mmu.h | optee_os, changed | BSD-2-Clause |
| core/include/mm/tee_mmu_types.h | optee_os | BSD-2-Clause |
| core/include/optee_msg.h | optee_os | BSD-2-Clause |
| core/include/optee_rpc_cmd.h | optee_os | BSD-2-Clause |
| core/include/rng_support.h | optee_os | BSD-2-Clause |
| core/include/scattered_array.h | optee_os | BSD-2-Clause |
| core/include/signed_hdr.h | optee_os | BSD-2-Clause |
| core/include/ta_pub_key.h | optee_os | BSD-2-Clause |
| core/include/tee/cache.h | optee_os | BSD-2-Clause |
| core/include/tee/fs_dirfile.h | optee_os | BSD-2-Clause |
| core/include/tee/fs_htree.h | optee_os | BSD-2-Clause |
| core/include/tee/svc_cache.h | optee_os | BSD-2-Clause |
| core/include/tee/tadb.h | optee_os | BSD-2-Clause |
| core/include/tee/tee_cryp_concat_kdf.h | optee_os | BSD-2-Clause |
| core/include/tee/tee_cryp_hkdf.h | optee_os | BSD-2-Clause |
| core/include/tee/tee_cryp_pbkdf2.h | optee_os | BSD-2-Clause |
| core/include/tee/tee_cryp_utl.h | optee_os | BSD-2-Clause |
| core/include/tee/tee_fs.h | optee_os | BSD-2-Clause |
| core/include/tee/tee_fs_key_manager.h | optee_os | BSD-2-Clause |
| core/include/tee/tee_fs_rpc.h | optee_os | BSD-2-Clause |
| core/include/tee/tee_obj.h | optee_os | BSD-2-Clause |
| core/include/tee/tee_pobj.h | optee_os | BSD-2-Clause |
| core/include/tee/tee_svc.h | optee_os, changed | BSD-2-Clause |
| core/include/tee/tee_svc_cryp.h | optee_os | BSD-2-Clause |
| core/include/tee/tee_svc_storage.h | optee_os | BSD-2-Clause |
| core/include/tee/uuid.h | optee_os | BSD-2-Clause |
| core/kernel/assert.c | optee_os | BSD-2-Clause |
| core/kernel/console.c | optee_os | BSD-2-Clause |
| core/kernel/handle.c | optee_os | BSD-2-Clause |
| core/kernel/huk_subkey.c | optee_os | BSD-2-Clause |
| core/kernel/interrupt.c | optee_os | BSD-2-Clause |
| core/kernel/msg_param.c | optee_os | BSD-2-Clause |
| core/kernel/panic.c | optee_os | BSD-2-Clause |
| core/kernel/refcount.c | optee_os | BSD-2-Clause |
| core/kernel/scattered_array.c | optee_os | BSD-2-Clause |
| core/kernel/tee_misc.c | optee_os | BSD-2-Clause |
| core/kernel/tee_ta_manager.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/acipher_helpers.h | optee_os, changed | BSD-2-Clause |
| core/lib/libtomcrypt/aes.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/cbc.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/ccm.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/cmac.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/ctr.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/des2_key.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/dh.c | optee_os, changed | BSD-2-Clause |
| core/lib/libtomcrypt/dsa.c | optee_os, changed | BSD-2-Clause |
| core/lib/libtomcrypt/ecb.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/ecc.c | optee_os, changed | BSD-2-Clause |
| core/lib/libtomcrypt/hash.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/hmac.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/include/tomcrypt_init.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/include/tomcrypt_mp.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/mpi_desc.c | optee_os, changed | BSD-2-Clause |
| core/lib/libtomcrypt/rsa.c | optee_os, changed | BSD-2-Clause |
| core/lib/libtomcrypt/sm2-dsa.c | optee_os, later commit | BSD-2-Clause |
| core/lib/libtomcrypt/sm2-pke.c | optee_os, later commit | BSD-2-Clause |
| core/lib/libtomcrypt/src/ciphers/aes/aes.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/ciphers/aes/aes_tab.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/ciphers/des.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/encauth/ccm/ccm_add_aad.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/encauth/ccm/ccm_add_nonce.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/encauth/ccm/ccm_done.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/encauth/ccm/ccm_init.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/encauth/ccm/ccm_process.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/encauth/ccm/ccm_reset.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/hashes/helper/hash_memory.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/hashes/md5.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/hashes/sha1.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/hashes/sha2/sha224.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/hashes/sha2/sha256.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/hashes/sha2/sha384.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/hashes/sha2/sha512.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_argchk.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_cfg.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_cipher.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_custom.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_hash.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_mac.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_macros.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_math.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_misc.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_pk.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_pkcs.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_private.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/headers/tomcrypt_prng.h | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/mac/hmac/hmac_done.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/mac/hmac/hmac_init.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/mac/hmac/hmac_process.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/mac/omac/omac_done.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/mac/omac/omac_init.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/mac/omac/omac_process.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/math/multi.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/math/rand_bn.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/math/rand_prime.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/burn_stack.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_cipher_descriptor.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_cipher_is_valid.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_find_cipher.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_find_hash.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_find_prng.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_hash_descriptor.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_hash_is_valid.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_prng_descriptor.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_prng_is_valid.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_register_cipher.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_register_hash.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/crypt/crypt_register_prng.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/ssh/ssh_decode_sequence_multi.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/ssh/ssh_encode_sequence_multi.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/misc/zeromem.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/cbc/cbc_decrypt.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/cbc/cbc_done.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/cbc/cbc_encrypt.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/cbc/cbc_start.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/ctr/ctr_decrypt.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/ctr/ctr_done.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/ctr/ctr_encrypt.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/ctr/ctr_start.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/ecb/ecb_decrypt.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/ecb/ecb_done.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/ecb/ecb_encrypt.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/ecb/ecb_start.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/xts/xts_decrypt.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/xts/xts_done.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/xts/xts_encrypt.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/xts/xts_init.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/modes/xts/xts_mult_x.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/bit/der_decode_bit_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/bit/der_decode_raw_bit_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/bit/der_encode_bit_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/bit/der_encode_raw_bit_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/bit/der_length_bit_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/boolean/der_decode_boolean.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/boolean/der_encode_boolean.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/boolean/der_length_boolean.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/choice/der_decode_choice.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/custom_type/der_decode_custom_type.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/custom_type/der_encode_custom_type.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/custom_type/der_length_custom_type.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/general/der_asn1_maps.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/general/der_decode_asn1_identifier.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/general/der_decode_asn1_length.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/general/der_encode_asn1_identifier.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/general/der_encode_asn1_length.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/general/der_length_asn1_identifier.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/general/der_length_asn1_length.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/generalizedtime/der_decode_generalizedtime.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/generalizedtime/der_encode_generalizedtime.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/generalizedtime/der_length_generalizedtime.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/ia5/der_decode_ia5_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/ia5/der_encode_ia5_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/ia5/der_length_ia5_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/integer/der_decode_integer.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/integer/der_encode_integer.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/integer/der_length_integer.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/object_identifier/der_decode_object_identifier.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/object_identifier/der_encode_object_identifier.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/object_identifier/der_length_object_identifier.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/octet/der_decode_octet_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/octet/der_encode_octet_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/octet/der_length_octet_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/printable_string/der_decode_printable_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/printable_string/der_encode_printable_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/printable_string/der_length_printable_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/sequence/der_decode_sequence_ex.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/sequence/der_decode_sequence_multi.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/sequence/der_encode_sequence_ex.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/sequence/der_encode_sequence_multi.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/sequence/der_length_sequence.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/set/der_encode_set.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/set/der_encode_setof.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/short_integer/der_decode_short_integer.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/short_integer/der_encode_short_integer.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/short_integer/der_length_short_integer.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/teletex_string/der_decode_teletex_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/teletex_string/der_length_teletex_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/utctime/der_decode_utctime.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/utctime/der_encode_utctime.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/utctime/der_length_utctime.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/utf8/der_decode_utf8_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/utf8/der_encode_utf8_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/der/utf8/der_length_utf8_string.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/oid/pk_oid_cmp.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/asn1/oid/pk_oid_str.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/dh/dh_free.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/dh/dh_make_key.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/dsa/dsa_free.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/dsa/dsa_generate_key.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/dsa/dsa_generate_pqg.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/dsa/dsa_make_key.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/dsa/dsa_sign_hash.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/dsa/dsa_verify_hash.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ecc.c | optee_os, changed | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ecc_find_curve.c | optee_os, changed | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ecc_free.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ecc_get_oid_str.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ecc_make_key.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ecc_set_curve.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ecc_set_curve_internal.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ecc_shared_secret.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ecc_sign_hash.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ecc_ssh_ecdsa_encode_name.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ecc_verify_hash.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ltc_ecc_is_point.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ltc_ecc_is_point_at_infinity.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ltc_ecc_map.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ltc_ecc_mul2add.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ltc_ecc_mulmod_timing.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ltc_ecc_points.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ltc_ecc_projective_add_point.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/ecc/ltc_ecc_projective_dbl_point.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/pkcs1/pkcs_1_mgf1.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/pkcs1/pkcs_1_oaep_decode.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/pkcs1/pkcs_1_oaep_encode.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/pkcs1/pkcs_1_pss_decode.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/pkcs1/pkcs_1_pss_encode.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/pkcs1/pkcs_1_v1_5_decode.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/pkcs1/pkcs_1_v1_5_encode.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/rsa/rsa_decrypt_key.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/rsa/rsa_encrypt_key.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/rsa/rsa_exptmod.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/rsa/rsa_free.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/rsa/rsa_make_key.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/rsa/rsa_sign_hash.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/src/pk/rsa/rsa_verify_hash.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/tomcrypt.c | optee_os | BSD-2-Clause |
| core/lib/libtomcrypt/xts.c | optee_os | BSD-2-Clause |
| core/mm/file.c | optee_os | BSD-2-Clause |
| core/mm/fobj.c | optee_os | BSD-2-Clause |
| core/pta/device.c | optee_os | BSD-2-Clause |
| core/pta/secstor_ta_mgmt.c | optee_os | BSD-2-Clause |
| core/pta/stats.c | optee_os | BSD-2-Clause |
| core/pta/sunxi_utils.c | reconstruction | BSD-2-Clause |
| core/pta/system.c | optee_os, changed | BSD-2-Clause |
| core/pta/tests/fs_htree.c | optee_os | BSD-2-Clause |
| core/pta/tests/interrupt.c | optee_os | BSD-2-Clause |
| core/pta/tests/invoke.c | optee_os | BSD-2-Clause |
| core/pta/tests/misc.c | optee_os | BSD-2-Clause |
| core/pta/tests/misc.h | optee_os | BSD-2-Clause |
| core/pta/tests/mutex.c | optee_os | BSD-2-Clause |
| core/tee/fs_dirfile.c | optee_os | BSD-2-Clause |
| core/tee/fs_htree.c | optee_os | BSD-2-Clause |
| core/tee/socket.c | optee_os | BSD-2-Clause |
| core/tee/tadb.c | optee_os | BSD-2-Clause |
| core/tee/tee_cryp_concat_kdf.c | optee_os | BSD-2-Clause |
| core/tee/tee_cryp_hkdf.c | optee_os | BSD-2-Clause |
| core/tee/tee_cryp_pbkdf2.c | optee_os | BSD-2-Clause |
| core/tee/tee_cryp_utl.c | optee_os, changed | BSD-2-Clause |
| core/tee/tee_fs_key_manager.c | optee_os | BSD-2-Clause |
| core/tee/tee_fs_rpc.c | optee_os | BSD-2-Clause |
| core/tee/tee_fs_rpc_cache.c | optee_os | BSD-2-Clause |
| core/tee/tee_obj.c | optee_os | BSD-2-Clause |
| core/tee/tee_pobj.c | optee_os | BSD-2-Clause |
| core/tee/tee_ree_fs.c | optee_os | BSD-2-Clause |
| core/tee/tee_svc.c | optee_os, changed | BSD-2-Clause |
| core/tee/tee_svc_cryp.c | optee_os, changed | BSD-2-Clause |
| core/tee/tee_svc_storage.c | optee_os, changed | BSD-2-Clause |
| core/tee/tee_time_generic.c | optee_os | BSD-2-Clause |
| core/tee/uuid.c | optee_os | BSD-2-Clause |
| ldelf/dl.c | optee_os | BSD-2-Clause |
| ldelf/dl.h | optee_os | BSD-2-Clause |
| ldelf/ftrace.h | optee_os | BSD-2-Clause |
| ldelf/include/elf32.h | optee_os | BSD-2-Clause |
| ldelf/include/elf64.h | optee_os | BSD-2-Clause |
| ldelf/include/elf_common.h | optee_os | BSD-2-Clause |
| ldelf/include/ldelf.h | optee_os | BSD-2-Clause |
| ldelf/main.c | optee_os | BSD-2-Clause |
| ldelf/start_a32.S | optee_os | BSD-2-Clause |
| ldelf/sys.c | optee_os | BSD-2-Clause |
| ldelf/sys.h | optee_os | BSD-2-Clause |
| ldelf/ta_elf.c | optee_os | BSD-2-Clause |
| ldelf/ta_elf.h | optee_os | BSD-2-Clause |
| ldelf/ta_elf_rel.c | optee_os, changed | BSD-2-Clause |
| ldelf/unwind.h | optee_os | MIT-CMU |
| ldelf/unwind_arm32.c | optee_os | BSD-2-Clause |
| ldelf/unwind_arm64.c | optee_os | BSD-2-Clause |
| lib/libmbedtls/include/mbedtls_config_kernel.h | optee_os | BSD-2-Clause |
| lib/libmbedtls/include/mbedtls_config_uta.h | optee_os | BSD-2-Clause |
| lib/libmbedtls/mbedtls/include/mbedtls/bignum.h | optee_os | Apache-2.0 |
| lib/libmbedtls/mbedtls/include/mbedtls/bn_mul.h | optee_os | Apache-2.0 |
| lib/libmbedtls/mbedtls/include/mbedtls/check_config.h | optee_os | Apache-2.0 |
| lib/libmbedtls/mbedtls/include/mbedtls/config.h | optee_os | BSD-2-Clause |
| lib/libmbedtls/mbedtls/include/mbedtls/md.h | optee_os | Apache-2.0 |
| lib/libmbedtls/mbedtls/include/mbedtls/platform.h | optee_os | Apache-2.0 |
| lib/libmbedtls/mbedtls/include/mbedtls/platform_util.h | optee_os | Apache-2.0 |
| lib/libmbedtls/mbedtls/include/mbedtls/threading.h | optee_os | Apache-2.0 |
| lib/libmbedtls/mbedtls/library/bignum.c | optee_os | Apache-2.0 |
| lib/libmbedtls/mbedtls/library/platform_util.c | optee_os | Apache-2.0 |
| lib/libutee/arch/arm/utee_syscalls_a32.S | optee_os | BSD-2-Clause |
| lib/libutee/arch/arm/utee_syscalls_asm.S | optee_os | BSD-2-Clause |
| lib/libutee/assert.c | optee_os | BSD-2-Clause |
| lib/libutee/include/pta_device.h | optee_os | BSD-2-Clause |
| lib/libutee/include/pta_invoke_tests.h | optee_os | BSD-2-Clause |
| lib/libutee/include/pta_secstor_ta_mgmt.h | optee_os | BSD-2-Clause |
| lib/libutee/include/pta_socket.h | optee_os | BSD-2-Clause |
| lib/libutee/include/pta_system.h | optee_os | BSD-2-Clause |
| lib/libutee/include/tee_api.h | optee_os | BSD-2-Clause |
| lib/libutee/include/tee_api_defines.h | optee_os, changed | BSD-2-Clause |
| lib/libutee/include/tee_api_defines_extensions.h | optee_os | BSD-2-Clause |
| lib/libutee/include/tee_api_types.h | optee_os | BSD-2-Clause |
| lib/libutee/include/tee_internal_api.h | optee_os | BSD-2-Clause |
| lib/libutee/include/tee_internal_api_extensions.h | optee_os | BSD-2-Clause |
| lib/libutee/include/tee_syscall_numbers.h | optee_os, changed | BSD-2-Clause |
| lib/libutee/include/tee_ta_api.h | optee_os | BSD-2-Clause |
| lib/libutee/include/user_ta_header.h | optee_os | BSD-2-Clause |
| lib/libutee/include/utee_defines.h | optee_os, changed | BSD-2-Clause |
| lib/libutee/include/utee_syscalls.h | optee_os, changed | BSD-2-Clause |
| lib/libutee/include/utee_types.h | optee_os | BSD-2-Clause |
| lib/libutee/tee_uuid_from_str.c | optee_os | BSD-2-Clause |
| lib/libutee/trace_ext.c | optee_os | BSD-2-Clause |
| lib/libutils/ext/arch/arm/atomic_a32.S | optee_os | BSD-2-Clause |
| lib/libutils/ext/arch/arm/hardware_info_asm.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| lib/libutils/ext/consttime_memcmp.c | optee_os | ISC |
| lib/libutils/ext/include/asm.S | optee_os | BSD-2-Clause |
| lib/libutils/ext/include/atomic.h | optee_os | BSD-2-Clause |
| lib/libutils/ext/include/bitstring.h | optee_os | BSD-3-Clause |
| lib/libutils/ext/include/compiler.h | optee_os | BSD-2-Clause |
| lib/libutils/ext/include/mempool.h | optee_os | BSD-2-Clause |
| lib/libutils/ext/include/printk.h | optee_os | BSD-2-Clause |
| lib/libutils/ext/include/stdlib_ext.h | optee_os | BSD-2-Clause |
| lib/libutils/ext/include/string_ext.h | optee_os | BSD-2-Clause |
| lib/libutils/ext/include/trace.h | optee_os, changed | BSD-2-Clause |
| lib/libutils/ext/include/trace_levels.h | optee_os | BSD-2-Clause |
| lib/libutils/ext/include/types_ext.h | optee_os | BSD-2-Clause |
| lib/libutils/ext/include/util.h | optee_os | BSD-2-Clause |
| lib/libutils/ext/mempool.c | optee_os | BSD-2-Clause |
| lib/libutils/ext/memzero_explicit.c | optee_os | BSD-2-Clause |
| lib/libutils/ext/snprintk.c | optee_os | BSD-2-Clause AND BSD-3-Clause |
| lib/libutils/ext/strlcpy.c | optee_os | BSD-3-Clause |
| lib/libutils/ext/trace.c | optee_os | BSD-2-Clause |
| lib/libutils/isoc/arch/arm/arm32_aeabi_ldivmod.c | optee_os | BSD-2-Clause |
| lib/libutils/isoc/arch/arm/arm32_aeabi_ldivmod_a32.S | optee_os | BSD-2-Clause |
| lib/libutils/isoc/arch/arm/arm32_aeabi_shift.c | optee_os | BSD-2-Clause |
| lib/libutils/isoc/bget.c | optee_os | public domain |
| lib/libutils/isoc/bget.h | optee_os | BSD-2-Clause, no notice in the file |
| lib/libutils/isoc/bget_malloc.c | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/assert.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/ctype.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/inttypes.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/limits.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/malloc.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/memory.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/stdint.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/stdio.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/stdlib.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/string.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/sys/cdefs.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/sys/queue.h | optee_os | BSD-3-Clause |
| lib/libutils/isoc/include/sys/types.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/time.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/include/unistd.h | optee_os | BSD-2-Clause |
| lib/libutils/isoc/isxdigit.c | optee_os | BSD-2-Clause |
| lib/libutils/isoc/newlib/_ansi.h | optee_os | BSD-3-Clause |
| lib/libutils/isoc/newlib/memchr.c | optee_os | BSD-3-Clause |
| lib/libutils/isoc/newlib/memcmp.c | optee_os | BSD-3-Clause |
| lib/libutils/isoc/newlib/memcpy.c | optee_os | BSD-3-Clause |
| lib/libutils/isoc/newlib/memmove.c | optee_os | BSD-3-Clause |
| lib/libutils/isoc/newlib/memset.c | optee_os | BSD-3-Clause |
| lib/libutils/isoc/newlib/strcmp.c | optee_os | BSD-3-Clause |
| lib/libutils/isoc/newlib/strcpy.c | optee_os | BSD-3-Clause |
| lib/libutils/isoc/newlib/strlen.c | optee_os | BSD-3-Clause |
| lib/libutils/isoc/newlib/strncpy.c | optee_os | BSD-3-Clause |
| lib/libutils/isoc/newlib/strnlen.c | optee_os | BSD-3-Clause |
| lib/libutils/isoc/qsort.c | optee_os | BSD-3-Clause |
| lib/libutils/isoc/snprintf.c | optee_os | BSD-2-Clause |
| lib/libutils/isoc/tolower.c | optee_os | BSD-2-Clause |
| standby-src/clock-control-runtime.lds | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/clock-data.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/clock.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/clock.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/delay.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/delay.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/descriptor.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/dram-state.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/dram-state.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/dram.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/entry.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/memory.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/memory.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/parameters.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/parameters.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/pmic-control-runtime.lds | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/pmic-data.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/pmic-data.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/pmic-group.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/pmic-setup.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/pmic-setup.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/pmic-twi-runtime.lds | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/pmic.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/pmic.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/power.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/regulator.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/regulator.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/runtime/abi/asm/assembler.h | reconstruction | GPL-2.0+, belongs to lib1funcs.S |
| standby-src/runtime/abi/linux/linkage.h | reconstruction | GPL-2.0+, belongs to lib1funcs.S |
| standby-src/runtime/lib1funcs.S | reconstruction | GPL-2.0+ |
| standby-src/runtime/runtime.lds | reconstruction | GPL-2.0+, belongs to lib1funcs.S |
| standby-src/runtime/standby-div0.patch | reconstruction | GPL-2.0+, belongs to lib1funcs.S |
| standby-src/runtime/with-spin.lds | reconstruction | GPL-2.0+, belongs to lib1funcs.S |
| standby-src/spin.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/stack.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/standby.lds | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/twi-transfer.S | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/twi.c | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/twi.h | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
| standby-src/twi.lds | reconstruction | BSD-2-Clause, by the owner of the reconstruction |
