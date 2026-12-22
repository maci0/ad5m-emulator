# ad5m-emulator

An emulated FlashForge Adventurer 5M Pro: QEMU 11.2.0 models of the Allwinner T113-S3 and both N32G455 boards, a simulated printer attached to their pins, and a three.js view of the result.

**Status: in development.** Of the gates in [docs/PLAN.md](docs/PLAN.md#gates), G1 to G6 and G9 have passed in the native build and G7 in headless Chromium ([docs/wasm.md](docs/wasm.md)): a complete image starts from power on through `boot0`, OP-TEE and U-Boot ([docs/bootchain.md](docs/bootchain.md)), the stock UI shows and reacts to touch, and a print started on the stock UI finishes, with the plastic where a correct machine would put it ([docs/path-comparison.md](docs/path-comparison.md)).

The page <https://maci0.github.io/ad5m-emulator/> opens with a recording: the official firmware in the native build, from power on to a finished print. It does not run live in the page yet.

```sh
scripts/build-native.sh   # build/native/qemu-system-arm
```

`bun tools/bridge/live.ts DISK.img --mcus CONTROL_DIR` runs the stock firmware on your computer and shows the printer in the browser ([docs/running.md](docs/running.md#see-it)).

Tests of the heater faults showed that the stock settings let a heater run for minutes after its sensor has failed. [docs/safer-heater-settings.md](docs/safer-heater-settings.md) lists changed settings for a real printer, measured in the emulator.

The repository contains no FlashForge software. The emulator reads the official OTA package that you supply or that the page fetches from the public archive.

Hardware facts come from [ad5m-decomp](https://github.com/maci0/ad5m-decomp). This project is not affiliated with FlashForge. Licence: GPL-2.0-or-later.
