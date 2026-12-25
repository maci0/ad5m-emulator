// No archive reads or changes anything beside the staging tree.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyNeutralIdentity, applyOta, ensureMountPoints, extractTar, REQUIRED_DIRS, Staging } from '../../tools/image/build-disk.ts';
import type { Kind } from '../../tools/image/tar.ts';
import { Random } from '../lib/random.ts';
import { type Entry, typedTar } from './inputs.ts';

const SECRET = '{"mine": 1}';
let root: string;
let host: string;
let secret: string;
let st: Staging;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ad5m-hostile-'));
  for (const name of ['rootfs', 'host', 'p1', 'udisk']) mkdirSync(join(root, name));
  host = join(root, 'host');
  chmodSync(host, 0o700);
  secret = join(host, 'secret');
  writeFileSync(secret, SECRET);
  st = new Staging(join(root, 'rootfs'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const extract = (...entries: Entry[]): string[] => extractTar(typedTar(entries), st);
const apply = (component: string, ...entries: Entry[]): void => {
  const ota = join(root, 'ota');
  writeFileSync(ota, typedTar([{ name: component, kind: 'file', value: typedTar(entries) }]));
  applyOta(ota, st, join(root, 'p1'), new Staging(join(root, 'udisk')));
};

/** Links are not followed: readdirSync with `recursive` does. */
const regularFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const path = join(dir, e.name);
  return e.isDirectory() ? regularFiles(path) : e.isFile() ? [path] : [];
});

test('a directory replaces a link', () => {
  extract({ name: 'x', kind: 'symlink', value: host }, { name: 'x', kind: 'directory' });
  expect(statSync(host).mode & 0o777).toBe(0o700);
  expect(lstatSync(join(st.root, 'x')).isSymbolicLink()).toBe(false);
});

test('a component name with dots', () => {
  expect(() => apply('control-/../../../../host/made.tar.xz')).toThrow('not a component name');
  expect(readdirSync(host)).toEqual(['secret']);
});

test('names and links that leave the tree through links', () => {
  expect(() => extract({ name: '../host/made', kind: 'file', value: 'x' })).toThrow('leaves the staging tree');
  expect(() => extract({ name: 'out', kind: 'symlink', value: '../host' }, { name: 'out/made', kind: 'file', value: 'x' })).toThrow('leaves the staging tree');
  // A link that leads nowhere yet, and a link behind which ".." goes up.
  expect(() => extract({ name: 'none', kind: 'symlink', value: '../new' }, { name: 'none/made', kind: 'file', value: 'x' })).toThrow('leaves the staging tree');
  expect(() => extract({ name: 'd/up', kind: 'symlink', value: '..' }, { name: 'd/up/../made', kind: 'file', value: 'x' })).toThrow('leaves the staging tree');
  expect(() => extract({ name: 'copy', kind: 'link', value: '../host/secret' })).toThrow('leaves the staging tree');
  expect(readdirSync(root).sort()).toEqual(['host', 'p1', 'rootfs', 'udisk']);
  expect(readdirSync(host)).toEqual(['secret']);
});

for (const [component, name] of [['kernel', 'uImage'], ['kernel', 'rcS'], ['software', 'zip'], ['library', 'nim.tar']] as const) {
  test(`a file of the host is not copied as ${name}`, () => {
    expect(() => apply(`${component}-1.tar.xz`, { name, kind: 'symlink', value: secret })).toThrow('Link leaves');
  });
}

test('settings of the host are not written', () => {
  extract({ name: 'etc', kind: 'directory' }, { name: 'opt/config/Adventurer5M.json', kind: 'symlink', value: secret });
  expect(() => applyNeutralIdentity(st)).toThrow('Link leaves');
  expect(readFileSync(secret, 'utf8')).toBe(SECRET);
});

test('a file replaces a device', () => {
  extract({ name: 'dev/a', kind: 'char' }, { name: 'dev/a', kind: 'file', value: 'x' });
  expect(st.special.size).toBe(0);
  expect(readFileSync(join(st.root, 'dev/a'), 'utf8')).toBe('x');
});

test('whatever a package holds, it is built or refused, and the host is neither read nor changed', () => {
  const rnd = new Random(5);
  const folders = ['opt', 'opt/PROGRAM', 'opt/config', 'etc', 'etc/wifi', 'lib', 'network', '.', '..'];
  const names = ['a', 'Update', 'uImage', 'rcS', 'zip', 'auto_run.sh', 'firmwareExe', 'nim.tar', 'MAC', 'key.pub', 'Adventurer5M.json'];
  const targets = [secret, host, '..', '../../../../../../host', '../../../../host/secret', 'a', 'opt', 'uImage'];
  const kinds: Kind[] = ['file', 'file', 'file', 'file', 'directory', 'symlink', 'link', 'char', 'fifo'];
  const content = (depth = 0): Buffer => {
    const entries = Array.from({ length: rnd.randint(0, 5) }, (): Entry => {
      let name = rnd.choice(names);
      const kind = rnd.choice(kinds);
      if (rnd.random() < 0.6) name = rnd.random() < 0.7 ? `${rnd.choice(folders)}/${name}` : rnd.choice(folders);
      if (kind === 'symlink' || kind === 'link') return { name, kind, value: rnd.choice(targets) };
      if (kind !== 'file') return { name, kind };
      return { name, kind, value: name.endsWith('.tar') && depth === 0 ? content(1) : name.endsWith('.json') ? '{}' : 'x' };
    });
    const data = typedTar(entries);
    if (rnd.random() < 0.1) data[rnd.randrange(Math.min(data.length, 1024))] = rnd.randrange(256);
    return data;
  };
  const base = typedTar([...REQUIRED_DIRS, 'etc', 'opt', 'lib'].map((name) => ({ name, kind: 'directory' })));
  let built = 0;
  for (let number = 0; number < 60; number++) {
    const top = join(root, String(number));
    for (const name of ['rootfs', 'p1', 'udisk']) mkdirSync(join(top, name), { recursive: true });
    const own = new Staging(join(top, 'rootfs'));
    const parts = ['control', 'kernel', 'software', 'library'].filter(() => rnd.random() < 0.5);
    writeFileSync(join(top, 'ota'), typedTar(parts.map((c) => ({ name: `${c}-1.tar.xz`, kind: 'file', value: content() }))));
    const rootfs = content();
    try {
      for (const tar of [base, rootfs]) extractTar(tar, own, { skipPersonal: true, keepOwner: true });
      applyOta(join(top, 'ota'), own, join(top, 'p1'), new Staging(join(top, 'udisk')));
      applyNeutralIdentity(own);
      ensureMountPoints(own);
      own.writeTar(join(top, 'out.tar'));
      built++;
    } catch (e) {
      // Refused, or stopped by the system. A mistake of ours is neither.
      if (!(e instanceof Error) || e instanceof TypeError || e instanceof ReferenceError) throw e;
    }
    const about = `package ${number} of seed ${rnd.seed}`;
    expect(readdirSync(top).filter((n) => !['rootfs', 'p1', 'udisk', 'ota', 'out.tar'].includes(n)), about).toEqual([]);
    expect(readdirSync(host), about).toEqual(['secret']);
    expect(statSync(host).mode & 0o777, about).toBe(0o700);
    expect([readFileSync(secret, 'utf8'), statSync(secret).nlink], about).toEqual([SECRET, 1]);
    expect(regularFiles(top).filter((path) => readFileSync(path).includes('"mine"')), about).toEqual([]);
  }
  expect(built).toBeGreaterThan(10);
});
