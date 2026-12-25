// Collects the profile of a build made with -fprofile-generate, for a build
// with -fprofile-use. Usage: bun wasm/test/profraw.ts BUILD DISK OUT [STATE]
//   Without STATE from power on. SPAN=20 virtual seconds, LIMIT=600 s.
// SPDX-License-Identifier: GPL-2.0-or-later
import { DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { runVm } from './run';

const MAGIC = 0xff6c70726f667281n;
const VERSION = 10n;
const HEADER = 16 * 8;
const RECORD = 64;
/** In a record: address of the counters, their number, then three numbers of values. */
const COUNTERS = 16, N_COUNTERS = 48, SITES = 52;

/**
 * Makes a raw profile of a wasm64 build readable for llvm-profdata, in place.
 * LLVM stores the place of a function's counters relative to its record
 * (RelativeCounterPtr in compiler-rt, InstrProfData.inc, raw format 10). The
 * linker has no such relocation for wasm64 and leaves the address itself, so the
 * address of the record is taken off here. A file can hold several profiles.
 */
export function relativeCounters(raw: Uint8Array): void {
  const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const size = (at: number): number => Number(v.getBigUint64(at, true));
  for (let at = 0; at < raw.length;) {
    // Header: magic, version, ids, records, padding, counters, padding, bitmap, padding, names, delta, ..., vtables, their names.
    const head = (i: number): number => size(at + i * 8);
    if (raw.length - at < HEADER || v.getBigUint64(at, true) !== MAGIC || (v.getBigUint64(at + 8, true) & 0xffffffffn) !== VERSION || head(7) || head(13)) throw new Error('not a raw profile of format 10 with counters only');
    const data = at + HEADER + head(2), n = head(3), counters = head(5);
    const places: bigint[] = [];
    let first = -1n, last = -1n;
    for (let i = 0; i < n; i++) {
      const p = v.getBigUint64(data + i * RECORD + COUNTERS, true), end = p + 8n * BigInt(v.getUint32(data + i * RECORD + N_COUNTERS, true));
      places.push(p);
      if (first < 0n || p < first) first = p;
      if (end > last) last = end;
    }
    if (n === 0 || last !== first + 8n * BigInt(counters)) throw new Error('the counters do not fill their section');
    const records = first - v.getBigUint64(at + 10 * 8, true);
    // Wraps at 64 bits, as LLVM adds it.
    places.forEach((p, i) => v.setBigUint64(data + i * RECORD + COUNTERS, p - records - BigInt(i * RECORD), true));
    const padded = (bytes: number): number => Math.ceil(bytes / 8) * 8;
    at = data + n * RECORD + head(4) + counters * 8 + head(6) + head(8) + padded(head(9)) + padded(head(14));
    // Data of the values: a size and a number of kinds, then the rest.
    for (let i = 0; i < n; i++) if ([0, 2, 4].some((o) => v.getUint16(data + i * RECORD + SITES + o, true) !== 0)) at += v.getUint32(at, true);
    if (at > raw.length) throw new Error('the profile is cut off');
  }
}

async function main(): Promise<void> {
  const [build, disk, out, state] = process.argv.slice(2);
  if (!build || !disk || !out) throw new Error('usage: bun wasm/test/profraw.ts BUILD DISK OUT [STATE]');
  const root = new URL('../..', import.meta.url).pathname;
  const span = Number(process.env.SPAN ?? 20);

  let first = -1;
  let asked = false;
  let profile: Uint8Array | null = null;
  let log = '';
  await runVm({
    build, args: [], disk, printer: { icount: DEFAULT_ICOUNT },
    files: { '/eboard-boot.bin': `${root}build/iap/eboard_iap_64k.bin` },
    ...(state ? { state } : { turbo: true }),
    limitMs: Number(process.env.LIMIT ?? 600) * 1000,
    onExport: (name, data) => { if (name === 'profraw') profile = data; },
    onReport(r) {
      log += r.log;
      if (r.phase === 'error' || profile || (asked && r.log.includes('no profile'))) return 'stop';
      if (r.phase !== 'running' || !r.clocks) return undefined;
      if (first < 0) first = r.clocks.vtimeS;
      if (asked || r.clocks.vtimeS - first < span) return undefined;
      asked = true;
      return { do: 'profraw' };
    },
  });
  if (profile) {
    relativeCounters(profile);
    await Bun.write(out, profile);
  }
  console.log(profile ? `${out}: ${(profile as Uint8Array).length} bytes` : `FAIL\n${log.slice(-1500)}`);
  process.exit(profile ? 0 : 1);
}

if (import.meta.main) await main();
