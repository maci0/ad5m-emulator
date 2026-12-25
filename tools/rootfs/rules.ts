// Which component a path belongs to, by the rules of manifest.tsv.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { byText } from '../image/fsmap.ts';
import { globPattern, isGlob } from '../image/glob.ts';

export interface Source {
  url: string;
  sha256?: string;
  file?: string;
  path?: string;
  commit?: string;
}

/** An entry of components.json. */
export interface Component {
  version: string;
  spdx: string;
  source: Source;
  licence_texts?: string;
  licence_dir?: string;
  contains?: readonly string[];
  built_from?: readonly string[];
  buildroot_patches?: readonly string[];
}

/** An exact path wins over a glob, then the first glob wins. */
export class Rules {
  private readonly exact = new Map<string, string>();
  private readonly globs: { glob: string; pattern: RegExp; component: string }[] = [];
  private readonly used = new Set<string>();

  constructor(rows: Iterable<readonly [path: string, component: string]>) {
    for (const [path, component] of rows) {
      if (isGlob(path)) this.globs.push({ glob: path, pattern: globPattern(path), component });
      else this.exact.set(path, component);
    }
  }

  find(path: string): string | undefined {
    const exact = this.exact.get(path);
    const glob = exact === undefined ? this.globs.find((g) => g.pattern.test(path)) : undefined;
    const component = exact ?? glob?.component;
    if (component !== undefined) this.used.add(glob?.glob ?? path);
    return component;
  }

  unused(): string[] {
    return [...this.exact.keys(), ...this.globs.map((g) => g.glob)].filter((p) => !this.used.has(p));
  }
}

/** Every path below `root`, sorted. Links are listed, not followed. */
export function walk(root: string): string[] {
  const found: string[] = [];
  const visit = (below: string): void => {
    for (const e of readdirSync(join(root, below), { withFileTypes: true })) {
      const rel = below ? `${below}/${e.name}` : e.name;
      found.push(rel);
      if (e.isDirectory()) visit(rel);
    }
  };
  visit('');
  return found.sort(byText);
}
