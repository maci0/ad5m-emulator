// The shared parts against a real QEMU, without any guest: AD5M_QEMU, default
// build/native/qemu-system-arm. Skipped if it is not there.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Child, mustRun, start, stop } from './child.ts';
import { Connection } from './connection.ts';
import { Console } from './console.ts';
import { GdbRemote, registers } from './gdb.ts';
import { Qmp, QmpError } from './qmp.ts';
import { QtestLink } from './qtest.ts';
import { Twin } from './twin.ts';
import { TimeoutError } from './wait.ts';

const QEMU = process.env.AD5M_QEMU ?? join(import.meta.dir, '../../build/native/qemu-system-arm');
const there = existsSync(QEMU);
const DRAM = 0x40000000;
const QUIET = ['-display', 'none', '-monitor', 'none', '-serial', 'null', '-nic', 'none'];

let dir: string;
let qemu: Child | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-lib-'));
});
afterEach(async () => {
  if (qemu) await stop(qemu);
  qemu = undefined;
  rmSync(dir, { recursive: true });
});

test.skipIf(!there)('qtest reads, writes and steps, and a wrong line is an error', async () => {
  const path = join(dir, 'qtest');
  const link = new QtestLink(await Connection.accept(path, 30, () => {
    qemu = start([QEMU, '-M', `ad5m,twin=${join(dir, 'twin')}`, '-accel', 'qtest', '-qtest', `unix:${path}`, '-qtest-log', 'none', ...QUIET]);
  }));
  await link.w(DRAM, -2);
  expect(await link.r(DRAM)).toBe(0xfffffffe);
  await link.write(DRAM + 4, Buffer.from('ad5m'));
  expect((await link.read(DRAM, 8)).toString('latin1')).toBe('\xfe\xff\xff\xffad5m');
  const twin = await Twin.open(join(dir, 'twin'));
  const before = twin.vtime();
  await link.step(20_000_000);
  const state = await twin.state();
  expect(state.vtime_ns).toBeGreaterThan(before);
  expect(state.vtime_ns).toBeLessThanOrEqual(20_000_000);
  expect(state.motor_steps).toEqual([0, 0, 0, 0]);
  expect(state.accel_g).toHaveLength(3);
  await expect(link.cmd('nonsense')).rejects.toThrow('nonsense');
  link.close();
});

test.skipIf(!there)('QMP and the commands of the twin region', async () => {
  qemu = start([QEMU, '-M', `ad5m,twin=${join(dir, 'twin')}`, '-qmp', `unix:${dir}/qmp,server=on,wait=off`, ...QUIET]);
  const qmp = await Qmp.open(join(dir, 'qmp'));
  expect(await qmp.call('query-status')).toMatchObject({ running: true });
  await expect(qmp.call('device_del', { id: 'none' })).rejects.toThrow(QmpError);
  const [status, , version] = await Promise.all([qmp.call('query-status'), qmp.call('none').catch(() => null), qmp.call('query-version')]);
  expect(status).toHaveProperty('running');
  expect(version).toHaveProperty('qemu');
  const twin = await Twin.open(join(dir, 'twin'));
  await twin.command('AMBIENT', [], [31.5]);
  await twin.command('TOUCH', [400, 240, 1]);
  expect(await twin.state()).toMatchObject({ cmd_head: 2, cmd_tail: 2 });
  await qmp.call('stop');
  expect(qmp.events.map((e) => e.event)).toContain('STOP');
  // A paused machine still takes commands, a stopped process does not.
  await twin.command('NOP');
  qemu.kill('SIGSTOP');
  try {
    await expect(twin.command('NOP', [], [], 0.2)).rejects.toThrow('command NOP');
  } finally {
    qemu.kill('SIGCONT');
  }
  qmp.close();
});

test.skipIf(!there)('the GDB client runs to a breakpoint', async () => {
  qemu = start([QEMU, '-M', 'ad5m', '-S', '-gdb', `unix:${dir}/gdb,server=on,wait=off`, ...QUIET]);
  const gdb = await GdbRemote.open(join(dir, 'gdb'), 10);
  // Thumb: nop, nop, b to itself.
  expect(await gdb.call(`M${DRAM.toString(16)},6:00bf00bffee7`)).toBe('OK');
  const cpsr = (await gdb.reg('cpsr')) | 0x20;
  expect(await gdb.call(`P19=${Buffer.from(Uint32Array.of(cpsr).buffer).toString('hex')}`)).toBe('OK');
  expect(await gdb.call('Pf=00000040')).toBe('OK');
  expect(await gdb.word(DRAM)).toBe(0xbf00bf00);
  await gdb.runTo(DRAM + 4);
  expect(await gdb.reg('pc')).toBe(DRAM + 4);
  gdb.close();
});

test.skipIf(!there)('the registers of each CPU are read, and the machine goes on', async () => {
  qemu = start([QEMU, '-M', 'ad5m', '-S', '-gdb', `unix:${dir}/gdb,server=on,wait=off`, '-qmp', `unix:${dir}/qmp,server=on,wait=off`, ...QUIET]);
  const gdb = await GdbRemote.open(join(dir, 'gdb'), 10);
  // Arm: b to itself.
  expect(await gdb.call(`M${DRAM.toString(16)},4:feffffea`)).toBe('OK');
  for (const [cpu, value] of [[1, '11223344'], [2, '55667788']] as const) {
    await gdb.call(`Hg${cpu}`);
    expect(await gdb.call(`P0=${value}`)).toBe('OK');
    expect(await gdb.call('Pf=00000040')).toBe('OK');
  }
  await gdb.call('D');
  gdb.close();
  const read = [await registers(join(dir, 'gdb'), 0), await registers(join(dir, 'gdb'), 1)];
  expect(read.map((r) => [r.length, r[0], r[15]])).toEqual([[16, 0x44332211, DRAM], [16, 0x88776655, DRAM]]);
  expect(await Qmp.once(join(dir, 'qmp'), 'query-status')).toMatchObject({ running: true });
});

test.skipIf(!there)('a wait ends as soon as QEMU has ended', async () => {
  qemu = start([QEMU, '-M', 'none-such', ...QUIET], { stderr: 'ignore' });
  await expect(Qmp.open(join(dir, 'qmp'), 30, mustRun(qemu))).rejects.toThrow('ended with 1');
  await expect(Twin.open(join(dir, 'twin'), 10, mustRun(qemu))).rejects.toThrow('ended with 1');
});

test('a shell behind a serial line: commands, their status, and a limit', async () => {
  // A console that misses what is typed too early, and an echo until the shell switches it off.
  const path = join(dir, 'con');
  const shell = `import { createServer } from 'node:net';
    createServer((s) => setTimeout(() => {
      s.write('boot text\\r\\n# ');
      const sh = Bun.spawn(['sh'], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
      s.on('data', (d) => { s.write(String(d).replaceAll('\\n', '\\r\\n')); sh.stdin.write(d); sh.stdin.flush(); });
      (async () => { for await (const part of sh.stdout) s.write(part); })();
    }, 200)).listen(${JSON.stringify(path)});`;
  qemu = start([process.execPath, '-e', shell]);
  const con = await Console.open(path, undefined, mustRun(qemu));
  await con.expect(/boot text/, 5);
  await con.shell(20);
  expect(await con.run('echo one; echo two; false')).toEqual({ status: 1, text: expect.stringMatching(/one\ntwo$/) });
  con.begin('echo ready; sleep 0.2; echo done');
  await con.expect(/ready\r?\n/, 5);
  expect((await con.finish()).text).toEndWith('done');
  await expect(con.run('sleep 5', 0.3)).rejects.toThrow(TimeoutError);
  con.close();
});
