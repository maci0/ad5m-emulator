# Plan: AD5M Pro digital twin

Goal: boot the official FlashForge Adventurer 5M Pro firmware on an emulated board, print a real job on emulated mechanics, and watch it in three.js, all inside a browser tab on GitHub Pages.

Rule for realism: the picture is driven by step pulses, heater PWM and scanout memory from the emulated chips. G-code is never parsed to animate anything in live mode.

## Architecture

```
 one qemu-system-arm 11.2.0 process (native or WASM), one virtual clock
 +--------------------------------------------------------------------+
 |  T113-S3: 2x Cortex-A7            N32G455 mainboard: Cortex-M4F    |
 |  stock Linux 5.4.61, Qt UI,  UART5 stock Klipper 0.11 MCU image    |
 |  Klipper host (klippy)     <-----> XYZ steps, bed, fans, sensors   |
 |                              UART1                                 |
 |  eMMC, DE2 + TCON, GT911,  <-----> N32G455 eboard: Cortex-M4F      |
 |  USB, EMAC, PWM                    IAP bootloader, then Klipper    |
 |                                    E steps, hotend, ADXL345        |
 |                        pins, ADC, PWM  |                           |
 |                    printer plant: motors, CoreXY, heat, sensors    |
 +-------------------------------|------------------------------------+
                          twin region (8 MiB shared memory)
                                 |
        wasm heap  |  mmap + WebSocket bridge  |  recorded trace
                                 |
              TwinBackend -> three.js scene, panels, audio
```

Decisions:

1. **One process for three CPUs.** `target/arm` holds A- and M-profile cores together; QEMU's `fby35` machine did this with a Cortex-A7 and Cortex-M4. A shared virtual clock removes serial-link time drift between boards.
2. **Virtual time under `-icount`.** When the host is too slow, the printer runs in slow motion instead of failing with "Timer too close". The page shows the ratio of virtual to wall time.
3. **Physics in C, looks in TypeScript.** The plant sees every step edge at its exact virtual time. The page only draws.
4. **No vendor bytes published.** OTA packages are plain tars nested in plain tars, so each vendor file is a contiguous byte range. The eMMC image is a recipe (format below): extents point at our open-source base pack or at ranges of the official OTA, fetched by the visitor's browser. Source order: FlashForge's own server, then `maci0/ff5adm-fw-archive`, or a local file the visitor downloaded from FlashForge. Every source is checked against the same hashes.
5. **Something to see at once.** A cold boot in WASM will take minutes. The page opens on a recorded native run, asks whether to run the real firmware, and switches to that when it is up. Replay and live are always labelled. The recording shows FlashForge's original screens (owner decision, 2026-12-22) and comes from the neutral image.
6. **The complete image boots, from power on.** Target path: BROM loader, `boot0`, OP-TEE, U-Boot with its boot logo, then the stock kernel, all read from the emulated eMMC. `boot0`, U-Boot and OP-TEE are not in the OTA; `tools/bootchain` builds them from source for local use. Parts of them have no clear licence, so the public page uses our own loader and a reduced U-Boot, with QEMU as the secure firmware ([bootchain-own.md](bootchain-own.md)). Direct kernel boot stays as a fast option. A visitor with a full eMMC dump of their own printer can boot it from a local file.

### eMMC recipe, version 2

`tools/image/make-recipe.ts` writes `recipe.json` and `base.pack`; `web/src/disk/` reads them.

| Field | Meaning |
|---|---|
| `version`, `sector_size`, `disk_size` | 2, 512, bytes |
| `local_only` | true if `base.pack` holds files without publishing evidence; never deploy it |
| `add_ons` | true if the root file system can take add-ons such as Forge-X; missing means false. Optional, so the version stays 2 |
| `forge_x_usb` | true if Forge-X 1.4.2 can also read a USB stick on it, which needs an `lsblk` with options; missing means false. Optional |
| `seed` | sector where the base system looks for a random seed, 73720; missing means that it uses none. Optional. Whoever makes a disk from the recipe writes the seed there: docs/base-pack.md, "Random seed" |
| `ota.size`, `ota.sha256`, `ota.chunk_bytes`, `ota.chunks` | the package and the SHA-256 of each 1 MiB chunk |
| `ota.sources` | ordered `{id, label, url, kind}`, kind `vendor` or `archive` |
| `base.chunk_bytes`, `base.pack_size`, `base.chunks` | raw chunk size and, per gzip member, `{id, off, comp_len, raw_len, raw_sha256, comp_sha256}` |
| `extents` | sorted `{start, count, src, off}` without gaps: `start` and `count` in sectors, `src` is `zero`, `base` or `ota`, `off` in bytes of the OTA or of the raw base data |

Extents count sectors, not 4 KiB disk blocks, for two reasons: p2 to p7 start 2 KiB off a 4 KiB boundary, and tar pads members to 512 bytes, so the end of every vendor file is a run of OTA sectors followed by zeros.

### Firmware source picker

`mountSourcePicker(container, options)` in `web/src/disk/source-picker.ts` is the visitor's way to a disk. It has no fixed place on the page and uses the variables of `tokens.css` and the `button` and `.sr` rules of `base.css`.

| Option | Meaning |
|---|---|
| `machineAvailable` | false: a "not available yet" notice, no controls and no requests |
| `firmware` | `{ version, recipeUrl, recipe? }`, first one preselected; `recipe` is size and SHA-256 of the file; `base.pack` lies next to the recipe. An empty list, or only missing or `local_only` recipes: the visitor's own image is offered alone |
| `allowLocalOnly` | accepts `local_only` recipes; for development, never in a public build |
| `onDisk(disk)` | the source is complete and checked: start the machine |
| `onRelease()` | stop the machine; an unpacked image is deleted after the returned promise settles |
| `machineBytes`, `about(version)`, `keeps()` | texts beside the choice: size of the emulator, what a start means for the visitor's printers, whether the disk is kept |

`disk` is `{ kind: 'blob', blob }` for a visitor's own image, or `{ kind: 'recipe', recipe, packUrl, ota }`. The VM disk worker opens both with `openPickedDisk(disk)` from `web/src/disk/recipe-disk.ts`; `read` has the `DiskRead` signature and `size` is where the data ends. The whole package is downloaded and checked first; the base pack is read by ranges while the machine runs.

The visitor can keep the package between visits (`package-store.ts`, Cache API, about 69 MB, one version at a time). The checkbox is off at first: storing on a visitor's device needs their own choice, and a ticked box is not one. It is on when something is stored already. Chunks are stored after their hash check and checked again when read, so a cancelled download continues, and a missing or damaged chunk is downloaded again. If the browser keeps nothing, the download works as without the checkbox.

FlashForge's server gets 1.5 s to answer, then the archive is used. The test page and its server are in `tests/e2e/picker/`. Real packs can be used by hand: `AD5M_LOCAL_RECIPES=5.2.0=DIR node_modules/.bin/vite --config ../tests/e2e/picker/vite.config.ts` in `web/`, then the address it prints with `?case=real&local`.

### A visitor's own image

`web/src/disk/local-image.ts` opens a complete eMMC image from a local file instead of the assembled disk. `openLocalImage(file)` returns `read` and `size` like the resolver, and a `blob` for the VM disk worker (`{ kind: 'blob', blob }`).

- Accepted: a raw image of 7,818,182,656 bytes, one that ends anywhere after the last partition, and either as a single-stream `.gz`. Chromium 161 and Firefox 162 refuse joined gzip streams, so these are refused with that reason. The primary GPT must have valid checksums and the seven stock partition names in order. The rest of the image is not checked.
- A raw file is read by ranges. A `.gz` is unpacked into the origin private file system, which needs its full unpacked size in site quota even though empty ranges are not written.
- The chosen file is never written. What the printer writes is kept in the browser (`web/src/vm/disk-store.ts`), else in memory until the page closes; the visitor has to choose the file again.
- The unpacked copy holds the visitor's private data. `close()` deletes it; `removeStaleCopies()` deletes those of closed or crashed pages. Opening a `.gz` does that too; the page should also do it at start.

## Verified starting facts (2026-12-22)

- QEMU 11.2.0 is the current release. It has no T113, R528 or N32G455 model. Closest code: `allwinner-r40.c`, `allwinner-h3.c`, `stm32f405_soc.c`.
- Upstream supports `wasm64` hosts through the TCI interpreter only. A JIT backend exists out of tree: `ktock/qemu-wasm`, branch `wasm64-tcg-b`, based on 10.2.50. `ericmigi/pebble-qemu-wasm` ships an M4 machine on that line and shows the page-side techniques.
- OTA 5.2.0 and 5.1.9 contain the stock `uImage`, `sunxi.dtb`, `firmwareExe`, `Mainboard-20230831.bin`, `Eboard-20231012.hex` and `Cube-PLA-Test.gx`.
- FlashForge's servers (`flashforge-resource.oss-us-east-1.aliyuncs.com`, `en.fss.flashforge.com`) answer range requests but send no `Access-Control-Allow-Origin`, so page scripts cannot read them. `raw.githubusercontent.com` answers ranges with `access-control-allow-origin: *`.
- p2 to p7 start 4 sectors off a 4 KiB boundary. Recipe extents therefore count 512-byte sectors; with 4 KiB disk blocks no block of `firmwareExe` matches the OTA.
- The eMMC is on SMHC0 (`0x4020000`), root is `/dev/mmcblk0p6`, console is `ttyS3`, the screen is 800x480 RGB behind DE2 `lowlevel_v2x`, touch is a GT9xx at address `0x14` on TWI3.

## Inputs on this host (read-only)

| What | Path |
|---|---|
| Stock DTS, U-Boot env, rootfs overlay | `~/Projects/ad5m-decomp/br-external/board/ad5m/stock/` |
| Kernel config | `~/Projects/ad5m-decomp/docs/board-notes/stock-kernel-config-5.4.61.txt.gz` |
| BSP kernel source (driver truth) | `~/Projects/flashforge/reforge/vendor/kernels/tina-bsp-kernel/` |
| MCU source, matching stock byte for byte | `~/Projects/ad5m-decomp/lab/mcu-rebrew/src/` |
| MCU images, OP-TEE, boot0, TOC1 | `~/Projects/ad5m-decomp-deps/` |
| Pin map and config | `~/Projects/ad5m-decomp/docs/reverse-engineering/` |
| Partition map, boot notes | `~/Projects/ad5m-decomp/docs/board-notes/` |
| UI and LAN protocol notes | `~/Projects/ad5m-decomp/docs/reverse-engineering/stock-ui/` |
| Rootfs and image builders | `~/Projects/ad5m-decomp/tools/build/` |
| Earlier `-M virt` harness and MCU stand-in | `~/Projects/flashforge/reforge/tests/qemu-harness/` |
| Factory rootfs (community dump, local use) | `~/Projects/flashforge/reforge/tools/recovery/archive/Adventurer5M-factory.tar.xz` |
| Official OTA packages | `~/Projects/flashforge/fw-archive/blobs/stock/` |

## Memory map and models

Depth: **F** functional, **L** registers latch with the status bits drivers poll, **S** stub. Interrupt numbers come from the stock DTS.

| Block | Base | Depth | Notes |
|---|---|---|---|
| BROM | `0x00000000` | F (native) | eGON loader for the full boot chain; skipped by direct kernel boot |
| SRAM A1, C, DSP RAM | `0x00020000`, `0x00028000`, `0x00400000` | F | RAM |
| VE (Cedar) | `0x01c0e000` | F (JPEG encoder) | packed RGB or NV12 through the IOMMU to a baseline JPEG; time and rounding are assumptions. No decoder, H.264 or scaler |
| DSP cfg, MSGBOX | `0x01700000`, `0x03003000` | L | HiFi4 is not executed; mailbox never replies |
| PIO | `0x02000000` | F | 0x30 bank stride, EINT, pin lines to GT911 and power |
| PWM | `0x02000c00` | F | ch 7 backlight, ch 3 and 6 to buzzer candidates |
| CCU | `0x02001000` | L | PLL lock bits always settle. The clock of the A7 cores (PLL_CPUX, its dividers and the other sources) sets how long their instructions take, 1008 MHz being the normal case |
| GPADC, THS, TPADC, LRADC | `0x02009000`.. | L | THS says 45 °C; with `-global t113-ths.heat=on` it measures the room plus an idle part and a part that follows clock and load of the Cortex-A7 cores. The numbers are guesses, see `t113-misc.c` |
| IOMMU | `0x02010000` | F | page walk for DE master reads |
| Audio codec, DMIC, I2S | `0x02030000`.. | L | Unused by the stock software, so registers only. The codec driver probes and `rcS` sets three mixer switches; nothing plays or records. Sound is the buzzer on PWM channel 6, whose frequency goes to the page |
| Timer, WDT | `0x02050000` | F | watchdog reset works |
| UART0..5 | `0x02500000` + n*0x400 | F | 1 eboard, 3 console, 5 mainboard |
| TWI0..3 | `0x02502000` + n*0x400 | F | TWI3 to GT911 |
| SYS_CTRL, SID | `0x03000000`, `0x03006000` | L | synthetic chip ID |
| DMAC | `0x03002000` | F | linked descriptors |
| GIC | `0x03020000` | F | QEMU `arm_gic` |
| CE | `0x03040000` | L/F | whatever `sunxi-ce` needs to probe |
| DRAM controller | `0x03102000` | L | training status for boot0 |
| SMHC0..2 | `0x04020000`.. | F | v5p3x IDMAC, eMMC model. `-M emmc=hs200` or `legacy` offers DDR52 and HS200; `-global t113-smhc.timing=on` makes a DMA transfer take the time of clock, width and chip. Both are off by default |
| SPI0, 1 | `0x04025000`.. | L | |
| USB OTG, EHCI0/1, OHCI0/1 | `0x04100000`, `0x04101000`, `0x04200000` | F | USB stick on EHCI1 (`ad5m-usb-stick`); camera on EHCI0 (`ad5m-usb-camera`), where the printer has it on the hub of USB1 and probably with an isochronous endpoint instead of our bulk one; OTG and PHY registers latch only |
| EMAC | `0x04500000` | F | `eth0`, isolated network, no link without one: [network.md](network.md) |
| DE2 | `0x05000000` | F | UI and video layers, blender |
| G2D, DI, TVE, TVD | `0x05400000`.. | S | |
| TCON-LCD, TCON-TV | `0x05461000`, `0x05470000` | F | vblank interrupt at panel rate |
| R_CCU, PPU, RTC, S_CIR | `0x07010000`, `0x07001000`, `0x07090000` | L | RTC runs on virtual time |
| DRAM | `0x40000000` | F | 128 MiB |

N32G455, two instances, each with its own address space: flash `0x08000000`, SRAM `0x20000000` (144 KiB), RCC, PWR, BKP, AFIO, GPIOA..G, EXTI, USART1..3, UART4..7, SPI, I2C, ADC1..4, TIM1..8, DMA1/2, IWDG, plus the ARM system region with DWT.

Plant:

| Part | Model |
|---|---|
| TMC2209 x4 | bit-level single-wire UART decode with CRC, `CHOPCONF`, `IHOLD_IRUN`, `GSTAT`, `DRV_STATUS`, step counting |
| CoreXY + Z + E | 40 mm, 8 mm, 4.7 mm rotation distance, 16 microsteps, end stops, torque limit with step loss |
| Hotend, bed, chamber | lumped heat model with filament and fan loads; Generic 3950 thermistor and 4.7 k pull-up at the ADC pin |
| Probe | servo deploy, bed surface with tilt and warp, load cell weight |
| ADXL345 | software SPI, resonances near 47.4 Hz (X) and 46.2 Hz (Y) |
| MAX31856, MAX31865 | weight and TVOC channels as the stock config reads them |
| Fans, LEDs, filament sensor, door, lid, power button | duty or level |
| Faults | the `Ad5mFault` list; the firmware must react by itself |

## Workstreams and file ownership

| ID | Branch | Scope | Owns |
|---|---|---|---|
| W1 | `feat/soc` | T113 SoC, `-M ad5m`, direct boot of the stock kernel to userspace | `t113-soc/ccu/pio/dmac/sysctl/smhc/misc.c`, `ad5m.c`, `scripts/run-native.sh` |
| W2 | `feat/display` | DE2, TCON, IOMMU, TWI, GT911, PWM | those `t113-*.c`, `gt911.c` |
| W3 | `feat/mcu` | N32G455 SoC, both stock MCU images, clean-room IAP | `n32g455-*.c`, `tests/mcu/` |
| W4 | `feat/plant` | twin region and printer plant | `twin.c`, `plant*.c`, `tmc2209.c`, `adxl345.c`, `tests/plant/` |
| W5 | `feat/wasm` | JIT port to 11.2.0, WASM build, page-side VM worker, block and console bridge | `qemu/patches/01xx-*`, `wasm/`, `web/src/vm/`, `web/src/twin/wasm-backend.ts` |
| W6 | `feat/image` | eMMC recipe, base pack, OTA resolver, neutral identity | `tools/image/`, `web/src/disk/` |
| W7 | `feat/panels`, then `feat/bridge` | memory map data, UART decoder, console, charts, synthetic and replay backends | `web/src/panels/` except `memory-map.ts`, `web/src/twin/{synthetic,replay}*.ts`, `scripts/gen-twin-layout.ts` |
| W8 | `feat/scene` | printer model, print growth, page design, audio | `web/src/scene/`, `web/src/ui/`, `web/index.html`, `web/src/main.ts`, `web/src/styles/`, `web/src/audio/`, `web/src/panels/memory-map.ts` |
| W10 | `feat/rootfs` | licence-clean root filesystem from pinned sources, with a manifest of licences and source URLs | `tools/rootfs/` |
| W11 | `feat/bootchain` | BROM loader, DRAM training status, secure and non-secure boot path, boot area of the eMMC image, boot logo | `t113-brom.c`, `t113-dram.c`, `tools/bootchain/`, `tests/bootchain/` |
| W9 | `feat/bridge` | native twin bridge, trace recorder, path comparison, end-to-end tests, CI and Pages | `tools/bridge/`, `tools/verify/`, `tests/e2e/`, `.github/` |

The leak scanner (`tools/verify/scan-artifact*`, `gen-vendor-hashes.ts`, the hash list) belongs to W6.

The 3D printer must look like the real Adventurer 5M Pro: same parts, lights, materials and wear, driven by twin state. Acceptance is a side-by-side of reference photos and renders from matched cameras. Reference photos and third-party CAD stay out of the repo. How it sounds: [docs/sound.md](sound.md).

## Gates

| Gate | Evidence |
|---|---|
| G1 kernel | unmodified stock `uImage` + `sunxi.dtb` reach a login prompt on `ttyS3` from the emulated eMMC |
| G2 UI | `firmwareExe` home screen in the twin framebuffer; a touch changes the page |
| G3 MCUs | stock MCU images answer `identify` and `get_config` over UART |
| G4 ready | stock klippy reports ready against both emulated MCUs |
| G5 print | `Cube-PLA-Test.gx` starts from the stock UI and finishes; `tools/verify/compare-motion.ts` accepts the deposited plastic: path within 0.02 mm of the path expected with the stock input shaping and pressure advance, whole print shifted by at most 0.05 mm, filament within 0.003 mm and 5 ms, height within 0.02 mm ([docs/path-comparison.md](path-comparison.md)) |
| G6 safety | stock config, heater on, no help from us: a thermistor that opens or comes loose ends in Klipper's "not heating at expected rate" shutdown, within 30 s at the target and within 215 s before or during heating, at full power until then. A loose sensor that still warms delays this (404 s measured). With the heater off an open thermistor causes no shutdown. The stock UI refuses to heat or print below about -10 °C, shown on the full machine; after the shutdown for a loose sensor it shows no message |
| G7 browser | the same machine boots in headless Chromium; virtual/wall ratio measured and shown |
| G9 full boot | from reset with no `-kernel`: `boot0`, OP-TEE and U-Boot messages on the console, boot logo in the framebuffer, then G1 and G2 on the same run |
| G8 public | Pages site live; a scan of the deployed artifact finds no vendor file hashes, but for the Forge-X package that the owner approved ([base-pack.md](base-pack.md#forge-x-on-the-site)) |

G1, G2 and G3 passed on 2026-12-22 in the native build. G4, G5 and G9 passed on
2026-12-23 in the native build with the stock root file system, and on the same day
with our own. G6 passed on 2026-12-23 in the native build, G7 in headless Chromium.
On the same day 5.2.0 also printed `Cube-PLA-Test.gx` to its end in headless Chromium,
within 0.0066 mm of the G-code (ledger).

A gate passes only with a saved log or image and the command that produced it. Results go into `docs/provenance.md`.

## Risks

| Risk | Response |
|---|---|
| WASM too slow | JIT port, idle skip under icount, one display copy per vblank, replay as the opening view |
| JIT patches do not port cleanly to 11.2.0 | ship TCI first, keep the JIT as a separate patch set |
| Pages cannot send COOP/COEP | service worker adds them; reload once |
| DE2 driver expects U-Boot's display state | direct boot passes no boot display, the driver then programs the panel itself |
| `auto_run.sh` tries to flash the MCUs at first boot | recipe omits the `Update` flag; real ISP flashing is not done |
| Firmware calls vendor clouds | no route out: native user network is `restrict=on`, the browser has no network |
| GPL duties for the published base pack | built from the pinned sources in `tools/rootfs/sources.tsv` and Buildroot; the page links them |
