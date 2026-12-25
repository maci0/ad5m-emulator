# AD5M Twin Trace Format

Compact, seekable trace format for recorded native QEMU runs.
The recorder lives in W9 (`tools/bridge/`); the browser player lives in
`web/src/twin/replay.ts` and decodes chunks in a Web Worker using
`DecompressionStream('gzip')`.

## Layout

A trace is a directory (or static HTTP prefix) containing:

- `manifest.json`: index and metadata
- `chunk-NNNN.bin.gz`: gzip-compressed binary chunks, 0-indexed
- `deposition.bin.gz`: all deposition records once more, if there are any

## `manifest.json`

```json
{
  "format": "ad5m-trace",
  "version": 1,
  "snapshotHz": 30,
  "durationNs": "12345000000",
  "framebuffer": "recorded",
  "lost": { "deposition": 0, "uart": 0, "mmio": 0 },
  "fbWidth": 800,
  "fbHeight": 480,
  "mmioRegions": [
    { "name": "PIO", "base": 33554432, "size": 3072, "core": 0, "stub": false }
  ],
  "chunks": [
    {
      "file": "chunk-0000.bin.gz",
      "startNs": "0",
      "endNs": "10000000000",
      "byteLength": 148203,
      "keyframe": true,
      "depositionsBefore": 0
    }
  ],
  "deposition": { "file": "deposition.bin.gz", "count": 45760, "byteLength": 262457 },
  "chapters": [{ "id": "home", "ns": "150610147223" }]
}
```

- `durationNs`, `startNs`, `endNs`: decimal strings of unsigned 64-bit
  virtual nanoseconds (JSON cannot safely represent `uint64` as numbers).
- `snapshotHz`: most states per virtual second. A slow guest or a busy host
  gives fewer.
- `framebuffer`: `recorded`, or `omitted` if the screen was left out on
  purpose. `ReplayBackend.framebuffer()` then returns `null` and the page shows
  a neutral screen.
- `lost`: ring records that were overwritten before the bridge read them.
- `chunks`: sorted by `startNs`, non-overlapping. Each starts with a `SNAPSHOT`.
  A `keyframe: true` chunk also starts with the whole screen. Seeking draws the
  screen updates from the last keyframe on, and reads everything else from the
  target chunk alone. An open console also gets the text of all chunks before
  it; those that were not played are loaded for that.
- `deposition`: `null` if there are no deposition records. Otherwise the file
  holds the `count` records of all chunks in order: each `uint32` of a record
  minus the same one of the record before it (the first minus 0), modulo 2^32,
  stored as 32 byte planes (byte 0 of every record, then byte 1, and so on).
  The player loads it once. A seek delivers the first `depositionsBefore`
  records of it, then those of the target chunk, so the plastic is complete
  without the earlier chunks. The leak scanner checks that the file equals the
  records of the chunks.
- `chapters` (optional): found in the records by `web/src/twin/chapters.ts`, in
  order of time. `power`: first state. `kernel`: first kernel line on the
  console. `home`: first stock home page. `homing`: first motion after it.
  `heating`: the bed heater comes on after that. `first-layer`: first extrusion
  (the purge line). `last-layer`: first extrusion of the highest layer. `done`:
  the dialog "Printing completed". A chapter that did not happen is left out.
  `record.ts` writes them; `bun tools/bridge/index-trace.ts DIR` adds them,
  and `deposition`, to an older recording.

## Chunk Binary Format

Each decompressed chunk is a sequence of little-endian tagged records:

| Field | Type | Description |
|---|---|---|
| `tag` | `uint8` | Record type (table below) |
| `flags` | `uint8` | Always 0 |
| `len` | `uint32` | Byte length of `payload` |
| `payload` | `uint8[len]` | Record body |

`web/src/twin/trace-records.ts` defines these records and the manifest for the
recorder, the player and the leak scanner. All three reject a chunk with an
unknown tag, a wrong length, or bytes that belong to no record.

### Record Tags

| Tag | Name | Payload |
|---|---|---|
| `1` | `SNAPSHOT` | Raw `Ad5mTwinState` struct bytes (little-endian, ABI from `twin_state.h`): 272, or the first 256 of them in recordings before the clocks and the processor temperature came in |
| `2` | `DEPOSITION` | `count: uint32`, followed by `count` raw `Ad5mDepRecord` structs |
| `3` | `UART` | `count: uint32`, followed by `count` raw `Ad5mUartRecord` structs |
| `4` | `MMIO` | `count: uint32`, followed by `count` raw `Ad5mMmioRecord` structs |
| `5` | `FB_RECT` | `x: uint16`, `y: uint16`, `w: uint16`, `h: uint16`, followed by `w * h * 4` RGBA8 pixels |
| `6` | `MMIO_COUNTS` | `count: uint32` (number of regions), followed by `count` pairs of `(reads: uint32, writes: uint32)` |
| `7` | `DRAM_HEAT` | `AD5M_DRAM_PAGES` (4096) raw `uint8` saturating heat buckets |
| `8` | `CONSOLE` | Raw UTF-8/VT100 bytes emitted on UART3 |

### Order and thinning

- Records follow the first `SNAPSHOT` that includes them. The player releases
  them together with that state, at the pace of virtual time.
- All deposition and UART records are kept. States, counters and heat are
  thinned by virtual time; the last state is always kept.
- `FB_RECT` holds 16x16 tiles that changed since the last recorded picture,
  joined into rectangles, at most 10 pictures per virtual second.
- MMIO records exist only while the trace is switched on (`AD5M_CMD_MMIO_TRACE`).
- Whole chunks are gzip-compressed; the browser decompresses them with the
  standard `DecompressionStream('gzip')` API inside `replay-worker.ts`.

## Recording

`tools/bridge/record.ts` records from a running bridge. Defaults: 10 s chunks,
30 states/s, counters and heat once per second, 10 pictures/s, a keyframe every
30 s.

The opening recording, from power on to the end of the first print, takes one
command. `AREA` is the output of `tools/bootchain/build.sh`:

```sh
bun tools/bridge/record-boot.ts IMAGE .scratch/opening --mcus DIR --area AREA --icount shift=0,sleep=off
bun tools/bridge/thin-trace.ts .scratch/opening/trace .scratch/opening/thin
bun tools/bridge/inspect-trace.ts .scratch/opening/thin .scratch/opening/look --private FILE
bun tools/bridge/trace-size.ts .scratch/opening/thin
```

The first command compares the recording with the live run: first and last state
field by field, and the screen after 15 seeks. It exits 1 on a difference.
Without `--area` or `--flash-boot` it starts the kernel directly. Without
`--icount` a busy host leaves gaps in the virtual time. At `shift=1` the chamber
light stays off after the start ([running.md](running.md)).

`thin-trace.ts` leaves states, deposition, console text and UART bytes as they
are. It keeps 5 pictures per second and a keyframe per minute, and rounds UART
times down to 1 ms.

`inspect-trace.ts` fails on more than 0.25 s between two states and on lost
records. It looks for identity data in the console text, the UART bytes,
the manifest, the raw chunks and the text in the pictures, and writes each distinct
picture as PNG. Look at all of them before you publish: it reads text only as
well as tesseract does. `--private` takes the personal values of the unit the
image was built from, one per line; keep that file in `.scratch/`.

Use only the neutral image for a recording that will be published.

## Publishing

The recording is not in git. A release of the repository holds it as
`opening.tar`, and `.github/workflows/pages.yml` names the address and SHA-256.
The workflow unpacks it to `opening/` of the site, builds the page with
`VITE_OPENING=opening/`, and scans the result. For a new recording:

1. Search it with `inspect-trace.ts --private FILE`, compare the print with
   `compare-motion.ts --trace`, and look at the screens.
2. Pack it: `tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0
   --mode=u=rwX,go=rX -cf opening.tar -C TRACE_DIR .`
3. Add the chunks to `tools/verify/approved-recordings.tsv`.
4. Upload it to a new release `opening-N` and change the two values in the
   workflow. Never replace a file of an old release.

## Playback on the page

`OpeningView` in `web/src/twin/opening.ts` is a `TwinBackend` that plays a
recording, and is the one object the page needs:

```ts
const twin = new OpeningView('./opening', { fallback: () => demo.twin });
twin.onReset(() => { /* drop the plastic and the records not drawn yet */ });
twin.onState((s) => { /* s.label, s.playing, s.recording?.chapters, s.problem */ });
void twin.start();
// play(), pause(), seek(ns), setSpeed(x); later:
twin.attachLive(new NativeTwinBackend(url));
```

- Always show `state().label`. It is "Recording", "Simulated run, no
  firmware", "Real firmware" or "Real firmware, native".
- A recording that is missing, malformed, or fails while it plays is replaced by
  the simulated run; `problem` holds the reason.
- `attachLive` starts the machine and takes over with its first state while
  running. The recording plays until then, and plays on if the machine fails.
  The page must call `snapshot()` regularly, as the 3D view does every frame: the
  change happens there.
- On a change of source, pose, temperatures, fans and lights glide to the new
  source in 1.2 s. `snapshot().vtimeNs` runs on across sources; the machine's own
  time is `machineTimeNs()`.
- A recording ignores commands (`interactive` is false).
- A seek calls `onReset`, then delivers every deposition record up to the new
  time, those of earlier chunks as one batch.
