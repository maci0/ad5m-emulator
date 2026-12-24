// Lets this computer reach what the printer serves: ports on 127.0.0.1 that
// QEMU passes on. The printer's network has no way out (docs/network.md).
// SPDX-License-Identifier: GPL-2.0-or-later

import { connect, createServer } from 'node:net';

const HTTP = 'GET / HTTP/1.0\r\n\r\n';
const PROBE_MS = 3000;

interface Service {
  name: string;
  guest: number;
  /** Port on this computer if it is free. */
  host: number;
  /** What makes the service answer; an SSH server speaks first. */
  ask: string;
  /** Slicers have the port built in: another one is of no use to them. */
  fixed?: boolean;
  address(port: number): string;
}

/** Of Forge-X: S70httpd, moonraker/server.py and S60dropbear. The last two are of the official software. */
const SERVICES: readonly Service[] = [
  { name: 'Fluidd or Mainsail', guest: 80, host: 8080, ask: HTTP, address: (p) => `http://127.0.0.1:${p}/` },
  // Fluidd and Mainsail look for it at this port.
  { name: 'Moonraker', guest: 7125, host: 7125, ask: HTTP, address: (p) => `http://127.0.0.1:${p}/` },
  { name: 'SSH', guest: 22, host: 2222, ask: '', address: (p) => `ssh -p ${p} root@127.0.0.1` },
  { name: 'The interface for slicers with serial number and check code', guest: 8898, host: 8898, fixed: true, ask: HTTP, address: (p) => `127.0.0.1:${p}` },
  // ~M115 asks for name and version and changes nothing.
  { name: 'The interface for slicers without them, for small files only,', guest: 8899, host: 8899, fixed: true, ask: '~M115\r\n', address: (p) => `127.0.0.1:${p}` },
];

export interface Forward { service: Service; port: number }

function listen(port: number): Promise<number | null> {
  return new Promise((done) => {
    const s = createServer();
    s.once('error', () => done(null));
    s.listen(port, '127.0.0.1', () => {
      const at = s.address();
      s.close(() => done(typeof at === 'object' && at ? at.port : null));
    });
  });
}

/** A free port of 127.0.0.1 for each service, the usual one where possible. */
export async function pickPorts(services = SERVICES): Promise<Forward[]> {
  const out: Forward[] = [];
  for (const service of services) {
    const port = (await listen(service.host)) ?? (await listen(0));
    if (port === null) throw new Error('No free port on 127.0.0.1');
    out.push({ service, port });
  }
  return out;
}

/** For QEMU's -nic. restrict=on: nothing of the printer leaves this computer. */
export const nic = (forwards: readonly Forward[]): string =>
  ['user,model=emac,restrict=on', ...forwards.map((f) => `hostfwd=tcp:127.0.0.1:${f.port}-:${f.service.guest}`)].join(',');

/** QEMU accepts every connection; the service is there when a byte comes back. */
export function answers({ service, port }: Forward, ms = PROBE_MS): Promise<boolean> {
  return new Promise((done) => {
    const sock = connect(port, '127.0.0.1');
    const end = (yes: boolean) => {
      clearTimeout(timer);
      sock.destroy();
      done(yes);
    };
    const timer = setTimeout(() => end(false), ms);
    sock.on('connect', () => service.ask && sock.write(service.ask));
    sock.on('data', () => end(true));
    sock.on('error', () => end(false));
    sock.on('close', () => end(false));
  });
}

/** Calls `tell` once for each service, when it answers for the first time. */
export async function announce(forwards: readonly Forward[], tell: (text: string) => void, ended: () => boolean, every = PROBE_MS): Promise<void> {
  const open = new Set(forwards);
  while (open.size > 0 && !ended()) {
    await Promise.all([...open].map(async (f) => {
      if (!(await answers(f)) || ended()) return;
      open.delete(f);
      const { name, host, fixed } = f.service;
      tell(`${name} answers: ${f.service.address(f.port)}${fixed && f.port !== host ? `. Slicers look for it at port ${host}, which was taken.` : ''}`);
    }));
    await Bun.sleep(every);
  }
}
