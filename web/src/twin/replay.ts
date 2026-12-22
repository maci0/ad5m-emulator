// Replay TwinBackend: plays back a recorded AD5M trace (docs/trace-format.md).
// Decodes chunks in a Web Worker using DecompressionStream('gzip').
// Supports play, pause, seek and speed.
// SPDX-License-Identifier: GPL-2.0-or-later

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
import type { DecodedChunk, TraceManifest } from './replay-codec';

export class ReplayBackend implements TwinBackend {
  readonly kind = 'replay' as const;

  private readonly baseUrl: string;
  private manifest: TraceManifest | null = null;
  private worker: Worker | null = null;
  private nextReqId = 1;
  private pending = new Map<number, { resolve: (d: DecodedChunk) => void; reject: (e: Error) => void }>();

  private st: BackendStatus = { phase: 'idle' };
  private statusListeners = new Set<(s: BackendStatus) => void>();
  private depListeners = new Set<(batch: DepositionBatch) => void>();
  private uartListeners = new Set<(events: readonly UartEvent[]) => void>();
  private mmioListeners = new Set<(events: readonly MmioEvent[]) => void>();
  private consoleListeners = new Set<(bytes: Uint8Array) => void>();

  private chunkIdx = 0;
  private snapIdx = 0;
  private curChunk: DecodedChunk | null = null;
  private latest: TwinSnapshot | null = null;
  private fb = new Uint8ClampedArray(AD5M_FB_WIDTH * AD5M_FB_HEIGHT * 4);
  private counts: Uint32Array | null = null;
  private dram: Uint8Array | null = null;
  private speed = 1;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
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
      const res = await fetch(`${this.baseUrl}/manifest.json`);
      if (!res.ok) throw new Error(`HTTP ${res.status} loading manifest.json`);
      this.manifest = (await res.json()) as TraceManifest;
      this.worker = new Worker(new URL('./replay-worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (ev: MessageEvent<{ id: number; ok: boolean; decoded?: DecodedChunk; error?: string }>) => {
        const p = this.pending.get(ev.data.id);
        if (!p) return;
        this.pending.delete(ev.data.id);
        if (ev.data.ok && ev.data.decoded) p.resolve(ev.data.decoded);
        else p.reject(new Error(ev.data.error ?? 'Worker decode failed'));
      };
      await this.loadChunk(0);
      this.setStatus({ phase: 'running' });
      this.startLoop();
    } catch (err) {
      this.setStatus({ phase: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  }

  private loadChunk(idx: number): Promise<DecodedChunk> {
    if (!this.manifest || !this.worker) return Promise.reject(new Error('Replay not initialized'));
    const entry = this.manifest.chunks[idx];
    if (!entry) return Promise.reject(new Error(`Chunk index out of range: ${idx}`));
    const id = this.nextReqId++;
    const url = `${this.baseUrl}/${entry.file}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage({ id, url });
    }).then((d) => {
      const decoded = d as DecodedChunk;
      this.curChunk = decoded;
      this.chunkIdx = idx;
      this.snapIdx = 0;
      this.applyChunkSideData(decoded);
      return decoded;
    });
  }

  private applyChunkSideData(d: DecodedChunk): void {
    if (d.mmioCounts) this.counts = d.mmioCounts;
    if (d.dramHeat) this.dram = d.dramHeat;
    for (const r of d.fbRects) {
      for (let row = 0; row < r.h; row++) {
        const dstStart = ((r.y + row) * AD5M_FB_WIDTH + r.x) * 4;
        const srcStart = row * r.w * 4;
        this.fb.set(r.rgba.subarray(srcStart, srcStart + r.w * 4), dstStart);
      }
    }
    for (const b of d.depositions) {
      for (const fn of this.depListeners) fn(b);
    }
    if (d.uart.length > 0) {
      for (const fn of this.uartListeners) fn(d.uart);
    }
    if (d.mmio.length > 0) {
      for (const fn of this.mmioListeners) fn(d.mmio);
    }
    for (const c of d.consoleBytes) {
      for (const fn of this.consoleListeners) fn(c);
    }
  }

  private startLoop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    const hz = this.manifest?.snapshotHz ?? 60;
    this.timer = setInterval(() => {
      if (this.st.phase !== 'running' || !this.curChunk || !this.manifest) return;
      const snaps = this.curChunk.snapshots;
      if (this.snapIdx < snaps.length) {
        this.latest = { ...snaps[this.snapIdx]!, timeRatio: this.speed };
        this.snapIdx++;
      } else if (this.chunkIdx + 1 < this.manifest.chunks.length) {
        this.loadChunk(this.chunkIdx + 1).catch((err) => {
          this.setStatus({ phase: 'error', message: String(err) });
        });
      } else {
        this.setStatus({ phase: 'paused' });
      }
    }, Math.max(8, Math.round(1000 / (hz * this.speed))));
  }

  setSpeed(speed: number): void {
    this.speed = Math.max(0.1, Math.min(16, speed));
    if (this.st.phase === 'running') this.startLoop();
  }

  async seek(targetNs: bigint): Promise<void> {
    if (!this.manifest) return;
    let targetChunk = 0;
    for (let i = 0; i < this.manifest.chunks.length; i++) {
      const c = this.manifest.chunks[i]!;
      if (BigInt(c.startNs) <= targetNs) targetChunk = i;
      else break;
    }
    await this.loadChunk(targetChunk);
    if (this.curChunk) {
      const idx = this.curChunk.snapshots.findIndex((s) => s.vtimeNs >= targetNs);
      this.snapIdx = idx >= 0 ? idx : 0;
      this.latest = this.curChunk.snapshots[this.snapIdx] ?? null;
    }
  }

  pause(): void {
    if (this.st.phase === 'running') this.setStatus({ phase: 'paused' });
  }

  resume(): void {
    if (this.st.phase === 'paused') this.setStatus({ phase: 'running' });
  }

  dispose(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.pending.clear();
    this.setStatus({ phase: 'idle' });
  }

  snapshot(): TwinSnapshot | null {
    return this.latest;
  }

  framebuffer(): Uint8ClampedArray | null {
    return this.fb;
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
