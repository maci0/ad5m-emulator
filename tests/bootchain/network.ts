// Boots a complete image with the isolated network and shows who talks to whom.
//
// Usage: bun tests/bootchain/network.ts IMAGE OUT_DIR --mcu DIR --iap FILE [options]
//   --area DIR    puts this boot area of tools/bootchain over the image first
//   --seconds N   limit in host seconds, default 150
//   --tap X,Y     on the settings page, again for more
//   --after V     virtual seconds from there to the end, default 30
//   --port N      TCP port of the printer to ask, again for more; default 8898 and 8899
//   --inspect     prints the state of the network and of Klipper every 10 virtual seconds
//   --route       gives the guest a router and a name server
//
// Boots like boot.ts up to the settings page and does the taps. At the end it asks
// each port through a forward on 127.0.0.1. These taps switch Ethernet on:
// --tap 265,81 --tap 240,213 --tap 700,151. OUT_DIR gets console.log, a picture
// after each step and net.pcap; it holds vendor bytes, so keep it in .scratch.
//
// --inspect and --route work on a copy of IMAGE in OUT_DIR with more init scripts.
// The isolated network announces no router and no name server, and without them
// the firmware sends nothing past the port. With --route each attempt is in
// net.pcap, and none gets an answer.
//
// The network option is not configurable: restrict=on, no route out. The stock
// firmware calls vendor clouds.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { type AddressInfo, connect, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { numberFrom, parse, run, UsageError } from '../../tools/image/args.ts';
import { mustRun } from '../lib/child.ts';
import { ROOT } from '../lib/paths.ts';
import { Twin } from '../lib/twin.ts';
import { now } from '../lib/wait.ts';
import { controllers, copyWithFiles, Machine, makeOverlay } from './machine.ts';
import { pageOf, tap, tapAt, times } from './screen.ts';

const ROUTE = `#!/bin/sh
(while sleep 1; do
[ -s /etc/resolv.conf ] || echo nameserver 10.0.2.3 > /etc/resolv.conf
ifconfig eth0 | grep -q "inet addr" && ! route -n | grep -q ^0.0.0.0 &&
route add default gw 10.0.2.2
done) > /dev/null 2>&1 &
`;
const INSPECT = `#!/bin/sh
(while sleep 10; do
echo "INSPECT $(cut -d' ' -f1 /proc/uptime)"
ifconfig eth0 | grep -v HWaddr
echo "carrier $(cat /sys/class/net/eth0/carrier 2>&1)"
netstat -lntu
LD_LIBRARY_PATH=/opt/Python-3.7.11/lib /opt/Python-3.7.11/bin/python3.7 /klippy_query.py 2>&1 | tail -n 2 | cut -c1-200
done) > /dev/console 2>&1 &
`;
const HTTP = 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n';
// The G-code port wants a line; M119 only reads the end stops.
const REQUESTS: Record<number, string> = { 8899: '~M119\r\n' };
const usage = 'usage: bun tests/bootchain/network.ts IMAGE OUT_DIR --mcu DIR --iap FILE [--area DIR] [--inspect] [--route] [--seconds N] [--after V] [--tap X,Y]... [--port N]...';

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer().once('error', fail).listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });
}

/** Asks one service. The forward accepts even when the guest does not. */
function probe(guest: number, host: number): Promise<string> {
  return new Promise((done) => {
    const socket = connect(host, '127.0.0.1');
    const end = (answer: string): void => {
      clearTimeout(timer);
      socket.destroy();
      done(answer);
    };
    const timer = setTimeout(() => end('no answer'), 8000);
    socket.once('connect', () => socket.write(REQUESTS[guest] ?? HTTP));
    socket.once('data', (data: Buffer) => end(`${data.length} bytes: ${JSON.stringify(data.toString('latin1', 0, 80))}`));
    socket.once('error', (e: NodeJS.ErrnoException) => end(`closed (${e.code ?? e.message})`));
    socket.once('close', () => end('closed'));
  });
}

await run(usage, async (args) => {
  const { values: o, positionals } = parse({
    args, allowPositionals: true,
    options: {
      mcu: { type: 'string' }, iap: { type: 'string' }, area: { type: 'string' }, inspect: { type: 'boolean' }, route: { type: 'boolean' },
      seconds: { type: 'string', default: '150' }, after: { type: 'string', default: '30' },
      tap: { type: 'string', multiple: true, default: [] }, port: { type: 'string', multiple: true, default: ['8898', '8899'] },
    },
  });
  if (positionals.length !== 2 || !o.mcu || !o.iap) throw new UsageError('IMAGE, OUT_DIR, --mcu and --iap are needed');
  const [seconds, after] = [numberFrom(o.seconds), numberFrom(o.after)];
  const spots = o.tap.map((text) => {
    const [, x, y] = /^(\d+),(\d+)$/.exec(text) ?? [];
    if (!x || !y) throw new UsageError(`--tap X,Y, not ${text}`);
    return [Number(x), Number(y)] as const;
  });
  let [image, out] = positionals.map((path) => resolve(path)) as [string, string];
  const at = (name: string): string => join(out, name);

  mkdirSync(out, { recursive: true });
  if (o.inspect || o.route) {
    const query = readFileSync(join(ROOT, 'tests/soc/klippy_query.py'), 'utf8');
    const copy = at('disk.img');
    copyWithFiles(image, copy, { '/etc/init.d/S99inspect': INSPECT, '/klippy_query.py': query, ...(o.route ? { '/etc/init.d/S99route': ROUTE } : {}) });
    image = copy;
  }
  if (o.area) makeOverlay(image, o.area, at('disk.qcow2'));
  rmSync(at('twin.bin'), { force: true });
  const ports: [guest: number, host: number][] = [];
  for (const port of o.port) ports.push([numberFrom(port), await freePort()]);
  const m = Machine.start(out, {
    drive: o.area ? at('disk.qcow2') : image, format: o.area ? 'qcow2' : 'raw', snapshot: true,
    machine: `twin=${at('twin.bin')},${controllers(o.mcu)},eboard-boot=${o.iap}`,
    extra: [
      '-nic', `user,id=lan,model=emac,restrict=on${ports.map(([guest, host]) => `,hostfwd=tcp:127.0.0.1:${host}-:${guest}`).join('')}`,
      '-object', `filter-dump,id=dump,netdev=lan,file=${at('net.pcap')}`,
    ],
  });
  try {
    const twin = await Twin.open(at('twin.bin'), 20, mustRun(m.qemu));
    const event = async (name: string): Promise<void> => console.log(`${(now() - m.began).toFixed(1).padStart(6)} s ${await times(twin)}  ${name}`);
    const virtual = (): number => twin.vtime() / 1e9;
    const reached = async (what: string, ready: () => boolean): Promise<void> => {
      while (!ready()) {
        if (!m.running) throw new Error(`no ${what}: QEMU ended with ${m.qemu.exitCode ?? m.qemu.signalCode}`);
        if (now() - m.began > seconds) {
          await m.shot('last.png');
          throw new Error(`no ${what} within ${seconds} s`);
        }
        await Bun.sleep(200);
      }
      await event(what);
    };

    await reached('login', () => m.text().includes('login:'));
    await reached('home page', () => pageOf(twin) === 'home');
    await tap(twin, 'settings');
    await reached('settings page', () => pageOf(twin) === 'settings');
    for (const [i, [x, y]] of spots.entries()) {
      await tapAt(twin, x, y);
      const then = virtual() + 2;
      await reached(`tap ${x},${y}`, () => virtual() > then);
      await m.shot(`tap${i}.png`);
    }
    const end = virtual() + after;
    await reached('end of the wait', () => virtual() > end);
    for (const [guest, host] of ports) await event(`port ${guest}: ${await probe(guest, host)}`);
    await m.shot('end.png');
    return 0;
  } finally {
    process.stdout.write(m.errors());
    await m.close();
  }
});
