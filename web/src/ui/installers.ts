// Ready-made sticks: a package that this page loads, or that the visitor has
// loaded, goes on the stick in one step. In the tab "USB stick" and in the
// start panel.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type Installer, INSTALLERS, loadInstaller, notInstaller } from '../disk/installers';
import { button } from './controls';
import { asStickFile, type StickControl } from './stick';

type Step =
  | { at: 'load'; of: Installer; done: number; trouble: string | null }
  /** The visitor has to bring it. */
  | { at: 'file'; of: Installer; problem: string | null }
  | { at: 'work'; of: Installer }
  | { at: 'failed'; of: Installer; why: string };

export interface InstallersDeps {
  load: typeof loadInstaller;
  check: typeof notInstaller;
  /** The browser's own download, where no page may load the file. */
  save(link: string): void;
}

/** In a tab of its own, which closes when the download starts: leaving this one would end a printer. */
const save = (link: string) => Object.assign(document.createElement('a'), { href: link, target: '_blank', rel: 'noreferrer' }).click();

const mega = (n: number) => Math.round(n / 1e6);

export class Installers {
  step: Step | null = null;
  private task: AbortController | null = null;
  private readonly draws: (() => void)[] = [];

  constructor(private readonly stick: Pick<StickControl, 'install' | 'store'>, private readonly deps: InstallersDeps = { load: loadInstaller, check: notInstaller, save }) {}

  /** The visitor wants this one. */
  async choose(of: Installer): Promise<void> {
    this.task?.abort();
    const mine = this.task = new AbortController();
    const show = (step: Step | null) => {
      if (this.task === mine) this.set(step);
    };
    show({ at: 'work', of });
    // It may be on the stick already.
    const there = this.stick.store?.content(of.name);
    if (there && await this.deps.check(of, there) === null) {
      if (this.task === mine) await this.put(of, there);
      return;
    }
    if (of.url === null) {
      if (this.task === mine && of.link !== undefined) this.deps.save(of.link);
      return show({ at: 'file', of, problem: null });
    }
    let [done, trouble] = [0, null as string | null];
    const update = () => show({ at: 'load', of, done, trouble });
    update();
    try {
      const data = await this.deps.load(of, {
        signal: mine.signal,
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
      show({ at: 'failed', of, why: e instanceof Error ? e.message : String(e) });
    }
  }

  /** The visitor's own copy, whatever its name. */
  async take(of: Installer, file: Blob): Promise<void> {
    const mine = this.task = new AbortController();
    this.set({ at: 'work', of });
    const problem = await this.deps.check(of, file);
    if (this.task !== mine) return;
    if (problem !== null) this.set({ at: 'file', of, problem });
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
    // Its question and what became of it stand with the stick.
    this.set(null);
    await done;
    if (this.task === task) this.task = null;
  }

  private set(step: Step | null): void {
    this.step = step;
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
    const buttons = INSTALLERS.map((of) => button(of.label, () => void this.choose(of)));
    for (const [i, { size }] of INSTALLERS.entries()) buttons[i]!.title = `Update package, ${mega(size)} MB`;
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
    root.append(row, text, bar, more);
    const draw = () => {
      const s = this.step;
      for (const [i, b] of buttons.entries()) b.disabled = s?.at === 'load' || s?.at === 'work' || (s?.at === 'file' && s.of === INSTALLERS[i]);
      const said = s === null ? '' : s.at === 'work' ? `Checking ${s.of.label}.`
        : s.at === 'load' ? s.trouble ?? `Loading ${s.of.label}, ${mega(s.of.size)} MB.`
          : s.at === 'failed' ? s.why
            : s.problem ?? `Your browser downloads ${s.of.label}, ${mega(s.of.size)} MB: GitHub lets no page load it. When it is done, choose the file here.`;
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
        link.textContent = 'Download again';
      }
      again.hidden = s?.at !== 'failed';
    };
    this.draws.push(draw);
    draw();
    return root;
  }
}
