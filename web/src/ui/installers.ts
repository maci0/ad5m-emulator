// Ready-made sticks: a package that this page loads, or that the visitor has
// loaded, goes on the stick in one step. In the tab "USB stick" and in the
// start panel. Forge-X is kept in the browser too, and can be deleted here.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type Installer, INSTALLERS, loadInstaller, notInstaller } from '../disk/installers';
import { openPackageStore, type PackageStore, WHOLE } from '../disk/package-store';
import { button } from './controls';
import { asStickFile, type StickControl } from './stick';

type Step =
  | { at: 'load'; of: Installer; done: number; trouble: string | null }
  /** The visitor has to bring it. `missed`: why the page could not, and then no download of the browser has begun. */
  | { at: 'file'; of: Installer; problem: string | null; missed: string | null }
  | { at: 'work'; of: Installer }
  | { at: 'failed'; of: Installer; why: string };

export interface InstallersDeps {
  load: typeof loadInstaller;
  check: typeof notInstaller;
  /** The browser's own download, where no page may load the file. */
  save(link: string): void;
  /** Where whole packages are kept, or null if this browser keeps nothing. */
  store(): Promise<PackageStore | null>;
  /** Bytes that this browser still takes. 0 if it does not say. */
  room(): Promise<number>;
  online(): boolean;
}

/** In a tab of its own, which closes when the download starts: leaving this one would end a printer. */
const save = (link: string) => Object.assign(document.createElement('a'), { href: link, target: '_blank', rel: 'noreferrer' }).click();

async function room(): Promise<number> {
  try {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    return quota - usage;
  } catch {
    return 0;
  }
}

const BROWSER: InstallersDeps = {
  load: loadInstaller, check: notInstaller, save, store: () => openPackageStore(WHOLE), room, online: () => navigator.onLine,
};

/**
 * A package is kept only if this much is free. The stick has a copy of its own, and an install of Forge-X writes about
 * 1 GB to the printer's disk: both go first.
 */
const ROOM = 1.5e9;

const mega = (n: number) => Math.round(n / 1e6);
const anchor = (text: string, href: string) => Object.assign(document.createElement('a'), { textContent: text, href, target: '_blank', rel: 'noreferrer' });

/** What a visitor should know of a package that is neither FlashForge's nor ours. That is Forge-X alone. */
function about({ label, by, size, url, keep }: Installer): HTMLElement {
  const p = document.createElement('p');
  p.className = 'installers-text';
  const project = 'https://github.com/DrA1ex/ff5m';
  p.append(
    `${label}, ${mega(size)} MB, is by ${by}, not by us. `,
    // Not if the program on this computer loads it from the release.
    keep && url !== null ? 'This site has an unchanged copy of its release, by permission of its author. ' : '',
    'It is under GPL-3.0, but some programs in it are closed source (', anchor('LICENSE-BINARIES.md', `${project}/blob/1.4.2/LICENSE-BINARIES.md`),
    '), and a few files are FlashForge\'s. ', anchor('Project', project), ', ', anchor('licences and source code', './licences.html#forge-x'), '.',
  );
  return p;
}

export class Installers {
  step: Step | null = null;
  private task: AbortController | null = null;
  private readonly draws: (() => void)[] = [];
  private readonly store: Promise<PackageStore | null>;
  /** Those that this browser keeps. */
  private readonly kept = new Set<Installer>();

  constructor(
    private readonly stick: Pick<StickControl, 'install' | 'store'>,
    private readonly deps: InstallersDeps = BROWSER,
    private readonly list: readonly Installer[] = INSTALLERS,
  ) {
    this.store = deps.store();
    void this.look();
  }

  /** The visitor wants this one. */
  async choose(of: Installer): Promise<void> {
    this.task?.abort();
    const mine = this.task = new AbortController();
    const show = (step: Step | null) => {
      if (this.task === mine) this.set(step);
    };
    show({ at: 'work', of });
    const there = await this.have(of);
    if (this.task !== mine) return;
    if (there) return this.put(of, there);
    const online = this.deps.online();
    if (of.url === null) {
      if (online && of.link !== undefined) this.deps.save(of.link);
      return show({ at: 'file', of, problem: null, missed: online ? null : 'This browser is offline.' });
    }
    let [done, trouble] = [0, null as string | null];
    const update = () => show({ at: 'load', of, done, trouble });
    update();
    try {
      const data = await this.deps.load(of, {
        signal: mine.signal,
        // One try tells it. A server on this computer may be there all the same.
        ...(!online && { retryAfterMs: [] }),
        onProgress: (n) => {
          if (mega(n) === mega(done)) return;
          done = n;
          update();
        },
        onTrouble: (text) => {
          trouble = text;
          update();
        },
      });
      if (this.task === mine) await this.put(of, data);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      show(of.link === undefined ? { at: 'failed', of, why } : { at: 'file', of, problem: null, missed: why });
    }
  }

  /** The right package from the stick or from what this browser keeps. */
  private async have(of: Installer): Promise<Blob | null> {
    const there = this.stick.store?.content(of.name);
    if (there && await this.deps.check(of, there) === null) return there;
    const store = of.keep ? await this.store : null;
    if (!store) return null;
    try {
      const data = await store.get(of.sha256);
      const kept = data && new Blob([new Uint8Array(data)]);
      if (kept && await this.deps.check(of, kept) === null) return kept;
      await this.forget(of);
    } catch {
      // As if it was not kept.
    }
    return null;
  }

  private async look(): Promise<void> {
    const there = new Set(await (await this.store)?.list().catch(() => []));
    for (const of of this.list) if (of.keep && there.has(of.sha256)) this.kept.add(of);
    if (this.kept.size > 0) this.draw();
  }

  /** For the next time. Without it the package is only loaded again. */
  private async keep(of: Installer, data: Blob): Promise<void> {
    const store = of.keep && !this.kept.has(of) ? await this.store : null;
    if (!store || await this.deps.room() < ROOM) return;
    try {
      await store.put(of.sha256, new Uint8Array(await data.arrayBuffer()));
    } catch {
      return;
    }
    this.kept.add(of);
    this.draw();
  }

  /** Frees its room in this browser. What is on the stick stays. */
  async forget(of: Installer): Promise<void> {
    await (await this.store)?.remove([of.sha256]);
    this.kept.delete(of);
    this.draw();
  }

  /** The visitor's own copy, whatever its name. */
  async take(of: Installer, file: Blob): Promise<void> {
    const mine = this.task = new AbortController();
    const missed = this.step?.at === 'file' ? this.step.missed : null;
    this.set({ at: 'work', of });
    const problem = await this.deps.check(of, file);
    if (this.task !== mine) return;
    if (problem !== null) this.set({ at: 'file', of, problem, missed });
    else await this.put(of, file);
  }

  cancel(): void {
    this.task?.abort();
    this.task = null;
    this.set(null);
  }

  private async put(of: Installer, data: Blob): Promise<void> {
    const { task } = this;
    // The printer takes the newest package.
    const done = this.stick.install({ name: of.name, data, modified: new Date() });
    void this.keep(of, data);
    // Its question and what became of it stand with the stick.
    this.set(null);
    await done;
    if (this.task === task) this.task = null;
  }

  private set(step: Step | null): void {
    this.step = step;
    this.draw();
  }

  private draw(): void {
    for (const draw of this.draws) draw();
  }

  view(): HTMLElement {
    const root = document.createElement('div');
    root.className = 'installers';
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', 'Ready-made sticks');
    const name = document.createElement('span');
    name.className = 'installers-name';
    name.textContent = 'Put on the stick';
    const row = document.createElement('div');
    row.className = 'installers-row';
    const buttons = this.list.map((of) => button(of.label, () => void this.choose(of)));
    for (const [i, { size }] of this.list.entries()) buttons[i]!.title = `Update package, ${mega(size)} MB`;
    // Below the name together, not one by one.
    const all = document.createElement('div');
    all.className = 'installers-row';
    all.append(...buttons);
    row.append(name, all);
    const text = document.createElement('p');
    text.className = 'installers-text';
    text.setAttribute('role', 'status');
    const bar = document.createElement('progress');
    const link = Object.assign(document.createElement('a'), { target: '_blank', rel: 'noreferrer' });
    const pick = document.createElement('input');
    pick.type = 'file';
    pick.accept = '.tgz,.gz';
    pick.addEventListener('change', () => {
      const [file] = pick.files ?? [];
      pick.value = '';
      if (file && this.step) void this.take(this.step.of, asStickFile(file).data);
    });
    const choose = button('Choose the downloaded file', () => pick.click());
    const again = button('Try again', () => this.step && void this.choose(this.step.of));
    const cancel = button('Cancel', () => this.cancel());
    const more = document.createElement('div');
    more.className = 'installers-row';
    more.append(link, choose, again, cancel);
    const kept = this.list.flatMap((of, i) => {
      if (!of.keep) return [];
      const line = document.createElement('div');
      line.className = 'installers-row';
      const what = document.createElement('span');
      what.className = 'installers-text';
      what.textContent = `This browser keeps ${of.label}, ${mega(of.size)} MB: the next time needs no download.`;
      line.append(what, button('Delete the kept package', () => {
        buttons[i]!.focus();
        void this.forget(of);
      }));
      return [{ of, line }];
    });
    root.append(row, text, bar, more, ...kept.map((k) => k.line), ...this.list.filter((of) => of.by !== undefined).map(about));
    const draw = () => {
      const s = this.step;
      for (const [i, b] of buttons.entries()) b.disabled = s?.at === 'load' || s?.at === 'work' || (s?.at === 'file' && s.of === this.list[i]);
      const said = s === null ? '' : s.at === 'work' ? `Checking ${s.of.label}.`
        : s.at === 'load' ? s.trouble ?? `Loading ${s.of.label}, ${mega(s.of.size)} MB.`
          : s.at === 'failed' ? s.why
            : s.problem ?? (s.missed !== null ? `${s.missed} Download ${s.of.label} from its release at GitHub, then choose the file here.`
              : `Your browser downloads ${s.of.label}, ${mega(s.of.size)} MB: GitHub lets no page load it. When it is done, choose the file here.`);
      if (text.textContent !== said) text.textContent = said;
      text.hidden = said === '';
      bar.hidden = s?.at !== 'load';
      if (s?.at === 'load') {
        bar.max = s.of.size;
        bar.value = s.done;
        bar.setAttribute('aria-label', `Loading ${s.of.label}`);
      }
      more.hidden = s === null || s.at === 'work';
      link.hidden = choose.hidden = s?.at !== 'file';
      if (s?.at === 'file' && s.of.link !== undefined) {
        link.href = s.of.link;
        link.textContent = s.missed === null ? 'Download again' : 'Download it from GitHub';
      }
      again.hidden = s?.at !== 'failed' && !(s?.at === 'file' && s.missed !== null);
      for (const { of, line } of kept) line.hidden = !this.kept.has(of);
    };
    this.draws.push(draw);
    draw();
    return root;
  }
}
