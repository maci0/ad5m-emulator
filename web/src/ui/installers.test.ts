import { expect, test } from 'bun:test';
import type { Installer } from '../disk/installers';
import type { StickFile } from '../disk/usb-stick';
import { Installers } from './installers';

const web: Installer = { label: 'A', name: 'Adventurer5MPro-A.tgz', size: 3, sha256: '', url: 'https://example.org/a' };
const own: Installer = { ...web, name: 'Adventurer5MPro-B.tgz', url: null, link: 'https://example.org/b' };

function page(there: Blob | null = null, load: () => Promise<Blob> = async () => new Blob(['new'])) {
  const put: StickFile[] = [];
  const saved: string[] = [];
  let loads = 0;
  const stick = { store: { content: () => there } as never, install: async (f: StickFile) => { put.push(f); } };
  const view = new Installers(stick, { load: () => { loads++; return load(); }, check: async (_, f) => (f.size === 3 ? null : 'wrong'), save: (link) => { saved.push(link); } });
  return { view, put, saved, loads: () => loads };
}

test('one step loads a package onto the stick', async () => {
  const { view, put } = page();
  await view.choose(web);
  expect([put.map((f) => f.name), view.step]).toEqual([['Adventurer5MPro-A.tgz'], null]);
});

test('one that is on the stick is not loaded again, a damaged one is', async () => {
  const good = page(new Blob(['old']));
  await good.view.choose(web);
  expect([good.loads(), good.put.length]).toEqual([0, 1]);
  const bad = page(new Blob(['damaged']));
  await bad.view.choose(web);
  expect([bad.loads(), bad.put.length]).toEqual([1, 1]);
});

test('one that no page can load is downloaded by the browser, asked for, and gets its right name', async () => {
  const { view, put, saved, loads } = page();
  await view.choose(own);
  expect([loads(), saved, view.step?.at]).toEqual([0, ['https://example.org/b'], 'file']);
  await view.take(own, new Blob(['another']));
  expect(view.step).toMatchObject({ at: 'file', problem: 'wrong' });
  await view.take(own, new Blob(['abc']));
  expect([put[0]?.name, view.step, saved.length]).toEqual(['Adventurer5MPro-B.tgz', null, 1]);
  // One on the stick needs no download.
  const again = page(new Blob(['old']));
  await again.view.choose(own);
  expect([again.saved.length, again.put.length]).toEqual([0, 1]);
});

test('a failure is told, and a cancelled load puts nothing on the stick', async () => {
  const failing = page(null, async () => { throw new Error('no network'); });
  await failing.view.choose(web);
  expect(failing.view.step).toMatchObject({ at: 'failed', why: 'no network' });
  let end = (_: Blob) => {};
  const slow = page(null, () => new Promise((r) => { end = r; }));
  const run = slow.view.choose(web);
  await Bun.sleep(0);
  slow.view.cancel();
  end(new Blob(['new']));
  await run;
  expect([slow.put.length, slow.view.step]).toEqual([0, null]);
});
