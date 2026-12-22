# tools/verify: artifact scanner

`scan-artifact.ts DIR` proves that a directory holds no vendor bytes before it is published. It exits 0 if clean, 1 on a finding and 2 if the hash list is missing, empty or damaged, or `DIR` has no files.

- It finds any listed 4 KiB block at any byte offset, so any 8,191 consecutive bytes of a listed file, and whole files from 64 bytes up. A shorter fragment can go unseen.
- It decodes gzip members, zstd frames, PNG pictures, zip entries and long base64 runs wherever they start, and `.br`, WOFF2 and GLB files, up to four levels deep. Consecutive gzip members count as one stream, so offsets in `base.pack` are offsets in the raw base data.
- PNG pictures are also compared as a bottom-up BGR bitmap and a BGRA framebuffer, the layouts of the stock boot images. A scaled, cropped or recoloured picture does not match.
- GLB buffers with meshopt compression need `web/node_modules/three`; without it such a GLB fails.
- It reports private keys and Wi-Fi credentials.
- `uImage`, `8821cu.ko` and the Klipper MCU images are GPL-derived and give a NOTICE.

## Files it cannot look into

WebP, KTX2, JPEG, audio, video and unknown types fail, as do encrypted or damaged archives. Two ways out: ship a format it decodes, or add the file's SHA-256 to `reviewed-files.tsv` with its origin and licence. A row turns this one finding into a NOTICE; vendor matches in the file still fail. Any change to the file needs a new row.

## Open source that vendor files contain too

FlashForge's and NetEase's binaries include open-source code, so a match alone does not say who wrote the bytes. `open-blocks.tsv` lists blocks that come from an upstream release. They give a NOTICE with component and count; every other matching block in the same file still fails.

`derive-open-blocks.ts` writes the file. It downloads the release named in its table, checks the archive's SHA-256, makes the bytes from it, and keeps the blocks that are in the vendor list. To add a component, add its release and derivation to that table. Never copy a hash from a scan. `--check` compares the committed file with a fresh derivation; the test does the same if clang, llvm-objcopy and the cached archives are there.

First entry: one block of the CRC tables of zlib 1.3.1, which `qemu-system-arm.wasm` and `libnim.so` share.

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
AD5M_OTA_FILES=/path/a.tgz:/path/b.tgz AD5M_DEPS_DIR=/path/to/boot-chain bun tools/verify/gen-vendor-hashes.ts
```

Needs `tar`, `unzip`, `unrar`, `gzip`, `xz`, `zstd` and `bzip2` for the formats in use. The committed list covers 28 stock packages, 5.1.9 and 5.2.0 included.
