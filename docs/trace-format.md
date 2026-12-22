# AD5M Twin Trace Format

Compact, seekable trace format for recorded native QEMU runs.
The recorder lives in W9 (`tools/bridge/`); the browser player lives in
`web/src/twin/replay.ts` and decodes chunks in a Web Worker using
`DecompressionStream('gzip')`.

## Layout

A trace is a directory (or static HTTP prefix) containing:

- `manifest.json`: index and metadata
- `chunk-NNNN.bin.gz`: gzip-compressed binary chunks, 0-indexed

## `manifest.json`

```json
{
  "format": "ad5m-trace",
  "version": 1,
  "snapshotHz": 60,
  "durationNs": "12345000000",
  "fbWidth": 800,
  "fbHeight": 480,
  "mmioRegions": [
    { "name": "PIO", "base": 33554432, "size": 3072, "core": 0, "stub": false }
  ],
  "chunks": [
    {
      "file": "chunk-0000.bin.gz",
      "startNs": "0",
      "endNs": "2000000000",
      "byteLength": 148203,
      "keyframe": true
    }
  ]
}
```

- `durationNs`, `startNs`, `endNs`: decimal strings of unsigned 64-bit
  virtual nanoseconds (JSON cannot safely represent `uint64` as numbers).
- `snapshotHz`: nominal snapshot rate (60 Hz or lower).
- `chunks`: sorted by `startNs`, non-overlapping. A `keyframe: true` chunk
  starts with a full `SNAPSHOT` and full framebuffer state so seeking only
  needs to decode from the nearest preceding keyframe chunk.

## Chunk Binary Format

Each decompressed chunk is a sequence of little-endian tagged records:

| Field | Type | Description |
|---|---|---|
| `tag` | `uint8` | Record type (table below) |
| `flags` | `uint8` | Type-specific flags (0 if unused) |
| `len` | `uint32` | Byte length of `payload` |
| `payload` | `uint8[len]` | Record body |

### Record Tags

| Tag | Name | Payload |
|---|---|---|
| `1` | `SNAPSHOT` | Raw `Ad5mTwinState` struct bytes (little-endian, ABI from `twin_state.h`) |
| `2` | `DEPOSITION` | `count: uint32`, followed by `count` raw `Ad5mDepRecord` structs |
| `3` | `UART` | `count: uint32`, followed by `count` raw `Ad5mUartRecord` structs |
| `4` | `MMIO` | `count: uint32`, followed by `count` raw `Ad5mMmioRecord` structs |
| `5` | `FB_RECT` | `fbSeq: uint32`, `x: uint16`, `y: uint16`, `w: uint16`, `h: uint16`, followed by `w * h * 4` RGBA8 pixels |
| `6` | `MMIO_COUNTS` | `count: uint32` (number of regions), followed by `count` pairs of `(reads: uint32, writes: uint32)` |
| `7` | `DRAM_HEAT` | `AD5M_DRAM_PAGES` (4096) raw `uint8` saturating heat buckets |
| `8` | `CONSOLE` | Raw UTF-8/VT100 bytes emitted on UART3 |

### Seeking and Compression

- Snapshots are recorded at 60 Hz or lower.
- All deposition records in the chunk time range are preserved.
- UART and MMIO records may be sampled by the recorder.
- Framebuffer changes are encoded as dirty rectangles (`FB_RECT`).
- Whole chunks are gzip-compressed; the browser decompresses them with the
  standard `DecompressionStream('gzip')` API inside `replay-worker.ts`.
