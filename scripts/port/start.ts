// Starts the ad5m machine with a QEMU for any system, without a person, and says
// how it went. Runs on the system of the QEMU (or with --wine).
// Usage: bun scripts/port/start.ts --qemu DIR --work DIR [--image FILE] [--until S]
//          [--icount OPTIONS] [--mcus MAINBOARD,EBOARD,BOOTLOADER] [--wine]
//          [--expect HASH] [--records FILE]
//          [--save FILE | --load FILE] [--from S] [--mark S] [--every S]
//          [--arg A] [--machine OPTIONS] [--as-program] [--preload FILE]
//          [--inputs] [--print] [--home] [--keep] [--cut]
//   --records FILE gets the hashed records, 8 bytes each, to compare two runs
//   --expect  the hash of the line "serial"; another one is an error
//   --save    writes the paused machine to FILE at the end; --load goes on from it, with a
//             copy of its disk in --work. --from leaves out the serial bytes before S: a loaded
//             machine and one that ran through agree from any time after the save. The state
//             goes through a socket: QEMU for Windows cannot save to a file.
//   --mark S  gives the speed after S too: until about 2.2 s the bootloader of the firmware
//             polls a timer, which costs one lock of QEMU for each read and little else
//   --every S says after each S virtual seconds how long they took
//   --arg A   one more argument for QEMU, may be repeated: --arg=-global --arg=n32g455-tim.burst-us=200
//   --home    ends when the home screen of the official firmware has stood still for 2 virtual
//             seconds, or fails at --until. The picture is WORK/home.ppm
//   --keep    with --as-program: goes on with the disk that an earlier run left in --work
//   --cut     ends by a power cut: QEMU is killed while the machine runs
//   --inputs  at --until, which has to be at the home screen (40): touches, a line on the console,
//             a USB stick in and out and the power button, and how long each took. Needs --mcus and --image
//   --machine OPTIONS goes behind -M ad5m: --machine emmc=hs200
//   --preload FILE  a library that the system loads into QEMU
//   --as-program  what ad5m-emulator does and this script does not: a raw disk, the clock of the
//             computer, and QEMU ends with its parent (not on Windows). The hash is another one in each run
//   --print   starts the first file of the printer by touches at fixed virtual times and ends
//             when the display says that it is done, or at --until. Every serial byte goes to
//             --records and the plastic to the same name with .deposits: compare two runs with
//             cmp, up to the shorter one. Needs --mcus, --image and a large --limit
//   --wine    the programs of --qemu are those for Windows, started in Wine from Linux. Ports
//             of 127.0.0.1 then take the place of the unix sockets, which Wine may not have.
// The line "serial" is a hash over each byte on the serial lines with its virtual
// time. With --icount ...,catchup=on it is equal for equal machines.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AD5M_CMD_RING_LEN, AD5M_DEP_RING_LEN, AD5M_FB_BYTES, AD5M_TWIN_ABI, AD5M_TWIN_MAGIC, AD5M_UART_RING_LEN, CMD_OP, CMD_RECORD_SIZE,
  DEP_RECORD_SIZE, HEADER_OFF, STATE_OFF, UART_RECORD_SIZE,
} from '../../tools/bridge/layout.ts';
import { buildUsbStick } from '../../web/src/disk/usb-stick.ts';
import { isHome, isPrintDone } from '../../web/src/twin/chapters.ts';

const { values: v } = parseArgs({
  args: process.argv.slice(2),
  options: {
    qemu: { type: 'string' }, work: { type: 'string' }, image: { type: 'string' }, mcus: { type: 'string' },
    until: { type: 'string', default: '3' }, icount: { type: 'string', default: 'shift=0,sleep=on,catchup=on' },
    limit: { type: 'string', default: '100' }, wine: { type: 'boolean', default: false }, expect: { type: 'string' }, records: { type: 'string' },
    save: { type: 'string' }, load: { type: 'string' }, from: { type: 'string', default: '0' }, mark: { type: 'string' },
    every: { type: 'string' }, arg: { type: 'string', multiple: true, default: [] }, machine: { type: 'string' }, preload: { type: 'string' }, inputs: { type: 'boolean', default: false },
    home: { type: 'boolean', default: false }, keep: { type: 'boolean', default: false }, cut: { type: 'boolean', default: false }, 'as-program': { type: 'boolean', default: false }, print: { type: 'boolean', default: false },
  },
});
if (!v.qemu || !v.work) throw new Error('--qemu and --work are needed');
/** guest.S beside this file, assembled. */
const GUEST = `
  160000ea 65474f4e 2e425430 396c0a5f 00020000 00000000 00000000 00000000 00000000 00000000 00000000
  00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000000
  00000000 00000000 0ed9a0e3 500f11ee 0f0680e3 500f01ee 6ff07ff5 0101a0e3 100ae8ee c0409fe5 c0509fe5
  0070a0e3 bc009fe5 bc109fe5 110b41ec b8609fe5 855625e0 a55825e0 855225e0 105a04ee 445bb8ee 016b85ee
  c67bb1ee 016ba7ee 160b51ec 007027e0 e77381e0 c75bb7ee 055a65ee 900a15ee e77180e0 016056e2 eeffff1a
  0700a0e1 060000eb 2000a0e3 100000eb 0e0f51ec 020000eb 0a00a0e3 0c0000eb e4ffffea 00432de9 0080a0e1
  0890a0e3 688ea0e1 0f0008e2 0a0050e3 300080b2 570080a2 020000eb 019059e2 f7ffff1a 0083bde8 141094e5
  200011e3 fcffff0a 000084e5 1eff2fe1 000c5002 a28cd692 9a999999 9999f13f a0860100`;
/** An eMMC with it where the boot ROM looks: sector 16. */
function guestDisk(file: string): void {
  const code = Buffer.alloc(512);
  Buffer.from(GUEST.replace(/\s+/g, ''), 'hex').copy(code);
  let sum = 0;
  for (let i = 0; i < 512; i += 4) sum = (sum + code.readUInt32LE(i)) >>> 0;
  code.writeUInt32LE(sum, 12);
  const disk = Buffer.alloc(1 << 20);
  code.copy(disk, 16 * 512);
  writeFileSync(file, disk);
}

const windows = process.platform === 'win32';
const [work, until, limit] = [resolve(v.work), Number(v.until), Number(v.limit) * 1000];
const exe = (name: string): string[] => [...(v.wine ? ['wine'] : []), join(resolve(v.qemu!), windows || v.wine ? `${name}.exe` : name)];
/** As the programs see it. */
const seen = (path: string) => (v.wine ? `Z:${resolve(path)}` : resolve(path));
const quote = (path: string) => seen(path).replaceAll(',', ',,');
mkdirSync(work, { recursive: true });
const twin = join(work, 'twin.bin');
rmSync(twin, { force: true });

const ports: Record<string, number> = {};
if (v.wine) {
  for (const name of ['console', 'qmp', 'state']) {
    const probe = createServer();
    await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
    ports[name] = (probe.address() as { port: number }).port;
    await new Promise((done) => probe.close(done));
  }
}
const chardev = (name: string) => `socket,id=${name},server=on,wait=off,${v.wine ? `host=127.0.0.1,port=${ports[name]}` : `path=${quote(join(work, name))}`}`;
if (!v.wine) for (const name of ['console', 'qmp']) rmSync(join(work, name), { force: true });

const args = ['-M', `ad5m,twin=${quote(twin)}`, '-S', '-display', 'none', '-monitor', 'none', '-nic', 'none',
  // The firmware reads the date. That of the host would make two runs differ.
  ...(v['as-program'] ? (windows || v.wine ? [] : ['-run-with', 'exit-with-parent=on']) : ['-rtc', 'base=2026-01-01T00:00:00,clock=vm'])];
if (v.machine) args[1] += `,${v.machine}`;
if (v.mcus) {
  const [mainboard, eboard, boot] = v.mcus.split(',').map((f) => quote(resolve(f)));
  args[1] += `,mainboard-fw=${mainboard},eboard-fw=${eboard},eboard-boot=${boot}`;
}
const stick = join(work, 'stick.img');
if (v.inputs) {
  const { blob, size } = buildUsbStick([{ name: 'a.gcode', data: new Blob(['G28\n']) }]);
  writeFileSync(stick, Buffer.from(await blob.arrayBuffer()));
  truncateSync(stick, size);
  args.push('-global', `ad5m-usb-stick.image=${quote(stick)}`);
}
if (v.icount !== 'off') args.push('-icount', v.icount);
const raw = v['as-program'];
if (raw && (v.save || v.load || !v.image)) throw new Error('--as-program needs --image, and does not save or load');
const disk = join(work, raw ? 'disk.img' : 'disk.qcow2');
if (v.keep && !(raw && existsSync(disk))) throw new Error('--keep needs --as-program and a disk of an earlier run');
if (!v.load && !v.keep) rmSync(disk, { force: true });
const image = v.image ? resolve(v.image) : join(work, 'guest.img');
if (!v.image && !v.load) guestDisk(image);
if (raw && !v.keep) {
  copyFileSync(image, disk, constants.COPYFILE_FICLONE);
  chmodSync(disk, 0o600);
  truncateSync(disk, 8 * 2 ** 30);
}
const made = v.load || raw ? { success: true, exitCode: 0, stderr: '' } : Bun.spawnSync([...exe('qemu-img'), 'create', '-q', '-f', 'qcow2', '-F', 'raw', '-b', v.image ? seen(image) : 'guest.img', seen(disk), ...(v.image ? ['8G'] : [])], { timeout: 60_000 });
if (!made.success) throw new Error(`qemu-img: ${made.exitCode} ${made.stderr}`);
args.push('-drive', `file=${quote(disk)},if=sd,format=${raw ? 'raw' : 'qcow2'},index=0,discard=unmap`);
const stateWay = join(work, 'state');
rmSync(stateWay, { force: true });
if (v.load) args.push('-incoming', v.wine ? `tcp:127.0.0.1:${ports.state}` : `unix:${stateWay}`);
args.push('-chardev', chardev('console'), '-serial', 'chardev:console', '-chardev', chardev('qmp'), '-qmp', 'chardev:qmp');

const qemu = Bun.spawn([...exe('qemu-system-arm'), ...args, ...v.arg], {
  stdin: 'ignore', stdout: 'ignore', stderr: 'inherit',
  // Only here: macOS takes the variable from every program of its own that is started on the way.
  env: { ...process.env, ...(v.preload ? { [process.platform === 'darwin' ? 'DYLD_INSERT_LIBRARIES' : 'LD_PRELOAD']: resolve(v.preload) } : {}) },
});
// Whatever ends this program ends QEMU too.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => process.exit(1));
process.on('exit', () => void qemu.kill('SIGKILL'));
const started = performance.now();
const rest = () => {
  if (qemu.exitCode !== null) throw new Error(`QEMU ended with ${qemu.exitCode}`);
  const ms = limit - (performance.now() - started);
  if (ms <= 0) throw new Error(`not done within ${v.limit} s`);
};

const open = async (name: string): Promise<Socket> => {
  for (;;) {
    rest();
    const s = v.wine ? connect(ports[name]!, '127.0.0.1') : connect(join(work, name));
    const ok = await new Promise<boolean>((done) => s.once('connect', () => done(true)).once('error', () => done(false)));
    if (ok) return s.on('error', () => {});
    s.destroy();
    await Bun.sleep(50);
  }
};

let fd = -1;
const read = (at: number, length: number) => {
  const b = Buffer.alloc(length);
  readSync(fd, b, 0, length, at);
  return b;
};
let offState = 0;
let qmpCont = (): void => {};
const state = (name: keyof typeof STATE_OFF) => offState + STATE_OFF[name];
const seconds = () => Number(read(state('vtime_ns'), 8).readBigUInt64LE()) / 1e9;

/** Places of the stock display: list of files, first file, print. Seconds of virtual time. */
const TOUCHES = [[120, 40, 176], [127, 180, 200], [134, 430, 404]] as const;

/** AD5M_IN_USB_STICK and AD5M_IN_POWER_BTN of twin_state.h. */
const [STICK_BIT, POWER_BIT] = [1 << 8, 1 << 7];
/** In the FAT32 boot sector of the stick: its lowest bit is set while Linux has it mounted for writing. */
const STICK_STATE = (1 << 20) + 0x41;

/** Copies what the ring at `off` got since `tail` to the end of `file`. */
function follow(off: number, length: number, size: number, tail: number, head: number, file: string): number {
  if (((head - tail) >>> 0) > length) throw new Error(`${file}: records lost`);
  for (let at = tail; at !== head;) {
    const n = Math.min((head - at) >>> 0, length - (at % length));
    appendFileSync(file, read(off + (at % length) * size, n * size));
    at = (at + n) >>> 0;
  }
  return head;
}

/** The picture of the machine, 32 bits per point, as chapters.ts wants it. */
function rgba(xrgb: Buffer): Uint8ClampedArray {
  const picture = new Uint8ClampedArray(AD5M_FB_BYTES);
  for (let i = 0; i < AD5M_FB_BYTES; i += 4) picture.set([xrgb[i + 2]!, xrgb[i + 1]!, xrgb[i]!, 255], i);
  return picture;
}
const ppm = (picture: Uint8ClampedArray): Buffer => Buffer.concat([Buffer.from('P6 800 480 255\n'), Buffer.from(picture.filter((_, i) => i % 4 !== 3))]);

async function printing(): Promise<void> {
  if (!v.records) throw new Error('--print needs --records');
  const plastic = `${v.records}.deposits`;
  for (const file of [v.records, plastic]) writeFileSync(file, '');
  const ring = (name: 'off_uart_ring' | 'off_dep_ring' | 'off_cmd_ring' | 'off_fb') => read(HEADER_OFF[name], 4).readUInt32LE();
  const [uart, dep, cmd, fb] = [ring('off_uart_ring'), ring('off_dep_ring'), ring('off_cmd_ring'), ring('off_fb')];
  const commands = TOUCHES.flatMap(([s, x, y]) => [[s, x, y, 1], [s + 0.4, x, y, 0]] as const);
  const out = openSync(twin, 'r+');
  commands.forEach(([s, x, y, down], i) => {
    const b = Buffer.alloc(CMD_RECORD_SIZE);
    [CMD_OP.touch, x, y, down].forEach((word, k) => b.writeUInt32LE(word, k * 4));
    b.writeBigUInt64LE(BigInt(Math.round(s * 1e9)), 24);
    writeSync(out, b, 0, b.length, cmd + i * CMD_RECORD_SIZE);
  });
  const count = Buffer.alloc(4);
  count.writeUInt32LE(commands.length);
  writeSync(out, count, 0, 4, state('cmd_head'));
  closeSync(out);

  const began = performance.now();
  const f = (name: keyof typeof STATE_OFF) => read(state(name), 4).readFloatLE();
  let [bytes, pieces, told, looked, done] = [0, 0, 0, 0, false];
  qmpCont();
  while (!done && seconds() < until) {
    rest();
    await Bun.sleep(50);
    const now = seconds();
    bytes = follow(uart, AD5M_UART_RING_LEN, UART_RECORD_SIZE, bytes, read(state('uart_head'), 4).readUInt32LE(), v.records);
    pieces = follow(dep, AD5M_DEP_RING_LEN, DEP_RECORD_SIZE, pieces, read(state('dep_head'), 4).readUInt32LE(), plastic);
    if (now - looked >= 2) {
      looked = now;
      const picture = rgba(read(fb, AD5M_FB_BYTES));
      done = pieces > 0 && isPrintDone(picture);
      if (done || now - told >= 60) {
        told = now;
        writeFileSync(join(work, `screen-${Math.round(now)}.ppm`), ppm(picture));
        console.log(`${done ? 'print done, ' : ''}${now.toFixed(0)} s virtual, ${((performance.now() - began) / 1000).toFixed(0)} s wall: nozzle ${f('temp_hotend').toFixed(1)}, bed ${f('temp_bed').toFixed(1)}, filament ${read(state('filament_mm'), 8).readDoubleLE().toFixed(0)} mm, ${bytes} serial bytes, ${pieces} pieces`);
      }
    }
  }
  if (!done) throw new Error('the print did not end');
}

/** Sends each kind of input and waits for what the firmware makes of it. */
async function inputs(line: () => void, heard: () => number): Promise<void> {
  const [cmd, fb] = [read(HEADER_OFF.off_cmd_ring, 4).readUInt32LE(), read(HEADER_OFF.off_fb, 4).readUInt32LE()];
  const out = openSync(twin, 'r+');
  const word = (name: keyof typeof STATE_OFF) => read(state(name), 4).readUInt32LE();
  const send = (...words: number[]) => {
    const head = word('cmd_head');
    const b = Buffer.alloc(CMD_RECORD_SIZE);
    words.forEach((w, k) => b.writeUInt32LE(w, k * 4));
    writeSync(out, b, 0, b.length, cmd + (head % AD5M_CMD_RING_LEN) * CMD_RECORD_SIZE);
    const next = Buffer.alloc(4);
    next.writeUInt32LE((head + 1) >>> 0);
    writeSync(out, next, 0, 4, state('cmd_head'));
  };
  const taken = () => word('cmd_tail') === word('cmd_head');
  const wait = async (what: string, is: () => boolean, limitS = 60) => {
    const [wall, virtual] = [performance.now(), seconds()];
    while (!is()) {
      rest();
      if (performance.now() - wall > limitS * 1000) throw new Error(`${what}: not within ${limitS} s`);
      await Bun.sleep(1);
    }
    const ms = performance.now() - wall;
    console.log(`input: ${what}: ${ms.toFixed(0)} ms, ${((seconds() - virtual) * 1000).toFixed(0)} virtual ms`);
    return ms;
  };
  const passed = async (s: number) => {
    for (const end = seconds() + s; seconds() < end; await Bun.sleep(20)) rest();
  };
  /** At least a twentieth of the picture is another one. */
  const changed = (since: Buffer) => () => {
    const now = read(fb, AD5M_FB_BYTES);
    let n = 0;
    for (let i = 0; i < AD5M_FB_BYTES; i += 4) if (now.readUInt32LE(i) !== since.readUInt32LE(i)) n++;
    return n > AD5M_FB_BYTES / 4 / 20;
  };
  const picture = () => read(fb, AD5M_FB_BYTES);

  const times: number[] = [];
  for (let i = 0; i < 40; i++) {
    const from = performance.now();
    send(CMD_OP.nop);
    while (!taken()) (rest(), await Bun.sleep(0));
    times.push(performance.now() - from);
    await Bun.sleep(37);
  }
  times.sort((a, b) => a - b);
  console.log(`input: taken by QEMU: median ${times[20]!.toFixed(1)} ms, longest ${times[39]!.toFixed(1)} ms of 40`);

  const before = heard();
  line();
  await wait('the console answers', () => heard() > before);
  // The state has the bit of the stick, the first sector of its partition the mark of a mount.
  const port = () => (word('inputs') & STICK_BIT) !== 0;
  const mounted = () => (readFileSync(stick)[STICK_STATE]! & 1) === 1;
  send(CMD_OP.input, STICK_BIT, 1);
  await wait('the stick is in the port', port);
  await wait('the firmware mounts it', mounted);
  send(CMD_OP.input, STICK_BIT, 0);
  await wait('the stick is out', () => !port());
  await passed(3);
  let was = picture();
  send(CMD_OP.touch, 40, 176, 1);
  await passed(0.4);
  send(CMD_OP.touch, 40, 176, 0);
  await wait('a touch changes the display', changed(was));
  await passed(3);
  was = picture();
  send(CMD_OP.input, POWER_BIT, 1);
  await passed(1);
  send(CMD_OP.input, POWER_BIT, 0);
  await wait('the power button changes the display', changed(was));
  closeSync(out);
}

try {
  let text = '';
  const con = await open('console');
  con.on('data', (d) => (text += d.toString('latin1')));
  const qmp = await open('qmp');
  let answers = '';
  qmp.on('data', (d) => (answers += d.toString()));
  const ask = async (command: string, options: Record<string, string> = {}) => {
    const before = answers.split('"return"').length;
    qmp.write(`${JSON.stringify({ execute: command, arguments: options })}\n`);
    while (answers.split('"return"').length === before) {
      rest();
      if (answers.includes('"error"')) throw new Error(answers);
      await Bun.sleep(5);
    }
  };
  await ask('qmp_capabilities');
  qmpCont = () => void qmp.write('{"execute":"cont"}\n');
  while (!existsSync(twin)) await Bun.sleep(20);
  fd = openSync(twin, 'r');
  while (read(HEADER_OFF.magic, 4).readUInt32LE() !== AD5M_TWIN_MAGIC) (rest(), await Bun.sleep(20));
  if (read(HEADER_OFF.abi, 4).readUInt32LE() !== AD5M_TWIN_ABI) throw new Error('another layout of the twin file');
  offState = read(HEADER_OFF.off_state, 4).readUInt32LE();
  const offUart = read(HEADER_OFF.off_uart_ring, 4).readUInt32LE();
  console.log(`start: QEMU answers after ${((performance.now() - started) / 1000).toFixed(1)} s`);

  const untilStatus = async (query: string, status: string) => {
    for (;;) {
      const mark = answers.length;
      await ask(query);
      if (answers.slice(mark).includes(`"status": "${status}"`)) return;
      if (answers.slice(mark).includes('"status": "failed"')) throw new Error(answers.slice(mark));
      await Bun.sleep(50);
    }
  };
  if (v.load) {
    const s = v.wine ? connect(ports.state!, '127.0.0.1') : connect(stateWay);
    s.end(readFileSync(resolve(v.load)));
    await untilStatus('query-migrate', 'completed');
  }
  if (v.print) {
    await printing();
    qemu.kill('SIGKILL');
    process.exit(0);
  }
  const from = performance.now();
  await ask('cont');
  let marked: { wall: number; seconds: number } | undefined;
  let lap = { wall: performance.now(), seconds: seconds() };
  let [stood, at0] = ['', 0];
  const offFb = read(HEADER_OFF.off_fb, 4).readUInt32LE();
  let reached = false;
  while (!reached && seconds() < until) {
    rest();
    if (v.home) {
      const picture = rgba(read(offFb, AD5M_FB_BYTES));
      const now = createHash('sha256').update(picture).digest('hex');
      if (now !== stood || !isHome(picture)) [stood, at0] = [now, seconds()];
      reached = seconds() - at0 > 2;
      if (reached) {
        writeFileSync(join(work, 'home.ppm'), ppm(picture));
        console.log(`home: since ${at0.toFixed(1)} s, picture ${now}`);
      } else await Bun.sleep(80);
    }
    if (v.mark && !marked && seconds() >= Number(v.mark)) marked = { wall: performance.now(), seconds: seconds() };
    if (seconds() >= lap.seconds + Number(v.every ?? Infinity)) {
      const next = { wall: performance.now(), seconds: seconds() };
      console.log(`lap: ${lap.seconds.toFixed(1)} to ${next.seconds.toFixed(1)} s in ${((next.wall - lap.wall) / 1000).toFixed(1)} s`);
      lap = next;
    }
    await Bun.sleep(20);
  }
  if (v.home && !reached) throw new Error(`no home screen within ${v.until} s`);
  const wall = (performance.now() - from) / 1000;
  if (!v.load) console.log(`speed: ${(seconds() / wall).toFixed(2)} virtual seconds per second (${seconds().toFixed(2)} in ${wall.toFixed(1)} s)`);

  if (marked) {
    const [time, took] = [seconds() - marked.seconds, (performance.now() - marked.wall) / 1000];
    console.log(`speed after ${v.mark} s: ${(time / took).toFixed(2)} virtual seconds per second (${time.toFixed(2)} in ${took.toFixed(1)} s)`);
  }

  if (v.cut) {
    qemu.kill('SIGKILL');
    await qemu.exited;
    console.log(`power cut at ${seconds().toFixed(3)} s`);
    process.exit(0);
  }
  if (v.inputs) await inputs(() => void con.write('\n'), () => text.length);
  await ask('stop');
  const at = seconds();
  await Bun.sleep(500);
  if (seconds() !== at) throw new Error('the clock runs on after stop');
  console.log(`stop: the clock stands at ${at.toFixed(3)} s, stage ${read(state('boot_stage'), 4).readUInt32LE()}`);

  // Whole ring of the bytes before the wanted time.
  const head = read(state('uart_head'), 4).readUInt32LE();
  if (head > AD5M_UART_RING_LEN) throw new Error(`the ring lost ${head - AD5M_UART_RING_LEN} bytes: take a smaller --until`);
  const hash = createHash('sha256');
  const records: Buffer[] = [];
  for (let i = 0; i < head; i++) {
    const r = read(offUart + i * UART_RECORD_SIZE, UART_RECORD_SIZE);
    if (r.readUInt32LE() >= until * 1e6) break;
    if (r.readUInt32LE() < Number(v.from) * 1e6) continue;
    records.push(r);
    hash.update(r);
  }
  if (v.records) writeFileSync(v.records, Buffer.concat(records));
  const got = hash.digest('hex');
  console.log(`serial: ${records.length} bytes, ${got}`);
  if (v.expect && got !== v.expect) throw new Error(`the serial lines differ from those of ${v.expect}`);
  console.log(`console: ${text.length} bytes, last: ${JSON.stringify(text.trim().split('\n').at(-1) ?? '')}`);

  if (v.save) {
    const parts: Buffer[] = [];
    const taker = createServer((c) => c.on('data', (d: Buffer) => parts.push(d)));
    await new Promise<void>((done) => (v.wine ? taker.listen(ports.state, '127.0.0.1', done) : taker.listen(stateWay, done)));
    await ask('migrate', { uri: v.wine ? `tcp:127.0.0.1:${ports.state}` : `unix:${stateWay}` });
    await untilStatus('query-migrate', 'completed');
    // On Windows QEMU keeps the connection open after that.
    for (let had = -1; had !== parts.length; await Bun.sleep(300)) had = parts.length;
    taker.close();
    writeFileSync(resolve(v.save), Buffer.concat(parts));
    console.log(`save: ${parts.reduce((n, p) => n + p.length, 0)} bytes`);
  } else {
    await ask('cont');
    while (seconds() <= at) (rest(), await Bun.sleep(20));
    await ask('stop');
  }
  qmp.write('{"execute":"quit"}\n');
  const code = await Promise.race([qemu.exited, Bun.sleep(20_000).then(() => 'none within 20 s')]);
  if (code !== 0) throw new Error(`exit code after quit: ${code}`);
  const used = qemu.resourceUsage();
  if (used) console.log(`processor: ${(Number(used.cpuTime.user) / 1e6).toFixed(2)} s user, ${(Number(used.cpuTime.system) / 1e6).toFixed(2)} s system`);
  console.log('quit: exit code 0, from a paused machine');
  closeSync(fd);
  fd = -1;
  rmSync(twin);
  console.log('twin file: deleted');
} finally {
  if (qemu.exitCode === null) qemu.kill('SIGKILL');
  await qemu.exited;
}
process.exit(0);
