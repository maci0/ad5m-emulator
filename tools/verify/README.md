# tools/verify: artifact scanner

The path comparison for gate G5 is described in `docs/path-comparison.md`.

`scan-artifact.ts DIR` looks for vendor bytes in a directory before it is published. It exits 0 if clean, 1 on a finding and 2 if the hash list is missing, empty or damaged, or `DIR` has no files.

- It finds any listed 4 KiB block at any byte offset, so any 8,191 consecutive bytes of a listed file, and whole files from 64 bytes up. A shorter fragment can go unseen. So can bytes in a form that it does not decode and does not notice: Intel HEX, text with other line ends or with HTML entities, base64 with `%2B`, in lines of fewer than 40 characters or with other text at each line, octal numbers, lists with comments between the numbers, swapped byte order, encrypted or otherwise recoded bytes, and raw deflate, brotli, LZ4 or LZMA streams inside another file.
- It decodes gzip members, zlib streams, zstd frames, PNG pictures, zip entries, long base64 runs, hex dumps, also with the offsets of `xxd`, `hexdump -C` and `od -t x1`, lists of byte values and strings with escapes, as JavaScript and JSON write them, wherever they start, and `.br`, WOFF2 and GLB files, up to four levels deep. Consecutive gzip members count as one stream, so offsets in `base.pack` are offsets in the raw base data.
- PNG pictures are also compared as a bottom-up BGR bitmap and a BGRA framebuffer, the layouts of the stock boot images. A scaled, cropped or recoloured picture does not match.
- GLB buffers with meshopt compression need `web/node_modules/three`; without it such a GLB fails.
- It reports private keys and Wi-Fi credentials: `psk`, `wpa_passphrase` and `ssid` as `wpa_supplicant` and `hostapd` write them, also with escaped quotes. `ssid="%s"`, exactly so, is a format string of `wpa_supplicant` and passes, and so does our own `ssid=AD5M-Twin`.
- It reports `/home/NAME` and `/Users/NAME` and paths below them, which name the user of the build computer. Emscripten's `/home/web_user` and the examples in NumPy pass.
- base64 is found in executables too, and over line breaks and joined strings if its lines have 40 characters or more. An xz or bzip2 stream inside a file fails.
- A link without a target fails.
- `uImage`, `8821cu.ko` and the Klipper MCU images are GPL-derived and give a NOTICE.

## Files it cannot look into

WebP, KTX2, JPEG, audio, video and unknown types fail, as do encrypted or damaged archives, files that only start like one, gzip and zstd files with other bytes behind the last member, PNG pictures with more data than their size says, WOFF2 fonts with anything behind their tables (also metadata) or tables of another size than they say, and GLB files that are cut off or have data that no view names. Two ways out: ship a format it decodes, or add the file's SHA-256 to `reviewed-files.tsv` with its origin and licence. A row turns this one finding into a NOTICE; vendor matches in the file still fail. Any change to the file needs a new row.

One file is accepted as a whole, although it has files of FlashForge: the package of Forge-X 1.4.2, by its SHA-256 in `ACCEPTED` of `scan-artifact.ts`. It gives a NOTICE. The same bytes inside another file, or with one byte changed, fail.

## Open source that vendor files contain too

FlashForge's and NetEase's binaries include open-source code, so a match alone does not say who wrote the bytes. `open-blocks.tsv` lists blocks that come from an upstream release. They give a NOTICE with component and count; every other matching block in the same file still fails.

`derive-open-blocks.ts` writes the file. Its table names the release, licence and SHA-256 of each archive and how the bytes are made; it keeps the blocks that are in the vendor list. To add a component, add its release and derivation. Never copy a hash from a scan. `--check` compares the committed file with a fresh derivation; the test does the same if clang, llvm-objcopy and the cached inputs are there.

| Component | Bytes taken from |
|---|---|
| zlib 1.3.1 | CRC tables, compiled from the archive |
| klipper 0.11.0 | `tmc.py` in the archive |
| glibc 2.21 | constants of libc and libm in the Linaro toolchain archive |
| glibc 2.25 | constants of libm as `tools/rootfs/build.sh` builds it, pinned by SHA-256 |
| openssl 1.0.2d, 1.1.1w, 3.6.5; ffmpeg 4.0.2; x264; qt 4.8.6 | constants of the libraries that `tools/rootfs/build.sh` builds from the archives, pinned by SHA-256; for openssl 1.0.2d also the code |
| u-boot 2018.05 | the boot area that `tools/bootchain/own/build.sh` builds from the archive, pinned by SHA-256 |

The built libraries come from `AD5M_ROOTFS_TAR` and the boot area from `AD5M_OWN_AREA` the first time; both are then kept in the cache. If a rebuild changes one, update its hash in the table only after `tools/rootfs` shows why.

The executable of `scripts/build-local.sh` gives two NOTICEs for openssl, 1.0.2d and 1.1.1w. All four blocks lie in `kObjectData`, 6,308 bytes of `crypto/obj/obj_dat.h` in the BoringSSL that Bun 1.5.0 contains (`3b0ec9f1`), which inherited the start of this table from OpenSSL. They need no row.

## Approved screen recordings

A recorded run may show FlashForge's start screens (owner decision, 2026-12-22). The scanner decodes trace chunks (`docs/trace-format.md`) and splits them into the pixels of the screen records and everything else.

- A start screen match gives a NOTICE only if it lies in a screen record and the chunk's SHA-256 is in `approved-recordings.tsv` with the decision date and owner. Start screens are `boot.img`, `start.img`, `end.img`, `bootlogo.bmp` and `fastbootlogo.bmp`; blocks that other vendor files hold too do not count, except those `mcu.img` shares with them.
- Any other match in the pixels fails, as does every match or secret in console, UART and all other records. The start screens fail as files of their own.
- A chunk with screen records that is not listed fails even without a match. Partial, scaled or composed pictures do not match block by block, so a person has to look at them.
- A chunk with an unknown record, a wrong length or trailing bytes gets no exception.
- A file named `chunk-NNNN.bin.gz`, or listed in a trace manifest in the same directory, that does not read as a chunk fails as "unreadable recording". So does a manifest that is malformed, lists a missing file, or says `"framebuffer": "recorded"` while its chunks hold no screen record, and a `deposition.bin.gz` that does not equal the deposition records of its chunks.

Recorder, player and scanner share one definition of the records, `web/src/twin/trace-records.ts`.

UI pictures are stored compressed in `firmwareExe`; as displayed they match nothing in the list. The approval row covers them, not a comparison.

To approve a recording, watch it, then add one row per chunk with screen records. Any change to a chunk needs a new row.
To see what a list would do before you change the real one, pass it with `--approved FILE`.

## The vendor list

`vendor-hashes.bin` (layout in `hash-list.ts`) holds truncated hashes of all blocks of all listed packages, nested archives included, and no vendor bytes. Blocks that repeat one 1-, 2- or 4-byte value are left out: they are plain screen fills. To rebuild it:

```sh
AD5M_OTA_FILES=/path/a.tgz:/path/b.tgz AD5M_DEPS_DIR=/path/to/boot-chain AD5M_BOOT_AREA=/path/to/area bun tools/verify/gen-vendor-hashes.ts
```

Needs `tar`, `unzip`, `unrar`, `gzip`, `xz`, `zstd` and `bzip2` for the formats in use. The committed list covers 28 stock packages, 5.1.9 and 5.2.0 included, and the stock boot area: `boot0`, both TOC1 packages and the U-Boot environment. `AD5M_BOOT_AREA` is the output of `tools/bootchain/build.sh`. The environment is one block of text and zeros, so its text in another layout, for example as a list of lines, is not found. With `AD5M_BOOT_AREA` set, the test plants each part.
