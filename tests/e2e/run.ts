// Addresses of one test run. Ports come from E2E_SITE_PORT, E2E_PICKER_PORT,
// E2E_REMOTE_PORT and E2E_MACHINE_PORT, or are free ones. Every path starts with a word that only
// this run knows, so a server of another run or checkout answers 404: a mix-up
// fails, and never tests the wrong code.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

const NAMES = ['E2E_SITE_PORT', 'E2E_PICKER_PORT', 'E2E_REMOTE_PORT', 'E2E_MACHINE_PORT'] as const;

/** Different free ports: all are held until all are known. */
async function freePorts(n: number): Promise<number[]> {
  const held = await Promise.all(Array.from({ length: n }, () => new Promise<ReturnType<typeof createServer>>((done, fail) => {
    const s = createServer().once('error', fail).listen(0, '127.0.0.1', () => done(s));
  })));
  const ports = held.map((s) => (s.address() as AddressInfo).port);
  await Promise.all(held.map((s) => new Promise((done) => s.close(done))));
  return ports;
}

// The test workers and the servers inherit these from the first process.
const missing = NAMES.filter((n) => !process.env[n]);
const free = await freePorts(missing.length);
missing.forEach((n, i) => (process.env[n] = String(free[i])));
process.env.E2E_RUN ??= `run-${randomUUID()}`;

const [site, picker, remote, machine] = NAMES.map((n) => {
  const port = Number(process.env[n]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${n} is no port: ${process.env[n]}`);
  return port;
}) as [number, number, number, number];

const at = (port: number, path = '') => ({ port, base: `/${process.env.E2E_RUN}/${path}`, url: `http://127.0.0.1:${port}/${process.env.E2E_RUN}/${path}` });

/** The built site, in a directory of this name as on GitHub Pages. */
export const SITE = at(site, 'ad5m-emulator/');
/** Test page, recipes and base pack of the firmware source picker. */
export const PICKER = at(picker);
/** Stands in for FlashForge's server and the archive. */
export const REMOTE = at(remote);

/** The site as with a machine, see machine/vite.config.ts. */
export const MACHINE = at(machine, 'ad5m-emulator/');

const scratch = (name: string) => fileURLToPath(new URL(`../../.scratch/${name}/${process.env.E2E_RUN}`, import.meta.url));

// Playwright empties the first, vite locks the second and fills the third, so runs must not share them.
export const RESULTS_DIR = scratch('e2e-results');
export const CACHE_DIR = scratch('vite-picker');
export const MACHINE_DIR = scratch('e2e-machine');
