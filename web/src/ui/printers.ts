// Which pack a printer in this browser was made with. Its changes are blocks
// over that base and would destroy the file systems of any other, so it goes on
// with the same one after a new release, or not at all.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type KnownPack, knownPacks } from '../disk/published';
import { recipeId } from '../disk/recipe-disk';
import type { DiskRecipe } from '../disk/resolver';
import { fetchBytes } from '../fetch-bytes';
import type { StoredDisk } from '../vm/disk-store';

/**
 * null: the visitor has to choose the own image again. `gone`: this site no
 * longer has the pack. `later`: this page does not know it, and the site has
 * another version of the page by now. `unread`: not known yet, or the recipes
 * did not come. `newer`: see StoredDisk; whatever its pack is.
 */
export type Base = KnownPack | 'gone' | 'later' | 'unread' | 'newer' | null;

export interface Printer extends StoredDisk { base: Base }

export const isPack = (b: Base): b is KnownPack => typeof b === 'object' && b !== null;

/** The pack tells the version that a damaged note does not. */
export const withBase = (d: StoredDisk, base: Base): Printer => ({ ...d, version: d.version ?? (isPack(base) ? base.version : null), base: d.newer ? 'newer' : base });

async function loadId(p: KnownPack): Promise<string> {
  const data = await fetchBytes(new URL(p.recipeUrl, document.baseURI).href, { what: "The list of the firmware's parts", ...p.recipe });
  return recipeId(JSON.parse(new TextDecoder().decode(data)) as DiskRecipe);
}

const scriptOf = (page: Document): string | null => page.querySelector('script[type="module"][src]')?.getAttribute('src') ?? null;

/** The site was updated after this page was opened: its page has another script. false without an answer. */
async function siteUpdated(): Promise<boolean> {
  const own = scriptOf(document);
  try {
    const answer = await fetch(new URL('.', document.baseURI), { cache: 'no-cache', signal: AbortSignal.timeout(10_000) });
    const now = answer.ok ? scriptOf(new DOMParser().parseFromString(await answer.text(), 'text/html')) : null;
    return own !== null && now !== null && now !== own;
  } catch {
    return false;
  }
}

export class PackFinder {
  private readonly ids = new Map<string, Promise<string>>();
  private readonly found = new Map<string, Base>();

  constructor(
    readonly known: readonly KnownPack[] = knownPacks(), private readonly load: (p: KnownPack) => Promise<string> = loadId,
    /** Asked each time: a tab can stay open for days. */
    readonly updated: () => Promise<boolean> = siteUpdated,
  ) {}

  /** The answer that needs no network. */
  now(d: Pick<StoredDisk, 'id' | 'version' | 'recipe' | 'unnoted'>): Base {
    if (d.unnoted) return this.found.get(d.id) ?? 'unread';
    if (d.version === null) return null;
    if (d.recipe !== null) return this.known.find((p) => p.name === d.recipe) ?? 'unread';
    return this.found.get(d.id) ?? 'unread';
  }

  /** A disk without a note of its recipe is compared with every recipe of its version, and without any note with all. */
  async find(d: Pick<StoredDisk, 'id' | 'version' | 'recipe' | 'unnoted'>): Promise<Base> {
    const known = this.now(d);
    if (known !== 'unread') return known;
    if (d.recipe !== null && !d.unnoted) return await this.updated() ? 'later' : 'gone';
    const all = this.known.filter((p) => d.unnoted || p.version === d.version);
    const ids = await Promise.allSettled(all.map((p) => {
      let id = this.ids.get(p.name);
      if (!id) {
        this.ids.set(p.name, id = this.load(p));
        id.catch(() => this.ids.delete(p.name));
      }
      return id;
    }));
    const at = ids.findIndex((r) => r.status === 'fulfilled' && r.value === d.id);
    if (at < 0 && ids.some((r) => r.status === 'rejected')) return 'unread';
    if (at < 0 && await this.updated()) return 'later';
    const base = all[at] ?? (d.unnoted ? null : 'gone');
    this.found.set(d.id, base);
    return base;
  }
}

/** The printer that was used last, of those that this page can start. */
export function lastUsed(printers: readonly Printer[], version?: string): Printer | null {
  const all = printers.filter((p) => (p.base === null || isPack(p.base)) && (version === undefined || p.version === version));
  return all.reduce<Printer | null>((a, p) => (a && a.used >= p.used ? a : p), null);
}
