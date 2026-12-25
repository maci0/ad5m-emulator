// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { ad5mMachine } from '../vm/ad5m';
import { commandInput, consoleInputs } from './command-ring';
import { BadLink, decodeLink, encodeLink, pack, type SharedMachine, tooMuch, unpack } from './share-link';

const at = (tick: number) => BigInt(tick) * 5_000_000n;
const machine: SharedMachine = {
  machine: '9012946498d2', recipe: '0123456789ab', version: '5.2.0', startTime: Date.UTC(2026, 11, 23, 12), filament: '#ff7f00', direct: false,
  until: at(80_000), digest: 'ab'.repeat(32),
  inputs: [
    { ...commandInput({ op: 'touch', x: 430, y: 404, down: true }), at: at(1000) },
    { ...commandInput({ op: 'touch', x: 430, y: 404, down: false }), at: at(1040) },
    { ...commandInput({ op: 'reset' }), at: at(1040) },
    { ...commandInput({ op: 'ambient', celsius: 31.5 }), at: at(1040) },
    { ...commandInput({ op: 'bedTilt', xMm: -0.2, yMm: 0.1 }), at: at(70_000) },
    ...consoleInputs(new TextEncoder().encode('ls -l /usr/share\n')).map((i) => ({ ...i, at: at(80_000) })),
  ],
};
const SEED = '0123456789abcdef'.repeat(4);
const seeded: SharedMachine = { ...machine, seed: SEED };
/** The machine above as v1.0.0 packed it, and its link. */
const FIRST = '019012946498d20123456789ab050200006b2bb7c0ff7f00abababababababababababababababababababababababababababababababab80f10407e80709ae039403012808ae039403002a001c0000008080f08f04e09a0423000000cd99b3f20bcd99b3ee03904ec50110ece681e902ecc0bca907f3e4bd9907e8c2c9ab0600c201010a';
const FIRST_LINK = '#state=Y5wgNCVlxiVGZdf0ztWsTAwM2drbD_yvZ1hNADR8ZGF_wc65jnkKM6MGB4hi0GKQYWBgaGj40M_yYBaLMgMDw9mZmz9xn525-R3zBL-jjAJvnjW-ZHpzYM9K9s9P9s5kf3Ho5Go2hkOMjFwA';
const direct: SharedMachine = { ...machine, direct: true };
/** By flags. Not here: 2 and 6, a seed without the boot loader. Each also with 8 (timed) and 16 (cpuSpeed). */
const UNTIMED: readonly [number, Pick<SharedMachine, 'direct' | 'seed' | 'emmc'>][] = [
  [0, { direct: true }], [1, { direct: false }], [3, { direct: false, seed: SEED }],
  [4, { direct: true, emmc: 'hs200' }], [5, { direct: false, emmc: 'hs200' }], [7, { direct: false, seed: SEED, emmc: 'hs200' }],
];
const WITH_TIMED: readonly [number, Pick<SharedMachine, 'direct' | 'seed' | 'emmc' | 'timed'>][] =
  UNTIMED.flatMap(([flags, how]) => [[flags, how], [flags | 8, { ...how, timed: true as const }]]);
const HOW = new Map<number, Pick<SharedMachine, 'direct' | 'seed' | 'emmc' | 'timed' | 'cpuSpeed'>>(
  WITH_TIMED.flatMap(([flags, how]) => [[flags, how], [flags | 16, { ...how, cpuSpeed: true as const }]]));
const { direct: _, ...common } = machine;
/** Format 2, put together by hand. */
const flagged = (flags: number): Uint8Array => {
  const first = Buffer.from(FIRST, 'hex');
  return Uint8Array.from([2, flags, ...first.subarray(1, 56), ...(flags & 2 ? Buffer.from(SEED, 'hex') : []), ...first.subarray(56)]);
};
const attempt = (b: Uint8Array): SharedMachine | null => {
  try {
    return unpack(b);
  } catch (e) {
    if (!(e instanceof BadLink)) throw e;
    return null;
  }
};

/** Declarations before the first function or class, without comments and layout of the text. */
async function declared(path: string, end: string): Promise<string> {
  const text = await Bun.file(new URL(path, import.meta.url)).text();
  const head = text.slice(0, text.indexOf(end));
  expect(head.length).toBeGreaterThan(200);
  return head.replaceAll(/\/\*[^]*?\*\/|\/\/.*/g, '').replaceAll(/\s+/g, ' ');
}

describe('link to a machine', () => {
  // If this fails, a link of an earlier release may meet a machine that the
  // page no longer understands or starts in another way. Keep the earlier way
  // for it or raise FORMAT in share-link.ts, then change the value here.
  test('what its run depends on is as it was', async () => {
    const b = new Uint8Array(1);
    const start = async (direct: boolean) => {
      const { args, files } = await ad5mMachine({
        disk: { kind: 'blob', blob: new Blob() }, startTime: new Date(0), eboardBoot: b, still: b, direct,
        boot: { kernel: b, dtb: b, logo: b, controllers: { mainboard: b, eboard: b }, forgeX: null, software: null, startedOnce: false, boot0: true },
      });
      return JSON.stringify([args, files?.map((f) => f.path)]);
    };
    const all = [
      await declared('layout.gen.ts', '\0'), await declared('../vm/bridge.ts', 'export class VmBridge'),
      await declared('../vm/disk-ring.ts', 'export type DiskRead'), await start(true), await start(false),
    ];
    expect(all.map((t) => createHash('sha256').update(t).digest('hex').slice(0, 16))).toEqual(['c5e7e7d8cb4e82b9', 'a7a2a867eb2abc26', 'c94d582159602069', '6ed6ab7d63610682', 'cd5ba4cd96343b47']);
  });

  test('comes back as it was', async () => {
    const link = await encodeLink(machine);
    expect(link).toMatch(/^#state=[\w-]+$/);
    expect(await decodeLink(link)).toEqual(machine);
    expect(await decodeLink(await encodeLink(seeded))).toEqual(seeded);
  });

  test('a link of v1.0.0 opens, and the same machine still has that link, byte for byte', async () => {
    expect(Buffer.from(pack(direct)).toString('hex')).toBe(FIRST);
    expect(await decodeLink(FIRST_LINK)).toEqual(direct);
  });

  test('all thirty-two flags: twenty-four machines both ways, eight refused', () => {
    for (let flags = 0; flags < 32; flags++) {
      const how = HOW.get(flags);
      if (!how) {
        expect(() => unpack(flagged(flags))).toThrow('damaged');
        continue;
      }
      expect(unpack(flagged(flags))).toEqual({ ...common, ...how });
      // Without a flag it is written as in v1.0.0.
      expect(Buffer.from(pack({ ...common, ...how })).toString('hex')).toBe(flags === 0 ? FIRST : Buffer.from(flagged(flags)).toString('hex'));
    }
    expect(() => pack({ ...direct, seed: SEED })).toThrow(/^No seed for a link$/);
    expect(() => pack({ ...direct, seed: SEED, emmc: 'hs200' })).toThrow(/^No seed for a link$/);
  });

  test('refuses a flag that it does not know, whatever else is set', () => {
    for (let flags = 32; flags < 256; flags++) expect(() => unpack(flagged(flags))).toThrow('another version');
  });

  test('refuses a seed that is cut or no seed, and does not name it', () => {
    const b = pack(seeded);
    for (const n of [1, 2, 56, 57, 58, 88, 89]) expect(attempt(b.slice(0, n))).toBeNull();
    for (const seed of ['', SEED.slice(2), 'x'.repeat(64)]) expect(() => pack({ ...machine, seed })).toThrow(/^No seed for a link$/);
  });

  test('of a print started by hand is short', async () => {
    const inputs = Array.from({ length: 200 }, (_, i) => (
      { ...commandInput({ op: 'touch', x: (i * 37) % 800, y: (i * 91) % 480, down: i % 2 === 0 }), at: at(2000 + i * 131) }));
    expect((await encodeLink({ ...machine, inputs })).length).toBeLessThan(2500);
  });

  test('is not made for a run that nobody could open', async () => {
    const day = 24 * 3600 * 200;
    const inputs = Array.from({ length: 100_000 }, (_, i) => ({ at: at(i + 1), op: 1, words: [0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff] }));
    const most = { ...machine, inputs, until: at(day) };
    expect(await decodeLink(await encodeLink(most))).toEqual(most);
    await expect(encodeLink({ ...most, until: at(day + 1) })).rejects.toThrow('more than a day');
    await expect(encodeLink({ ...most, inputs: [...inputs, inputs[99_999]!] })).rejects.toThrow('100,000 inputs');
  });

  test('refuses what is cut, foreign, or no link', async () => {
    const link = await encodeLink(machine);
    for (const bad of ['', '#state=', '#other=AA', link.slice(0, -4), `${link}AAAA`, `${link}%`, '#state=AAAA']) {
      await expect(decodeLink(bad)).rejects.toBeInstanceOf(BadLink);
    }
  });

  test('refuses other versions, unknown inputs, and times that do not fit', () => {
    const b = pack(machine);
    b[0] = 3;
    expect(() => unpack(b)).toThrow('another version');
    const unknown = { at: at(5), op: 99, words: [0, 0, 0, 0, 0] };
    expect(tooMuch(machine.inputs, machine.until)).toBeNull();
    expect(tooMuch([unknown], machine.until)).toContain('cannot carry');
    for (const inputs of [[unknown], [{ ...machine.inputs[0]!, at: at(90_000) }], [{ ...machine.inputs[0]!, at: 0n }]]) {
      expect(attempt(pack({ ...machine, inputs }))).toBeNull();
    }
    expect(() => pack({ ...machine, until: 7n })).toThrow('tick');
    for (const version of ['5.2', '5.2.256', '../5.2.0', '5.2.0/']) expect(() => pack({ ...machine, version })).toThrow('version');
  });

  test('does not unpack without end', async () => {
    const zeros = new Blob([new Uint8Array(20_000_000)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const small = Buffer.from(await new Response(zeros).arrayBuffer());
    expect(small.length).toBeLessThan(30_000);
    await expect(decodeLink(`#state=${small.toString('base64url')}`)).rejects.toBeInstanceOf(BadLink);
  });

  test.each([['format 1', direct], ['format 2 without a seed', machine], ['with one', { ...seeded, emmc: 'hs200' as const }]])('random damage is refused or gives a machine within the limits, %s', (_name, whole) => {
    let seed = 7;
    const random = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const good = pack(whole);
    let kept = 0;
    for (let round = 0; round < 50_000; round++) {
      const b = good.slice(0, random(4) ? good.length : random(good.length + 1));
      for (let n = random(4) + 1; n > 0; n--) if (b.length) b[random(b.length)] = random(256);
      const m = attempt(b);
      if (!m) continue;
      kept++;
      let last = 0n;
      for (const i of m.inputs) {
        expect(i.at >= last && i.at > 0n && i.at <= m.until && i.words.length === 5).toBe(true);
        last = i.at;
      }
      expect(tooMuch(m.inputs, m.until)).toBeNull();
      expect(unpack(pack(m))).toEqual(m);
    }
    expect(kept).toBeGreaterThan(1000);
  });
});
