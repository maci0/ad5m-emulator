// What the guest wrote to its disk, beside a base that never changes.
//
// data     slots of 2 KiB. A block of the disk that was written has one.
// index    a 32 byte header, then batches: count, checksum, count entries.
//          An entry is a block number, and its slot with a bit for each of the
//          four sectors that are valid. Later entries replace earlier ones.
//          Blocks that the guest erased have no slot and read as zeros.
//
// Data is written before the index names it, and each checksum covers the one
// before it. So a page that ends at any moment leaves the disk as it was after
// some earlier write, like a printer that loses its power.
//
// A saved machine belongs to one moment of its disk. pin() keeps that moment:
// its slots are not overwritten, later writes go into new ones, and
// returnTo() drops everything after it.
// SPDX-License-Identifier: GPL-2.0-or-later

/** The part of FileSystemSyncAccessHandle that is used. */
export interface SyncFile {
  read(into: Uint8Array, options: { at: number }): number;
  write(data: Uint8Array, options: { at: number }): number;
  getSize(): number;
  truncate(size: number): void;
  flush(): void;
}
export type BaseRead = (offset: number, length: number) => Promise<Uint8Array>;

export const SECTOR = 512;
const BLOCK = 2048;
const SECTORS = BLOCK / SECTOR;
const FULL = (1 << SECTORS) - 1;
/** Blocks per page of the map. */
const PAGE = 1024;
const HEADER = 32;
const MAGIC = 0x4d354441; // "AD5M"
const VERSION = 1;
/** Entries with these numbers are marks. The second word of RELEASE is the place of the pin that stays, or 0. */
const PIN = 0xffffffff;
const RELEASE = 0xfffffffe;
/** The next entry is the first block and the count of an erased range. Both are in a batch of their own. */
const ERASE = 0xfffffffd;
/** Value of an erased block: all sectors are valid and there is no slot. */
const ERASED = FULL;
const ERASED_PAGE = new Uint32Array(PAGE).fill(ERASED);
/** What release() and the start of a machine can add to the index after a pin. */
export const MARK_BYTES = 16;
/** Bounds memory while an index is read. */
const MAX_BATCH = 1 << 20;

/** The browser has no room, or allows none. Nothing was lost: the write can be repeated. */
export class StorageFull extends Error {
  constructor(cause?: unknown) {
    super('The browser has no space left for the printer\'s disk. Make room, for example by deleting files on this computer, the saved state, a kept package or a printer that you no longer need, and try again.', { cause });
  }
}

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(data: Uint8Array, start: number): number {
  let c = ~start;
  for (const b of data) c = (TABLE[(c ^ b) & 255] ?? 0) ^ (c >>> 8);
  return ~c >>> 0;
}

/** Block number to slot << 4 | valid sectors, 0 for "from the base". Slot numbers start at 1. Pages may be ERASED_PAGE itself. */
class BlockMap {
  private readonly pages = new Map<number, Uint32Array>();
  get(block: number): number {
    return this.pages.get(Math.floor(block / PAGE))?.[block % PAGE] ?? 0;
  }
  set(block: number, value: number): void {
    const n = Math.floor(block / PAGE);
    let page = this.pages.get(n);
    if (!page) this.pages.set(n, page = new Uint32Array(PAGE));
    else if (page === ERASED_PAGE) this.pages.set(n, page = page.slice());
    page[block % PAGE] = value;
  }
  /** Calls `old` with each slot that is not used any more. Returns false if all of it was erased already. */
  erase(first: number, count: number, old: (slot: number) => void): boolean {
    let changed = false;
    for (let b = first; b < first + count;) {
      const n = Math.floor(b / PAGE);
      const page = this.pages.get(n);
      const end = Math.min(first + count, (n + 1) * PAGE);
      if (page !== ERASED_PAGE) {
        for (let i = b; i < end; i++) {
          const v = page?.[i % PAGE] ?? 0;
          if (v === ERASED) continue;
          changed = true;
          if (v >>> 4) old(v >>> 4);
          if (end - b < PAGE) this.set(i, ERASED);
        }
        if (end - b === PAGE) this.pages.set(n, ERASED_PAGE);
      }
      b = end;
    }
    return changed;
  }
  copy(): BlockMap {
    const c = new BlockMap();
    for (const [n, page] of this.pages) c.pages.set(n, page === ERASED_PAGE ? page : page.slice());
    return c;
  }
  *numbers(): Generator<number> {
    for (const [n, page] of this.pages) for (let i = 0; i < PAGE; i++) if (page[i]) yield n * PAGE + i;
  }
  *slots(): Generator<number> {
    for (const page of this.pages.values()) if (page !== ERASED_PAGE) for (const v of page) if (v >>> 4) yield v >>> 4;
  }
  same(other: BlockMap): boolean {
    for (const n of new Set([...this.pages.keys(), ...other.pages.keys()])) {
      const [a, b] = [this.pages.get(n), other.pages.get(n)];
      if (a !== b) for (let i = 0; i < PAGE; i++) if ((a?.[i] ?? 0) !== (b?.[i] ?? 0)) return false;
    }
    return true;
  }
}

/** A moment of the disk: the length of the index, and its checksum there. */
export interface Moment { at: number; sum: number }

function put(file: SyncFile, data: Uint8Array, at: number): void {
  let n: number;
  try {
    n = file.write(data, { at });
  } catch (e) {
    throw new StorageFull(e);
  }
  if (n !== data.length) throw new StorageFull();
}

export class DiskChanges {
  private map = new BlockMap();
  private readonly pins = new Map<number, { sum: number; map: BlockMap }>();
  /** Slots of the pinned moments. */
  private pinned = new Set<number>();
  private free: number[] = [];
  private nextSlot = 1;
  /** Not used any more, but the index on the medium may still name them. */
  private left: number[] = [];
  /** Entries whose data is there, not yet in the index. */
  private pending: number[] = [];
  /** Slots taken since the last commit: the index does not name them yet. */
  private fresh = new Set<number>();
  private end = HEADER;
  private sum = 0;

  /** Reads the index up to its first incomplete batch. */
  constructor(private readonly data: SyncFile, private readonly index: SyncFile, private readonly size: number) {
    if (size % SECTOR !== 0) throw new Error('The size of the disk is not a multiple of 512 bytes');
    const header = new Uint32Array(HEADER / 4);
    const bytes = new Uint8Array(header.buffer);
    const have = index.read(bytes, { at: 0 });
    if (have === HEADER && header[0] === MAGIC && header[1] !== VERSION) {
      throw new Error('The changes of this disk were stored by another version of this page');
    }
    if (have < HEADER || header[0] !== MAGIC || header[7] !== crc32(bytes.subarray(0, HEADER - 4), 0)) {
      // An index without a complete header has no batch yet.
      if (index.getSize() > HEADER) throw new Error('The stored changes of this disk are damaged');
      header.fill(0);
      header[0] = MAGIC;
      header[1] = VERSION;
      header[7] = crc32(bytes.subarray(0, HEADER - 4), 0);
      put(index, bytes, 0);
    }
    this.replay();
    if (index.getSize() > this.end) index.truncate(this.end);
    this.collect();
  }

  private replay(): void {
    const total = this.index.getSize();
    const head = new Uint32Array(2);
    while (this.end + 8 <= total) {
      if (this.index.read(new Uint8Array(head.buffer), { at: this.end }) !== 8) break;
      const [count = 0, sum = 0] = head;
      if (count === 0 || count > MAX_BATCH || this.end + 8 + count * 8 > total) break;
      const entries = new Uint32Array(count * 2);
      const bytes = new Uint8Array(entries.buffer);
      if (this.index.read(bytes, { at: this.end + 8 }) !== bytes.length || crc32(bytes, this.sum) !== sum) break;
      // The computer lost its power before the data was on the medium.
      if (entries[0] !== ERASE && !this.holds(entries)) break;
      this.end += 8 + bytes.length;
      this.sum = sum;
      if (entries[0] === ERASE) {
        const [, , first = 0, blocks = 0] = entries;
        if (count !== 2 || (first + blocks) * BLOCK > this.size) throw new Error('The stored changes of this disk are damaged');
        this.map.erase(first, blocks, () => {});
        continue;
      }
      for (let i = 0; i < entries.length; i += 2) this.apply(entries[i] ?? 0, entries[i + 1] ?? 0);
    }
  }

  /** The data file has the slots that these entries name. */
  private holds(entries: Uint32Array): boolean {
    const slots = Math.floor(this.data.getSize() / BLOCK);
    for (let i = 0; i < entries.length; i += 2) if ((entries[i] ?? 0) < ERASE && (entries[i + 1] ?? 0) >>> 4 >= slots) return false;
    return true;
  }

  private apply(block: number, value: number): void {
    if (block === PIN) this.pins.set(this.end, { sum: this.sum, map: this.map.copy() });
    else if (block === RELEASE) {
      for (const at of [...this.pins.keys()]) if (at !== value) this.pins.delete(at);
    } else {
      if (block * BLOCK >= this.size || value >>> 4 === 0) throw new Error('The stored changes of this disk are damaged');
      this.map.set(block, value);
    }
  }

  /** Find the slots nobody needs. */
  private collect(): void {
    this.pinned = new Set();
    for (const { map } of this.pins.values()) for (const s of map.slots()) this.pinned.add(s);
    const used = new Set(this.pinned);
    for (const s of this.map.slots()) used.add(s);
    this.nextSlot = 1;
    for (const s of used) if (s >= this.nextSlot) this.nextSlot = s + 1;
    this.free = [];
    this.left = [];
    for (let s = this.nextSlot - 1; s > 0; s--) if (!used.has(s)) this.free.push(s);
  }

  /** Bytes stored for this disk. */
  get stored(): number { return this.data.getSize() + this.index.getSize(); }

  async read(offset: number, length: number, base: BaseRead): Promise<Uint8Array> {
    if (offset % SECTOR || length % SECTOR || offset < 0 || offset + length > this.size) throw new Error('A read outside of the disk');
    if (length === 0) return new Uint8Array(0);
    // What is changed is read now: a write can come while the base is fetched.
    let ours: Uint8Array | null = null;
    let from: boolean[] | null = null;
    let missing = false;
    for (let at = 0; at < length;) {
      const block = Math.floor((offset + at) / BLOCK);
      const within = (offset + at) % BLOCK;
      const value = this.map.get(block);
      // Blocks in slots that follow each other are read at once.
      let run = Math.min(BLOCK - within, length - at);
      if (value === 0) {
        missing = true;
      } else if ((value & 15) === FULL) {
        const step = value === ERASED ? 0 : 1;
        while (at + run < length && this.map.get(block + (within + run) / BLOCK) === value + step * (((within + run) / BLOCK) << 4)) {
          run += Math.min(BLOCK, length - at - run);
        }
        ours ??= new Uint8Array(length);
        from ??= new Array<boolean>(length / SECTOR).fill(false);
        if (value !== ERASED) this.fetch(ours.subarray(at, at + run), (value >>> 4) * BLOCK + within);
        for (let i = 0; i < run; i += SECTOR) from[(at + i) / SECTOR] = true;
      } else {
        for (let i = 0; i < run; i += SECTOR) {
          const valid = (value >> ((within + i) / SECTOR) & 1) === 1;
          if (valid) {
            ours ??= new Uint8Array(length);
            from ??= new Array<boolean>(length / SECTOR).fill(false);
            this.fetch(ours.subarray(at + i, at + i + SECTOR), (value >>> 4) * BLOCK + within + i);
            from[(at + i) / SECTOR] = true;
          } else {
            missing = true;
          }
        }
      }
      at += run;
    }
    if (!ours || !from) return base(offset, length);
    if (!missing) return ours;
    const out = (await base(offset, length)).slice();
    for (let s = 0; s < from.length; s++) {
      if (from[s]) out.set(ours.subarray(s * SECTOR, (s + 1) * SECTOR), s * SECTOR);
    }
    return out;
  }

  private fetch(into: Uint8Array, at: number): void {
    if (this.data.read(into, { at }) !== into.length) throw new Error('The stored changes of this disk are damaged');
  }

  /** Offsets of the 2 KiB blocks that differ from the base, at least in part. */
  *blocks(): Generator<number> {
    for (const block of this.map.numbers()) yield block * BLOCK;
  }

  /** In the order of the calls. Complete after commit(). Throws StorageFull before it changed anything that counts. */
  write(offset: number, data: Uint8Array): void {
    if (offset % SECTOR || data.length % SECTOR || offset < 0 || offset + data.length > this.size) {
      throw new Error('A write outside of the disk');
    }
    let run: { slot: number; from: number; to: number; entries: number[] } | null = null;
    const finish = () => {
      if (!run) return;
      try {
        put(this.data, data.subarray(run.from, run.to), run.slot * BLOCK);
      } catch (e) {
        for (let s = run.slot + (run.to - run.from) / BLOCK - 1; s >= run.slot; s--) this.free.push(s);
        throw e;
      }
      for (let i = 0; i < run.entries.length; i += 2) {
        this.name(run.entries[i] ?? 0, run.entries[i + 1] ?? 0);
        this.fresh.add(run.slot + i / 2);
      }
      run = null;
    };
    for (let at = 0; at < data.length;) {
      const block = Math.floor((offset + at) / BLOCK);
      const within = (offset + at) % BLOCK;
      const n = Math.min(BLOCK - within, data.length - at);
      const old = this.map.get(block);
      if (old >>> 4 && !this.pinned.has(old >>> 4)) {
        finish();
        let mask = 0;
        for (let s = within / SECTOR; s < (within + n) / SECTOR; s++) mask |= 1 << s;
        // What the index already names must not be overtaken by this write.
        if (!this.fresh.has(old >>> 4)) this.commit();
        put(this.data, data.subarray(at, at + n), (old >>> 4) * BLOCK + within);
        if ((old | mask) !== old) this.name(block, old | mask);
      } else if (n === BLOCK) {
        if (run && (this.free.at(-1) ?? this.nextSlot) !== run.slot + (run.to - run.from) / BLOCK) finish();
        const slot = this.free.pop() ?? this.nextSlot++;
        run ??= { slot, from: at, to: at, entries: [] };
        run.entries.push(block, (slot << 4 | FULL) >>> 0);
        run.to += BLOCK;
      } else {
        finish();
        const whole = new Uint8Array(BLOCK);
        let mask = old & 15;
        if (old >>> 4) this.fetch(whole, (old >>> 4) * BLOCK);
        whole.set(data.subarray(at, at + n), within);
        for (let s = within / SECTOR; s < (within + n) / SECTOR; s++) mask |= 1 << s;
        const slot = this.free.at(-1) ?? this.nextSlot;
        put(this.data, whole, slot * BLOCK);
        if (this.free.length) this.free.pop();
        else this.nextSlot++;
        this.name(block, (slot << 4 | mask) >>> 0);
        this.fresh.add(slot);
      }
      at += n;
    }
    finish();
  }

  /** In the order of the calls, and complete at once. The range then reads as zeros and needs no space. */
  erase(offset: number, length: number): void {
    if (offset % SECTOR || length % SECTOR || offset < 0 || offset + length > this.size) {
      throw new Error('A write outside of the disk');
    }
    const first = Math.ceil(offset / BLOCK);
    const last = Math.floor((offset + length) / BLOCK);
    if (last <= first) return this.write(offset, new Uint8Array(length));
    if (first * BLOCK > offset) this.write(offset, new Uint8Array(first * BLOCK - offset));
    if (last * BLOCK < offset + length) this.write(last * BLOCK, new Uint8Array(offset + length - last * BLOCK));
    this.commit();
    // First here: a copy costs little, and the map must not be ahead of a failed write.
    const after = this.map.copy();
    const left: number[] = [];
    if (!after.erase(first, last - first, (slot) => { if (!this.pinned.has(slot)) left.push(slot); })) return;
    this.append([ERASE, 0, first, last - first]);
    this.map = after;
    for (const slot of left) this.left.push(slot);
  }

  private name(block: number, value: number): void {
    this.map.set(block, value);
    this.pending.push(block, value);
  }

  /** Everything written so far survives the end of this page. */
  commit(): void {
    if (this.pending.length === 0) return;
    this.append(this.pending);
    this.pending = [];
    this.fresh.clear();
  }

  private append(entries: readonly number[]): void {
    for (let i = 0; i < entries.length; i += MAX_BATCH) {
      const words = new Uint32Array(2 + Math.min(MAX_BATCH, entries.length - i));
      words.set(entries.slice(i, i + MAX_BATCH), 2);
      const bytes = new Uint8Array(words.buffer);
      words[0] = (words.length - 2) / 2;
      const sum = crc32(bytes.subarray(8), this.sum);
      words[1] = sum;
      put(this.index, bytes, this.end);
      this.end += bytes.length;
      this.sum = sum;
    }
  }

  /** Keep the present state of the disk for a saved machine. */
  pin(): Moment {
    this.commit();
    this.append([PIN, 0]);
    this.pins.set(this.end, { sum: this.sum, map: this.map.copy() });
    this.data.flush();
    this.index.flush();
    this.collect();
    return { at: this.end, sum: this.sum };
  }

  /** Keep only this moment, or none. The space of the others is used again. */
  release(kept: Moment | null): void {
    if (kept && this.pins.get(kept.at)?.sum !== kept.sum) throw new Error('That state of the disk is not stored');
    if (this.pins.size === (kept ? 1 : 0)) return;
    this.commit();
    this.append([RELEASE, kept?.at ?? 0]);
    this.apply(RELEASE, kept?.at ?? 0);
    // The freed slots are used again only after the mark is stored.
    this.index.flush();
    this.collect();
  }

  has(m: Moment): boolean { return this.pins.get(m.at)?.sum === m.sum; }
  /** Nothing was written after this moment. */
  isLatest(m: Moment): boolean {
    // A write never goes into a slot of a pin, so it always changes the map.
    const pin = this.pins.get(m.at);
    return pin?.sum === m.sum && pin.map.same(this.map);
  }

  /** Drop everything that was written after this moment. */
  returnTo(m: Moment): void {
    const pin = this.pins.get(m.at);
    if (pin?.sum !== m.sum) throw new Error('The saved state cannot go on: this browser no longer has the disk as it was then. A start without it uses the disk as it is now');
    this.index.truncate(m.at);
    this.end = m.at;
    this.sum = m.sum;
    this.map = pin.map.copy();
    this.pending = [];
    this.fresh.clear();
    this.apply(RELEASE, m.at);
    this.append([RELEASE, m.at]);
    this.index.flush();
    this.collect();
  }

  /** What was written so far also survives the end of the computer. */
  flush(): void {
    this.commit();
    this.data.flush();
    this.index.flush();
    // The lowest is taken first, so that writes stay in a row.
    for (const slot of this.left.splice(0).sort((a, b) => b - a)) this.free.push(slot);
  }
}
