import { expect, test } from 'bun:test';
import { sha256Hex } from '../fetch-bytes';
import { type Installer, INSTALLERS, loadInstaller, notInstaller } from './installers';
import { isPackage } from './stick-content';

const data = new TextEncoder().encode('package');
const one = async (url: string | null = 'https://example.org/a.tgz'): Promise<Installer> => ({ label: 'A', name: 'Adventurer5MPro-A.tgz', size: data.length, sha256: await sha256Hex(data), url });

test('the printer takes each by its name, and what no page can load has a link', () => {
  for (const { name, url, link } of INSTALLERS) {
    expect(isPackage(name)).toBe(true);
    expect(url ?? link).toStartWith('https://');
  }
});

test('only the right bytes are loaded', async () => {
  const of = await one();
  const load = (body: string) => loadInstaller(of, { retryAfterMs: [], fetch: async () => new Response(body) });
  expect(await (await load('package')).text()).toBe('package');
  expect(load('pakcage')).rejects.toThrow('checksum');
  expect(loadInstaller(await one(null))).rejects.toThrow('cannot be loaded');
});

test('a wrong file of 76 MB is loaded twice, not five times', async () => {
  const of = await one();
  let loads = 0;
  await expect(loadInstaller(of, { retryAfterMs: [0, 0, 0, 0], fetch: async () => { loads++; return new Response('pakcage'); } })).rejects.toThrow('checksum');
  expect(loads).toBe(2);
});

test('a file of the visitor is checked', async () => {
  const of = await one();
  expect(await notInstaller(of, new Blob(['package']))).toBeNull();
  expect(await notInstaller(of, new Blob(['pack']))).toBe('This is not Adventurer5MPro-A.tgz: it has 4 bytes, the package has 7.');
  expect(await notInstaller(of, new Blob(['pakcage']))).toContain('but not its content');
});
