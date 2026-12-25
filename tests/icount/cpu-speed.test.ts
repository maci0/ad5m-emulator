// Real A7 single-core speed pacing (patch 0233, -M ad5m,cpu-speed=on).
// Covers all 9 cases from cpu-speed-design.md. Guest source: cpu-speed.S.
//
// Skipped without the emulator (AD5M_QEMU).
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Child, mustRun, start, stop } from '../lib/child.ts';
import { until } from '../lib/wait.ts';

const QEMU = process.env.AD5M_QEMU ?? join(import.meta.dir, '../../build/native/qemu-system-arm');
const there = existsSync(QEMU);

const GUEST_HEX = `
  000000ea 00000000 c0000cf1 50939fe5 50a39fe5 18b01fe5 00005be3 1200000a 05005be3 2000000a 06005be3 2b00000a
  e103a0e3 0110a0e3 622f8fe2 0030a0e3 700060e1 00009ae5 010050e3 fcffff1a 03005be3 0800000a 04005be3 0600000a
  04239fe5 012052e2 fdffff1a fc229fe5 a50000eb ac0000eb b70000ea 0100a0e3 04008ae5 4ff07ff5 e0229fe5 9e0000eb
  a50000eb 08009ae5 010050e3 fcffff1a 0c009ae5 a00000eb ab0000ea c0829fe5 b67f8fe2 0100d7e4 000050e3 a600000a
  001098e5 010040e2 1014cfe7 001088e5 98229fe5 8c0000eb 930000eb f4ffffea 90429fe5 0100a0e3 000084e5 88029fe5
  000184e5 84529fe5 f000a0e3 040085e5 0100a0e3 000085e5 4ff07ff5 0000a0e3 10008ae5 14008ae5 18008ae5 e103a0e3
  0110a0e3 9c208fe2 0030a0e3 700060e1 00009ae5 010050e3 fcffff1a 6ff07ff5 0e6f57ec 10608ae5 14708ae5 4ff07ff5
  2c829fe5 1c429fe5 20529fe5 02b8a0e3 00bf84e5 4ff07ff5 7d2fa0e3 012052e2 fdffff1a 03f020e3 0c0095e5 5010e9e7
  00229fe5 020051e1 f9ffff0a 100085e5 4f0000eb 018058e2 f0ffff1a 6ff07ff5 0e0f51ec 060040e0 5f0000eb 18009ae5
  5d0000eb c8019fe5 5b0000eb 0c009ae5 590000eb 640000ea c0000cf1 94a19fe5 d4b11fe5 01005be3 1200000a 02005be3
  1500000a 06005be3 1800000a 0100a0e3 00008ae5 4ff07ff5 04009ae5 010050e3 fcffff1a 04005be3 7c219f05 5c219f15
  3d0000eb 0c008ae5 0100a0e3 08008ae5 4ff07ff5 4c0000ea 0100a0e3 00008ae5 4ff07ff5 03f020e3 fdffffea 0100a0e3
  00008ae5 4ff07ff5 02f020e3 fdffffea 20419fe5 20019fe5 000184e5 1c519fe5 f000a0e3 040085e5 0100a0e3 000085e5
  4ff07ff5 0100a0e3 00008ae5 4ff07ff5 fc809fe5 0090a0e3 01b8a0e3 03f020e3 0c0095e5 5010e9e7 e8209fe5 020051e1
  f9ffff0a 100085e5 090000eb 019089e2 0c908ae5 7d2fa0e3 012052e2 fdffff1a 00bf84e5 4ff07ff5 018058e2 eeffff1a
  210000ea 6ff07ff5 0e0f51ec 10209ae5 14309ae5 030051e1 02005001 0200002a 18209ae5 012082e2 18208ae5 10008ae5
  14108ae5 4ff07ff5 1eff2fe1 6ff07ff5 0e0f51ec 012052e2 fdffff1a 6ff07ff5 0e2f53ec 000042e0 1eff2fe1 0830a0e3
  600ea0e1 0f1000e2 0a0051e3 30108132 57108122 001089e5 013053e2 f7ffff1a 2010a0e3 001089e5 1eff2fe1 03f020e3
  fdffffea 000c5002 00100040 400d0300 002d3101 00100002 00100203 ffff0000 00200203 10270000 ff030000 80969800
  2a382e2a 00000000
`;
const GUEST = Buffer.from(GUEST_HEX.replace(/\s+/g, ''), 'hex');
// Minimal Cortex-M4 images: spin (b .) and sleep (wfi; b .-2).
const M4_SPIN = Buffer.from('0010002009000008fee700bf', 'hex');
const M4_WFI = Buffer.from('001000200900000830bffde7', 'hex');

const INSTRUCTIONS = 40_000_001;
const CLOCKS = [1008, 1344, 1104, 1008] as const;

let dir: string;
const procs: Child[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-speed-'));
});
afterEach(async () => {
  while (procs.length) {
    const p = procs.pop()!;
    await stop(p, 5).catch(() => {});
  }
  rmSync(dir, { recursive: true, force: true });
});

function guestFile(mode: number): string {
  const b = Buffer.from(GUEST);
  b.writeUInt32LE(mode, 4);
  const path = join(dir, `guest-${mode}`);
  writeFileSync(path, b);
  return path;
}

class Qmp {
  private buf = '';
  private waiters: ((msg: Record<string, unknown>) => void)[] = [];
  private constructor(private readonly sock: Socket) {
    sock.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if ('event' in msg) continue;
        const w = this.waiters.shift();
        if (w) w(msg);
      }
    });
  }
  static async connect(path: string): Promise<Qmp> {
    const sock = await until('qmp socket', async () => {
      if (!existsSync(path)) return undefined;
      return await new Promise<Socket | undefined>((resolve) => {
        const s = createConnection(path);
        s.once('connect', () => resolve(s));
        s.once('error', () => { s.destroy(); resolve(undefined); });
      });
    }, 15);
    const q = new Qmp(sock);
    await q.next(); // greeting
    await q.ask('qmp_capabilities');
    return q;
  }
  private next(): Promise<Record<string, unknown>> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  async ask(execute: string, args?: Record<string, unknown>): Promise<unknown> {
    const p = this.next();
    this.sock.write(JSON.stringify(args ? { execute, arguments: args } : { execute }) + '\n');
    const res = await p;
    if ('error' in res) throw new Error(JSON.stringify(res.error));
    return res.return;
  }
  close(): void {
    this.sock.destroy();
  }
}

interface RunOpts {
  name: string;
  cpuSpeed: boolean;
  machine?: string;
  extra?: string[];
  env?: Record<string, string>;
  words: number;
}

function launch(o: RunOpts): { child: Child; out: string; qmp: string; err: string } {
  const out = join(dir, `${o.name}.out`);
  const qmp = join(dir, `${o.name}.qmp`);
  const err = join(dir, `${o.name}.err`);
  const machine = o.machine ?? (o.cpuSpeed ? 'ad5m,cpu-speed=on' : 'ad5m');
  const child = start([
    QEMU, '-M', machine, '-display', 'none', '-monitor', 'none', '-nic', 'none',
    '-serial', `file:${out}`, '-icount', 'shift=0,sleep=on,catchup=on',
    '-qmp', `unix:${qmp},server=on,wait=off`, ...(o.extra ?? []),
  ], { env: { ...process.env, ...o.env }, stderr: Bun.file(err) });
  procs.push(child);
  return { child, out, qmp, err };
}

function parseWords(text: string): number[] {
  return text.trim().split(/\s+/).filter(Boolean).map((w) => Number.parseInt(w, 16));
}

async function waitWords(r: { child: Child; out: string }, count: number, timeoutS = 30): Promise<number[]> {
  const alive = mustRun(r.child);
  const text = await until(`${count} words`, () => {
    alive();
    const got = existsSync(r.out) ? readFileSync(r.out, 'latin1') : '';
    return got.length >= 9 * count && got;
  }, timeoutS);
  return parseWords(text);
}

test.skipIf(!there)('option off matches v1.2.0 (960,000 ticks alone, 1,920,000 each with both)', async () => {
  const alone = await waitWords(launch({ name: 'off0', cpuSpeed: false, extra: ['-kernel', guestFile(0)], words: 1 }), 1);
  expect(alone[0]).toBeGreaterThanOrEqual(959_998);
  expect(alone[0]).toBeLessThanOrEqual(960_002);

  const both = await waitWords(launch({ name: 'off3', cpuSpeed: false, extra: ['-kernel', guestFile(3)], words: 2 }), 2);
  console.log('off3:', both);
  // One slice is 2.5 ms = 60,000 ticks at 24 MHz while core 1 sees OFF_GO=1.
  for (const t of both) {
    expect(Math.abs(t - 1_920_000)).toBeLessThanOrEqual(60_005);
  }
}, 60_000);

test.skipIf(!there)('option on: core 1 off, in WFI, and in WFE all give 1,920,000 ticks', async () => {
  for (const [mode, label] of [[0, 'off'], [1, 'wfi'], [2, 'wfe']] as const) {
    const [ticks] = await waitWords(launch({ name: `on-${label}`, cpuSpeed: true, extra: ['-kernel', guestFile(mode)], words: 1 }), 1);
    expect(Math.abs(ticks! - 1_920_000)).toBeLessThanOrEqual(4_000);
  }
}, 60_000);

test.skipIf(!there)('option on: both cores in loop give 1,920,000 each', async () => {
  const both = await waitWords(launch({ name: 'on-both', cpuSpeed: true, extra: ['-kernel', guestFile(3)], words: 2 }), 2);
  console.log('on-both:', both);
  for (const t of both) {
    expect(Math.abs(t - 1_920_000)).toBeLessThanOrEqual(60_005);
  }
}, 60_000);

test.skipIf(!there)('option on: core 1 stops halfway keeps core 0 at 2 ns/insn (vs 1.5x option off)', async () => {
  const off = await waitWords(launch({ name: 'half-off', cpuSpeed: false, extra: ['-kernel', guestFile(4)], words: 2 }), 2);
  const on = await waitWords(launch({ name: 'half-on', cpuSpeed: true, extra: ['-kernel', guestFile(4)], words: 2 }), 2);
  console.log('half-off:', off, 'half-on:', on);
  expect(Math.abs(off[0]! - 1_440_000)).toBeLessThanOrEqual(60_005);
  expect(Math.abs(off[1]! - 960_000)).toBeLessThanOrEqual(60_005);
  expect(Math.abs(on[0]! - 1_920_000)).toBeLessThanOrEqual(60_005);
  expect(Math.abs(on[1]! - 960_000)).toBeLessThanOrEqual(60_005);
}, 60_000);

test.skipIf(!there)('option on: busy M4 board adds its time on top without changing A7 rate', async () => {
  const mb = join(dir, 'mb.bin');
  const eb = join(dir, 'eb.bin');
  writeFileSync(mb, M4_SPIN);
  writeFileSync(eb, M4_WFI);
  const [ticks] = await waitWords(launch({
    name: 'board-busy', cpuSpeed: true,
    machine: `ad5m,cpu-speed=on,mainboard-fw=${mb},eboard-fw=${eb}`,
    extra: ['-kernel', guestFile(0), '-global', 'n32g455-soc.idle-skip=off'],
    words: 1,
  }), 1, 45);
  // Core 0 takes 1,920,000 ticks (80 ms); one busy M4 board sharing the clock doubles wall-virtual time (~3,840,000 ticks).
  expect(ticks!).toBeGreaterThan(3_500_000);
  expect(ticks!).toBeLessThan(4_200_000);
}, 60_000);

test.skipIf(!there)('option on: 1008, 1344, 1104, 1008 MHz scale as 2 * 1008 / clock', async () => {
  const got = await waitWords(launch({ name: 'clocks', cpuSpeed: true, extra: ['-kernel', guestFile(5)], words: 4 }), 4);
  CLOCKS.forEach((mhz, i) => {
    const want = INSTRUCTIONS * 2 * 1008 / mhz * 24 / 1000;
    expect(Math.abs(got[i]! - want)).toBeLessThanOrEqual(4);
  });
}, 60_000);

test.skipIf(!there)('option on: 10,000 SGI wake-ups are monotonic and report time lost inside slices', async () => {
  const [elapsed, backwards, c0, c1] = await waitWords(launch({ name: 'pingpong', cpuSpeed: true, extra: ['-kernel', guestFile(6)], words: 4 }), 4);
  expect(backwards).toBe(0);
  expect(c0).toBe(10_000);
  expect(c1).toBe(10_000);
  // Ideal: ~1000 work insns + ~50 fixed insns per core per ping at 2 ns/insn,
  // 24 ticks / 1000 ns. Print exact elapsed and overhead for the report.
  const idealNs = 10_000 * 2 * (1000 + 50) * 2;
  const elapsedNs = (elapsed! * 1000) / 24;
  console.log(`pingpong: elapsed=${elapsed} ticks (${elapsedNs.toFixed(0)} ns), backwards=${backwards}, ideal~${idealNs} ns`);
  expect(elapsed!).toBeGreaterThan(0);
}, 60_000);

test.skipIf(!there)('option on: pause, 8 MiB code buffer, save/load alone & both, and mismatch refusal', async () => {
  const load5 = `loader,file=${guestFile(5)},addr=0x40000000,cpu-num=0`;
  const whole5 = await waitWords(launch({ name: 'w5', cpuSpeed: true, extra: ['-device', load5], words: 4 }), 4);
  const tb8 = await waitWords(launch({ name: 'tb8', cpuSpeed: true, extra: ['-device', load5, '-accel', 'tcg,tb-size=8'], words: 4 }), 4);
  expect(tb8).toEqual(whole5);

  // Pause & cont
  const paused = launch({ name: 'paused', cpuSpeed: true, extra: ['-device', load5], words: 4 });
  await waitWords(paused, 1);
  const qp = await Qmp.connect(paused.qmp);
  await qp.ask('stop');
  await Bun.sleep(100);
  await qp.ask('cont');
  qp.close();
  expect(await waitWords(paused, 4)).toEqual(whole5);

  // Different host clock (hostclock.c via LD_PRELOAD, when cc is available)
  const hc = join(import.meta.dir, 'hostclock.c');
  if (existsSync(hc)) {
    const so = join(dir, 'hostclock.so');
    const cc = Bun.spawnSync(['cc', '-shared', '-fPIC', '-O2', '-o', so, hc]);
    if (cc.success) {
      const slow = await waitWords(launch({
        name: 'hostclock', cpuSpeed: true, extra: ['-device', load5],
        env: { LD_PRELOAD: so, HOST_STEP: '7' }, words: 4,
      }), 4);
      expect(slow).toEqual(whole5);
    }
  }

  // Save/load while alone (at 1104 MHz inside mode 5)
  const s1 = launch({ name: 's1', cpuSpeed: true, extra: ['-device', load5], words: 4 });
  await waitWords(s1, 1);
  const q1 = await Qmp.connect(s1.qmp);
  await q1.ask('stop');
  const stateOn = join(dir, 'state-on');
  await q1.ask('migrate', { uri: `file:${stateOn}` });
  await until('save on', async () => ((await q1.ask('query-migrate')) as { status?: string }).status === 'completed', 15);
  q1.close();
  await stop(s1.child);

  const l1 = launch({ name: 'l1', cpuSpeed: true, extra: ['-incoming', `file:${stateOn}`], words: 4 });
  const ql1 = await Qmp.connect(l1.qmp);
  await until('load on', async () => ((await ql1.ask('query-status')) as { status?: string }).status !== 'inmigrate', 15);
  await ql1.ask('cont');
  ql1.close();
  const s1Text = readFileSync(s1.out, 'latin1');
  const l1Text = await until('l1 done', () => {
    const t = existsSync(l1.out) ? readFileSync(l1.out, 'latin1') : '';
    return s1Text.length + t.length >= 9 * 4 && t;
  }, 30);
  expect(parseWords(s1Text + l1Text)).toEqual(whole5);

  // Mismatch refusal: saved ON -> load OFF must exit non-zero
  const badOff = launch({ name: 'bad-off', cpuSpeed: false, extra: ['-incoming', `file:${stateOn}`], words: 4 });
  const codeOff = await badOff.child.exited;
  expect(codeOff).not.toBe(0);
  expect(readFileSync(badOff.err, 'utf8')).toContain('cpu-speed mismatch');

  // Save/load while both run (mode 3; uses -kernel so PSCI CPU_ON works)
  const whole3 = await waitWords(launch({ name: 'w3', cpuSpeed: true, extra: ['-kernel', guestFile(3)], words: 2 }), 2);
  const sb = launch({ name: 'sb', cpuSpeed: true, extra: ['-kernel', guestFile(3)], words: 2 });
  await Bun.sleep(150);
  const qb = await Qmp.connect(sb.qmp);
  await qb.ask('stop');
  const stateBoth = join(dir, 'state-both');
  await qb.ask('migrate', { uri: `file:${stateBoth}` });
  await until('save both', async () => ((await qb.ask('query-migrate')) as { status?: string }).status === 'completed', 15);
  qb.close();
  await stop(sb.child);

  const lb = launch({ name: 'lb', cpuSpeed: true, extra: ['-incoming', `file:${stateBoth}`], words: 2 });
  const qlb = await Qmp.connect(lb.qmp);
  await until('load both', async () => ((await qlb.ask('query-status')) as { status?: string }).status !== 'inmigrate', 15);
  await qlb.ask('cont');
  qlb.close();
  const sbText = existsSync(sb.out) ? readFileSync(sb.out, 'latin1') : '';
  const lbText = await until('lb done', () => {
    const t = existsSync(lb.out) ? readFileSync(lb.out, 'latin1') : '';
    return sbText.length + t.length >= 9 * 2 && t;
  }, 30);
  expect(parseWords(sbText + lbText)).toEqual(whole3);

  // Mismatch refusal: saved OFF -> load ON must exit non-zero
  const sOff = launch({ name: 's-off', cpuSpeed: false, extra: ['-device', load5], words: 4 });
  await waitWords(sOff, 1);
  const qOff = await Qmp.connect(sOff.qmp);
  await qOff.ask('stop');
  const stateOff = join(dir, 'state-off');
  await qOff.ask('migrate', { uri: `file:${stateOff}` });
  await until('save off', async () => ((await qOff.ask('query-migrate')) as { status?: string }).status === 'completed', 15);
  qOff.close();
  await stop(sOff.child);

  const badOn = launch({ name: 'bad-on', cpuSpeed: true, extra: ['-incoming', `file:${stateOff}`], words: 4 });
  const codeOn = await badOn.child.exited;
  expect(codeOn).not.toBe(0);
  expect(readFileSync(badOn.err, 'utf8')).toContain('cpu-speed mismatch');
}, 120_000);

// Loop shortcut guests (patches 0210/0211) from moved.S, walk.S and delay.S.
const MOVED_HEX = `
  0c008fe2 00f32ee1 d30100e3 00f06fe1 6e0060e1 4244a0e3 360000eb f0409fe5 340000eb 4304a0e3 e8109fe5 0020a0e3 023a81e1 023180e7 012082e2 010a52e3
  faffff1a d0209fe5 d0309fe5 002083e5 cc309fe5 002083e5 0010a0e3 501f02ee 100f02ee 0110a0e3 101f03ee 171f08ee 101f11ee 011081e3 101f01ee 6ff07ff5
  a0509fe5 150000eb 4244a0e3 98109fe5 b412c4e1 151f07ee 90209fe5 7c309fe5 002083e5 4ff07ff5 171f08ee 4ff07ff5 6ff07ff5 6c509fe5 080000eb 70509fe5
  060000eb 6c009fe5 c70054e3 5210a003 5710a013 001080e5 03f020e3 fdffffea 54009fe5 54109fe5 c830a0e3 0040a0e3 015085e3 15ff2fe1 44008fe2 0b10a0e3
  042090e4 042084e4 011051e2 fbffff1a 1eff2fe1 00001042 0e0c0000 0e0c0042 0c240043 14280043 00003090 01340000 0e0c1042 000050a0 000c5002 00007044
  aa55aa55 021d0160 101d1160 021d0160 101d1160 01600430 013b0160 002bc8bf 043004dd 01600430 01600430 eae77047
`;
const WALK0_HEX = `
  000000ea 00000000 0c008fe2 00f32ee1 d30100e3 00f06fe1 6e0060e1 4244a0e3 9d0000eb 8c429fe5 9b0000eb 88429fe5 990000eb 4304a0e3 80129fe5 0020a0e3
  023a81e1 023180e7 012082e2 010a52e3 faffff1a 68229fe5 68329fe5 002083e5 64329fe5 002083e5 0010a0e3 501f02ee 100f02ee 0110a0e3 101f03ee 171f08ee
  101f11ee 011081e3 101f01ee 6ff07ff5 38029fe5 0110a0e3 012081e2 0221a0e1 7d0f51e3 0020a0a3 010011e3 0300001a 000052e3 00306212 b030c011 0200001a
  0330a0e3 b030c0e1 b220c0e1 080080e2 011081e2 7d0f51e3 eeffffda e0001fe5 000050e3 0c00001a 00a0a0e3 00b0a0e3 250000eb 01b0a0e3 230000eb d0019fe5
  c810a0e3 b010c0e1 00b0a0e3 1e0000eb 01b0a0e3 1c0000eb 140000ea 00b0a0e3 b0419fe5 390000eb 4244a0e3 a8119fe5 441084e5 151f07ee a0219fe5 84319fe5
  002083e5 4ff07ff5 171f08ee 4ff07ff5 6ff07ff5 7c419fe5 2c0000eb 80419fe5 2a0000eb 7d1fa0e3 01005ce1 0100001a 5210a0e3 000000ea 5710a0e3 64019fe5
  001080e5 03f020e3 fdffffea 58019fe5 00e080e5 4244a0e3 1c0000eb 4c919fe5 130000eb 10419fe5 180000eb 40919fe5 0f0000eb 34019fe5 0e10a0e3 403090e5
  042090e4 030052e1 eaffff1a 011051e2 f9ffff1a 403090e5 002090e5 032042e0 012082e2 020052e3 e2ffff8a f8009fe5 00f090e5 ff11a9e8 f8009fe5 0e0090e8
  08409de5 1620a9e8 003089e5 1eff2fe1 e4009fe5 00e080e5 e0d09fe5 0000a0e3 08008de5 0490a0e1 0e2f53ec d0009fe5 002080e5 0000a0e3 0f10a0e3 0f20e0e3
  0030a0e3 0040a0e3 80509fe5 0060a0e3 0070a0e3 6480a0e3 00a0a0e3 00c0a0e3 09e0a0e1 00908fe2 1eff2fe1 84909fe5 00e089e5 00e00fe1 04e089e5 0c002de9
  6ff07ff5 0e2f53ec 143099e5 032042e0 082089e5 0c00bde8 10f099e5 64008fe2 2010a0e3 042090e4 042084e4 011051e2 fbffff1a 1eff2fe1 00001042 e00f2042
  0e0c0000 0e0c0042 0c240043 14280043 08004042 68094042 00003090 01c08ce2 0e0c1042 000050a0 000c5002 00016042 00006042 40006042 10016042 20016042
  00085042 24016042 f060d5e1 010056e3 0160a0b3 00005be3 01408510 02400410 0a404410 05704410 c770a011 080087e0 000056e1 000000ba 19ff2fe1 0500a0e1
  08208de5 060000eb 50e0ebe7 05c0a0e1 00005ee3 08209de5 0050a011 e9ffff1a 19ff2fe1 f030d0e1 ff2ec0e3 0f20c2e3 000053e3 f200d0a1 003063b2 7300bfb6
  800082e0 1eff2fe1
`;
const DELAY0_HEX = `
  000000ea 00000000 170e8fe2 100f8cee 50d29fe5 18001fe5 010020e2 020080e3 110f8eee 1000a0e3 110f81ee 38129fe5 38229fe5 0100a0e3 000081e5 0131a0e3
  003181e5 ff30a0e3 043082e5 000082e5 0c008fe2 00f32ee1 d30100e3 00f06fe1 6e0060e1 08d29fe5 4304a0e3 04129fe5 0020a0e3 023a81e1 023180e7 012082e2
  010a52e3 faffff1a 012ba0e3 023a81e1 014a80e2 023184e7 012082e2 020b52e3 f9ffff1a 0010a0e3 501f02ee 100f02ee 0110a0e3 101f03ee 171f08ee 101f11ee
  011081e3 101f01ee 6ff07ff5 230e8fe2 0000a0e1 021c8fe2 0000a0e1 001080e5 040080e5 811f8fe2 0000a0e1 081080e5 041080e2 022c8fe2 0000a0e1 001082e5
  081080e2 041082e5 0c011fe5 000050e3 0050a013 0300001a 0e5f51ec 966ea0e3 00808fe2 550000ea 0261e0e3 0000a0e3 04000de5 0c000de5 00008de5 40011fe5
  000050e3 4d00001a 0e5f51ec 4b0f8fe2 0000a0e1 010180e2 fa1fa0e3 121f0eee 0110a0e3 321f0eee 10ff2fe1 00f020e3 00f020e3 00f020e3 00f020e3 00f020e3
  050000ea 040000ea 030000ea 020000ea 010000ea 190000ea 010000ea 5810a0e3 2a0000ea 1f002de9 c4009fe5 041010e5 d0208fe2 0000a0e1 020051e1 0c101015
  012c8fe2 0000a0e1 02005111 1c00000a 98309fe5 0c4093e5 80109fe5 011051e2 78108fe5 1800000a fa1f81e2 121f0eee 6ff07ff5 104083e5 1f00bde8 6e0060e1
  1c002de9 68209fe5 002092e5 50309fe5 030052e1 0a00001a 013083e2 40308fe5 4b0f53e3 0800000a 0300a0e1 0010a0e3 00230ee1 042082e2 02f32ee1 1c00bde8
  6e0060e1 5710a0e3 000000ea 5210a0e3 24009fe5 001080e5 03f020e3 fdffffea 2c010000 00000000 00201044 00100203 00200203 00080044 0e0c0000 000c5002
  0d00a0e1 070000eb 000050e3 00309d05 0030a013 053043e0 060053e1 0000002a f6ffffea 18ff2fe1 4c309fe5 003093e5 000053e3 0600000a 10402de9 0040a0e1
  003093e5 33ff2fe1 000084e5 0000a0e3 1080bde8 0000e0e3 1eff2fe1 1c309fe5 10402de9 003093e5 33ff2fe1 1080bde8 6ff07ff5 0e0f51ec 1eff2fe1 00000000
  00000000 00000000 00000000 00000000
`;

function withClock1344(orig: Buffer): { kernel: Buffer; tramp: Buffer } {
  const kernel = Buffer.from(orig);
  const w0 = kernel.readUInt32LE(0);
  const br = (0xea000000 | (((0x4000f000 - 0x40010008) >> 2) & 0xffffff)) >>> 0;
  kernel.writeUInt32LE(br, 0);
  // Set PLL_CPUX to 1344 MHz (N=55, 24*56), restore guest word 0, jump back to 0x40010000.
  const words = [
    0xe59f0020, 0xe59f1020, 0xe5801000, 0xe59f001c,
    0xe59f101c, 0xe5801000, 0xf57ff04f, 0xee070f15,
    0xf57ff06f, 0xe12fff10, 0x02001000, 0xf8003700,
    0x40010000, w0,
  ];
  const tramp = Buffer.alloc(words.length * 4);
  words.forEach((w, i) => tramp.writeUInt32LE(w >>> 0, i * 4));
  return { kernel, tramp };
}

test.skipIf(!there)('option on: loop shortcuts stay exact at 1008 MHz (num/den=2) and 1344 MHz (num/den=3/2)', async () => {
  const guests: [string, Buffer][] = [
    ['fill32', Buffer.from(MOVED_HEX.replace(/\s+/g, ''), 'hex')],
    ['walk', Buffer.from(WALK0_HEX.replace(/\s+/g, ''), 'hex')],
    ['delay', Buffer.from(DELAY0_HEX.replace(/\s+/g, ''), 'hex')],
  ];
  for (const [name, code] of guests) {
    for (const mhz of [1008, 1344] as const) {
      const tag = `${name}-${mhz}`;
      const out = join(dir, `${tag}.out`);
      const kf = join(dir, `${tag}.bin`);
      const extra: string[] = [];
      if (mhz === 1344) {
        const { kernel, tramp } = withClock1344(code);
        const tf = join(dir, `${tag}.tramp`);
        writeFileSync(kf, kernel);
        writeFileSync(tf, tramp);
        extra.push('-device', `loader,file=${tf},addr=0x4000f000`);
      } else {
        writeFileSync(kf, code);
      }
      const child = start([
        QEMU, '-M', 'ad5m,cpu-speed=on', '-display', 'none', '-monitor', 'none', '-nic', 'none',
        '-serial', `file:${out}`, '-icount', 'shift=0,sleep=on,catchup=on', '-kernel', kf, ...extra,
      ]);
      const alive = mustRun(child);
      try {
        const text = await until(`${tag} answer`, () => {
          alive();
          const got = existsSync(out) ? readFileSync(out, 'latin1') : '';
          return got.length > 0 && got;
        }, 30);
        expect(text, tag).toBe('R');
      } finally {
        await stop(child);
      }
    }
  }
}, 60_000);
