// The chamber camera with the stock kernel and a root shell, see machine.ts. The
// capture program in the guest is guest_capture.py. It makes the same V4L2 calls
// as firmwareExe. The groups use a machine each and run side by side; bun test
// --max-concurrency 2 limits that. Skipped without the emulator (AD5M_QEMU) or
// the image (AD5M_DISK).
//
// AD5M_RESUME=1: a snapshot that was loaded runs on, and the rest of its stream
// arrives a second time. That needs a machine that runs on after such a load.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Json } from '../lib/qmp.ts';
import { Random } from '../lib/random.ts';
import { discard, temporary } from '../lib/temporary.ts';
import { now, until } from '../lib/wait.ts';
import { available, Machine } from './machine.ts';

const CAMERA = '/machine/usb-camera';
const PYTHON = 'PYTHONHOME=/opt/Python-3.7.11 /opt/Python-3.7.11/bin/python3.7';
/** The largest picture. */
const LIMIT = 640 * 480 * 2;
/** Picture bytes in one transfer. */
const PAYLOAD = 32 * 512 - 2;
const TRANSFERS = Math.floor(LIMIT / PAYLOAD) + 1;

/** Markers of a JPEG file around noise. The kernel does not decode it. */
function picture(size: number, seed = 0, width = 640, height = 480): Buffer {
  const head = Buffer.from('ffd8ffc0000b080000000001011100ffda0002', 'hex');
  head.writeUInt16BE(height, 7);
  head.writeUInt16BE(width, 9);
  return Buffer.concat([head, new Random(seed).randbytes(size - head.length - 2), Buffer.from('ffd9', 'hex')]);
}

const md5 = (data: Uint8Array): string => createHash('md5').update(data).digest('hex');
interface Captured { time: number; size: number; md5: string }
const captured = (data: Uint8Array): Omit<Captured, 'time'> => ({ size: data.length, md5: md5(data) });
const untimed = ({ size, md5: sum }: Captured): Omit<Captured, 'time'> => ({ size, md5: sum });

class Camera {
  private constructor(readonly m: Machine, readonly file: string) {}

  static async open(dir: string, ...args: string[]): Promise<Camera> {
    const m = await Machine.open(dir, '-trace', 'usb_packet_state_change', ...args);
    try {
      const program = readFileSync(join(import.meta.dir, 'guest_capture.py'));
      const lines = program.toString('base64').replace(/.{76}/g, '$&\n');
      await m.sh(`base64 -d > /tmp/cap.py <<'EOF'\n${lines}\nEOF\ntrue`);
      expect(await m.sh('wc -c < /tmp/cap.py')).toBe(String(program.length));
    } catch (e) {
      await m.close();
      throw e;
    }
    return new Camera(m, join(dir, 'frame.jpg'));
  }

  get(property: string): Promise<Json> {
    return this.m.qmp.call('qom-get', { path: CAMERA, property });
  }

  async set(property: string, value: Json): Promise<void> {
    await this.m.qmp.call('qom-set', { path: CAMERA, property, value });
  }

  async show(data: Uint8Array): Promise<void> {
    writeFileSync(this.file, data);
    await this.set('frame', this.file);
  }

  /** Answers the next request for a picture. */
  async feed(data: Uint8Array, seconds = 10): Promise<void> {
    await until('request for a picture', () => this.get('wanted'), seconds, 0.002);
    await this.show(data);
  }

  /** Starts guest_capture.py with these arguments and waits for its stream. */
  async capture(...args: number[]): Promise<void> {
    this.m.con.begin(`${PYTHON} /tmp/cap.py ${args.join(' ')} 2>&1`);
    await this.m.con.expect(/on\r\n/, 20);
  }

  /** The pictures at the end of the program. */
  async result(seconds = 20): Promise<Captured[]> {
    const { status, text } = await this.m.con.finish(seconds);
    expect(status, text).toBe(0);
    return [...text.matchAll(/^(\d+\.\d+) (\d+) (\w{32})$/gm)].map((m) => ({ time: Number(m[1]), size: Number(m[2]), md5: m[3]! }));
  }

  /** Of pictures, from the camera to the guest. */
  transfers(): number {
    return readFileSync(this.m.trace, 'latin1').match(/bus 0, port 1, ep 1, .*-> complete/g)?.length ?? 0;
  }
}

/** uvcvideo binds, and an idle camera suspends. */
async function found(c: Camera): Promise<void> {
  await c.m.wait('[ -c /dev/video0 ]');
  expect(await c.m.sh('cat /sys/bus/usb/devices/1-1/speed')).toBe('480');
  expect(await c.m.sh('dmesg | grep uvcvideo')).toContain('Found UVC 1.00 device U0AS01A-0 (ab20:1276)');
  await c.m.wait('grep -q suspended /sys/bus/usb/devices/1-1/power/runtime_status');
  expect([await c.get('streaming'), await c.get('wanted')]).toEqual([false, false]);
  const before = c.m.steps();
  await c.m.sh('sleep 3');
  expect(c.m.steps() - before, 'controller steps in 3 s').toBeLessThanOrEqual(2);
}

/** Pictures of awkward sizes arrive byte for byte. */
async function exact(c: Camera): Promise<void> {
  await c.set('max-rate', 15);
  const sizes = [21, 509, 510, 511, PAYLOAD - 512, PAYLOAD - 1, PAYLOAD, PAYLOAD + 1, 2 * PAYLOAD, 50000, LIMIT];
  const sent = sizes.map((size) => picture(size, size));
  await c.capture(sent.length);
  for (const data of sent) await c.feed(data);
  expect((await c.result()).map(untimed)).toEqual(sent.map(captured));
  await c.m.sh('true');
  expect(await c.get('streaming'), 'after STREAMOFF').toBe(false);
}

/** A bad picture is refused and the waiting one survives. */
async function refuse(c: Camera): Promise<void> {
  await c.set('max-rate', 1);
  const [first, good] = [picture(3000, 1), picture(3000, 2)];
  await c.capture(2);
  await c.feed(first);
  // It waits, as it is not due yet.
  await c.show(good);
  for (const [bad, why] of [
    [picture(LIMIT + 1), 'limit'], [picture(3000, 0, 1280, 720), '1280x720'], [picture(3000, 0, 480, 640), '480x640'], [good.subarray(0, -2), 'complete'],
    [good.subarray(2), 'complete'], [Buffer.alloc(0), 'complete'], [Buffer.from('ffd8ffd9', 'hex'), 'complete'],
  ] as const) await expect(c.show(bad)).rejects.toThrow(why);
  await expect(c.set('frame', `${c.file}.none`)).rejects.toThrow();
  await expect(c.set('max-rate', 0)).rejects.toThrow();
  expect((await c.result()).map(untimed)).toEqual([first, good].map(captured));
}

/** Without a picture the stream waits. */
async function silent(c: Camera): Promise<void> {
  // Nothing captures: dropped.
  await c.show(picture(3000));
  await c.capture(1);
  await Bun.sleep(2500);
  expect([await c.get('streaming'), await c.get('wanted')]).toEqual([true, true]);
  const data = picture(4000);
  await c.feed(data);
  expect((await c.result()).map(untimed)).toEqual([captured(data)]);
}

/** A stream that ends in the middle of a picture leaves nothing behind for the next one. */
async function stopped(c: Camera): Promise<string> {
  await c.set('max-rate', 30);
  let [middle, tries] = [0, 0];
  // us from the first picture to the stop
  let [after, step] = [40000, 8000];
  while (middle < 3) {
    expect(tries, `${middle} streams ended in the middle of a picture`).toBeLessThan(25);
    tries++;
    await c.capture(1, 30, after);
    const before = c.transfers();
    await c.feed(picture(LIMIT, tries));
    await c.show(picture(LIMIT, tries + 50));
    expect(await c.result()).toHaveLength(1);
    const count = c.transfers() - before;
    if (count % TRANSFERS) middle++;
    else {
      // Before or after the second picture.
      step = Math.max(Math.floor(Math.abs(step) / 2), 1000) * (count <= TRANSFERS ? 1 : -1);
      after = Math.max(after + step, 0);
    }
    const data = [0, 1].map((k) => picture(40000 + tries, 99 + tries + k));
    await c.capture(2, 30);
    for (const d of data) await c.feed(d);
    expect((await c.result()).map(untimed), `try ${tries}`).toEqual(data.map(captured));
  }
  return `${middle} of ${tries} in the middle`;
}

/** Unplugged in the middle of a picture, then plugged in again. */
async function pulled(c: Camera): Promise<string> {
  await c.set('max-rate', 30);
  let middle = 0;
  for (let i = 0; i < 4; i++) {
    await c.capture(99, 30);
    const before = c.transfers();
    await c.feed(picture(LIMIT, i));
    await until('transfers', () => c.transfers() - before >= 3, 20, 0);
    await c.set('attached', false);
    if ((c.transfers() - before) % TRANSFERS) middle++;
    expect(await c.get('wanted')).toBe(false);
    const { status, text } = await c.m.con.finish(20);
    expect(status).not.toBe(0);
    expect(text).toContain('No such device');
    await c.m.wait('[ ! -e /dev/video0 ]');
    await c.set('attached', true);
    await c.m.wait('[ -c /dev/video0 ]');
    expect(await c.get('streaming')).toBe(false);
    const data = picture(40000, i);
    await c.capture(1);
    await c.feed(data);
    expect((await c.result()).map(untimed)[0]).toEqual(captured(data));
  }
  expect(middle, 'never unplugged in the middle of a picture').toBeGreaterThan(0);
  return `${middle} of 4 in the middle`;
}

/** 1 and 15 pictures per second of guest time. */
async function rate(c: Camera): Promise<string> {
  const report: string[] = [];
  for (const [want, count] of [[1, 6], [15, 30]] as const) {
    await c.set('max-rate', want);
    await c.capture(count);
    const began = now();
    for (let i = 0; i < count; i++) await c.feed(picture(50000, i), 30);
    const got = await c.result(60);
    const host = (now() - began) / (count - 1);
    expect(got).toHaveLength(count);
    const mean = (got.at(-1)!.time - got[0]!.time) / (count - 1);
    report.push(`${want}/s: every ${(mean * 1000).toFixed(0)} ms of guest time, ${(host * 1000).toFixed(0)} ms of host time`);
    expect(Math.abs(mean * want - 1), String(got.map((g) => g.time))).toBeLessThan(0.1);
  }
  return report.join('; ');
}

/** Snapshots are written with the camera idle and with a picture waiting; the second loads with the stream open. */
async function saved(c: Camera): Promise<void> {
  const { qmp } = c.m;
  const nodes = ((await qmp.call('query-named-block-nodes')) as { drv: string; 'node-name': string }[]).filter((n) => n.drv === 'qcow2');
  expect(nodes).toHaveLength(1);
  const node = nodes[0]!['node-name'];
  const snapshot = async (action: 'save' | 'load', tag: string): Promise<void> => {
    await qmp.call(`snapshot-${action}`, { 'job-id': 's', tag, vmstate: node, devices: [node] });
    const job = await until('end of the snapshot', async () => {
      const [first] = (await qmp.call('query-jobs')) as { status: string; error?: string }[];
      return first?.status === 'concluded' && first;
    }, 40);
    expect(job.error).toBeUndefined();
    await qmp.call('job-dismiss', { id: 's' });
  };

  await snapshot('save', 'idle');
  expect(await c.m.sh('echo alive')).toBe('alive');
  const data = [picture(LIMIT, 0), picture(LIMIT, 1)] as const;
  const want = data.map(captured);
  await c.capture(2);
  await c.feed(data[0]);
  // It waits for its time.
  await c.show(data[1]);
  await qmp.call('stop');
  await snapshot('save', 'waiting');
  await qmp.call('cont');
  expect((await c.result()).map(untimed)).toEqual(want);
  await qmp.call('stop');
  await snapshot('load', 'waiting');
  expect(await c.get('streaming')).toBe(true);
  if (process.env.AD5M_RESUME) {
    await qmp.call('cont');
    const got = (await c.result()).map(untimed);
    expect(got.length).toBeGreaterThan(0);
    expect(got).toEqual(want.slice(-got.length));
  }
}

type Case = (c: Camera) => Promise<string | void>;
const GROUPS: [name: string, cases: Case[], args: string[]][] = [
  ['basic', [found, exact, refuse, silent], []],
  ['restart', [stopped, pulled], []],
  // A guest that is not in step with the host.
  ['pace', [rate], ['-icount', 'shift=1']],
  ['save', [saved], []],
];
for (const [name, cases, args] of GROUPS) {
  test.concurrent.skipIf(!available)(`camera, ${name}`, async () => {
    const dir = temporary(`camera-${name}`);
    let c: Camera | undefined;
    try {
      c = await Camera.open(dir, ...args);
      for (const run of cases) {
        const began = now();
        const note = await run(c);
        console.log(`ok ${name}.${run.name} (${(now() - began).toFixed(1)} s) ${note ?? ''}`);
      }
    } finally {
      await c?.m.close();
      discard(dir);
    }
  }, 600_000);
}
