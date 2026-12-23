// The files of the emulator. Each is loaded once per page, so that a printer
// that starts again needs neither the network nor a site that still has them.
// SPDX-License-Identifier: GPL-2.0-or-later

import { pinsOf, publishedWasm } from '../disk/published';
import { type Patience, sha256Hex } from '../fetch-bytes';

const FILES = { js: 'qemu-system-arm.js', wasm: 'qemu-system-arm.wasm', bootloader: 'eboard_iap_64k.bin' } as const;
type Part = keyof typeof FILES;
export type OnBytes = (done: number, total: number) => void;

const files = new Map<string, ArrayBuffer>();
const modules = new Map<string, Promise<WebAssembly.Module>>();
const scripts = new Map<string, string>();

/** The directory of a URL of qemu-system-arm.js. */
const directory = (moduleUrl: string): string => moduleUrl.slice(0, moduleUrl.lastIndexOf('/') + 1);

/** Loads what is missing of `parts`. `total` is 0 if the sizes are not known. */
async function load(dir: string, parts: readonly Part[], net: Patience, onBytes?: OnBytes): Promise<ArrayBuffer[]> {
  const base = new URL(dir, location.href).href;
  const missing = parts.filter((p) => !files.has(base + FILES[p]));
  const pins = missing.length > 0 ? await pinsOf(base) : null;
  const total = pins ? missing.reduce((sum, p) => sum + pins[p].size, 0) : 0;
  const done = new Map<Part, number>();
  await Promise.all(missing.map(async (p) => {
    const url = base + FILES[p];
    files.set(url, await net.get(url, {
      what: 'The emulator', sha256: pins?.[p].sha256, size: pins?.[p].size,
      onProgress: (n) => {
        done.set(p, n);
        onBytes?.([...done.values()].reduce((a, b) => a + b, 0), total);
      },
    }));
  }));
  return parts.map((p) => files.get(base + FILES[p])!);
}

/** All that a start needs of the emulator. Returns the boot program of the head board. */
export async function loadEmulator(dir: string, net: Patience, onBytes?: OnBytes): Promise<Uint8Array> {
  const [boot] = await load(dir, ['bootloader', 'js', 'wasm'], net, onBytes);
  return new Uint8Array(boot!);
}

/** Tells builds apart by their content: an ETag may change with every deployment. That of a published one is known without it. */
export async function emulatorName(moduleUrl: string, net: Patience): Promise<string> {
  const known = await publishedWasm(directory(moduleUrl));
  if (known !== null) return known;
  const [wasm] = await load(directory(moduleUrl), ['wasm'], net);
  return sha256Hex(new Uint8Array(wasm!));
}

/**
 * The script as a URL that needs no network, since each thread of QEMU loads
 * it again, and the compiled module.
 */
export async function emulator(moduleUrl: string, net: Patience, onBytes?: OnBytes): Promise<{ script: string; module: WebAssembly.Module }> {
  const [js, wasm] = await load(directory(moduleUrl), ['js', 'wasm'], net, onBytes);
  let script = scripts.get(moduleUrl);
  if (script === undefined) scripts.set(moduleUrl, script = URL.createObjectURL(new Blob([js!], { type: 'text/javascript' })));
  let module = modules.get(moduleUrl);
  if (!module) {
    modules.set(moduleUrl, module = WebAssembly.compile(wasm!));
    module.catch(() => modules.delete(moduleUrl));
  }
  return { script, module: await module };
}
