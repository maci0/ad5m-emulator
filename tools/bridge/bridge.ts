#!/usr/bin/env bun
// Native twin bridge: reads the shared twin region file via pread with the
// seqlock protocol and serves it over a loopback-only WebSocket.
//
// Usage: bun tools/bridge/bridge.ts --twin PATH [--console SOCKET] [--port 8787]
//        [--origin ORIGIN] [--token TOKEN] [--hz 60] [--read-only]
//        [--stick FILE] [--qmp SOCKET --picture FILE]
//
// --stick is the image that the machine takes as USB stick. PUT /stick with
// the token replaces it while no stick is in the port; ?size= is that of the
// whole stick, whose end is zeros, and ?id= names it. GET /stick tells that id,
// and with ?at= and ?length= what is on the stick once it is out of the port.
//
// --qmp is the control socket of the machine, for its chamber camera. GET
// /camera waits until the printer's software wants a picture and answers
// {"wanted":true}, or false after 20 s. PUT /camera hands over a JPEG file,
// which lies in --picture while QEMU reads it.
//
// --read-only opens the twin file without write access and refuses commands.
//
// A client that joins late first gets the deposition records and the console
// text from before, so its plastic is complete. SIGTERM means that the machine
// has ended: clients are told so with the close code.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readSync, writeSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import type { ServerWebSocket } from 'bun';
import {
  AD5M_CMD_RING_LEN,
  AD5M_DEP_RING_LEN,
  AD5M_DRAM_PAGES,
  AD5M_FB_BYTES,
  AD5M_FB_HEIGHT,
  AD5M_FB_WIDTH,
  AD5M_MMIO_REGIONS,
  AD5M_MMIO_RING_LEN,
  AD5M_UART_RING_LEN,
  CMD_RECORD_SIZE,
  DEP_RECORD_SIZE,
  HEADER_SIZE,
  MMIO_COUNT_SIZE,
  MMIO_DESC_SIZE,
  MMIO_RECORD_SIZE,
  parseHeader,
  STATE_OFF,
  STATE_SIZE,
  type TwinHeader,
  UART_RECORD_SIZE,
} from './layout.ts';
import { Ad5mInput } from '../../web/src/twin/layout.gen.ts';
import { CLOSE_ENDED, decodeFrame, encodeFrame, FrameType } from './protocol.ts';
import { ChamberCamera } from './camera.ts';
import { LEAST_FREE } from './machine.ts';
import { NoRoomError, writeImage } from './stick.ts';

interface BridgeOptions {
  twinPath: string;
  consoleSocket: string | null;
  port: number;
  allowedOrigins: Set<string>;
  token: string;
  hz: number;
  readOnly: boolean;
  /** Image of the USB stick, or empty. */
  stick: string;
  qmp: string;
  picture: string;
  /** Each line on stdin says why the machine stands still; an empty one, that it goes on. */
  waits: boolean;
}

function parseArgs(argv: string[]): BridgeOptions {
  let twinPath = '';
  let consoleSocket: string | null = null;
  let port = 8787;
  const allowedOrigins = new Set<string>();
  let token = randomBytes(16).toString('hex');
  let hz = 60;
  let readOnly = false;
  let stick = '';
  let qmp = '';
  let picture = '';
  let waits = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--twin' && next) {
      twinPath = next;
      i++;
    } else if (arg === '--console' && next) {
      consoleSocket = next;
      i++;
    } else if (arg === '--port' && next) {
      port = Number.parseInt(next, 10);
      i++;
    } else if (arg === '--origin' && next) {
      allowedOrigins.add(next);
      i++;
    } else if (arg === '--token' && next) {
      token = next;
      i++;
    } else if (arg === '--hz' && next) {
      hz = Math.max(1, Math.min(60, Number.parseInt(next, 10)));
      i++;
    } else if (arg === '--stick' && next) {
      stick = next;
      i++;
    } else if (arg === '--qmp' && next) {
      qmp = next;
      i++;
    } else if (arg === '--picture' && next) {
      picture = next;
      i++;
    } else if (arg === '--waits') {
      waits = true;
    } else if (arg === '--read-only') {
      readOnly = true;
    }
  }
  if (!twinPath) {
    throw new Error('Missing required --twin PATH');
  }
  if (allowedOrigins.size === 0) {
    allowedOrigins.add('http://localhost:5173');
    allowedOrigins.add('http://127.0.0.1:5173');
    allowedOrigins.add('http://localhost:4173');
    allowedOrigins.add('http://127.0.0.1:4173');
  }
  return { twinPath, consoleSocket, port, allowedOrigins, token, hz, readOnly, stick, qmp, picture, waits };
}

class TwinReader {
  private readonly fd: number;
  readonly header: TwinHeader;
  private readonly stateBuf = new Uint8Array(STATE_SIZE);
  private readonly stateDv = new DataView(this.stateBuf.buffer);
  private readonly fbPrev = new Uint8Array(AD5M_FB_BYTES);
  private readonly fbCur = new Uint8Array(AD5M_FB_BYTES);
  private lastFbSeq = -1;
  private depTail = 0;
  private uartTail = 0;
  private mmioTail = 0;
  private lastVtimeNs = 0n;
  private lastWallMs = 0;
  private timeRatio = 0;
  private initializedHeads = false;

  constructor(path: string, readonly readOnly: boolean) {
    this.fd = openSync(path, readOnly ? 'r' : 'r+');
    const hdrBuf = new Uint8Array(HEADER_SIZE);
    readSync(this.fd, hdrBuf, 0, HEADER_SIZE, 0);
    this.header = parseHeader(hdrBuf);
  }

  close(): void {
    closeSync(this.fd);
  }

  readState(): { raw: Uint8Array; dv: DataView; timeRatio: number } | null {
    for (let attempt = 0; attempt < 8; attempt++) {
      readSync(this.fd, this.stateBuf, 0, STATE_SIZE, this.header.offState);
      const seq1 = this.stateDv.getUint32(STATE_OFF.seq, true);
      if ((seq1 & 1) !== 0) continue;
      const check = new Uint8Array(4);
      readSync(this.fd, check, 0, 4, this.header.offState + STATE_OFF.seq);
      const seq2 = new DataView(check.buffer).getUint32(0, true);
      if (seq1 !== seq2) continue;

      const vtimeNs = this.stateDv.getBigUint64(STATE_OFF.vtime_ns, true);
      const now = performance.now();
      if (this.lastWallMs > 0 && now > this.lastWallMs) {
        const dtWall = (now - this.lastWallMs) / 1000;
        const dtVirt = Number(vtimeNs - this.lastVtimeNs) / 1e9;
        const inst = dtVirt / dtWall;
        this.timeRatio = this.timeRatio === 0 ? inst : this.timeRatio * 0.8 + inst * 0.2;
      }
      this.lastVtimeNs = vtimeNs;
      this.lastWallMs = now;

      if (!this.initializedHeads) {
        this.depTail = this.stateDv.getUint32(STATE_OFF.dep_head, true);
        this.uartTail = this.stateDv.getUint32(STATE_OFF.uart_head, true);
        this.mmioTail = this.stateDv.getUint32(STATE_OFF.mmio_head, true);
        this.initializedHeads = true;
      }

      return { raw: this.stateBuf, dv: this.stateDv, timeRatio: this.timeRatio };
    }
    return null;
  }

  readMmioDesc(): Uint8Array {
    const buf = new Uint8Array(MMIO_DESC_SIZE * AD5M_MMIO_REGIONS);
    readSync(this.fd, buf, 0, buf.byteLength, this.header.offMmioDesc);
    let count = 0;
    for (let i = 0; i < AD5M_MMIO_REGIONS; i++) {
      if (buf[i * MMIO_DESC_SIZE] === 0) break;
      count++;
    }
    const out = new Uint8Array(4 + count * MMIO_DESC_SIZE);
    new DataView(out.buffer).setUint32(0, count, true);
    out.set(buf.subarray(0, count * MMIO_DESC_SIZE), 4);
    return out;
  }

  readMmioCounts(): Uint8Array {
    const buf = new Uint8Array(MMIO_COUNT_SIZE * AD5M_MMIO_REGIONS);
    readSync(this.fd, buf, 0, buf.byteLength, this.header.offMmioCount);
    return buf;
  }

  readDramHeat(): Uint8Array {
    const buf = new Uint8Array(AD5M_DRAM_PAGES);
    readSync(this.fd, buf, 0, buf.byteLength, this.header.offDramHeat);
    return buf;
  }

  drainRing(
    head: number,
    tail: number,
    ringLen: number,
    recSize: number,
    ringOff: number,
  ): { payload: Uint8Array; nextTail: number; dropped: number } | null {
    const avail = (head - tail) >>> 0;
    if (avail === 0) return null;
    let dropped = 0;
    let count = avail;
    let readTail = tail;
    if (count > ringLen) {
      dropped = count - ringLen;
      readTail = (head - ringLen) >>> 0;
      count = ringLen;
    }
    const payload = new Uint8Array(8 + count * recSize);
    const dv = new DataView(payload.buffer);
    dv.setUint32(0, dropped, true);
    dv.setUint32(4, count, true);

    const startIdx = readTail & (ringLen - 1);
    const firstPart = Math.min(count, ringLen - startIdx);
    const firstBytes = firstPart * recSize;
    readSync(this.fd, payload, 8, firstBytes, ringOff + startIdx * recSize);
    if (firstPart < count) {
      const remBytes = (count - firstPart) * recSize;
      readSync(this.fd, payload, 8 + firstBytes, remBytes, ringOff);
    }
    return { payload, nextTail: head, dropped };
  }

  drainDep(head: number) {
    const res = this.drainRing(head, this.depTail, AD5M_DEP_RING_LEN, DEP_RECORD_SIZE, this.header.offDepRing);
    if (res) this.depTail = res.nextTail;
    return res;
  }

  drainUart(head: number) {
    const res = this.drainRing(head, this.uartTail, AD5M_UART_RING_LEN, UART_RECORD_SIZE, this.header.offUartRing);
    if (res) this.uartTail = res.nextTail;
    return res;
  }

  drainMmio(head: number) {
    const res = this.drainRing(head, this.mmioTail, AD5M_MMIO_RING_LEN, MMIO_RECORD_SIZE, this.header.offMmioRing);
    if (res) this.mmioTail = res.nextTail;
    return res;
  }

  /** Without a client nobody misses the UART and MMIO records up to this state. */
  skipOthers(dv: DataView): void {
    this.uartTail = dv.getUint32(STATE_OFF.uart_head, true);
    this.mmioTail = dv.getUint32(STATE_OFF.mmio_head, true);
  }

  readFbDirty(fbSeq: number, forceFull = false): Uint8Array | null {
    if (!forceFull && fbSeq === this.lastFbSeq) return null;
    readSync(this.fd, this.fbCur, 0, AD5M_FB_BYTES, this.header.offFb);
    const first = this.lastFbSeq < 0 || forceFull;
    this.lastFbSeq = fbSeq;

    let minX = AD5M_FB_WIDTH;
    let minY = AD5M_FB_HEIGHT;
    let maxX = -1;
    let maxY = -1;

    if (first) {
      minX = 0;
      minY = 0;
      maxX = AD5M_FB_WIDTH - 1;
      maxY = AD5M_FB_HEIGHT - 1;
    } else {
      const prev32 = new Uint32Array(this.fbPrev.buffer);
      const cur32 = new Uint32Array(this.fbCur.buffer);
      for (let y = 0; y < AD5M_FB_HEIGHT; y++) {
        const row = y * AD5M_FB_WIDTH;
        for (let x = 0; x < AD5M_FB_WIDTH; x++) {
          if (cur32[row + x] !== prev32[row + x]) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
    }

    this.fbPrev.set(this.fbCur);
    if (maxX < minX || maxY < minY) return null;

    const w = maxX - minX + 1;
    const h = maxY - minY + 1;
    const out = new Uint8Array(12 + w * h * 4);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, fbSeq, true);
    dv.setUint16(4, minX, true);
    dv.setUint16(6, minY, true);
    dv.setUint16(8, w, true);
    dv.setUint16(10, h, true);

    let dst = 12;
    for (let y = minY; y <= maxY; y++) {
      let src = (y * AD5M_FB_WIDTH + minX) * 4;
      for (let x = 0; x < w; x++) {
        // xRGB little-endian in guest memory: [B, G, R, X] -> RGBA
        out[dst++] = this.fbCur[src + 2] ?? 0;
        out[dst++] = this.fbCur[src + 1] ?? 0;
        out[dst++] = this.fbCur[src] ?? 0;
        out[dst++] = 255;
        src += 4;
      }
    }
    return out;
  }

  writeCommand(cmd: Uint8Array): boolean {
    if (this.readOnly || cmd.byteLength !== CMD_RECORD_SIZE) return false;
    const headBuf = new Uint8Array(4);
    readSync(this.fd, headBuf, 0, 4, this.header.offState + STATE_OFF.cmd_head);
    const tailBuf = new Uint8Array(4);
    readSync(this.fd, tailBuf, 0, 4, this.header.offState + STATE_OFF.cmd_tail);
    const head = new DataView(headBuf.buffer).getUint32(0, true);
    const tail = new DataView(tailBuf.buffer).getUint32(0, true);
    if (((head - tail) >>> 0) >= AD5M_CMD_RING_LEN) {
      return false;
    }
    const idx = head & (AD5M_CMD_RING_LEN - 1);
    writeSync(this.fd, cmd, 0, CMD_RECORD_SIZE, this.header.offCmdRing + idx * CMD_RECORD_SIZE);
    const nextHead = new Uint8Array(4);
    new DataView(nextHead.buffer).setUint32(0, (head + 1) >>> 0, true);
    writeSync(this.fd, nextHead, 0, 4, this.header.offState + STATE_OFF.cmd_head);
    return true;
  }
}

const opts = parseArgs(process.argv.slice(2));
const reader = new TwinReader(opts.twinPath, opts.readOnly);
const clients = new Set<Client>();
let consoleSock: Socket | null = null;
let forceFb = false;

/** Bytes that may wait in the socket. Bun drops frames without a word above 16 MB. */
const MAX_WAITING = 4 << 20;

/**
 * A page that reads slower than the machine writes. Its plastic and console
 * text wait here in order; states, pictures and counts are left out until it
 * has caught up.
 */
class Client {
  private readonly queue: Uint8Array[] = [];
  private bytes = 0;

  constructor(private readonly ws: ServerWebSocket<unknown>) {}

  private get behind(): boolean {
    return this.queue.length > 0 || this.ws.getBufferedAmount() > MAX_WAITING;
  }

  /** `must`: the page cannot do without it. */
  send(frame: Uint8Array, must: boolean): void {
    if (!this.behind) this.ws.sendBinary(frame);
    else if (must) {
      this.queue.push(frame);
      this.bytes += frame.byteLength;
      if (this.bytes > MAX_QUEUE) this.ws.close(1013, 'The page does not keep up');
    }
  }

  /** The socket has room again. */
  drain(): void {
    while (this.queue.length > 0 && this.ws.getBufferedAmount() <= MAX_WAITING) {
      const frame = this.queue.shift()!;
      this.bytes -= frame.byteLength;
      this.ws.sendBinary(frame);
    }
    // Parts of the picture may be missing.
    if (!this.behind) forceFb = true;
  }

  close(code: number, why: string): void {
    this.ws.close(code, why);
  }
}

/** Data kept for clients that join late, the oldest dropped above `max` bytes. */
class History {
  private parts: Uint8Array[] = [];
  private bytes = 0;

  constructor(private readonly max: number) {}

  add(data: Uint8Array): void {
    this.parts.push(data);
    this.bytes += data.byteLength;
    while (this.bytes > this.max) this.bytes -= this.parts.shift()!.byteLength;
  }

  all(): Uint8Array {
    return Buffer.concat(this.parts);
  }
}

/** Deposition records, about two million: days of printing. */
const deposited = new History(64 << 20);
/** Console text. */
const said = new History(1 << 20);
/** More than a full stick of the page. */
const MAX_STICK_BYTES = 8.1e9;
/** Below LEAST_FREE the machine pauses; it writes to the same disk. */
const STICK_SPARE = LEAST_FREE + 200_000_000;
/** The whole history, and as much that came since. */
const MAX_QUEUE = 130 << 20;
/** Records per frame, 2 MB. */
const DEP_BATCH = 65536 * DEP_RECORD_SIZE;

function sendHistory(client: Client): void {
  const records = deposited.all();
  for (let at = 0; at < records.byteLength; at += DEP_BATCH) {
    const part = records.subarray(at, at + DEP_BATCH);
    const payload = new Uint8Array(8 + part.byteLength);
    new DataView(payload.buffer).setUint32(4, part.byteLength / DEP_RECORD_SIZE, true);
    payload.set(part, 8);
    client.send(encodeFrame(FrameType.DEP_RECORDS, payload), true);
  }
  const text = said.all();
  if (text.byteLength > 0) client.send(encodeFrame(FrameType.CONSOLE_OUT, text), true);
}

function broadcast(frame: Uint8Array, must = false): void {
  for (const client of clients) client.send(frame, must);
}

if (opts.consoleSocket) {
  consoleSock = connect(opts.consoleSocket);
  consoleSock.on('data', (chunk: Buffer) => {
    said.add(chunk);
    broadcast(encodeFrame(FrameType.CONSOLE_OUT, chunk), true);
  });
  consoleSock.on('error', (err) => {
    console.error(`[bridge] console socket error: ${err.message}`);
  });
}

/** The last WAITS frame, for clients that join late. */
let waits: Uint8Array | null = null;
if (opts.waits) {
  createInterface({ input: process.stdin }).on('line', (why) => {
    waits = encodeFrame(FrameType.WAITS, new TextEncoder().encode(why));
    broadcast(waits, true);
    // The program that started this one has ended, or wants the end where there are no signals.
  }).on('close', () => shutdown());
}

const cors = (origin: string | null): Record<string, string> => (origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {});
let stickBusy = false;
/** The name that the page gave the present image, or null. */
let stickId: string | null = null;
/** Per answer. */
const MAX_STICK_READ = 4 << 20;

async function giveStick(query: URLSearchParams, origin: string | null): Promise<Response> {
  const say = (status: number, text: string) => new Response(text, { status, headers: cors(origin) });
  if (!opts.stick || opts.readOnly) return say(404, 'This machine takes no USB stick');
  if (!query.has('at')) return Response.json({ id: stickId }, { headers: cors(origin) });
  const [at, length] = [Number(query.get('at')), Number(query.get('length'))];
  if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(length) || length <= 0 || length > MAX_STICK_READ) return say(400, 'No such part of a stick');
  const state = reader.readState();
  if (stickBusy || !state || (state.dv.getUint32(STATE_OFF.inputs, true) & Ad5mInput.AD5M_IN_USB_STICK) !== 0) return say(409, 'The stick is in the port');
  try {
    return new Response(await Bun.file(opts.stick).slice(at, at + length).arrayBuffer(), { headers: cors(origin) });
  } catch (e) {
    console.error(`[bridge] USB stick: ${e instanceof Error ? e.message : String(e)}`);
    return say(500, 'The stick could not be read');
  }
}

async function takeStick(req: Request, query: URLSearchParams, origin: string | null): Promise<Response> {
  const say = (status: number, text: string | null) => new Response(text, { status, headers: cors(origin) });
  if (!opts.stick || opts.readOnly) return say(404, 'This machine takes no USB stick');
  if (req.method !== 'PUT' || !req.body) return say(405, 'PUT the image');
  const size = Number(query.get('size') ?? 0);
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_STICK_BYTES || size % 512 !== 0) return say(400, 'The stick cannot have this size');
  if (stickBusy) return say(409, 'Another page is writing its stick now');
  const state = reader.readState();
  if (!state || (state.dv.getUint32(STATE_OFF.inputs, true) & Ad5mInput.AD5M_IN_USB_STICK) !== 0) return say(409, 'A stick is in the port');
  stickBusy = true;
  stickId = null;
  try {
    await writeImage(req.body, opts.stick, size, STICK_SPARE);
    stickId = query.get('id');
    return say(204, null);
  } catch (e) {
    if (e instanceof NoRoomError) return say(507, `This computer has too little free disk space for the stick: ${STICK_SPARE / 1e6} MB have to stay free for the printer.`);
    console.error(`[bridge] USB stick: ${e instanceof Error ? e.message : String(e)}`);
    return say(500, 'The image could not be written');
  } finally {
    stickBusy = false;
  }
}

const MAX_PICTURE_BYTES = 640 * 480 * 2;
const CAMERA_WAIT_MS = 20_000;
/** Connected at the first question: until power on the machine's owner has the socket. */
let camera: ChamberCamera | null = null;
/** The present outage has been told: a slow machine can fail many times in a row. */
let cameraFails = false;

async function feedCamera(req: Request, origin: string | null): Promise<Response> {
  const say = (status: number, text: string | null) => new Response(text, { status, headers: cors(origin) });
  if (!opts.qmp || !opts.picture || opts.readOnly) return say(404, 'The camera of this machine takes no pictures');
  if (req.method !== 'GET' && req.method !== 'PUT') return say(405, 'GET or PUT');
  if (Number(req.headers.get('content-length')) > MAX_PICTURE_BYTES) return say(413, 'The picture is too large');
  try {
    camera ??= new ChamberCamera(opts.qmp, opts.picture);
    if (req.method === 'GET') return Response.json({ wanted: await camera.wanted(CAMERA_WAIT_MS) }, { headers: cors(origin) });
    const jpeg = new Uint8Array(await req.arrayBuffer());
    if (jpeg.length > MAX_PICTURE_BYTES) return say(413, 'The picture is too large');
    await camera.put(jpeg);
    cameraFails = false;
    return say(204, null);
  } catch (e) {
    // The end of the machine is told by its starter.
    if (!cameraFails && !camera?.ended) console.error(`[bridge] The chamber camera gets no picture now: ${e instanceof Error ? e.message : String(e)}. It is tried again.`);
    cameraFails = true;
    return say(500, 'The camera did not take the picture');
  }
}

const byWs = new WeakMap<ServerWebSocket<unknown>, Client>();

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: opts.port,
  maxRequestBodySize: MAX_STICK_BYTES,
  idleTimeout: (2 * CAMERA_WAIT_MS) / 1000,
  fetch(req, srv) {
    const url = new URL(req.url);
    const origin = req.headers.get('origin');
    if (origin && !opts.allowedOrigins.has(origin)) {
      return new Response('Forbidden origin', { status: 403 });
    }
    // A browser asks first, without the token's request.
    if (req.method === 'OPTIONS' && origin) return new Response(null, { status: 204, headers: { ...cors(origin), 'Access-Control-Allow-Methods': 'PUT' } });
    if (url.searchParams.get('token') !== opts.token) {
      return new Response('Unauthorized', { status: 401 });
    }
    if (url.pathname === '/stick' && req.method === 'GET') return giveStick(url.searchParams, origin);
    if (url.pathname === '/stick') return takeStick(req, url.searchParams, origin);
    if (url.pathname === '/camera') return feedCamera(req, origin);
    if (srv.upgrade(req)) {
      return undefined;
    }
    return new Response('WebSocket upgrade required', { status: 426 });
  },
  websocket: {
    open(ws) {
      const client = new Client(ws);
      byWs.set(ws, client);
      clients.add(client);
      sendHistory(client);
      if (waits) client.send(waits, true);
      client.send(encodeFrame(FrameType.MMIO_DESC, reader.readMmioDesc()), true);
      forceFb = true;
    },
    drain(ws) {
      byWs.get(ws)?.drain();
    },
    close(ws) {
      const client = byWs.get(ws);
      if (client) clients.delete(client);
    },
    message(ws, message) {
      if (typeof message === 'string') return;
      const frame = decodeFrame(message instanceof Uint8Array ? message : new Uint8Array(message));
      if (!frame) return;
      if (frame.type === FrameType.COMMAND) {
        if (!reader.writeCommand(frame.payload)) {
          const msg = new TextEncoder().encode(opts.readOnly ? 'the bridge is read-only' : 'command ring full or invalid');
          ws.sendBinary(encodeFrame(FrameType.ERROR, msg));
        }
      } else if (frame.type === FrameType.CONSOLE_IN) {
        if (consoleSock && !consoleSock.destroyed) {
          consoleSock.write(frame.payload);
        }
      } else if (frame.type === FrameType.REQUEST_FB) {
        forceFb = true;
      }
    },
  },
});

let tick = 0;
const timer = setInterval(() => {
  const snap = reader.readState();
  if (!snap) return;
  if (clients.size === 0) {
    const dep = reader.drainDep(snap.dv.getUint32(STATE_OFF.dep_head, true));
    if (dep) deposited.add(dep.payload.subarray(8));
    reader.skipOthers(snap.dv);
    return;
  }

  // The screen goes first, so whoever handles a state already has its picture.
  const fbSeq = snap.dv.getUint32(STATE_OFF.fb_seq, true);
  const fb = reader.readFbDirty(fbSeq, forceFb);
  forceFb = false;
  if (fb) broadcast(encodeFrame(FrameType.FB_DIRTY, fb));

  const snapPayload = new Uint8Array(STATE_SIZE + 4);
  snapPayload.set(snap.raw, 0);
  new DataView(snapPayload.buffer).setFloat32(STATE_SIZE, snap.timeRatio, true);
  broadcast(encodeFrame(FrameType.SNAPSHOT, snapPayload));

  const depHead = snap.dv.getUint32(STATE_OFF.dep_head, true);
  const dep = reader.drainDep(depHead);
  if (dep) {
    deposited.add(dep.payload.subarray(8));
    broadcast(encodeFrame(FrameType.DEP_RECORDS, dep.payload), true);
  }

  const uartHead = snap.dv.getUint32(STATE_OFF.uart_head, true);
  const uart = reader.drainUart(uartHead);
  if (uart) broadcast(encodeFrame(FrameType.UART_RECORDS, uart.payload));

  const mmioHead = snap.dv.getUint32(STATE_OFF.mmio_head, true);
  const mmio = reader.drainMmio(mmioHead);
  if (mmio) broadcast(encodeFrame(FrameType.MMIO_RECORDS, mmio.payload));

  if ((tick % 10) === 0) {
    broadcast(encodeFrame(FrameType.MMIO_COUNTS, reader.readMmioCounts()));
    broadcast(encodeFrame(FrameType.DRAM_HEAT, reader.readDramHeat()));
  }
  tick++;
}, Math.round(1000 / opts.hz));

const url = `ws://127.0.0.1:${server.port}/?token=${opts.token}`;
console.log(`[bridge] listening on ${url}`);

let ending = false;

/** Ctrl-C comes twice: from the terminal and from live.ts. */
function shutdown(): void {
  if (ending) return;
  ending = true;
  clearInterval(timer);
  consoleSock?.destroy();
  for (const client of clients) client.close(CLOSE_ENDED, 'The machine has ended');
  reader.close();
  // The close frames need a moment to leave.
  setTimeout(() => process.exit(0), 100);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
