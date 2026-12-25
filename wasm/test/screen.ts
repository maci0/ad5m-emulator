// Tells which page of the printer's screen a saved machine shows, so that a
// series is never named after a page that it did not measure.
// Usage: bun wasm/test/screen.ts STATE DISK [PAGE]
//   Loads STATE with BUILD (default build/wasm) and prints the page and the sum
//   of the state. With PAGE (home, settings, print) any other page is an error.
// SPDX-License-Identifier: GPL-2.0-or-later
import { readFileSync } from 'node:fs';
import { DEFAULT_ICOUNT } from '../../web/src/vm/ad5m';
import { runVm } from './run';

const WIDTH = 800;
const HEIGHT = 480;
/** Virtual seconds after the load: before that the picture can still be empty. */
const DRAWN = 2;

/**
 * SHA-256 over red, green and blue of two parts of the screen, first 16 digits.
 * Equal with firmware 5.1.9 and 5.2.0. `print` is the page while the first file
 * of the printer, Cube-PLA-Test.gx, prints; its name is in the picture.
 */
const PAGES: Readonly<Record<string, string>> = {
  home: 'ee557f28345c8e59',
  settings: 'b18a38a3f6dae529',
  print: '1c3f061d631758da',
};

/** The buttons on the left and the top of the page: no clock, temperature or progress is in there. */
export function sumOf(rgba: Uint8Array): string {
  if (rgba.length !== WIDTH * HEIGHT * 4) throw new Error(`a picture of ${rgba.length} bytes`);
  const h = new Bun.CryptoHasher('sha256');
  for (let y = 60; y < HEIGHT; y++) {
    const to = y < 150 ? 660 : 80;
    const row = new Uint8Array(to * 3);
    for (let x = 0; x < to; x++) row.set(rgba.subarray((y * WIDTH + x) * 4, (y * WIDTH + x) * 4 + 3), x * 3);
    h.update(row);
  }
  return h.digest('hex').slice(0, 16);
}

/** A page of PAGES, or "unknown page SUM". */
export const pageOf = (rgba: Uint8Array): string => {
  const sum = sumOf(rgba);
  return Object.entries(PAGES).find(([, s]) => s === sum)?.[0] ?? `unknown page ${sum}`;
};

export interface Shown { page: string; /** SHA-256 of the file, first 12 digits. */ sum: string }

/** Loads the state and looks at its picture. Throws if `wanted` is given and another page is there. */
export async function shownBy(build: string, state: string, disk: string, wanted?: string): Promise<Shown> {
  const root = new URL('../..', import.meta.url).pathname;
  let page = '';
  let log = '';
  let first: number | undefined;
  await runVm({
    build, args: [], printer: { icount: DEFAULT_ICOUNT }, state, disk,
    files: { '/eboard-boot.bin': `${root}build/iap/eboard_iap_64k.bin` },
    limitMs: 120_000,
    onReport(r) {
      log += r.log;
      if (page || r.phase === 'error') return 'stop';
      if (r.phase !== 'running' || !r.clocks) return undefined;
      first ??= r.clocks.vtimeS;
      return r.clocks.vtimeS - first < DRAWN ? undefined : { do: 'shot' };
    },
    onShot(rgba) { page ||= pageOf(rgba); },
  });
  if (!page) throw new Error(`${state}: no picture\n${log.slice(-1500)}`);
  if (wanted !== undefined && page !== wanted) throw new Error(`${state} shows ${page}, not ${wanted}`);
  return { page, sum: new Bun.CryptoHasher('sha256').update(readFileSync(state)).digest('hex').slice(0, 12) };
}

if (import.meta.main) {
  const [state, disk, wanted] = process.argv.slice(2);
  if (!state || !disk) throw new Error('usage: bun wasm/test/screen.ts STATE DISK [PAGE]');
  if (wanted !== undefined && !(wanted in PAGES)) throw new Error(`page ${wanted}: one of ${Object.keys(PAGES).join(', ')}`);
  try {
    const { page, sum } = await shownBy(process.env.BUILD ?? 'build/wasm', state, disk, wanted);
    console.log(`${state}: ${page}, SHA-256 ${sum}`);
    process.exit(0);
  } catch (e) {
    console.error(`FAIL ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
