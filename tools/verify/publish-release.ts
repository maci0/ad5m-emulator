#!/usr/bin/env bun
// Publishes a release that lies on GitHub as a draft: pushes the tag, publishes
// the draft as the latest release, then pushes main. Without --go it only looks.
// Before the first change everything has to be as expected, and it stops at the
// first thing that is not. It never replaces or deletes a file, tag or release,
// and never forces a push.
//
// Usage: bun tools/verify/publish-release.ts vX.Y.Z OUT --clone CLONE --commit COMMIT --run RUN [--go]
//
//   OUT              the files of the release, as stage-program.ts wrote them
//   --clone CLONE    a clone of the public repository. Its main is what gets public:
//                    COMMIT, or one commit on top of it with the list of the packs
//   --commit COMMIT  the commit that the tag names. Its parent is the public main
//   --run RUN        the id of the run of bundles.yml for the main of CLONE with this draft
//
// Needs git and gh with the right to write to the public repository.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const REPO = 'maci0/ad5m-emulator';
const URL = `https://github.com/${REPO}`;
const RUN_MS = 5 * 60_000;

/** Runs a command and returns what it prints, without the last line end. Throws if it fails. */
export type Call = (...cmd: string[]) => string;
const call: Call = (...cmd) => {
  const r = Bun.spawnSync(cmd, { timeout: RUN_MS });
  if (!r.success) throw new Error(`${cmd.join(' ')}: ${r.stderr.toString().trim() || r.signalCode || r.exitCode}`);
  return r.stdout.toString().trimEnd();
};

export interface Release {
  tag: string;
  out: string;
  clone: string;
  commit: string;
  run: string;
}

function must(what: string, is: string, want: string): void {
  if (is !== want) throw new Error(`${what} is ${is || 'not there'}, expected ${want || 'nothing'}`);
}
const remote = (run: Call, ref: string): string => run('git', 'ls-remote', URL, ref).split('\t')[0]!;

/** SHA-256 and size by name of all files of `out`. Throws unless its SHA256SUMS lists exactly the others. */
export function localFiles(out: string): Map<string, string> {
  const files = new Map(readdirSync(out).map((name) => {
    const path = join(out, name);
    if (!statSync(path).isFile()) throw new Error(`${path} is no file`);
    const data = readFileSync(path);
    return [name, `${createHash('sha256').update(data).digest('hex')} ${data.length}`] as const;
  }));
  if (!files.has('SHA256SUMS')) throw new Error(`${out} has no SHA256SUMS`);
  const want = [...files].filter(([name]) => name !== 'SHA256SUMS').map(([name, is]) => `${is.split(' ')[0]}  ${name}`).sort();
  const lines = readFileSync(join(out, 'SHA256SUMS'), 'utf8').split('\n').filter(Boolean).sort();
  if (lines.join('\n') !== want.join('\n')) throw new Error(`SHA256SUMS does not fit the files of ${out}`);
  return files;
}

/** Throws unless everything is as expected. Changes nothing. Returns the id of the draft and the commit for main. */
export function check({ tag, out, clone, commit, run: trial }: Release, run: Call): { id: string; head: string } {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`${tag} is no release: vX.Y.Z`);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('--commit needs all 40 digits');
  if (!/^\d+$/.test(trial)) throw new Error('--run is the id of a run, a number');
  const git = (...args: string[]) => run('git', '-C', clone, ...args);

  must('origin of the clone', git('remote', 'get-url', 'origin').replace(/\.git$/, ''), URL);
  must('what git status says in the clone', git('status', '--porcelain'), '');
  const live = remote(run, 'refs/heads/main');
  const head = git('rev-parse', 'refs/heads/main');
  if (head !== commit) must('the parent of main in the clone', git('rev-parse', `${head}^@`), commit);
  must(`the parent of ${commit}`, git('rev-parse', `${commit}^@`), live);
  must(`the version of ${commit}`, `v${(JSON.parse(git('show', `${commit}:tools/package.json`)) as { version: string }).version}`, tag);
  must(`the public tag ${tag}`, remote(run, `refs/tags/${tag}`), '');

  // A draft has no address by its tag, and two can have the same.
  const found = run('gh', 'api', '--paginate', `repos/${REPO}/releases?per_page=100`, '--jq', '.[] | "\\(.tag_name) \\(.id) \\(.draft)"')
    .split('\n').map((line) => line.split(' ')).filter(([name]) => name === tag);
  if (found.length !== 1) throw new Error(`GitHub has ${found.length} releases named ${tag}, not one draft`);
  const [, id, draft] = found[0] as [string, string, string];
  must(`the release ${tag} as a draft`, draft, 'true');

  const facts = JSON.parse(run('gh', 'run', 'view', trial, '--repo', REPO, '--json', 'conclusion,displayTitle,headSha')) as { conclusion: string; displayTitle: string; headSha: string };
  must(`the result of run ${trial}`, facts.conclusion, 'success');
  // run-name in .github/workflows/bundles.yml.
  must(`the name of run ${trial}`, facts.displayTitle, `Trial of the program with draft ${id}`);
  must(`the commit of run ${trial}`, facts.headSha, head);

  const mine = localFiles(out);
  const theirs = new Map(run('gh', 'api', '--paginate', `repos/${REPO}/releases/${id}/assets?per_page=100`, '--jq', '.[] | "\\(.name) \\(.digest) \\(.size) \\(.state)"')
    .split('\n').filter(Boolean).map((line) => line.split(' ')).map(([name, digest, size, state]) => [name!, `${digest} ${size} ${state}`]));
  for (const [name, is] of mine) must(`${name} in the draft`, theirs.get(name) ?? '', `sha256:${is} uploaded`);
  const more = [...theirs.keys()].filter((name) => !mine.has(name));
  if (more.length > 0) throw new Error(`the draft has files that ${out} lacks: ${more.join(', ')}`);
  return { id, head };
}

/** Changes three things on GitHub, in this order, and looks after each. */
export function publish({ tag, clone, commit }: Release, { id, head }: { id: string; head: string }, run: Call, tell: (text: string) => void = console.log): void {
  const steps: [string, () => void][] = [
    [`push the tag ${tag} at ${commit}`, () => {
      run('git', '-C', clone, 'push', '--quiet', 'origin', `${commit}:refs/tags/${tag}`);
      must(`the public tag ${tag}`, remote(run, `refs/tags/${tag}`), commit);
    }],
    [`publish the draft ${id} as the latest release`, () => {
      run('gh', 'api', '--method', 'PATCH', `repos/${REPO}/releases/${id}`, '-F', 'draft=false', '-f', 'make_latest=true', '--silent');
      must('the latest release', run('gh', 'api', `repos/${REPO}/releases/latest`, '--jq', '"\\(.tag_name) \\(.id)"'), `${tag} ${id}`);
    }],
    [`push main at ${head}`, () => {
      run('git', '-C', clone, 'push', '--quiet', 'origin', `${head}:refs/heads/main`);
      must('the public main', remote(run, 'refs/heads/main'), head);
    }],
  ];
  for (const [i, [what, act]] of steps.entries()) {
    try {
      act();
    } catch (e) {
      throw new Error(`${e instanceof Error ? e.message : String(e)}\nDone: ${steps.slice(0, i).map(([t]) => t).join('; ') || 'nothing'}.\nNot sure: ${what}.\nNot done: ${steps.slice(i + 1).map(([t]) => t).join('; ') || 'nothing'}.\nLook at GitHub and do the rest by hand; a second start refuses a tag that is there.`);
    }
    tell(`done: ${what}`);
  }
}

if (import.meta.main) {
  try {
    const text = { type: 'string' } as const;
    const { values: v, positionals: [tag, out, ...more] } = parseArgs({ allowPositionals: true, options: { clone: text, commit: text, run: text, go: { type: 'boolean' } } });
    if (!tag || !out || more.length > 0 || !v.clone || !v.commit || !v.run) throw new Error('usage: publish-release.ts vX.Y.Z OUT --clone CLONE --commit COMMIT --run RUN [--go]');
    const release = { tag, out, clone: v.clone, commit: v.commit, run: v.run };
    const found = check(release, call);
    console.log(`All as expected: ${tag} at ${release.commit}, draft ${found.id}, main at ${found.head}.`);
    if (v.go) publish(release, found, call);
    else console.log('Nothing was changed. --go publishes.');
  } catch (e) {
    console.error(`[publish] FAIL ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
