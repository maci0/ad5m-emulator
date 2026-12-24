// The files on the visitor's USB stick, as a tab beside the printer. Names on
// the stick are untrusted text and are only ever set as text.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type FatVolume, readFat32 } from '../disk/fat32';
import { listOf, type StickEntry, type StickStore } from '../disk/stick-store';
import { STICK_BYTES, type UsbImage } from '../disk/usb-stick';
import { make, section } from '../panels/dom';
import type { Panel } from '../panels/panel';
import { button } from './controls';
import { asStickFile, EMPTY, showQuestion, type StickControl } from './stick';
import './stick-files.css';

export const bytesText = (n: number): string => {
  for (const [unit, size] of [['GB', 1e9], ['MB', 1e6], ['kB', 1e3]] as const) if (n >= size * 0.9995) return `${(n / size).toFixed(n < size * 9.95 ? 1 : 0)}\u00a0${unit}`;
  return n === 1 ? '1\u00a0byte' : `${n}\u00a0bytes`;
};
const day = (ms: number): string => (ms === 0 ? '' : new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }));
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
/** A finger drops nothing. */
const drop = (): string => (matchMedia('(any-pointer: fine)').matches ? 'Drop files or folders here.' : '');
/** The whole cell takes the finger, not only the box in it. */
const cellOf = (box: HTMLInputElement): HTMLElement => make('label', '', box);

/** Something with files in it: the stick of the page, or a whole image. */
interface Shelf { entries: readonly StickEntry[]; content(path: string): Promise<Blob | null> }

export class StickFiles implements Panel {
  readonly id = 'stick';
  readonly title = 'USB stick';
  private readonly root = section('USB stick', null);
  private readonly toggle: HTMLButtonElement;
  private readonly restart: HTMLButtonElement;
  private readonly status = make('p', 'inst-small');
  private readonly question = make('div', 'question');
  private readonly way = make('nav', 'files-way');
  private readonly actions = make('div', 'files-actions');
  private readonly form = make('form', 'files-form');
  private readonly field = make('input');
  private readonly fieldName = make('span');
  private readonly rows = make('tbody');
  private readonly table: HTMLTableElement;
  private readonly none = make('p', 'inst-small files-none');
  private readonly room = make('p', 'inst-small');
  private readonly picks = { files: make('input'), folder: make('input') };
  private readonly all = make('input');
  private readonly chosen = new Set<string>();
  private readonly buttons: Record<'files' | 'folder' | 'make' | 'rename' | 'load' | 'remove' | 'empty' | 'back', HTMLButtonElement>;
  private folder = '';
  private submit: ((name: string) => Promise<boolean>) | null = null;
  /** Of the present image, once it is read. */
  private image: { of: Blob; shelf: Shelf | null; why: string } | null = null;

  /** `examples`: prints that come with the page. `ready`: the ready-made sticks. */
  constructor(private readonly stick: StickControl, examples: { toggle: HTMLElement; list: HTMLElement }, ready: HTMLElement) {
    this.toggle = button('Plugged in', () => void stick.toggle(), false);
    this.status.setAttribute('role', 'status');
    this.question.hidden = this.form.hidden = true;
    this.way.setAttribute('aria-label', 'Folder');
    for (const [kind, input] of Object.entries(this.picks)) {
      input.type = 'file';
      input.multiple = true;
      input.webkitdirectory = kind === 'folder';
      input.addEventListener('change', () => {
        const files = [...(input.files ?? [])].map(asStickFile);
        input.value = '';
        if (files.length > 0) void stick.add(files, this.folder);
      });
    }
    this.buttons = {
      files: button('Add files', () => this.picks.files.click()),
      folder: button('Add a folder', () => this.picks.folder.click()),
      make: button('New folder', () => this.edit('Name of the new folder', '', (name) => stick.change((s) => s.makeFolder(this.at(name))))),
      rename: button('Rename', () => {
        const [path] = this.chosen;
        if (path !== undefined) this.edit('New name', nameOf(path), (name) => stick.change((s) => s.rename(path, name)));
      }),
      load: button('Download', () => void this.download()),
      remove: button('Delete', () => void this.remove()),
      empty: button('Empty the stick', () => void this.empty()),
      back: button('Take the image away', () => void stick.change((s) => s.setImage(null))),
    };
    this.restart = button('Restart the printer', () => void stick.startAgain());
    this.actions.append(...Object.values(this.buttons));
    this.field.type = 'text';
    this.field.maxLength = 255;
    this.field.autocomplete = 'off';
    const ok = button('OK', () => {});
    ok.type = 'submit';
    this.form.append(make('label', '', this.fieldName, this.field), ok, button('Cancel', () => this.closeForm()));
    this.form.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submit?.(this.field.value).then((done) => done && this.closeForm());
    });
    this.form.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      // Not the whole dock.
      e.stopPropagation();
      this.closeForm();
    });
    this.all.type = 'checkbox';
    this.all.setAttribute('aria-label', 'All in this folder');
    this.all.addEventListener('change', () => {
      for (const e of this.here()) if (this.all.checked) this.chosen.add(e.path); else this.chosen.delete(e.path);
      this.draw();
    });
    const head = (...content: (Node | string)[]) => {
      const cell = make('th', '', ...content);
      cell.scope = 'col';
      return cell;
    };
    this.table = make('table', 'files', make('thead', '', make('tr', '', head(cellOf(this.all)), head('Name'), head('Size'), head('Date'))), this.rows);
    this.root.classList.add('usb-files');
    this.root.append(make('div', 'files-port', this.toggle, examples.toggle, this.restart), examples.list, ready, this.status, this.question, this.way, this.table, this.none, this.form, this.actions, this.room);
    this.root.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types.includes('Files')) this.root.toggleAttribute('data-drop', true);
    });
    for (const end of ['dragleave', 'drop']) {
      this.root.addEventListener(end, (e) => {
        if (end === 'drop' || !(e instanceof DragEvent && e.relatedTarget instanceof Node && this.root.contains(e.relatedTarget))) this.root.removeAttribute('data-drop');
      });
    }
  }

  mount(host: HTMLElement): () => void {
    this.stick.onChange = () => this.draw();
    this.draw();
    host.append(this.root);
    return () => {
      this.stick.onChange = null;
      this.root.remove();
    };
  }

  /** The open folder if `target` lies in this view, else null. */
  dropFolder(target: EventTarget | null): string | null {
    return target instanceof Node && this.root.contains(target) ? this.folder : null;
  }

  private at(name: string): string {
    // A slash would make two folders.
    return `${this.folder}/${name.replaceAll('/', '_')}`;
  }

  private get shelf(): Shelf | null {
    const { store } = this.stick;
    if (!store) return null;
    return store.image ? this.image?.shelf ?? null : { entries: store.entries, content: async (path) => store.content(path) };
  }

  private here(): StickEntry[] {
    return listOf(this.shelf?.entries ?? [], this.folder);
  }

  private draw(): void {
    const { stick } = this;
    const { store } = stick;
    this.toggle.setAttribute('aria-pressed', String(stick.plugged));
    this.restart.hidden = !stick.canRestart;
    if (this.status.textContent !== stick.text) this.status.textContent = stick.text;
    showQuestion(this.question, stick.question);
    if (!store) return;
    this.lookInside(store);
    const entries = this.shelf?.entries ?? [];
    const paths = new Set(entries.map((e) => e.path));
    while (this.folder !== '' && !paths.has(this.folder)) this.folder = this.folder.slice(0, Math.max(0, this.folder.lastIndexOf('/')));
    const list = this.here();
    const shown = new Set(list.map((e) => e.path));
    for (const path of this.chosen) if (!shown.has(path)) this.chosen.delete(path);

    this.drawWay();
    this.drawRows(list);
    this.table.hidden = list.length === 0;
    this.all.checked = list.length > 0 && this.chosen.size === list.length;
    this.all.indeterminate = this.chosen.size > 0 && !this.all.checked;
    // The line above can be about another stick, which is in the port.
    const nothing = this.folder !== '' ? 'The folder is empty.' : stick.text.includes(EMPTY) ? '' : 'Your stick is empty.';
    this.none.textContent = store.image ? this.image?.why ?? 'Reading the image.' : `${nothing} ${drop()}`.trim();
    this.none.hidden = list.length > 0 || this.none.textContent === '';

    const own = store.image === null;
    const b = this.buttons;
    b.files.hidden = b.folder.hidden = b.make.hidden = b.empty.hidden = !own;
    b.back.hidden = own;
    b.empty.disabled = entries.length === 0;
    b.rename.hidden = !own || this.chosen.size !== 1;
    b.remove.hidden = !own || this.chosen.size === 0;
    b.load.hidden = !list.some((e) => !e.folder && this.chosen.has(e.path));
    const free = store.free;
    const size = free === null ? `${bytesText(store.size)}, a whole image.` : `${bytesText(free)} free of ${bytesText(STICK_BYTES)}.`;
    this.room.textContent = `${size} ${store.lasting ?? `The stick is kept in this browser${store.stored === 0 ? '' : ` and takes ${bytesText(store.stored)} there`}. "Factory state" does not touch it.`}${store.image || this.stick.keeps === null ? '' : this.stick.keeps ? ' What the printer writes to it shows here once it is out.' : ' This version of the emulator loses what the printer writes to it.'} Once it has been in the port, no link to the state can be made. The printer cannot be saved while it is in.`;
  }

  private drawWay(): void {
    const steps = this.folder === '' ? [] : this.folder.split('/');
    const step = (name: string, path: string) => {
      const b = button(name, () => {
        this.folder = path;
        this.draw();
        this.way.querySelector<HTMLElement>('[aria-current]')?.focus();
      });
      if (path === this.folder) b.setAttribute('aria-current', 'true');
      return b;
    };
    this.way.hidden = steps.length === 0;
    const parts = [step('USB stick', ''), ...steps.map((name, i) => step(name, steps.slice(0, i + 1).join('/')))];
    // The same buttons keep the focus.
    if (this.way.textContent === parts.map((p) => p.textContent).join('') && this.way.childElementCount === parts.length) return;
    this.way.replaceChildren(...parts);
  }

  private drawRows(list: readonly StickEntry[]): void {
    const focused = document.activeElement instanceof HTMLElement && this.rows.contains(document.activeElement) ? document.activeElement : null;
    const place = focused && { path: focused.closest('tr')?.dataset['path'], tag: focused.tagName };
    this.rows.replaceChildren(...list.map((e) => {
      const name = nameOf(e.path);
      const box = make('input');
      box.type = 'checkbox';
      box.checked = this.chosen.has(e.path);
      box.setAttribute('aria-label', `Choose ${name}`);
      box.addEventListener('change', () => {
        if (box.checked) this.chosen.add(e.path);
        else this.chosen.delete(e.path);
        this.draw();
      });
      const title = e.folder ? button(`${name}/`, () => {
        this.folder = e.path;
        this.draw();
        this.way.querySelector<HTMLElement>('[aria-current]')?.focus();
      }) : make('span', '', name);
      title.title = name;
      if (e.folder) title.setAttribute('aria-label', `Open the folder ${name}`);
      const row = make('tr', '', make('td', '', cellOf(box)), make('td', '', title), make('td', '', e.folder ? '' : bytesText(e.size)), make('td', '', day(e.modified)));
      row.dataset['path'] = e.path;
      return row;
    }));
    if (place) [...this.rows.children].find((r) => r instanceof HTMLElement && r.dataset['path'] === place.path)?.querySelector<HTMLElement>(place.tag)?.focus();
  }

  private lookInside(store: StickStore): void {
    if (!store.image) {
      this.image = null;
      return;
    }
    const usb = store.usb();
    if (this.image?.of === usb.blob) return;
    const mine = this.image = { of: usb.blob, shelf: null as Shelf | null, why: 'Reading the image.' };
    void shelfOf(usb).then((shelf) => {
      mine.shelf = shelf;
      mine.why = 'The image has no files.';
    }, () => { mine.why = 'This page cannot look inside the image: it has no FAT32 file system. The printer gets it as it is.'; })
      .then(() => { if (this.image === mine) this.draw(); });
  }

  private edit(label: string, value: string, submit: (name: string) => Promise<boolean>): void {
    this.fieldName.textContent = label;
    this.field.value = value;
    this.submit = submit;
    this.form.hidden = false;
    this.field.focus();
    const dot = value.lastIndexOf('.');
    this.field.setSelectionRange(0, dot > 0 ? dot : value.length);
  }

  private closeForm(): void {
    this.form.hidden = true;
    this.submit = null;
    this.buttons.make.focus();
  }

  private async download(): Promise<void> {
    const { shelf } = this;
    for (const e of this.here()) {
      if (e.folder || !this.chosen.has(e.path)) continue;
      const data = await shelf?.content(e.path).catch(() => null);
      if (!data) continue;
      // Without a type the browser would show some of them.
      const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
      Object.assign(document.createElement('a'), { href: url, download: nameOf(e.path) }).click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  }

  private async remove(): Promise<void> {
    const paths = [...this.chosen];
    const [only] = paths;
    if (only === undefined) return;
    const what = paths.length === 1 ? nameOf(only) : `these ${paths.length} entries`;
    const folders = this.here().some((e) => e.folder && this.chosen.has(e.path));
    if (await this.stick.ask(`Delete ${what} from the stick${folders ? ', with everything in it' : ''}?`, 'Delete', 'Keep', true)) await this.stick.change((s) => s.remove(paths));
  }

  private async empty(): Promise<void> {
    const n = this.stick.store?.entries.filter((e) => !e.folder).length ?? 0;
    if (await this.stick.ask(`Delete everything on the stick, ${n === 1 ? '1 file' : `${n} files`}? This cannot be undone.`, 'Delete everything', 'Keep', true)) await this.stick.change((s) => s.empty());
  }
}

async function shelfOf({ blob, size }: UsbImage): Promise<Shelf> {
  const volume: FatVolume = await readFat32(async (offset, length) => {
    const out = new Uint8Array(length);
    out.set(new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()));
    return out;
  }, size);
  return {
    entries: volume.entries.map((e) => ({ path: e.path, folder: e.folder, size: e.size, modified: e.folder ? 0 : e.modified.getTime() })),
    async content(path) {
      const entry = volume.entries.find((e) => e.path === path);
      if (!entry || entry.folder) return null;
      const parts: Blob[] = [];
      // As blobs, so that the browser can keep them outside of its memory.
      await volume.read(entry, (d) => void parts.push(new Blob([d as Uint8Array<ArrayBuffer>])));
      return new Blob(parts);
    },
  };
}
