// The opening view: one TwinBackend for the page that plays a recording, falls
// back to the simulated run if the recording is missing or broken, and hands
// over to a live machine when that is ready.
//
// A change of source does not move the 3D state in one step. The state glides
// from the last one shown to the new source within BLEND_MS, and vtimeNs keeps
// running forward, so scene/timeline.ts sees one continuous run. The machine's
// own time is machineTimeNs().
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  BackendKind,
  BackendStatus,
  DepositionBatch,
  MmioEvent,
  MmioRegion,
  TwinBackend,
  TwinCommand,
  TwinSnapshot,
  UartEvent,
} from './backend';
import { NativeTwinBackend } from './native-backend';
import { ReplayBackend } from './replay';
import { SyntheticBackend } from './synthetic';
import type { ChapterId } from './trace-records';

const BLEND_MS = 1200;
/** How long one measurement of a live machine's speed lasts. */
const RATE_MS = 2000;

export type OpeningSource = 'loading' | 'recording' | 'simulated' | 'live';

const LABEL: Record<OpeningSource, string> = {
  loading: 'Loading the recording',
  recording: 'Recording',
  simulated: 'Simulated run, no firmware',
  live: 'Real firmware',
};
const NATIVE = 'Real firmware, native';

/** "kernel" lasts until the menu of the printer is drawn, so it holds the whole start of Linux and Klipper. */
const CHAPTER_LABEL: Record<ChapterId, string> = {
  power: 'Power on',
  kernel: 'Boot',
  home: 'Menu',
  homing: 'Homing',
  heating: 'Heating',
  'first-layer': 'Printing',
  'last-layer': 'Last layer',
  done: 'Done',
};

export interface OpeningState {
  source: OpeningSource;
  /** Says what the visitor sees; always show it. */
  label: string;
  /** The 3D state is still gliding to the new source. */
  switching: boolean;
  playing: boolean;
  speed: number;
  /** Commands reach the machine. A recording ignores them. */
  interactive: boolean;
  /** Only for a recording; times are what seek() takes. */
  recording: {
    atNs: bigint;
    startNs: bigint;
    endNs: bigint;
    ended: boolean;
    chapters: { label: string; ns: bigint }[];
  } | null;
  /** Why the recording or the live machine is not shown, or null. */
  problem: string | null;
  /** The live machine has stopped or is out of reach: what is shown is its last state. */
  ended: boolean;
}

export interface OpeningOptions {
  /** The simulated run; it is started and disposed of here. */
  fallback?: () => TwinBackend;
  /** Wall clock in ms, for tests. */
  now?: () => number;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Everything the 3D view reads, between a and b; the rest is b's. */
function mix(a: TwinSnapshot, b: TwinSnapshot, k: number): TwinSnapshot {
  const m = (x: number, y: number) => x + (y - x) * k;
  const list = (x: readonly number[], y: readonly number[]) => y.map((v, i) => m(x[i]!, v));
  const [mx, my, mz, me] = list(a.motorSteps, b.motorSteps) as [number, number, number, number];
  const [x, y, z] = list(a.pos, b.pos) as [number, number, number];
  return {
    ...b,
    motorSteps: [mx, my, mz, me],
    pos: [x, y, z],
    filamentMm: m(a.filamentMm, b.filamentMm),
    temp: {
      hotend: m(a.temp.hotend, b.temp.hotend),
      bed: m(a.temp.bed, b.temp.bed),
      chamber: m(a.temp.chamber, b.temp.chamber),
      ambient: m(a.temp.ambient, b.temp.ambient),
    },
    fan: {
      part: m(a.fan.part, b.fan.part),
      heatbreak: m(a.fan.heatbreak, b.fan.heatbreak),
      chamber: m(a.fan.chamber, b.fan.chamber),
      internal: m(a.fan.internal, b.fan.internal),
      external: m(a.fan.external, b.fan.external),
      pcb: m(a.fan.pcb, b.fan.pcb),
    },
    ledChamber: m(a.ledChamber, b.ledChamber),
    lcdBacklight: m(a.lcdBacklight, b.lcdBacklight),
    servoDeg: m(a.servoDeg, b.servoDeg),
  };
}

/** Listeners that outlive the source they listen to. */
class Relay<T> {
  private readonly fns = new Set<(v: T) => void>();
  protected listen(fn: (v: T) => void): () => void {
    this.fns.add(fn);
    return () => {
      this.fns.delete(fn);
    };
  }
  protected send(v: T): void {
    for (const fn of this.fns) fn(v);
  }
  get heard(): boolean {
    return this.fns.size > 0;
  }
  readonly add = (fn: (v: T) => void) => this.listen(fn);
  readonly emit = (v: T) => this.send(v);
}

/** Of the console text that is kept, as in tools/bridge/bridge.ts. */
const CONSOLE_BYTES = 1 << 20;
/** ESC c, which clears a terminal: a new source starts its own text. */
const CLEAR = new Uint8Array([0x1b, 0x63]);

/** Gives a listener that comes late the text so far. */
class ConsoleRelay extends Relay<Uint8Array> {
  private parts: Uint8Array[] = [];
  private bytes = 0;
  /** How many of the parts came from precede(). */
  private head = 0;
  override readonly add = (fn: (b: Uint8Array) => void) => {
    for (const b of this.parts) fn(b);
    return this.listen(fn);
  };
  override readonly emit = (b: Uint8Array) => {
    this.parts.push(b.slice());
    this.bytes += b.length;
    this.trim();
    this.send(b);
  };
  private trim(): void {
    while (this.bytes > CONSOLE_BYTES && this.parts.length > 1) {
      this.bytes -= this.parts.shift()!.length;
      this.head = Math.max(0, this.head - 1);
    }
  }
  /** Adds text from before the first emit, after that of earlier calls. Listeners get all of it anew. */
  precede(b: Uint8Array): void {
    this.parts.splice(this.head++, 0, b);
    this.bytes += b.length;
    this.trim();
    this.send(CLEAR);
    for (const p of this.parts) this.send(p);
  }
  /** Takes back what precede() added; listeners keep what they have. */
  behead(): void {
    for (const p of this.parts.splice(0, this.head)) this.bytes -= p.length;
    this.head = 0;
  }
  clear(): void {
    this.head = 0;
    if (this.bytes === 0) return;
    this.parts = [];
    this.bytes = 0;
    this.send(CLEAR);
  }
}

export class OpeningView implements TwinBackend {
  private readonly now: () => number;
  private readonly makeFallback: () => TwinBackend;
  private readonly replay: ReplayBackend;
  private source: TwinBackend | null = null;
  private name: OpeningSource = 'loading';
  private waiting: TwinBackend | null = null;
  private off: (() => void)[] = [];
  private started = false;
  private disposed = false;
  private paused = false;
  private speed = 1;
  private problem: string | null = null;

  /** The state last handed out: what the visitor sees. */
  private shown: TwinSnapshot | null = null;
  /** The glide to a new source; `at` is set with its first state. */
  private glide: { from: TwinSnapshot; at: number | null } | null = null;
  private timeOffset = 0n;
  private seqOffset = 0;
  /** A seek has left out console text that nobody has asked for yet. */
  private gap = false;
  private fills = 0;
  private rateFrom: { wall: number; ns: bigint } | null = null;
  private rate: { x: number; atNs: bigint } | null = null;

  private readonly deposition = new Relay<DepositionBatch>();
  private readonly uart = new Relay<readonly UartEvent[]>();
  private readonly mmio = new Relay<readonly MmioEvent[]>();
  private readonly console = new ConsoleRelay();
  private readonly statuses = new Relay<BackendStatus>();
  private readonly states = new Relay<OpeningState>();
  private readonly resets = new Relay<void>();

  readonly onDeposition = this.deposition.add;
  readonly onUart = this.uart.add;
  readonly onMmio = this.mmio.add;
  readonly onConsole = (fn: (b: Uint8Array) => void) => {
    const off = this.console.add(fn);
    void this.fill();
    return off;
  };
  readonly onStatus = this.statuses.add;
  /** Source, label, play state or problem changed. Position changes do not call it. */
  readonly onState = this.states.add;
  /**
   * The deposition records from here on do not continue the earlier ones: drop
   * the plastic. Called after a seek and after a change of source, before the
   * first new record.
   */
  readonly onReset = this.resets.add;

  constructor(url: string, options: OpeningOptions = {}) {
    this.replay = new ReplayBackend(url);
    this.replay.onSeek = () => {
      this.fills++;
      this.gap = true;
      this.console.clear();
      this.resets.emit();
    };
    this.makeFallback = options.fallback ?? (() => new SyntheticBackend());
    this.now = options.now ?? (() => performance.now());
  }

  get kind(): BackendKind {
    return this.source?.kind ?? 'replay';
  }

  /** Takes a USB stick, if the page shows the machine on this computer. */
  get usb(): Pick<NativeTwinBackend, 'plugUsb' | 'unplugUsb' | 'keepsUsb' | 'usbMark' | 'onUsb' | 'send' | 'canRestart' | 'addOns' | 'forgeXReads' | 'snapshot'> | null {
    return this.name === 'live' && this.source instanceof NativeTwinBackend ? this.source : null;
  }

  /** Load the recording and play it, or start the simulated run. */
  async start(): Promise<void> {
    if (this.started || this.disposed || this.source) return;
    this.started = true;
    this.connect(this.replay);
    this.changed();
    await this.replay.start();
    // A live machine may have come first.
    if (this.disposed || this.source) return;
    const st = this.replay.status();
    if (st.phase === 'error') this.fallBack(st.message);
    else this.use(this.replay, 'recording');
  }

  /**
   * Hand over to `live` with the first state it delivers while running. This
   * object starts it if it is idle, and owns it from now on. If it fails before
   * that, the present source plays on and `problem` says why.
   */
  attachLive(live: TwinBackend): void {
    if (this.disposed) {
      live.dispose();
      return;
    }
    this.waiting?.dispose();
    this.waiting = live;
    this.problem = null;
    if (live.status().phase === 'idle') live.start().catch((err) => this.liveFailed(live, message(err)));
    this.changed();
  }

  private liveFailed(live: TwinBackend, why: string): void {
    if (this.waiting !== live) return;
    this.waiting = null;
    live.dispose();
    this.report(why);
    // Opened for the machine alone, the page has shown nothing yet.
    if (!this.source) void this.start();
  }

  /** Say why no live machine is shown. */
  report(why: string): void {
    this.problem = `Real firmware: ${why}`;
    this.changed();
  }

  private pollLive(): void {
    const live = this.waiting;
    if (!live) return;
    const st = live.status();
    if (st.phase === 'error') this.liveFailed(live, st.message);
    else if (st.phase === 'running' && live.snapshot()) {
      this.waiting = null;
      this.paused = false;
      this.use(live, 'live');
    }
  }

  private fallBack(why: string): void {
    // Why the machine is missing matters more.
    this.problem ??= `Recording: ${why.replace(/\.?$/, '.')} Reload the page to try again.`;
    const sim = this.makeFallback();
    this.use(sim, 'simulated');
    void sim.start();
    if (this.paused) sim.pause();
  }

  private connect(src: TwinBackend): void {
    for (const off of this.off) off();
    this.off = [
      src.onDeposition(this.deposition.emit),
      src.onUart(this.uart.emit),
      src.onMmio(this.mmio.emit),
      src.onConsole(this.console.emit),
      src.onStatus((s) => {
        if (this.source !== src) return;
        if (src === this.replay && s.phase === 'error') this.fallBack(s.message);
        else if (this.name === 'live' && s.phase === 'error') this.report(s.message);
        else this.changed();
      }),
    ];
  }

  private use(src: TwinBackend, name: OpeningSource): void {
    const old = this.source ?? this.replay;
    this.source = src;
    this.name = name;
    if (old !== src) {
      this.console.clear();
      this.connect(src);
      old.dispose();
    }
    if (this.shown) {
      this.glide = { from: this.shown, at: null };
      this.resets.emit();
    }
    this.pace();
    if (this.paused) src.pause();
    this.changed();
  }

  /** A live machine sets its own speed. */
  private pace(): void {
    if (this.source instanceof ReplayBackend || this.source instanceof SyntheticBackend) this.source.setSpeed(this.speed);
  }

  private changed(): void {
    this.statuses.emit(this.status());
    this.states.emit(this.state());
  }

  status(): BackendStatus {
    if (this.source) return this.source.status();
    return this.started && !this.disposed ? { phase: 'loading', label: LABEL.loading, done: 0, total: 1 } : { phase: 'idle' };
  }

  state(): OpeningState {
    const ended = this.name === 'live' && this.status().phase === 'error';
    const trace = this.source === this.replay ? this.replay.trace() : null;
    const atNs = this.replay.snapshot()?.vtimeNs ?? 0n;
    const endNs = BigInt(trace?.chunks.at(-1)?.endNs ?? 0);
    return {
      source: this.name,
      label: ended ? 'Printer stopped' : this.name === 'live' && this.kind === 'native' ? NATIVE : LABEL[this.name],
      switching: this.glide !== null,
      playing: this.status().phase === 'running',
      speed: this.speed,
      interactive: this.name === 'simulated' || (this.name === 'live' && !ended),
      recording: trace && {
        atNs,
        startNs: BigInt(trace.chunks[0]!.startNs),
        endNs,
        ended: atNs >= endNs,
        chapters: (trace.chapters ?? []).map((c) => ({ label: CHAPTER_LABEL[c.id], ns: BigInt(c.ns) })),
      },
      problem: this.problem,
      ended,
    };
  }

  /** Continue; a recording that has ended starts over. */
  async play(): Promise<void> {
    this.paused = false;
    const r = this.state().recording;
    if (r?.ended) await this.seek(r.startNs);
    if (!this.paused) this.source?.resume();
  }

  pause(): void {
    this.paused = true;
    this.source?.pause();
  }

  resume(): void {
    void this.play();
  }

  /** Go to a time of the recording; does nothing with another source. */
  async seek(ns: bigint): Promise<void> {
    if (this.source !== this.replay) return;
    try {
      await this.replay.seek(ns);
      if (this.source === this.replay) this.changed();
      void this.fill();
    } catch (err) {
      if (this.source === this.replay) this.fallBack(message(err));
    }
  }

  /** Gives an open console the text that a seek left out. Closing it ends the loading. */
  private async fill(): Promise<void> {
    if (!this.gap || !this.console.heard) return;
    this.gap = false;
    const turn = ++this.fills;
    this.console.behead();
    try {
      for await (const text of this.replay.textBefore()) {
        if (turn !== this.fills || this.source !== this.replay) return;
        if (text.length > 0) this.console.precede(text);
        if (this.console.heard) continue;
        this.gap = true;
        return;
      }
    } catch {
      // The recording plays on; the next console that opens tries again.
      if (turn === this.fills) this.gap = true;
    }
  }

  setSpeed(speed: number): void {
    this.speed = Math.max(0.1, Math.min(16, speed));
    this.pace();
    this.changed();
  }

  dispose(): void {
    this.disposed = true;
    for (const off of this.off) off();
    this.off = [];
    for (const b of new Set([this.replay, this.source, this.waiting])) b?.dispose();
    this.source = this.waiting = null;
  }

  /** Also the moment at which a live machine that is ready takes over. */
  snapshot(): TwinSnapshot | null {
    this.pollLive();
    const s = this.source?.snapshot();
    if (!s) return this.shown;
    const g = this.glide;
    if (!g) return (this.shown = { ...s, vtimeNs: s.vtimeNs + this.timeOffset, fbSeq: s.fbSeq + this.seqOffset });
    if (g.at === null) {
      g.at = this.now();
      // A new number, so that the page uploads the new source's screen.
      this.seqOffset = g.from.fbSeq + 1 - s.fbSeq;
    }
    const ms = this.now() - g.at;
    // Wall time, because a slow machine must not stretch the glide.
    const vtimeNs = g.from.vtimeNs + BigInt(Math.round(ms * 1e6));
    this.timeOffset = vtimeNs - s.vtimeNs;
    const fbSeq = s.fbSeq + this.seqOffset;
    if (ms < BLEND_MS) {
      const k = ms / BLEND_MS;
      return (this.shown = { ...mix(g.from, s, k * k * (3 - 2 * k)), vtimeNs, timeRatio: 1, fbSeq });
    }
    this.glide = null;
    this.shown = { ...s, vtimeNs, fbSeq };
    this.changed();
    return this.shown;
  }

  /** Virtual time of the machine itself; snapshot().vtimeNs runs on across sources. */
  machineTimeNs(): bigint | null {
    return this.source?.snapshot()?.vtimeNs ?? null;
  }

  /**
   * Machine time per wall time of a live machine, and its clock at the end of
   * that measurement. One lasts RATE_MS, so that the number can be read, and
   * every place on the page shows the same one. null before the first. Call it
   * a few times per second. It can be above 1 for some seconds: QEMU catches up
   * after a stretch in which this computer was too slow.
   */
  liveRate(): { x: number; atNs: bigint } | null {
    const ns = this.machineTimeNs();
    if (this.name !== 'live' || ns === null || this.status().phase === 'error') {
      this.rateFrom = null;
      return (this.rate = null);
    }
    const wall = this.now();
    const from = this.rateFrom;
    if (from && wall - from.wall < RATE_MS) return this.rate;
    if (from) this.rate = { x: Number(ns - from.ns) / 1e6 / (wall - from.wall), atNs: ns };
    this.rateFrom = { wall, ns };
    return this.rate;
  }

  waits(): string | null {
    return this.source?.waits?.() ?? null;
  }

  framebuffer(): Uint8ClampedArray | null {
    return this.source?.framebuffer() ?? null;
  }

  mmioRegions(): readonly MmioRegion[] {
    return this.source?.mmioRegions() ?? [];
  }

  mmioCounts(): Uint32Array | null {
    return this.source?.mmioCounts() ?? null;
  }

  dramHeat(): Uint8Array | null {
    return this.source?.dramHeat() ?? null;
  }

  send(cmd: TwinCommand): void {
    this.source?.send(cmd);
  }

  consoleInput(bytes: Uint8Array): void {
    this.source?.consoleInput(bytes);
  }
}
