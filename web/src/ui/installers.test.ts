import { expect, test } from 'bun:test';
import type { Installer } from '../disk/installers';
import type { StickFile } from '../disk/usb-stick';
import type { PackageStore } from '../disk/package-store';
import { Installers, type InstallersDeps } from './installers';

const web: Installer = { label: 'A', name: 'Adventurer5MPro-A.tgz', size: 3, sha256: '', url: 'https://example.org/a' };
const own: Installer = { ...web, name: 'Adventurer5MPro-B.tgz', url: null, link: 'https://example.org/b' };
/** As Forge-X on the site. */
const site: Installer = { ...own, sha256: 'c0de', url: './b', keep: true };

/** What the browser keeps, by SHA-256. */
function shelf(...had: [string, string][]) {
  const kept = new Map(had.map(([k, v]) => [k, new TextEncoder().encode(v)]));
  const store: PackageStore = {
    list: async () => [...kept.keys()], get: async (k) => kept.get(k) ?? null,
    put: async (k, v) => { kept.set(k, new Uint8Array(v)); }, remove: async (all) => { for (const k of all) kept.delete(k); },
  };
  return { kept, store };
}
/** Until what goes on beside the step has settled. */
const settled = () => Bun.sleep(5);

function page(there: Blob | null = null, load: InstallersDeps['load'] = async () => new Blob(['new']), more: Partial<InstallersDeps> = {}) {
  const put: StickFile[] = [];
  const saved: string[] = [];
  let loads = 0;
  const stick = { store: { content: () => there } as never, install: async (f: StickFile) => { put.push(f); } };
  const view = new Installers(stick, {
    load: (...a) => { loads++; return load(...a); }, check: async (_, f) => (f.size === 3 ? null : 'wrong'), save: (link) => { saved.push(link); },
    store: async () => null, room: async () => true, online: () => true, ...more,
  });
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

test('one that this site does not deliver is told, and the visitor can bring it', async () => {
  const { view, put, saved, loads } = page(null, async () => { throw new Error('It did not come.'); });
  await view.choose(site);
  // A browser blocks a download that begins long after the press.
  expect([view.step, saved]).toEqual([{ at: 'file', of: site, problem: null, missed: 'It did not come.' }, []]);
  await view.take(site, new Blob(['another']));
  expect(view.step).toEqual({ at: 'file', of: site, problem: 'wrong', missed: 'It did not come.' });
  await view.choose(site);
  expect(loads()).toBe(2);
  await view.take(site, new Blob(['abc']));
  expect([put.map((f) => f.name), view.step]).toEqual([['Adventurer5MPro-B.tgz'], null]);
});

test('offline, one try tells it, and no download of the browser begins', async () => {
  let waits: readonly number[] | undefined;
  const gone = page(null, async (_, o) => { waits = o?.retryAfterMs; throw new Error('It did not come.'); }, { online: () => false });
  await gone.view.choose(site);
  expect([waits, view(gone.view)]).toEqual([[], 'It did not come.']);
  await gone.view.choose(own);
  expect([gone.saved, view(gone.view)]).toEqual([[], 'This browser is offline.']);
});
const view = ({ step }: Installers) => (step?.at === 'file' ? step.missed : step);

test('a package is kept, and the next time neither loaded nor asked for', async () => {
  const { kept, store } = shelf();
  await page(null, undefined, { store: async () => store }).view.choose(site);
  await settled();
  expect([...kept.keys()]).toEqual(['c0de']);
  const next = page(null, async () => { throw new Error('no network'); }, { store: async () => store, online: () => false });
  await next.view.choose(site);
  expect([next.loads(), await next.put[0]?.data.text(), next.view.step]).toEqual([0, 'new', null]);
  await next.view.forget(site);
  expect([kept.size, next.put.length]).toEqual([0, 1]);
});

test('the visitor\'s own file is kept too, others are not', async () => {
  const { kept, store } = shelf();
  const { view: v } = page(null, undefined, { store: async () => store });
  await v.choose(web);
  await v.take({ ...site, url: null }, new Blob(['abc']));
  await settled();
  expect([...kept.keys()]).toEqual(['c0de']);
});

test('a kept one that is damaged is deleted and loaded again', async () => {
  const { kept, store } = shelf(['c0de', 'damaged']);
  const { view: v, put, loads } = page(null, undefined, { store: async () => store });
  await v.choose(site);
  await settled();
  expect([loads(), await put[0]?.data.text(), new TextDecoder().decode(kept.get('c0de'))]).toEqual([1, 'new', 'new']);
});

test('a browser without room, or that keeps nothing, still gets the stick', async () => {
  const { kept, store } = shelf();
  const refuses = () => Promise.reject(new DOMException('Quota exceeded.', 'QuotaExceededError'));
  for (const more of [{ room: async () => false, store: async () => store }, { store: async () => ({ ...store, put: refuses }) }, { store: async () => ({ ...store, list: refuses, get: refuses }) , room: async () => null }, { store: async () => null }]) {
    const { view: v, put } = page(null, undefined, more);
    await v.choose(site);
    await settled();
    expect([put.length, v.step, kept.size]).toEqual([1, null, 0]);
  }
});
