// A fake GitHub and a fake clone: each refusal, and what is changed in which order.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Call, check, publish, type Release } from './publish-release.ts';

const [LIVE, COMMIT, LIST, OTHER] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(40)) as [string, string, string, string];
const sha = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex');

let out: string;
let release: Release;
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), 'ad5m-publish-'));
  writeFileSync(join(out, 'program'), 'p');
  writeFileSync(join(out, 'SHA256SUMS'), `${sha('p')}  program\n`);
  release = { tag: 'v1.2.0', out, clone: '/clone', commit: COMMIT, run: '5' };
});
afterEach(() => rmSync(out, { recursive: true, force: true }));

function world() {
  const sums = `${sha('p')}  program\n`;
  return {
    origin: 'https://github.com/maci0/ad5m-emulator.git', status: '', head: LIST, version: '1.2.0',
    parents: { [LIST]: COMMIT, [COMMIT]: LIVE } as Record<string, string>,
    refs: { 'refs/heads/main': LIVE } as Record<string, string>,
    releases: [{ tag: 'v1.1.0', id: '1', draft: false }, { tag: 'v1.2.0', id: '77', draft: true }],
    latest: 'v1.1.0 1',
    trial: { conclusion: 'success', displayTitle: 'Trial of the program with draft 77', headSha: LIST },
    assets: [`program sha256:${sha('p')} 1 uploaded`, `SHA256SUMS sha256:${sha(sums)} ${sums.length} uploaded`],
    /** The command that fails, by its beginning. */
    fails: '',
    changes: [] as string[],
  };
}
type World = ReturnType<typeof world>;

/** Knows only the commands that the script may use, and throws for any other. */
const fake = (w: World): Call => (...cmd) => {
  const line = cmd.join(' ').replace('git -C /clone ', 'git ');
  if (w.fails && line.startsWith(w.fails)) throw new Error('refused by GitHub');
  const last = cmd.at(-1)!;
  if (line === 'git remote get-url origin') return w.origin;
  if (line === 'git status --porcelain') return w.status;
  if (line === 'git rev-parse refs/heads/main') return w.head;
  if (/^git rev-parse \w{40}\^@$/.test(line)) return w.parents[last.slice(0, 40)] ?? '';
  if (line === `git show ${COMMIT}:tools/package.json`) return JSON.stringify({ version: w.version });
  if (line.startsWith('git ls-remote https://github.com/maci0/ad5m-emulator refs/')) return w.refs[last] ? `${w.refs[last]}\t${last}` : '';
  if (line.startsWith('gh api --paginate repos/maci0/ad5m-emulator/releases?')) return w.releases.map((r) => `${r.tag} ${r.id} ${r.draft}`).join('\n');
  if (line.startsWith('gh api --paginate repos/maci0/ad5m-emulator/releases/77/assets?')) return w.assets.join('\n');
  if (line.startsWith('gh run view 5 --repo maci0/ad5m-emulator ')) return JSON.stringify(w.trial);
  if (line.startsWith('gh api repos/maci0/ad5m-emulator/releases/latest ')) return w.latest;
  const pushed = /^git push --quiet origin (\w{40}):(refs\/\S+)$/.exec(line);
  if (pushed) {
    w.refs[pushed[2]!] = pushed[1]!;
  } else if (line === 'gh api --method PATCH repos/maci0/ad5m-emulator/releases/77 -F draft=false -f make_latest=true --silent') {
    w.latest = 'v1.2.0 77';
  } else {
    throw new Error(`unknown command: ${line}`);
  }
  w.changes.push(line);
  return '';
};

test('tag, release and main become public in this order, and looking changes nothing', () => {
  const w = world();
  const found = check(release, fake(w));
  expect(found).toEqual({ id: '77', head: LIST });
  expect(w.changes).toEqual([]);
  publish(release, found, fake(w), () => {});
  expect(w.changes).toEqual([
    `git push --quiet origin ${COMMIT}:refs/tags/v1.2.0`,
    'gh api --method PATCH repos/maci0/ad5m-emulator/releases/77 -F draft=false -f make_latest=true --silent',
    `git push --quiet origin ${LIST}:refs/heads/main`,
  ]);
  // Started again, it refuses.
  expect(() => check(release, fake(w))).toThrow();
});

test('a release without packs has no commit for the list', () => {
  const w = world();
  w.head = w.trial.headSha = COMMIT;
  expect(check(release, fake(w)).head).toBe(COMMIT);
});

const refusals: [string, (w: World) => void, string][] = [
  ['another repository', (w) => { w.origin = 'https://github.com/x/y'; }, 'origin of the clone'],
  ['changes that are not committed', (w) => { w.status = ' M README.md'; }, 'git status'],
  ['a public main that went on', (w) => { w.refs['refs/heads/main'] = OTHER; }, `the parent of ${COMMIT}`],
  ['a main that is not on COMMIT', (w) => { w.parents[LIST] = OTHER; }, 'the parent of main in the clone'],
  ['a merge as main', (w) => { w.parents[LIST] = `${COMMIT}\n${OTHER}`; }, 'the parent of main in the clone'],
  ['another version', (w) => { w.version = '1.1.0'; }, `the version of ${COMMIT}`],
  ['a tag that is there', (w) => { w.refs['refs/tags/v1.2.0'] = COMMIT; }, 'the public tag v1.2.0'],
  ['no draft', (w) => { w.releases.pop(); }, 'has 0 releases named v1.2.0'],
  ['two drafts', (w) => { w.releases.push({ tag: 'v1.2.0', id: '78', draft: true }); }, 'has 2 releases named v1.2.0'],
  ['a release that is public', (w) => { w.releases[1]!.draft = false; }, 'as a draft'],
  ['a red trial', (w) => { w.trial.conclusion = 'failure'; }, 'the result of run 5'],
  ['a trial that still runs', (w) => { w.trial.conclusion = ''; }, 'the result of run 5'],
  ['a trial with another draft', (w) => { w.trial.displayTitle = 'Trial of the program with draft 76'; }, 'the name of run 5'],
  ['a trial of another commit', (w) => { w.trial.headSha = COMMIT; }, 'the commit of run 5'],
  ['another file in the draft', (w) => { w.assets[0] = `program sha256:${sha('q')} 1 uploaded`; }, 'program in the draft'],
  ['an upload that broke off', (w) => { w.assets[0] = w.assets[0]!.replace('uploaded', 'starter'); }, 'program in the draft'],
  ['a file that the draft lacks', (w) => { w.assets.pop(); }, 'SHA256SUMS in the draft'],
  ['a file more in the draft', (w) => { w.assets.push('x sha256:0 1 uploaded'); }, 'files that'],
  ['no answer from GitHub', (w) => { w.fails = 'git ls-remote'; }, 'refused by GitHub'],
];
for (const [what, change, message] of refusals) {
  test(`refuses ${what}`, () => {
    const w = world();
    change(w);
    expect(() => check(release, fake(w))).toThrow(message);
    expect(w.changes).toEqual([]);
  });
}

test('refuses files that do not fit their SHA256SUMS', () => {
  writeFileSync(join(out, 'program'), 'q');
  expect(() => check(release, fake(world()))).toThrow('SHA256SUMS does not fit');
  writeFileSync(join(out, 'program'), 'p');
  mkdirSync(join(out, 'dir'));
  expect(() => check(release, fake(world()))).toThrow('is no file');
});

test('refuses names that are none', () => {
  for (const [change, message] of [[{ tag: 'machine-5' }, 'vX.Y.Z'], [{ commit: 'abc' }, '40 digits'], [{ run: '../1' }, 'a number']] as const) {
    expect(() => check({ ...release, ...change }, () => { throw new Error('asked'); })).toThrow(message);
  }
});

test('a step that fails stops the rest and says what is done', () => {
  const w = world();
  const found = check(release, fake(w));
  w.fails = 'gh api --method PATCH';
  expect(() => publish(release, found, fake(w), () => {})).toThrow(/refused by GitHub\nDone: push the tag v1\.2\.0 .*\nNot sure: publish the draft 77 .*\nNot done: push main /);
  expect(w.changes).toEqual([`git push --quiet origin ${COMMIT}:refs/tags/v1.2.0`]);
});
