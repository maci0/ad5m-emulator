// startMachine with a shell script in the place of QEMU.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { AD5M_TWIN_MAGIC } from './layout.ts';
import { madeWith, type MachineOptions, seedDisk, startMachine, waitForSpace } from './machine.ts';
import { announce, answers, pickPorts } from './net.ts';
import { until } from './roundtrip.ts';
import { checkStick, makeStick, NoRoomError, whyNothingStarts, writeImage } from './stick.ts';

const SCRATCH = resolve(import.meta.dir, '../../.scratch');

let dir = '';
const at = (name: string) => join(dir, name);
/** Makes the files of the sockets at the paths of the arguments: the program takes a shorter directory if these are too long. */
const SOCKETS = 'for a; do case $a in unix:*) p=${a#unix:};; socket,*) p=${a#*path=};; *) continue;; esac; : > "${p%%,*}"; done';
/** A QEMU that makes its files as `script` says; it writes its arguments, one per line. */
const fake = (script: string) => writeFileSync(at('qemu-system-arm'), `#!/bin/sh
cd '${dir}'; printf '%s\\n' "$@" > args
${SOCKETS}
twin=\${2#*twin=}; twin=\${twin%%,*}
${script}; exec sleep 20
`, { mode: 0o755 });
const start = (more: Partial<MachineOptions> = {}) => startMachine({ image: at('image'), dir, qemu: at('qemu-system-arm'), boot: 'flash', iap: '', icount: 'off', ...more });

/** Listens on a port of its own choice: one that is picked first can be taken by the time it is used. */
const listening = async (server: Server): Promise<number> => {
  await new Promise((done) => server.listen(0, '127.0.0.1', () => done(null)));
  return (server.address() as AddressInfo).port;
};

beforeEach(() => {
  mkdirSync(SCRATCH, { recursive: true });
  dir = mkdtempSync(join(SCRATCH, 'machinetest-'));
  const image = Buffer.alloc(200 * 1024);
  image.write('eGON.BT0', 128 * 1024 + 4, 'latin1');
  writeFileSync(at('image'), image);
  const magic = Buffer.alloc(4);
  magic.writeUInt32LE(AD5M_TWIN_MAGIC);
  writeFileSync(at('header'), magic);
  // qemu-img: a file that names what it was asked for.
  writeFileSync(at('qemu-img'), '#!/bin/sh\nfor a; do case $a in *.qcow2 | *.part) echo "$@" > "$a"; esac; done\n', { mode: 0o755 });
  fake('cat header > "$twin"');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('waits for the header of the twin region, not only for its file', async () => {
  fake('head -c 4096 /dev/zero > "$twin"; sleep 0.5; : > written; cat header > "$twin"');
  const machine = await start();
  try {
    expect(existsSync(at('written'))).toBe(true);
  } finally {
    await machine.stop();
  }
}, 60_000);

test('a clone in a long directory: the sockets get a path that Linux takes, and it goes with the machine', async () => {
  const deep = at('d'.repeat(100));
  mkdirSync(deep);
  writeFileSync(at('qemu-system-arm'), `#!/bin/sh
${SOCKETS}
twin=\${2#*twin=}; cat '${at('header')}' > "\${twin%%,*}"; exec sleep 20
`, { mode: 0o755 });
  const machine = await start({ dir: deep });
  try {
    for (const path of [machine.console, machine.qmp]) {
      expect(Buffer.byteLength(path)).toBeLessThan(108);
      expect(existsSync(path)).toBe(true);
    }
  } finally {
    await machine.stop();
  }
  await until('the short directory is gone', () => !existsSync(dirname(machine.qmp)));
}, 60_000);

test.skipIf(!existsSync('/dev/shm'))('the twin region is in shared memory, and goes with the machine or with a start that fails', async () => {
  const ours = () => readdirSync('/dev/shm').filter((n) => n.startsWith(`ad5m-twin-${process.pid}-`));
  const machine = await start();
  try {
    expect(machine.twin).toStartWith('/dev/shm/ad5m-twin-');
    expect(readFileSync(at('args'), 'utf8')).not.toContain('logfile=');
    expect(readFileSync(join(dirname(machine.twin), 'qemu'), 'utf8')).toBe(String(machine.qemu.pid));
  } finally {
    await machine.stop();
  }
  expect(ours()).toEqual([]);
  fake('exit 3');
  await expect(start()).rejects.toThrow('QEMU exited with 3');
  await expect(start({ image: at('none') })).rejects.toThrow('not found');
  expect(ours()).toEqual([]);
}, 60_000);

test('a busy computer gets more than 10 s to start QEMU', async () => {
  fake('sleep 10.5; cat header > "$twin"');
  const m = await start();
  await m.stop();
});

test('a QEMU that a signal ends while it starts is told at once', async () => {
  fake('kill -SEGV $$');
  await expect(start()).rejects.toThrow('QEMU exited with SIGSEGV');
}, 60_000);

test('makes the kept disk once, whole or not at all, and gives it to QEMU again', async () => {
  const keep = at('kept.img');
  await (await start({ keep })).stop();
  expect(readFileSync(keep, 'utf8')).toBe(`convert -O raw ${keep}.qcow2.part ${keep}.part\n`);
  writeFileSync(keep, 'cut off');
  await expect(start({ keep })).rejects.toThrow(`${keep} is cut off`);
  const written = 'written by the printer'.padEnd(200 * 1024);
  writeFileSync(keep, written);
  await (await start({ keep })).stop();
  expect(readFileSync(keep, 'utf8')).toBe(written);
  expect(readFileSync(at('args'), 'utf8')).toContain(`file=${keep},if=sd,format=raw,index=0,discard=unmap`);
  expect(existsSync(at('disk.qcow2'))).toBe(false);
  expect(readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([]);
  // Without it the machine starts from the image.
  await (await start()).stop();
  expect(readFileSync(at('args'), 'utf8')).toContain(`file=${at('disk.qcow2')},if=sd,format=qcow2`);

  writeFileSync(keep, 'QFI\xfb and more'.padEnd(200 * 1024), 'latin1');
  await expect(start({ keep })).rejects.toThrow('is a qcow2 file');
  rmSync(keep);
  writeFileSync(at('qemu-img'), '#!/bin/sh\n[ $1 = create ] || exit 1\n', { mode: 0o755 });
  await expect(start({ keep })).rejects.toThrow('exit code 1');
  expect(existsSync(keep)).toBe(false);
}, 60_000);

test('a new machine offers HS200 if asked, and a kept one stays as it was made', async () => {
  const machineOf = async (more: Partial<MachineOptions>) => {
    await (await start(more)).stop();
    return /^ad5m,.*$/m.exec(readFileSync(at('args'), 'utf8'))![0].replace(/twin=[^,]*/, 'twin');
  };
  expect(await machineOf({ emmc: 'hs200' })).toBe('ad5m,twin,emmc=hs200');
  expect(await machineOf({})).toBe('ad5m,twin');
  // As v1.0.0 has left it: a disk with nothing beside it.
  const [old, made] = [at('kept-old.img'), at('kept-new.img')];
  writeFileSync(old, Buffer.alloc(200 * 1024));
  expect(await machineOf({ keep: old, emmc: 'hs200' })).toBe('ad5m,twin');
  expect(existsSync(madeWith(old))).toBe(false);
  expect(await machineOf({ keep: made, emmc: 'hs200' })).toBe('ad5m,twin,emmc=hs200');
  truncateSync(made, 200 * 1024);
  expect(await machineOf({ keep: made })).toBe('ad5m,twin,emmc=hs200');
  // The link that a printer leaves in the place of v1.0.0.
  symlinkSync(made, at('link.img'));
  expect(await machineOf({ keep: at('link.img') })).toBe('ad5m,twin,emmc=hs200');
  // Made anew without it.
  rmSync(made);
  expect(await machineOf({ keep: made })).toBe('ad5m,twin');
  truncateSync(made, 200 * 1024);
  for (const text of ['{"emmc":"hs400"}\n', '{"emmc"', 'null', '', '{}', '[]', '"hs200"', '{"emmc":"hs200","timed":"on"}', '{"timed":false}', '{"emmc":"hs200","cpu":"fast"}']) {
    writeFileSync(madeWith(made), text);
    await expect(start({ keep: made })).rejects.toThrow('that this version does not know');
  }
}, 60_000);

test('a new machine has the transfer times if asked, and a kept one stays as it was made', async () => {
  const machineOf = async (more: Partial<MachineOptions>) => {
    await (await start(more)).stop();
    const args = readFileSync(at('args'), 'utf8');
    const both = args.includes('-global\nt113-smhc.timing=on\n-global\nt113-ths.heat=on\n');
    expect(args.includes('t113-')).toBe(both);
    return [args.includes(',emmc=hs200'), both];
  };
  expect(await machineOf({ emmc: 'hs200', timed: true })).toEqual([true, true]);
  expect(await machineOf({ emmc: 'hs200', timed: false })).toEqual([true, false]);
  // As v1.1.0 has left it.
  const [old, made] = [at('kept-old.img'), at('kept-new.img')];
  writeFileSync(old, Buffer.alloc(200 * 1024));
  writeFileSync(madeWith(old), '{"emmc":"hs200"}\n');
  expect(await machineOf({ keep: old, emmc: 'hs200', timed: true })).toEqual([true, false]);
  expect(await machineOf({ keep: made, emmc: 'hs200', timed: true })).toEqual([true, true]);
  expect(readFileSync(madeWith(made), 'utf8')).toBe('{"emmc":"hs200","timed":true}\n');
  truncateSync(made, 200 * 1024);
  expect(await machineOf({ keep: made })).toEqual([true, true]);
  // Made anew without the mode of the eMMC, then without both.
  rmSync(made);
  expect(await machineOf({ keep: made, timed: true })).toEqual([false, true]);
  expect(readFileSync(madeWith(made), 'utf8')).toBe('{"timed":true}\n');
  rmSync(made);
  expect(await machineOf({ keep: made, timed: false })).toEqual([false, false]);
  expect(existsSync(madeWith(made))).toBe(false);
}, 60_000);

test('a new machine has the single-core processor speed if asked, and a kept one stays as it was made', async () => {
  const machineOf = async (more: Partial<MachineOptions>) => {
    await (await start(more)).stop();
    const args = readFileSync(at('args'), 'utf8');
    return [args.includes(',emmc=hs200'), args.includes('t113-ths.heat=on'), args.includes(',cpu-speed=on')];
  };
  expect(await machineOf({ emmc: 'hs200', timed: true, cpuSpeed: true })).toEqual([true, true, true]);
  expect(await machineOf({ emmc: 'hs200', timed: true, cpuSpeed: false })).toEqual([true, true, false]);
  // As v1.2.0 has left it.
  const [old, made] = [at('kept-v120.img'), at('kept-v130.img')];
  writeFileSync(old, Buffer.alloc(200 * 1024));
  writeFileSync(madeWith(old), '{"emmc":"hs200","timed":true}\n');
  expect(await machineOf({ keep: old, emmc: 'hs200', timed: true, cpuSpeed: true })).toEqual([true, true, false]);
  expect(await machineOf({ keep: made, emmc: 'hs200', timed: true, cpuSpeed: true })).toEqual([true, true, true]);
  expect(readFileSync(madeWith(made), 'utf8')).toBe('{"emmc":"hs200","timed":true,"cpuSpeed":true}\n');
  truncateSync(made, 200 * 1024);
  expect(await machineOf({ keep: made })).toEqual([true, true, true]);
  rmSync(made);
}, 60_000);

test('a QEMU from before v1.1.0, v1.2.0 or v1.3.0 is named, with what to do', async () => {
  fake('echo "qemu-system-arm: Property \'ad5m-machine.emmc\' not found" >&2; exit 1');
  await expect(start({ emmc: 'hs200' })).rejects.toThrow(`${at('qemu-system-arm')} is older than v1.1.0 and cannot run this printer. Leave --qemu out, or build the present one with scripts/build-native.sh.`);
  fake('echo "qemu-system-arm: can\'t apply global t113-ths.heat=on: Property \'t113-ths.heat\' not found" >&2; exit 1');
  await expect(start({ emmc: 'hs200', timed: true })).rejects.toThrow('is older than v1.2.0 and cannot run this printer.');
  fake('echo "qemu-system-arm: Property \'ad5m-machine.cpu-speed\' not found" >&2; exit 1');
  await expect(start({ emmc: 'hs200', timed: true, cpuSpeed: true })).rejects.toThrow('is older than v1.3.0 and cannot run this printer.');
  // Any other end of QEMU keeps its own words.
  fake('echo "qemu-system-arm: no memory" >&2; exit 1');
  await expect(start({ emmc: 'hs200' })).rejects.toThrow('QEMU exited with 1: qemu-system-arm: no memory');
}, 60_000);

test('the stick has the files, or is a copy of an image of the user', async () => {
  const text = 'G28\n'.repeat(3000);
  mkdirSync(at('prints'));
  writeFileSync(at('prints/one.gcode'), text);
  writeFileSync(at('two.gx'), 'second');
  const machine = await start({ usb: [at('prints'), at('two.gx')] });
  await machine.stop();
  expect(machine.stick).toBe('one.gcode, two.gx');
  expect(readFileSync(at('args'), 'utf8')).toContain(`-global\nad5m-usb-stick.plugged=on\n-global\nad5m-usb-stick.image=${at('stick.img')}\n`);
  const image = readFileSync(at('stick.img'));
  expect(image.readUInt16LE(510)).toBe(0xaa55);
  expect(image.includes(text)).toBe(true);
  expect(image.includes('second')).toBe(true);

  writeFileSync(at('mine.img'), Buffer.alloc(1024, 7));
  const copy = await start({ usb: [at('mine.img')] });
  await copy.stop();
  expect(copy.stick).toBe('a copy of mine.img');
  expect(readFileSync(at('stick.img')).equals(Buffer.alloc(1024, 7))).toBe(true);
  writeFileSync(at('stick.img'), 'written by the printer');
  expect(readFileSync(at('mine.img')).equals(Buffer.alloc(1024, 7))).toBe(true);

  writeFileSync(at('odd.img'), 'odd');
  await expect(start({ usb: [at('odd.img')] })).rejects.toThrow('not a raw image');
  await expect(start({ usb: [at('mine.img'), at('two.gx')] })).rejects.toThrow('nothing beside it');
  await expect(start({ usb: [at('none')] })).rejects.toThrow('not found');
}, 60_000);

test('a package that the printer does not install from the stick is named with the reason', async () => {
  const base = { forgeX: true, forgeXReads: true };
  const put = (name: string) => {
    mkdirSync(dirname(at(name)), { recursive: true });
    writeFileSync(at(name), 'x');
    return at(name);
  };
  const good = put('Adventurer5MPro-ForgeX-1.4.2.tgz');
  expect(whyNothingStarts([good], base)).toBeNull();
  expect(whyNothingStarts([good, put('one.gcode')], base)).toBeNull();
  expect(whyNothingStarts([good], { ...base, forgeX: false })).toContain('cannot install Forge-X yet');
  expect(whyNothingStarts([put('forgex.tgz')], base)).toBe('The printer does not take forgex.tgz: the name of a package starts with Adventurer5MPro- and ends with .tgz.');
  expect(whyNothingStarts([put('Adventurer5M-ForgeX-1.4.2.tgz')], base)).toContain('is for the Adventurer 5M.');
  put('down/new/Adventurer5MPro-3.tgz');
  expect(whyNothingStarts([at('down')], base)).toContain('new/Adventurer5MPro-3.tgz lies in a folder.');
  // The newest package counts.
  const spaced = put('Adventurer5MPro-ForgeX-1.4.2 (1).tgz');
  utimesSync(spaced, 1e9, 1e9);
  expect(whyNothingStarts([spaced, good], base)).toBeNull();
  utimesSync(good, 9e8, 9e8);
  expect(whyNothingStarts([good, spaced], base)).toContain('there is a space in its name');
  writeFileSync(at('own.img'), Buffer.alloc(512));
  expect(whyNothingStarts([put('REMOVE_MOD')], base)).toBe('Nothing on it starts by itself. If Forge-X is on the printer: Forge-X finds REMOVE_MOD when it starts and removes itself with its settings.');
  expect(whyNothingStarts([at('own.img')], base)).toBeNull();
});

test('a stick that cannot be made is told by the name of the file or folder', async () => {
  const prints = at('prints');
  mkdirSync(join(prints, 'old'), { recursive: true });
  expect(() => checkStick([prints])).toThrow(`--usb: no files in ${prints}`);
  for (let n = 10; n < 30; n++) writeFileSync(join(prints, 'old', `${n}.gcode`), 'G28\n');
  symlinkSync(prints, join(prints, 'old/self'));
  symlinkSync('nowhere', join(prints, 'gone.gcode'));
  symlinkSync(join(prints, 'old/10.gcode'), join(prints, 'link.gcode'));
  expect(checkStick([prints])).toBe(21 * 4);
  const said = await makeStick([prints], at('stick.img'));
  expect(said).toBe(`link.gcode, ${[10, 11, 12, 13, 14, 15, 16, 17, 18].map((n) => `old/${n}.gcode`).join(', ')} and 11 more files`);

  expect(Bun.spawnSync(['mkfifo', at('pipe')]).exitCode).toBe(0);
  expect(() => checkStick([at('pipe')])).toThrow(`--usb: ${at('pipe')} is neither a file nor a folder`);
  // A file with a hole takes no room.
  writeFileSync(join(prints, 'film.avi'), '');
  truncateSync(join(prints, 'film.avi'), 5e9);
  expect(() => checkStick([prints])).toThrow('up to 2 GB together, and these have 5.0 GB');
  rmSync(join(prints, 'film.avi'));
  // Every way through folders that link to each other is another file: here 10! of them.
  const net = at('net');
  const names = Array.from({ length: 10 }, (_, n) => `d${n}`);
  for (const name of names) mkdirSync(join(net, name), { recursive: true });
  for (const name of names) for (const other of names) if (other !== name) symlinkSync(join(net, other), join(net, name, other));
  expect(() => checkStick([net])).toThrow(`--usb: more than 10,000 files and folders in ${net}`);
  if (process.getuid?.() === 0) return;
  chmodSync(join(prints, 'old/12.gcode'), 0);
  expect(() => checkStick([prints])).toThrow(`--usb: ${join(prints, 'old/12.gcode')} cannot be read: EACCES`);
});

test('a stick that would take the room of the printer is not written, and one that fails leaves nothing', async () => {
  const out = at('page.img');
  const parts = (n: number) => new ReadableStream<Uint8Array>({ pull: (c) => (n-- > 0 ? c.enqueue(new Uint8Array(1 << 20)) : c.error(new Error('gone'))) });
  await expect(writeImage(new Blob(['x']).stream(), out, 512, 1e18)).rejects.toBeInstanceOf(NoRoomError);
  expect(statSync(out).size).toBe(0);
  await expect(writeImage(parts(3), out)).rejects.toThrow('gone');
  expect(statSync(out).size).toBe(0);
  await writeImage(new Blob(['x']).stream(), out, 512, 1);
  expect(statSync(out).size).toBe(512);
});

test('the network has no way out, and its ports are those of 127.0.0.1', async () => {
  const net = await pickPorts();
  await (await start({ net })).stop();
  const args = readFileSync(at('args'), 'utf8').split('\n');
  const nic = args[args.indexOf('-nic') + 1]!;
  expect(nic).toStartWith('user,model=emac,restrict=on,hostfwd=');
  expect(nic.match(/hostfwd=tcp:127\.0\.0\.1:\d+-:(80|7125|22|8898|8899|8080)(?=,|$)/g)).toHaveLength(6);
  expect(nic.match(/hostfwd/g)).toHaveLength(6);
  await (await start()).stop();
  expect(readFileSync(at('args'), 'utf8')).toContain('-nic\nnone\n');
}, 60_000);

test('a taken port is replaced; an address is told once, when the service answers', async () => {
  const services = (host: number) => [
    { name: 'Page', guest: 80, host, fixed: true, ask: 'GET / HTTP/1.0\r\n\r\n', address: (p: number) => `http://127.0.0.1:${p}/` },
    { name: 'Shell', guest: 22, host: 0, ask: '', address: (p: number) => `port ${p}` },
  ];
  const taken = createServer();
  const busy = await listening(taken);
  const [picked] = await pickPorts(services(busy));
  taken.close();
  expect(picked!.port).not.toBe(busy);

  // Like QEMU's forward: it accepts, and closes while nothing in the printer listens.
  let up = false;
  const web = createServer((s) => (up ? s.once('data', () => s.end('HTTP/1.0 200 OK\r\n\r\n')) : s.destroy()));
  const ssh = createServer((s) => (up ? s.end('SSH-2.0-test\r\n') : s.destroy()));
  const ports = [await listening(web), await listening(ssh)];
  const [page, shell] = services(busy).map((service, i) => ({ service, port: ports[i]! }));
  try {
    const told: string[] = [];
    const done = announce([page!, shell!], (t) => told.push(t), () => false, 20);
    await Bun.sleep(100);
    expect(told).toEqual([]);
    up = true;
    await done;
    expect(told.sort()).toEqual([`Page answers: http://127.0.0.1:${page!.port}/. Slicers look for it at port ${busy}, which was taken.`, `Shell answers: port ${shell!.port}`]);
  } finally {
    web.close();
    ssh.close();
  }
}, 60_000);

test('the line of Fluidd names the other address of Moonraker if its usual port was taken', async () => {
  const services = (moonraker: number) => [
    { name: 'Fluidd', guest: 80, host: 0, asks: 7125, ask: '', address: (p: number) => `http://127.0.0.1:${p}/` },
    { name: 'Moonraker', guest: 7125, host: moonraker, ask: '', address: (p: number) => `http://127.0.0.1:${p}/` },
  ];
  const servers = [createServer((s) => { s.end('x'); }), createServer((s) => { s.end('x'); })];
  const ports = [await listening(servers[0]!), await listening(servers[1]!)];
  const line = async (moonraker: number) => {
    const told: string[] = [];
    await announce(services(moonraker).map((service, i) => ({ service, port: ports[i]! })), (t) => told.push(t), () => false, 20);
    return told.find((t) => t.startsWith('Fluidd'));
  };
  try {
    // 7125 stands for the usual port: nothing here listens on it.
    expect(await line(7125)).toBe(`Fluidd answers: http://127.0.0.1:${ports[0]}/. The page asks port 7125 for the printer, which was taken, and shows the one that answers there. In Fluidd, "Add printer" in the menu at the top right takes the right address: http://127.0.0.1:${ports[1]}/`);
    expect(await line(ports[1]!)).toBe(`Fluidd answers: http://127.0.0.1:${ports[0]}/`);
  } finally {
    for (const s of servers) s.close();
  }
}, 60_000);

test('the camera is asked for its stream and nothing else', async () => {
  // Like firmwareExe 5.2.0: no byte for any other request, and the connection stays open.
  const asked: string[] = [];
  const camera = createServer((s) => s.once('data', (d) => {
    asked.push(d.toString('latin1').split('\r\n')[0]!);
    if (/^GET \/\?action=stream /.test(asked.at(-1)!)) s.write('HTTP/1.0 200 OK\r\n');
  })).listen(0, '127.0.0.1');
  await new Promise((done) => camera.once('listening', done));
  const { port } = camera.address() as AddressInfo;
  try {
    const service = (await pickPorts()).find((f) => f.service.guest === 8080)!.service;
    expect(await answers({ service, port }, 5000)).toBe(true);
    expect(asked).toEqual(['GET /?action=stream HTTP/1.0']);
    expect(service.address(port)).toBe(`http://127.0.0.1:${port}/?action=stream`);
  } finally {
    camera.close();
  }
}, 60_000);

test('the machine waits while its disk file has no room, and says so once', async () => {
  let free = 1e9;
  const seen: string[] = [];
  const stop = waitForSpace(() => free, (on) => seen.push(on ? 'pause' : 'go on'), (text, waits) => seen.push(text.split(':')[0]!, String(waits)), 5);
  await Bun.sleep(30);
  expect(seen).toEqual([]);
  free = 1e8;
  await until('the pause', () => seen.length === 3);
  await Bun.sleep(30);
  free = 1e9;
  await until('the end of the pause', () => seen.length === 6);
  stop();
  free = 0;
  await Bun.sleep(30);
  expect(seen).toEqual(['pause', 'The printer waits', 'true', 'go on', 'There is space again. The printer goes on.', 'false']);
});

test.skipIf(!Bun.which('setpriv'))('a machine that waits for disk space ends too when its starter is killed', async () => {
  const starter = Bun.spawn([process.execPath, '-e', `const { startMachine } = await import(${JSON.stringify(join(import.meta.dir, 'machine.ts'))});
    const m = await startMachine(${JSON.stringify({ image: at('image'), dir, qemu: at('qemu-system-arm'), boot: 'flash', iap: '', icount: 'off' })});
    m.qemu.kill('SIGSTOP'); console.log(m.qemu.pid, m.twin); await Bun.sleep(60_000);`], { stdout: 'pipe', stderr: 'inherit', timeout: 60_000 });
  const { value } = await starter.stdout.getReader().read();
  const [pid = '', twin = ''] = new TextDecoder().decode(value).trim().split(' ');
  expect(Number(pid)).toBeGreaterThan(1);
  starter.kill('SIGKILL');
  await starter.exited;
  const runs = () => {
    try {
      return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      return false; // ended, perhaps while it was read
    }
  };
  try {
    await until('QEMU has ended', () => !runs());
  } finally {
    if (runs()) process.kill(Number(pid), 'SIGKILL');
    if (twin.startsWith('/dev/shm/ad5m-twin-')) rmSync(dirname(twin), { recursive: true, force: true });
  }
}, 60_000);

test('a new kept disk gets a random seed of its own, and only when it is made', async () => {
  // As base-pack.md says it, "Random seed".
  const place = 37_744_640;
  const sector = (file: string) => readFileSync(file).subarray(place, place + 512);
  writeFileSync(at('qemu-img'), '#!/bin/sh\nfor last; do :; done\ncase $last in 8G) ;; *) truncate -s 40M "$last" ;; esac\n', { mode: 0o755 });
  fake('cat header > "$twin"');
  const [one, two, plain] = [at('one.img'), at('two.img'), at('plain.img')];
  for (const [keep, seed] of [[one, true], [two, true], [plain, false]] as const) await (await start({ keep, seed })).stop();
  const first = Buffer.from(sector(one));
  expect(first.subarray(0, 16).toString('latin1')).toBe('AD5M-RANDOM-SEED');
  expect(first.subarray(16, 48).equals(sector(two).subarray(16, 48))).toBe(false);
  expect([...first.subarray(48)].every((b) => b === 0)).toBe(true);
  expect([...sector(plain)].every((b) => b === 0)).toBe(true);
  // The next start of the same printer.
  await (await start({ keep: one, seed: true })).stop();
  expect(sector(one).equals(first)).toBe(true);
  // Something else is in that place.
  const taken = readFileSync(plain);
  taken[place + 511] = 1;
  writeFileSync(plain, taken);
  seedDisk(plain);
  expect(sector(plain).equals(taken.subarray(place, place + 512))).toBe(true);
});
