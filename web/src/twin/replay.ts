// Replay TwinBackend: plays back a recorded AD5M trace (docs/trace-format.md).
// Decodes chunks in a Web Worker using DecompressionStream('gzip').
// Plays in virtual time: every record is released with the snapshot it belongs
// to. Supports play, pause, seek and speed.
// SPDX-License-Identifier: GPL-2.0-or-later

import { fetchBytes } from '../fetch-bytes';
import type {
  BackendStatus,
  DepositionBatch,
  MmioEvent,
  MmioRegion,
  TwinBackend,
  TwinCommand,
  TwinSnapshot,
  UartEvent,
} from './backend';
import { AD5M_FB_HEIGHT, AD5M_FB_WIDTH } from './layout.gen';
import type { DecodedChunk, SnapshotMark } from './replay-codec';
import type { LoadReply, LoadRequest } from './replay-worker';
import { drawRect } from './screen-codec';
import { parseManifest, type TraceManifest } from './trace-records';

const TICK_MS = 1000 / 60;
/** A background tab gets few timer calls; do not leap ahead after one. */
const MAX_STEP_MS = 250;
const NO_MARK: SnapshotMark = { depositions: 0, uart: 0, mmio: 0, fbRects: 0, mmioCounts: 0, dramHeat: 0, consoleBytes: 0 };

const joined = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

export class ReplayBackend implements TwinBackend {
  readonly kind = 'replay' as const;

  private readonly baseUrl: string;
  private manifest: TraceManifest | null = null;
  private worker: Worker | null = null;
  private nextReqId = 1;
  private pending = new Map<number, { resolve: (d: LoadReply & { ok: true }) => void; reject: (e: Error) => void }>();

  private st: BackendStatus = { phase: 'idle' };
  private statusListeners = new Set<(s: BackendStatus) => void>();
  private depListeners = new Set<(batch: DepositionBatch) => void>();
  private uartListeners = new Set<(events: readonly UartEvent[]) => void>();
  private mmioListeners = new Set<(events: readonly MmioEvent[]) => void>();
  private consoleListeners = new Set<(bytes: Uint8Array) => void>();

  private chunkIdx = 0;
  private snapIdx = 0;
  private curChunk: DecodedChunk | null = null;
  private released = NO_MARK;
  private playNs = 0n;
  private lastTickMs = 0;
  private ahead: { idx: number; chunk: Promise<DecodedChunk> } | null = null;
  /** Changes whenever playback moves to another chunk or place. */
  private place = 0;
  private entering = false;
  private latest: TwinSnapshot | null = null;
  private fb = new Uint8ClampedArray(AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4);
  private counts: Uint32Array | null = null;
  private dram: Uint8Array | null = null;
  private speed = 1;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Rectangles drawn; the fbSeq of the states, since a picture can be recorded after the state that counted it. */
  private drawn = 0;
  private disposed = false;
  /** Every deposition record of the recording. */
  private deposited: Promise<DepositionBatch> | null = null;
  /** The console text of each chunk that was read. */
  private readonly texts = new Map<number, Promise<Uint8Array>>();
  /** The chunk of the last seek. */
  private sought = 0;
  /** Called after a seek has loaded, before the records of the new place. */
  onSeek: (() => void) | null = null;

  constructor(baseUrl: string) {
    // Absolute, because the worker would resolve it against its own script.
    const page = typeof document === 'undefined' ? undefined : document.baseURI;
    this.baseUrl = new URL(baseUrl, page).href.replace(/\/+$/, '');
  }

  status(): BackendStatus {
    return this.st;
  }

  onStatus(fn: (s: BackendStatus) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  private setStatus(s: BackendStatus): void {
    this.st = s;
    for (const fn of this.statusListeners) fn(s);
  }

  async start(): Promise<void> {
    this.setStatus({ phase: 'loading', label: 'Loading trace manifest', done: 0, total: 1 });
    try {
      this.manifest = parseManifest(JSON.parse(new TextDecoder().decode(await fetchBytes(`${this.baseUrl}/manifest.json`))));
      if (this.disposed) return;
      this.worker = new Worker(new URL('./replay-worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (ev: MessageEvent<LoadReply>) => {
        const p = this.pending.get(ev.data.id);
        if (!p) return;
        this.pending.delete(ev.data.id);
        if (ev.data.ok) p.resolve(ev.data);
        else p.reject(new Error(ev.data.error));
      };
      this.worker.onerror = (ev) => {
        for (const p of this.pending.values()) p.reject(new Error(`Trace worker failed: ${ev.message}`));
        this.pending.clear();
      };
      await this.enter(0, null);
      if (this.disposed) return;
      const d = this.manifest.deposition;
      if (d) {
        this.deposited = this.load(d.file, d.count) as Promise<DepositionBatch>;
        // A failure is reported by the first seek that needs it.
        this.deposited.catch(() => {});
      }
      this.setStatus({ phase: 'running' });
      this.startLoop();
    } catch (err) {
      if (this.disposed) return;
      this.setStatus({ phase: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  }

  private fetchChunk(idx: number): Promise<DecodedChunk> {
    if (this.ahead?.idx === idx) return this.ahead.chunk;
    const entry = this.manifest?.chunks[idx];
    if (!entry || !this.worker) return Promise.reject(new Error(`No trace chunk ${idx}`));
    return this.load(entry.file) as Promise<DecodedChunk>;
  }

  private load(file: string, records?: number): Promise<DecodedChunk | DepositionBatch> {
    const id = this.nextReqId++;
    const request: LoadRequest = { id, url: `${this.baseUrl}/${file}`, ...(records === undefined ? {} : { records }) };
    this.worker!.postMessage(request);
    return new Promise<LoadReply & { ok: true }>((resolve, reject) => this.pending.set(id, { resolve, reject })).then((r) => r.decoded);
  }

  /** The chunks from the last keyframe up to, not including, `idx`. */
  private sinceKeyframe(idx: number): number[] {
    if (this.manifest!.framebuffer === 'omitted') return [];
    const list: number[] = [];
    for (let i = idx; i > 0 && !this.manifest!.chunks[i]!.keyframe; i--) list.unshift(i - 1);
    return list;
  }

  /** Continue in chunk `idx`, at `targetNs` or at its start, and fetch the next one. */
  private async enter(idx: number, targetNs: bigint | null): Promise<void> {
    const place = ++this.place;
    this.entering = true;
    // Playing on, the screen is already there.
    const before = targetNs === null ? [] : this.sinceKeyframe(idx);
    const n = targetNs === null ? 0 : this.manifest!.chunks[idx]!.depositionsBefore;
    const [past, chunk, ...earlier] = await Promise.all([n ? this.deposited : null, ...[idx, ...before].map((i) => this.fetchChunk(i))]);
    if (place !== this.place || !chunk) return;
    this.entering = false;
    for (const c of earlier) this.draw(c.fbRects);
    if (chunk.snapshots.length === 0) throw new Error(`Trace chunk ${idx} has no state`);
    this.curChunk = chunk;
    this.chunkIdx = idx;
    this.released = NO_MARK;
    this.texts.set(idx, Promise.resolve(joined(chunk.consoleBytes)));
    if (targetNs !== null) {
      this.sought = idx;
      this.onSeek?.();
    }
    if (past) {
      const batch = { count: n, f32: past.f32.subarray(0, n * 6), meta: past.meta.subarray(0, n) };
      for (const fn of this.depListeners) fn(batch);
    }
    const at = targetNs === null ? 0 : chunk.snapshots.findIndex((s) => s.vtimeNs >= targetNs);
    this.show(at >= 0 ? at : chunk.snapshots.length - 1);
    this.playNs = chunk.snapshots[this.snapIdx]!.vtimeNs;
    if (idx + 1 < this.manifest!.chunks.length) {
      const next = this.fetchChunk(idx + 1);
      // A failure is reported when the chunk is entered.
      next.catch(() => {});
      this.ahead = { idx: idx + 1, chunk: next };
    } else this.ahead = null;
  }

  private draw(rects: DecodedChunk['fbRects']): void {
    for (const r of rects) drawRect(this.fb, AD5M_FB_WIDTH, r);
    this.drawn += rects.length;
  }

  /** Make snapshot `idx` current and release everything recorded up to it. */
  private show(idx: number): void {
    const d = this.curChunk!;
    this.snapIdx = idx;
    const from = this.released;
    const to = d.marks[idx]!;
    this.released = to;
    if (to.mmioCounts > from.mmioCounts) this.counts = d.mmioCounts[to.mmioCounts - 1]!;
    if (to.dramHeat > from.dramHeat) this.dram = d.dramHeat[to.dramHeat - 1]!;
    this.draw(d.fbRects.slice(from.fbRects, to.fbRects));
    this.latest = { ...d.snapshots[idx]!, timeRatio: this.speed, fbSeq: this.drawn };
    for (const b of d.depositions.slice(from.depositions, to.depositions)) {
      for (const fn of this.depListeners) fn(b);
    }
    if (to.uart > from.uart) {
      for (const fn of this.uartListeners) fn(d.uart.slice(from.uart, to.uart));
    }
    if (to.mmio > from.mmio) {
      for (const fn of this.mmioListeners) fn(d.mmio.slice(from.mmio, to.mmio));
    }
    for (const c of d.consoleBytes.slice(from.consoleBytes, to.consoleBytes)) {
      for (const fn of this.consoleListeners) fn(c);
    }
  }

  private startLoop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.lastTickMs = performance.now();
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  private tick(): void {
    const now = performance.now();
    const ms = Math.min(MAX_STEP_MS, now - this.lastTickMs);
    this.lastTickMs = now;
    if (this.st.phase !== 'running' || !this.curChunk || !this.manifest) return;
    this.playNs += BigInt(Math.round(ms * this.speed * 1e6));
    const snaps = this.curChunk.snapshots;
    let idx = this.snapIdx;
    while (idx + 1 < snaps.length && snaps[idx + 1]!.vtimeNs <= this.playNs) idx++;
    if (idx !== this.snapIdx) this.show(idx);
    if (idx + 1 < snaps.length) return;
    if (this.chunkIdx + 1 >= this.manifest.chunks.length) {
      this.setStatus({ phase: 'paused' });
      return;
    }
    const next = this.chunkIdx + 1;
    if (this.entering || this.playNs < BigInt(this.manifest.chunks[next]!.startNs)) return;
    this.enter(next, null).catch((err) => {
      if (!this.disposed) this.setStatus({ phase: 'error', message: err instanceof Error ? err.message : String(err) });
    });
  }

  setSpeed(speed: number): void {
    this.speed = Math.max(0.1, Math.min(16, speed));
  }

  /**
   * Jump to the first state at or after `targetNs`. All deposition records up
   * to it are delivered again, those of earlier chunks as one batch; other
   * records only from the start of its chunk (textBefore() has the console's). The screen is rebuilt from the
   * last keyframe.
   */
  async seek(targetNs: bigint): Promise<void> {
    if (!this.manifest) return;
    const idx = this.manifest.chunks.findIndex((c) => BigInt(c.endNs) >= targetNs);
    await this.enter(idx >= 0 ? idx : this.manifest.chunks.length - 1, targetNs);
  }

  /**
   * The console text that the last seek left out: of each chunk before its own,
   * in order, also if it is empty. Loads the ones that were not played, one
   * after another.
   */
  async *textBefore(): AsyncGenerator<Uint8Array> {
    const end = this.sought;
    for (let i = 0; i < end; i++) {
      let text = this.texts.get(i);
      if (!text) {
        text = this.fetchChunk(i).then((c) => joined(c.consoleBytes));
        this.texts.set(i, text);
        text.catch(() => this.texts.delete(i));
      }
      yield await text;
    }
  }

  pause(): void {
    if (this.st.phase === 'running') this.setStatus({ phase: 'paused' });
  }

  resume(): void {
    if (this.st.phase === 'paused') this.setStatus({ phase: 'running' });
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const p of this.pending.values()) p.reject(new Error('Playback was closed'));
    this.pending.clear();
    this.setStatus({ phase: 'idle' });
  }

  /** The manifest, once it has loaded. */
  trace(): TraceManifest | null {
    return this.manifest;
  }

  snapshot(): TwinSnapshot | null {
    return this.latest;
  }

  framebuffer(): Uint8ClampedArray | null {
    return this.manifest?.framebuffer === 'recorded' ? this.fb : null;
  }

  onDeposition(fn: (batch: DepositionBatch) => void): () => void {
    this.depListeners.add(fn);
    return () => this.depListeners.delete(fn);
  }

  onUart(fn: (events: readonly UartEvent[]) => void): () => void {
    this.uartListeners.add(fn);
    return () => this.uartListeners.delete(fn);
  }

  onMmio(fn: (events: readonly MmioEvent[]) => void): () => void {
    this.mmioListeners.add(fn);
    return () => this.mmioListeners.delete(fn);
  }

  onConsole(fn: (bytes: Uint8Array) => void): () => void {
    this.consoleListeners.add(fn);
    return () => this.consoleListeners.delete(fn);
  }

  mmioRegions(): readonly MmioRegion[] {
    return this.manifest?.mmioRegions ?? [];
  }

  mmioCounts(): Uint32Array | null {
    return this.counts;
  }

  dramHeat(): Uint8Array | null {
    return this.dram;
  }

  send(_cmd: TwinCommand): void {
    // Replay is read-only.
  }

  consoleInput(_bytes: Uint8Array): void {
    // Replay is read-only.
  }
}
