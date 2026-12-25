// TwinBackend implementation that connects to tools/bridge/bridge.ts over WebSocket.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { FatRead } from '../disk/fat32';
import type { UsbImage } from '../disk/usb-stick';
import type {
  BackendStatus,
  DepositionBatch,
  MmioEvent,
  MmioRegion,
  TwinBackend,
  TwinCommand,
  TwinSnapshot,
  UartEvent,
} from './backend.ts';
import { OLD_STATE_SIZE, readHardware } from './hardware';
import { Ad5mFeature, Ad5mInput, Ad5mTwinStateLayout as State } from './layout.gen';

const BRIDGE_PROTO_VERSION = 1;
const FRAME_HEADER_SIZE = 8;
const FB_WIDTH = 800;
const FB_HEIGHT = 480;
const CMD_RECORD_SIZE = 32;
/** The bridge closes with this code when the machine has ended (tools/bridge/protocol.ts). */
const ENDED = 4000;

const USB_LIMIT_MS = 10_000;
const USB_POLL_MS = 50;
const CAMERA_RETRY_MS = 2000;

const FrameType = {
  SNAPSHOT: 1,
  DEP_RECORDS: 2,
  UART_RECORDS: 3,
  MMIO_RECORDS: 4,
  FB_DIRTY: 5,
  CONSOLE_OUT: 6,
  MMIO_DESC: 7,
  MMIO_COUNTS: 8,
  DRAM_HEAT: 9,
  WAITS: 10,
  ERROR: 15,
  COMMAND: 16,
  CONSOLE_IN: 17,
  REQUEST_FB: 18,
} as const;

const CMD_OP = {
  touch: 1,
  fault: 2,
  input: 3,
  ambient: 4,
  bedTilt: 5,
  mmioTrace: 6,
  reset: 7,
} as const;

function encodeFrame(type: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(FRAME_HEADER_SIZE + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, BRIDGE_PROTO_VERSION);
  dv.setUint8(1, type);
  dv.setUint16(2, 0, true);
  dv.setUint32(4, payload.byteLength, true);
  out.set(payload, FRAME_HEADER_SIZE);
  return out;
}

/** Decode a SNAPSHOT frame payload: Ad5mTwinState, which an older bridge sends without its last fields, then the time ratio. */
export function parseSnapshot(payload: Uint8Array): TwinSnapshot | null {
  const size = payload.byteLength - 4;
  if (size < OLD_STATE_SIZE) return null;
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    bootStage: dv.getUint32(4, true),
    vtimeNs: dv.getBigUint64(8, true),
    timeRatio: dv.getFloat32(size, true),
    motorSteps: [
      Number(dv.getBigInt64(24, true)),
      Number(dv.getBigInt64(32, true)),
      Number(dv.getBigInt64(40, true)),
      Number(dv.getBigInt64(48, true)),
    ],
    motorStepHz: [
      dv.getFloat32(56, true),
      dv.getFloat32(60, true),
      dv.getFloat32(64, true),
      dv.getFloat32(68, true),
    ],
    motorCurrentA: [
      dv.getFloat32(72, true),
      dv.getFloat32(76, true),
      dv.getFloat32(80, true),
      dv.getFloat32(84, true),
    ],
    motorEnabled: dv.getUint32(88, true),
    motorStalled: dv.getUint32(92, true),
    pos: [dv.getFloat64(96, true), dv.getFloat64(104, true), dv.getFloat64(112, true)],
    filamentMm: dv.getFloat64(120, true),
    temp: {
      hotend: dv.getFloat32(128, true),
      bed: dv.getFloat32(132, true),
      chamber: dv.getFloat32(136, true),
      ambient: dv.getFloat32(140, true),
    },
    duty: {
      hotend: dv.getFloat32(144, true),
      bed: dv.getFloat32(148, true),
    },
    powerW: dv.getFloat32(152, true),
    fan: {
      part: dv.getFloat32(156, true),
      heatbreak: dv.getFloat32(160, true),
      chamber: dv.getFloat32(164, true),
      internal: dv.getFloat32(168, true),
      external: dv.getFloat32(172, true),
      pcb: dv.getFloat32(176, true),
    },
    ledChamber: dv.getFloat32(180, true),
    lcdBacklight: dv.getFloat32(184, true),
    servoDeg: dv.getFloat32(188, true),
    weightG: dv.getFloat32(192, true),
    tvocPpm: dv.getFloat32(196, true),
    accelG: [dv.getFloat32(200, true), dv.getFloat32(204, true), dv.getFloat32(208, true)],
    buzzerHz: dv.getFloat32(212, true),
    inputs: dv.getUint32(216, true),
    faults: dv.getUint32(220, true),
    fbSeq: dv.getUint32(224, true),
    depDropped: dv.getUint32(232, true),
    hardware: readHardware(dv, 0, size),
  };
}

function encodeCommand(cmd: TwinCommand): Uint8Array {
  const buf = new Uint8Array(CMD_RECORD_SIZE);
  const dv = new DataView(buf.buffer);
  switch (cmd.op) {
    case 'touch':
      dv.setUint32(0, CMD_OP.touch, true);
      dv.setUint32(4, cmd.x >>> 0, true);
      dv.setUint32(8, cmd.y >>> 0, true);
      dv.setUint32(12, cmd.down ? 1 : 0, true);
      break;
    case 'fault':
      dv.setUint32(0, CMD_OP.fault, true);
      dv.setUint32(4, cmd.bit >>> 0, true);
      dv.setUint32(8, cmd.on ? 1 : 0, true);
      break;
    case 'input':
      dv.setUint32(0, CMD_OP.input, true);
      dv.setUint32(4, cmd.bit >>> 0, true);
      dv.setUint32(8, cmd.active ? 1 : 0, true);
      break;
    case 'ambient':
      dv.setUint32(0, CMD_OP.ambient, true);
      dv.setFloat32(16, cmd.celsius, true);
      break;
    case 'bedTilt':
      dv.setUint32(0, CMD_OP.bedTilt, true);
      dv.setFloat32(16, cmd.xMm, true);
      dv.setFloat32(20, cmd.yMm, true);
      break;
    case 'mmioTrace':
      dv.setUint32(0, CMD_OP.mmioTrace, true);
      dv.setUint32(4, cmd.coreMask >>> 0, true);
      break;
    case 'reset':
      dv.setUint32(0, CMD_OP.reset, true);
      break;
  }
  return buf;
}

export class NativeTwinBackend implements TwinBackend {
  readonly kind = 'native' as const;
  private readonly url: string;
  private ws: WebSocket | null = null;
  private currentStatus: BackendStatus = { phase: 'idle' };
  private latestSnapshot: TwinSnapshot | null = null;
  private features = 0;
  /** What the last state said about the USB port; null before the first of a connection. */
  private stick: boolean | null = null;
  private fb: Uint8ClampedArray | null = null;
  private regions: MmioRegion[] = [];
  private counts: Uint32Array | null = null;
  private heat: Uint8Array | null = null;
  private paused = false;
  private why: string | null = null;
  /** What the bridge sent from before the connection, until someone listens. */
  private readonly early: { dep: DepositionBatch[]; console: Uint8Array[] } = { dep: [], console: [] };

  private readonly statusListeners = new Set<(s: BackendStatus) => void>();
  private readonly depListeners = new Set<(b: DepositionBatch) => void>();
  private readonly uartListeners = new Set<(e: readonly UartEvent[]) => void>();
  private readonly mmioListeners = new Set<(e: readonly MmioEvent[]) => void>();
  private readonly consoleListeners = new Set<(b: Uint8Array) => void>();
  private readonly stickListeners = new Set<(plugged: boolean) => void>();

  /** `addOns`: the base system of its disk can take Forge-X. `forgeXReads`: Forge-X can read a USB stick there. `chamberPicture`: what the printer's camera sees, as JPEG. */
  constructor(url: string, readonly addOns = true, readonly forgeXReads = true, private readonly chamberPicture?: () => Promise<Uint8Array>) {
    this.url = url;
  }

  readonly keepsUsb = true;

  /** Put a stick with this image into the port, in the place of one that is there. `mark` names it for usbMark. */
  async plugUsb(image: UsbImage, mark = ''): Promise<void> {
    await this.unplugUsb();
    await this.request('/stick', { size: String(image.size), ...(mark !== '' && { id: mark }) }, { method: 'PUT', body: image.blob });
    await this.setUsb(true);
  }

  /** `used` gets a reader of the stick as the printer left it. */
  async unplugUsb(used?: (read: FatRead) => Promise<void>): Promise<void> {
    await this.setUsb(false);
    await used?.(async (offset, length) => {
      const data = new Uint8Array(length);
      const part = await (await this.request('/stick', { at: String(offset), length: String(length) })).arrayBuffer();
      data.set(new Uint8Array(part, 0, Math.min(part.byteLength, length)));
      return data;
    });
  }

  /** The mark of the stick that was put in last, by whatever page, or null. */
  async usbMark(): Promise<string | null> {
    const { id } = await (await this.request('/stick', {})).json() as { id?: unknown };
    return typeof id === 'string' ? id : null;
  }

  private async request(pathname: string, query: Record<string, string>, init?: RequestInit, mayLack = false): Promise<Response> {
    const at = new URL(this.url);
    at.protocol = 'http:';
    at.pathname = pathname;
    for (const [k, v] of Object.entries(query)) at.searchParams.set(k, v);
    const answer = await fetch(at, init);
    if (!answer.ok && !(mayLack && answer.status === 404)) throw new Error(await answer.text());
    return answer;
  }

  /** Gives the camera a picture each time the printer's software wants one, until the connection `ws` ends. */
  private async feedCamera(make: () => Promise<Uint8Array>, ws: WebSocket): Promise<void> {
    while (this.ws === ws) {
      try {
        const answer = await this.request('/camera', {}, undefined, true);
        if (answer.status === 404) return;
        const { wanted } = await answer.json() as { wanted?: unknown };
        if (wanted === true && this.ws === ws) await this.request('/camera', {}, { method: 'PUT', body: new Blob([(await make()).slice()]) });
      } catch (e) {
        if (this.ws !== ws) return;
        console.warn('No picture of the chamber:', e);
        await new Promise((r) => setTimeout(r, CAMERA_RETRY_MS));
      }
    }
  }

  /** Whether a stick is in the port, whoever put it in: now, if that is known, and at each change. */
  onUsb(fn: (plugged: boolean) => void): () => void {
    this.stickListeners.add(fn);
    if (this.stick !== null) fn(this.stick);
    return () => this.stickListeners.delete(fn);
  }

  /** Whether this build takes { op: 'reset' } and carries an update through. Known with the first state. */
  get canRestart(): boolean {
    return (this.features & Ad5mFeature.AD5M_FEATURE_RESTART) !== 0;
  }

  private async setUsb(plugged: boolean): Promise<void> {
    const bit = Ad5mInput.AD5M_IN_USB_STICK;
    const is = () => this.stick === true;
    if (is() === plugged) return;
    this.send({ op: 'input', bit, active: plugged });
    for (const end = performance.now() + USB_LIMIT_MS; is() !== plugged;) {
      if (performance.now() > end) throw new Error(`The USB stick could not be ${plugged ? 'plugged in' : 'unplugged'}`);
      await new Promise((r) => setTimeout(r, USB_POLL_MS));
    }
  }

  /** After the caller is done: a new source first clears the plastic of the old one. */
  private handOver<T>(held: T[], fn: (v: T) => void): void {
    const list = held.splice(0);
    if (list.length > 0) queueMicrotask(() => list.forEach(fn));
  }

  private setStatus(s: BackendStatus): void {
    this.currentStatus = s;
    for (const fn of this.statusListeners) fn(s);
  }

  status(): BackendStatus {
    return this.currentStatus;
  }

  onStatus(fn: (s: BackendStatus) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  async start(): Promise<void> {
    if (this.ws) return;
    this.setStatus({ phase: 'loading', label: 'Connecting to native bridge', done: 0, total: 1 });
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.stick = null;
      this.why = null;
      ws.onopen = () => {
        this.setStatus({ phase: 'running' });
        resolve();
        if (this.chamberPicture) void this.feedCamera(this.chamberPicture, ws);
      };
      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.why = null;
        const { phase } = this.currentStatus;
        const why = phase === 'loading' ? 'No answer. Is live.ts still running?'
          : ev.code === ENDED ? 'The printer has stopped. The terminal says why.'
            : 'The connection was lost.';
        if (phase !== 'error') this.setStatus({ phase: 'error', message: why });
        reject(new Error(why));
      };
      ws.onmessage = (ev) => {
        if (!(ev.data instanceof ArrayBuffer)) return;
        this.handleFrame(new Uint8Array(ev.data));
      };
    });
  }

  private handleFrame(buf: Uint8Array): void {
    if (buf.byteLength < FRAME_HEADER_SIZE) return;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (dv.getUint8(0) !== BRIDGE_PROTO_VERSION) return;
    const type = dv.getUint8(1);
    const len = dv.getUint32(4, true);
    if (buf.byteLength < FRAME_HEADER_SIZE + len) return;
    const payload = buf.subarray(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + len);

    if (this.paused && type !== FrameType.MMIO_DESC && type !== FrameType.WAITS) return;

    switch (type) {
      case FrameType.SNAPSHOT: {
        const snap = parseSnapshot(payload);
        if (!snap) break;
        this.latestSnapshot = snap;
        this.features = new DataView(payload.buffer, payload.byteOffset).getUint32(State.features, true);
        const stick = (snap.inputs & Ad5mInput.AD5M_IN_USB_STICK) !== 0;
        if (stick !== this.stick) {
          this.stick = stick;
          for (const fn of this.stickListeners) fn(stick);
        }
        break;
      }
      case FrameType.DEP_RECORDS: {
        if (payload.byteLength < 8) break;
        const pdv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const count = pdv.getUint32(4, true);
        const f32 = new Float32Array(count * 6);
        const meta = new Uint32Array(count);
        for (let i = 0; i < count; i++) {
          const off = 8 + i * 32;
          f32[i * 6 + 0] = pdv.getFloat32(off + 0, true);
          f32[i * 6 + 1] = pdv.getFloat32(off + 4, true);
          f32[i * 6 + 2] = pdv.getFloat32(off + 8, true);
          f32[i * 6 + 3] = pdv.getFloat32(off + 12, true);
          f32[i * 6 + 4] = pdv.getFloat32(off + 16, true);
          f32[i * 6 + 5] = pdv.getFloat32(off + 20, true);
          const flags = pdv.getUint16(off + 28, true);
          const fan = pdv.getUint16(off + 30, true);
          meta[i] = flags | (fan << 16);
        }
        const batch: DepositionBatch = { count, f32, meta };
        if (this.depListeners.size === 0) this.early.dep.push(batch);
        for (const fn of this.depListeners) fn(batch);
        break;
      }
      case FrameType.UART_RECORDS: {
        if (payload.byteLength < 8 || this.uartListeners.size === 0) break;
        const pdv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const count = pdv.getUint32(4, true);
        const events: UartEvent[] = new Array(count);
        for (let i = 0; i < count; i++) {
          const off = 8 + i * 8;
          events[i] = {
            vtimeUs: pdv.getUint32(off, true),
            port: payload[off + 4] ?? 0,
            dir: payload[off + 5] === 0 ? 0 : 1,
            byte: payload[off + 6] ?? 0,
          };
        }
        for (const fn of this.uartListeners) fn(events);
        break;
      }
      case FrameType.MMIO_RECORDS: {
        if (payload.byteLength < 8 || this.mmioListeners.size === 0) break;
        const pdv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const count = pdv.getUint32(4, true);
        const events: MmioEvent[] = new Array(count);
        for (let i = 0; i < count; i++) {
          const off = 8 + i * 16;
          events[i] = {
            vtimeUs: pdv.getUint32(off, true),
            addr: pdv.getUint32(off + 4, true),
            value: pdv.getUint32(off + 8, true),
            core: payload[off + 12] ?? 0,
            isWrite: payload[off + 13] !== 0,
            size: payload[off + 14] ?? 0,
            region: payload[off + 15] ?? 0,
          };
        }
        for (const fn of this.mmioListeners) fn(events);
        break;
      }
      case FrameType.FB_DIRTY: {
        if (payload.byteLength < 12) break;
        const pdv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const rx = pdv.getUint16(4, true);
        const ry = pdv.getUint16(6, true);
        const rw = pdv.getUint16(8, true);
        const rh = pdv.getUint16(10, true);
        if (!this.fb) {
          this.fb = new Uint8ClampedArray(FB_WIDTH * FB_HEIGHT * 4);
        }
        const pixels = payload.subarray(12);
        for (let y = 0; y < rh; y++) {
          const srcOff = y * rw * 4;
          const dstOff = ((ry + y) * FB_WIDTH + rx) * 4;
          this.fb.set(pixels.subarray(srcOff, srcOff + rw * 4), dstOff);
        }
        break;
      }
      case FrameType.CONSOLE_OUT: {
        if (this.consoleListeners.size === 0) this.early.console.push(payload.slice());
        for (const fn of this.consoleListeners) fn(payload);
        break;
      }
      case FrameType.MMIO_DESC: {
        if (payload.byteLength < 4) break;
        const pdv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const count = pdv.getUint32(0, true);
        const decoder = new TextDecoder();
        const regions: MmioRegion[] = [];
        for (let i = 0; i < count; i++) {
          const off = 4 + i * 40;
          const nameBytes = payload.subarray(off, off + 24);
          const nul = nameBytes.indexOf(0);
          const name = decoder.decode(nul >= 0 ? nameBytes.subarray(0, nul) : nameBytes);
          regions.push({
            name,
            base: pdv.getUint32(off + 24, true),
            size: pdv.getUint32(off + 28, true),
            core: pdv.getUint32(off + 32, true),
            stub: (pdv.getUint32(off + 36, true) & 1) !== 0,
          });
        }
        this.regions = regions;
        break;
      }
      case FrameType.MMIO_COUNTS: {
        this.counts = new Uint32Array(payload.slice().buffer);
        break;
      }
      case FrameType.DRAM_HEAT: {
        this.heat = payload.slice();
        break;
      }
      case FrameType.WAITS: {
        this.why = new TextDecoder().decode(payload) || null;
        break;
      }
      case FrameType.ERROR: {
        // One refused command; the machine runs on.
        console.warn(`Bridge: ${new TextDecoder().decode(payload)}`);
        break;
      }
    }
  }

  pause(): void {
    this.paused = true;
    this.setStatus({ phase: 'paused' });
  }

  resume(): void {
    this.paused = false;
    this.setStatus({ phase: 'running' });
  }

  dispose(): void {
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.setStatus({ phase: 'idle' });
  }

  snapshot(): TwinSnapshot | null {
    return this.latestSnapshot;
  }

  waits(): string | null {
    return this.why;
  }

  framebuffer(): Uint8ClampedArray | null {
    return this.fb;
  }

  onDeposition(fn: (batch: DepositionBatch) => void): () => void {
    this.depListeners.add(fn);
    this.handOver(this.early.dep, fn);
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
    this.handOver(this.early.console, fn);
    return () => this.consoleListeners.delete(fn);
  }

  mmioRegions(): readonly MmioRegion[] {
    return this.regions;
  }

  mmioCounts(): Uint32Array | null {
    return this.counts;
  }

  dramHeat(): Uint8Array | null {
    return this.heat;
  }

  send(cmd: TwinCommand): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(encodeFrame(FrameType.COMMAND, encodeCommand(cmd)));
  }

  consoleInput(bytes: Uint8Array): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(encodeFrame(FrameType.CONSOLE_IN, bytes));
  }
}
