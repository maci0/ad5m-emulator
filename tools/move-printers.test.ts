// The printers of v1.0.0 move to the data directory: ended at every step, two
// of one name, links of the user, another file system.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync, writeSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { PublishedPack } from '../web/src/disk/published.ts';
import { madeWith } from './bridge/machine.ts';
import { choosePrinter, keptDisk, keptDisks, startAnew, tellOnce } from './local.ts';
import { take } from './lock.ts';
import { isLinked, linkPrinter, movePrinters, unlinkPrinter } from './move-printers.ts';

setDefaultTimeout(60_000);
const linux = describe.skipIf(process.platform !== 'linux');
const HELD = '5.2.0';
const NAME = `kept-${HELD}-abcdef012345.img`;
const USED = new Date('2026-12-01T10:00:00Z');

let dir: string;
let from: string;
let to: string;
let said: string[];
const elsewhere: string[] = [];
const move = (more = {}) => movePrinters({ from, to, held: HELD, tell: (text) => said.push(text), ...more });

/** 8 MB, of which 8 kB are data, so that a copy can lose its empty parts or its end. */
function printer(path: string, text: string): void {
  writeFileSync(path, text.padEnd(4096, '.'), { mode: 0o644 });
  truncateSync(path, 8 << 20);
  const fd = openSync(path, 'r+');
  writeSync(fd, text.padEnd(4096, '-'), (8 << 20) - 4096);
  closeSync(fd);
  utimesSync(path, USED, USED);
}
const textOf = (path: string) => {
  const all = readFileSync(path);
  expect(all.length).toBe(8 << 20);
  expect(all.subarray(4096, -4096).every((b) => b === 0)).toBe(true);
  expect(all.subarray(-4096).toString()).toStartWith(all.toString('utf8', 0, 3));
  return all.toString('utf8', 0, 3);
};
const moved = (text = 'one') => {
  expect([readlinkSync(join(from, NAME)), lstatSync(join(to, NAME)).isFile(), textOf(join(from, NAME))]).toEqual([join(to, NAME), true, text]);
  expect([readdirSync(from), readdirSync(to)]).toEqual([[NAME], [NAME]]);
  expect([statSync(join(to, NAME)).mode & 0o777, statSync(join(to, NAME)).mtimeMs]).toEqual([0o600, USED.getTime()]);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ad5m-move ä-'));
  [from, to] = [join(dir, 'cache/ad5m-emulator/local'), join(dir, 'data/printers')];
  for (const d of [from, to]) mkdirSync(d, { recursive: true });
  said = [];
});
afterEach(() => {
  for (const d of [dir, ...elsewhere.splice(0)]) rmSync(d, { recursive: true, force: true });
});

const SHM = '/dev/shm';
const twoSystems = existsSync(SHM) && statSync(SHM).dev !== statSync(tmpdir()).dev;
linux.each([['on one file system', false], ['to another file system', true]] as const)('%s', (_name, other) => {
  beforeEach(() => {
    if (!other) return;
    to = mkdtempSync(join(SHM, 'ad5m-move-'));
    elsewhere.push(to);
  });
  const run = test.skipIf(other && !twoSystems);

  run('what a printer was made with moves with it, and that of another one is not taken over', async () => {
    const made = (d: string) => madeWith(join(d, NAME));
    printer(join(from, NAME), 'one');
    writeFileSync(made(from), '{"emmc":"hs200"}\n');
    await move();
    expect([readFileSync(made(to), 'utf8'), existsSync(made(from))]).toEqual(['{"emmc":"hs200"}\n', false]);
    // Whenever it is ended.
    for (const step of ['made with', 'place', 'link', 'replace', 'note']) {
      for (const d of [from, to]) for (const f of [join(d, NAME), made(d)]) rmSync(f, { force: true });
      printer(join(from, NAME), 'one');
      writeFileSync(made(from), 'x');
      await move({ step: (name: string) => { if (name === step) throw new Error('ended'); } });
      await move();
      expect([step, readFileSync(made(to), 'utf8'), existsSync(made(from))]).toEqual([step, 'x', false]);
    }
    // A printer of v1.0.0 has none.
    for (const d of [from, to]) rmSync(join(d, NAME));
    printer(join(from, NAME), 'two');
    await move();
    moved('two');
  });

  run('a printer moves once, sparse, and v1.0.0 finds it through a link', async () => {
    printer(join(from, NAME), 'one');
    await move();
    moved();
    // tmpfs can give 2 MB at a time.
    expect(statSync(join(to, NAME)).blocks * 512).toBeLessThan(5 << 20);
    expect(said.at(-1)).toBe(`The printer moved to ${join(to, NAME)}. A link stays in the old place.`);
    said = [];
    await move();
    moved();
    expect(said).toEqual([]);
  });

  run('killed before any step, the printer is whole at the old name, and the next start finishes', async () => {
    const steps: string[] = [];
    printer(join(from, NAME), 'one');
    await move({ step: (name: string) => steps.push(name) });
    expect(steps).toEqual(other ? ['mode', 'made with', 'place', 'copy', 'sync', 'say', 'name', 'link', 'replace', 'note'] : ['mode', 'made with', 'place', 'link', 'replace', 'note']);
    await Promise.all(steps.map(async (step, i) => {
      const [a, b] = [join(from, `../${i}`), join(to, String(i))];
      for (const d of [a, b]) mkdirSync(d);
      printer(join(a, NAME), 'two');
      const code = `const { movePrinters } = await import(${JSON.stringify(resolve(import.meta.dir, 'move-printers.ts'))});
        await movePrinters({ ...${JSON.stringify({ from: a, to: b, held: HELD })}, step: (name) => { if (name === ${JSON.stringify(step)}) process.kill(process.pid, 'SIGKILL'); } });`;
      const p = Bun.spawn([process.execPath, '-e', code], { stdout: 'ignore', stderr: 'inherit', timeout: 30_000 });
      await p.exited;
      expect([step, p.signalCode]).toEqual([step, 'SIGKILL']);
      expect([step, textOf(join(a, NAME))]).toEqual([step, 'two']);
      said = [];
      await movePrinters({ from: a, to: b, held: HELD, tell: (text) => said.push(text) });
      expect([step, readdirSync(a), readdirSync(b), readlinkSync(join(a, NAME)), textOf(join(b, NAME))]).toEqual([step, [NAME], [NAME], join(b, NAME), 'two']);
      expect(said.join()).not.toContain('Two printers');
    }));
  });
});

linux('what stays', () => {
  const stays = (what: string, words: string | null) => {
    expect([what, said]).toEqual([what, words === null ? [] : [expect.stringContaining(words)]]);
    said = [];
  };

  test('two printers of one name: neither is touched, one line at each start, until one is gone', async () => {
    printer(join(from, NAME), 'old');
    printer(join(to, NAME), 'new');
    for (let start = 0; start < 2; start++) {
      await move();
      stays('both', `This one goes on: ${join(to, NAME)}. The other one is left alone: ${join(from, NAME)}`);
      expect([textOf(join(from, NAME)), textOf(join(to, NAME)), lstatSync(join(from, NAME)).isFile()]).toEqual(['old', 'new', true]);
    }
    expect(keptDisks([to, from], HELD)).toEqual([join(to, NAME)]);
    rmSync(join(to, NAME));
    await move();
    moved('old');
  });

  test('v1.0.0 wrote to the old one after a copy that was cut off: it is not taken for the same', async () => {
    printer(join(from, NAME), 'old');
    printer(join(to, NAME), 'new');
    writeFileSync(join(to, `${NAME}.moved`), '');
    await move();
    stays('both', 'Two printers have one name');
    expect(readdirSync(to)).toEqual([NAME]);
  });

  test('a link of the user is left and used', async () => {
    const own = join(dir, 'my disk.img');
    printer(own, 'own');
    symlinkSync(own, join(from, NAME));
    await move();
    stays('the link', null);
    expect([readlinkSync(join(from, NAME)), readdirSync(to), keptDisks([to, from], HELD)]).toEqual([own, [], [join(from, NAME)]]);
    printer(join(to, NAME), 'new');
    await move();
    stays('the link with another one', 'Two printers have one name');
    expect(readlinkSync(join(from, NAME))).toBe(own);
  });

  test('a cache directory behind a link of the user is seen at each level', () => {
    expect(isLinked(from)).toBe(false);
    for (const level of ['cache/ad5m-emulator/local', 'cache/ad5m-emulator', 'cache']) {
      renameSync(join(dir, level), join(dir, 'moved'));
      symlinkSync(join(dir, 'moved'), join(dir, level));
      expect([level, isLinked(from)]).toEqual([level, true]);
      rmSync(join(dir, level));
      renameSync(join(dir, 'moved'), join(dir, level));
    }
  });

  test('a printer of another version moves too, unless a process has it', async () => {
    const other = 'kept-5.1.9-abcdef012345.img';
    printer(join(from, other), 'one');
    const lock = await take(from, '5.1.9');
    await move();
    expect([said, readdirSync(to)]).toEqual([[], []]);
    lock!.release();
    await Bun.sleep(50);
    await move();
    expect(readdirSync(to)).toEqual([other]);
  });

  test.skipIf(!Bun.which('flock'))('a disk that a QEMU still uses stays', async () => {
    printer(join(from, NAME), 'one');
    const qemu = Bun.spawn(['flock', '--exclusive', '--no-fork', join(from, NAME), 'sh', '-c', 'echo; exec sleep 20'], { stdout: 'pipe' });
    for await (const _ of qemu.stdout) break;
    await move();
    stays('the disk', 'stays there: a QEMU still uses it.');
    expect([textOf(join(from, NAME)), readdirSync(to)]).toEqual(['one', []]);
    qemu.kill();
    await qemu.exited;
    await move();
    moved();
  });

  test.skipIf(process.getuid?.() === 0)('a data directory without the right to write leaves the printer where it is', async () => {
    printer(join(from, NAME), 'one');
    chmodSync(to, 0o500);
    await move();
    chmodSync(to, 0o700);
    stays('the printer', `The printer ${join(from, NAME)} stays there: `);
    expect([textOf(join(from, NAME)), keptDisks([to, from], HELD)]).toEqual(['one', [join(from, NAME)]]);
  });

  // A file system of 50 MB, only for rented machines: AD5M_SMALL_DISK=1.
  test.skipIf(!process.env['AD5M_SMALL_DISK'])('too little space leaves the printer where it is, and says how much is missing', async () => {
    printer(join(from, NAME), 'one');
    const code = `const { movePrinters } = await import(${JSON.stringify(resolve(import.meta.dir, 'move-printers.ts'))}); await movePrinters(${JSON.stringify({ from, to, held: HELD })}); console.log(JSON.stringify((await import('node:fs')).readdirSync(${JSON.stringify(to)})));`;
    const r = Bun.spawnSync(['unshare', '-rm', 'sh', '-c', 'mount -t tmpfs -o size=50m x "$1" && exec "$2" -e "$3"', 'sh', to, process.execPath, code], { timeout: 30_000 });
    expect(r.stdout.toString()).toMatch(/stays there: .* needs \d+ MB of free disk space, but has \d+ MB\.\n\[\]\n$/);
    expect([r.exitCode, textOf(join(from, NAME))]).toEqual([0, 'one']);
  });

  // Passes the check for space, then something else takes the room.
  test.skipIf(!process.env['AD5M_SMALL_DISK'])('a disk that fills up in the middle of the copy leaves the printer where it is, and nothing half', async () => {
    printer(join(from, NAME), 'one');
    const code = `const { movePrinters } = await import(${JSON.stringify(resolve(import.meta.dir, 'move-printers.ts'))}); const { appendFileSync, readdirSync, rmSync } = await import('node:fs');
      const to = ${JSON.stringify(to)}; const steps = [];
      const fill = () => { for (const size of [1 << 20, 4096]) try { for (;;) appendFileSync(to + '/other', new Uint8Array(size)); } catch (e) { console.log(e.code); } };
      const move = (step) => movePrinters({ from: ${JSON.stringify(from)}, to, held: ${JSON.stringify(HELD)}, step });
      await move((name) => { steps.push(name); if (name === 'copy') fill(); });
      console.log(steps.join(), readdirSync(to).join());
      rmSync(to + '/other'); await move(); console.log(readdirSync(to).join());`;
    const r = Bun.spawnSync(['unshare', '-rm', 'sh', '-c', 'mount -t tmpfs -o size=150m x "$1" && exec "$2" -e "$3"', 'sh', to, process.execPath, code], { timeout: 50_000 });
    const lines = r.stdout.toString().trim().split('\n');
    expect([r.stderr.toString(), r.exitCode]).toEqual(['', 0]);
    expect(lines.filter((l) => l.startsWith('ENOSPC'))).toHaveLength(2);
    expect(lines).toContain(`The printer ${join(from, NAME)} stays there: ${to} has too little free disk space.`);
    expect(lines).toContain('mode,place,copy other');
    expect(lines.at(-1)).toBe(NAME);
  });
});

linux('a reset of a printer that has a double in the old place', () => {
  const pack = (recipe: string) => ({ version: HELD, recipe: { size: 1, sha256: recipe.repeat(64) } }) as PublishedPack;
  const present = pack('a');
  const again = (what: string, wanted?: string) => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      return [what, startAnew([to, from], present, wanted)];
    } finally {
      log.mockRestore();
    }
  };

  test('makes a new one, also if the program ends before that, and the old one stays untouched and is named', async () => {
    const [mine, old] = [keptDisk(to, present), keptDisk(from, present)];
    printer(mine, 'new');
    printer(old, 'old');
    expect(again('the reset')).toEqual(['the reset', mine]);
    expect([existsSync(mine), textOf(old)]).toEqual([false, 'old']);
    // Ended before the new disk was made.
    for (let start = 0; start < 2; start++) {
      said = [];
      await move();
      expect(said).toEqual([`The printer with this name was reset, and the one in the old place is left alone: ${old}. To go on with it, move it to ${mine}`]);
      expect([choosePrinter([to, from], present, {}), existsSync(mine), textOf(old)]).toEqual([mine, false, 'old']);
    }
    printer(mine, 'nu2');
    said = [];
    await move();
    expect(said).toEqual([`Two printers have one name. This one goes on: ${mine}. The other one is left alone: ${old}`]);
    expect([textOf(mine), textOf(old), readdirSync(to)]).toEqual(['nu2', 'old', [mine.slice(to.length + 1)]]);
  });

  test('of an older release: the present one is made, and the double does not come back', async () => {
    const older = pack('f');
    const [mine, old] = [keptDisk(to, older), keptDisk(from, older)];
    printer(mine, 'new');
    printer(old, 'old');
    expect(again('the reset', 'f'.repeat(12))).toEqual(['the reset', keptDisk(to, present)]);
    for (let start = 0; start < 2; start++) {
      await move();
      expect(said.pop()).toContain(`is left alone: ${old}.`);
      expect([keptDisks([to, from], HELD), textOf(old), existsSync(mine)]).toEqual([[], 'old', false]);
      expect(() => choosePrinter([to, from], present, { printer: 'f'.repeat(12) })).toThrow('No printer');
    }
    // The user moves it by hand, as the line says.
    renameSync(old, mine);
    await move();
    expect([keptDisks([to, from], HELD), readlinkSync(old), readdirSync(to).length]).toEqual([[mine], mine, 1]);
  });

  test('with another printer beside it goes on with that one', () => {
    const other = keptDisk(to, pack('c'));
    for (const path of [keptDisk(to, present), keptDisk(from, present), other]) printer(path, 'one');
    expect(again('the reset', 'a'.repeat(12))).toEqual(['the reset', other]);
  });

  test('without a double it deletes the link of v1.0.0 too, and leaves no note', async () => {
    printer(keptDisk(from, present), 'one');
    await move();
    again('the reset');
    expect([readdirSync(from), readdirSync(to)]).toEqual([[], []]);
  });
});

test('the reason for the place of the printers is told once, and again if it changes', () => {
  const log = spyOn(console, 'log').mockImplementation((text: string) => void said.push(text));
  try {
    for (const text of ['a', 'a', 'b', 'b']) tellOnce(from, text);
  } finally {
    log.mockRestore();
  }
  expect(said).toEqual(['a', 'b']);
});

linux('the link for v1.0.0', () => {
  test('is made for a new printer, goes with a reset, and one that leads nowhere is removed', async () => {
    const old = join(from, NAME);
    printer(join(to, NAME), 'new');
    linkPrinter(from, join(to, NAME), NAME);
    expect(readlinkSync(old)).toBe(join(to, NAME));
    unlinkPrinter(from, join(to, NAME), NAME);
    expect(readdirSync(from)).toEqual([]);
    await move();
    expect(readlinkSync(old)).toBe(join(to, NAME));
    rmSync(join(to, NAME));
    await move();
    expect(readdirSync(from)).toEqual([]);
    symlinkSync('/of/the/user', old);
    unlinkPrinter(from, join(to, NAME), NAME);
    linkPrinter(from, join(to, NAME), NAME);
    expect(readlinkSync(old)).toBe('/of/the/user');
  });

  test('two names of one file, as a kill between two steps leaves them, become one', async () => {
    printer(join(from, NAME), 'one');
    chmodSync(join(from, NAME), 0o600);
    linkSync(join(from, NAME), join(to, NAME));
    await move();
    moved();
    expect(statSync(join(to, NAME)).nlink).toBe(1);
  });
});
