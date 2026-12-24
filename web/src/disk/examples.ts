// Prints that come with the page, for a visitor without G-code. Made by
// tools/examples/make.ts. One is loaded only when it is chosen.
// SPDX-License-Identifier: GPL-2.0-or-later

import list from '../examples/list.json' with { type: 'json' };
import { fetchBytes, type FetchBytesOptions } from '../fetch-bytes';
import type { StickFile } from './usb-stick';

export interface Example {
  name: string;
  /** What to watch. */
  line: string;
  /** Estimate of the slicer, by the clock of the printer and without heating. */
  seconds: number;
  layers: number;
  filamentMm: number;
  grams: number;
  /** Of the G-code. */
  bytes: number;
  /** Of the packed file, with its hash. */
  size: number;
  sha256: string;
}

export const EXAMPLES: readonly Example[] = list;

const fileOf = ({ name }: Pick<Example, 'name'>): string => name.replaceAll(' ', '-');
/** Not the name of a file that a visitor would have. */
export const nameOnStick = (e: Pick<Example, 'name'>): string => `${fileOf(e)}-example.gcode`;
export const pictureOf = (e: Pick<Example, 'name'>): string => new URL(`../examples/${fileOf(e)}.png`, import.meta.url).href;
// Some servers unpack a .gz on the way, so it has another name.
export const packedOf = (e: Pick<Example, 'name'>): string => new URL(`../examples/${fileOf(e)}.gcode.gzip`, import.meta.url).href;

export async function loadExample(e: Example, o: Pick<FetchBytesOptions, 'signal' | 'onTrouble' | 'fetch' | 'retryAfterMs'> = {}): Promise<StickFile> {
  const packed = await fetchBytes(packedOf(e), { ...o, size: e.size, sha256: e.sha256, what: e.name });
  const data = await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'))).blob();
  return { name: nameOnStick(e), data, modified: new Date() };
}
