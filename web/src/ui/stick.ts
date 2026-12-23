// The USB stick of the machine in this browser: files, a folder or a whole
// image of the visitor. They stay in the browser. It can be chosen before the
// printer is switched on, because the firmware looks for updates only then.
// SPDX-License-Identifier: GPL-2.0-or-later

import { stickContent, type StickRules } from '../disk/stick-content';
import { buildUsbStick, StickError, type StickFile } from '../disk/usb-stick';
import type { TwinCommand } from '../twin/backend';
import { button } from './controls';
import { filesOf } from './dropped';

/** The part of a machine that takes a stick. */
export interface UsbPort {
  plugUsb(image: Blob): Promise<void>;
  /** Settles when nothing reads the image any more. */
  unplugUsb(): Promise<void>;
  send(cmd: TwinCommand): void;
  /** This emulator can switch the printer off and on. Known once it runs. */
  readonly canRestart: boolean;
}

const FORGE_X = 'https://github.com/DrA1ex/ff5m/releases';
const NAMES = 3;

/** One place on the page with the buttons and the text of the stick. */
interface Controls { toggle: HTMLButtonElement; folder: HTMLButtonElement; text: HTMLElement }

export class StickControl {
  /** For the controls beside the printer. */
  readonly tools: readonly [toggle: HTMLElement, folder: HTMLElement, restart: HTMLElement, text: HTMLElement];
  /** For the panel in which the machine is chosen. */
  readonly choice: HTMLElement;
  private readonly restart: HTMLButtonElement;
  private readonly places: readonly Controls[];
  private readonly files = document.createElement('input');
  private readonly folders = document.createElement('input');
  /** The machine on the page. */
  private port: UsbPort | null = null;
  /** The machine that holds the stick. */
  private holder: UsbPort | null = null;
  /** Chosen, and put into the next machine that starts. */
  private image: Blob | null = null;
  private chosen: readonly StickFile[] = [];
  private busy = false;

  /** `rules`: of the next or present machine. */
  constructor(private readonly rules: () => StickRules) {
    for (const input of [this.files, this.folders]) {
      input.type = 'file';
      input.multiple = true;
      input.addEventListener('change', () => {
        const files = [...(input.files ?? [])];
        input.value = '';
        if (files.length > 0) void this.take(files.map(asStickFile));
      });
    }
    this.folders.webkitdirectory = true;
    const place = (): Controls => {
      const text = document.createElement('span');
      text.className = 'why';
      text.setAttribute('role', 'status');
      return {
        toggle: button('USB stick in', () => (this.image ? void this.pull() : this.files.click()), false),
        folder: button('Folder as USB stick', () => this.folders.click()),
        text,
      };
    };
    const beside = place();
    const before = place();
    this.places = [beside, before];
    this.restart = button('Restart the printer', () => this.port?.send({ op: 'reset' }));
    this.tools = [beside.toggle, beside.folder, this.restart, beside.text];
    this.choice = document.createElement('fieldset');
    this.choice.className = 'stick';
    const legend = document.createElement('legend');
    legend.textContent = 'USB stick';
    const note = document.createElement('p');
    note.append(
      'Files or a folder for the printer\'s USB port, for example an update package. It looks for updates only while it starts. A single .img file is used as the whole stick. Another firmware: ',
      Object.assign(document.createElement('a'), { href: FORGE_X, rel: 'noreferrer', textContent: 'releases of Forge-X' }), '.',
    );
    this.choice.append(legend, note, before.toggle, before.folder, before.text);
    this.use(null);
  }

  /** The machine that is shown, or null when it has no port to use. */
  use(port: UsbPort | null): void {
    // The stick of a machine that has ended is gone with it.
    if (this.holder && port !== this.holder && this.port === this.holder) this.set(null, '');
    this.port = port;
    for (const e of this.tools) e.hidden = port === null;
    this.restart.hidden = !port?.canRestart;
  }

  /** A machine has just been switched on. Its firmware looks at the stick a few seconds later. */
  async started(port: UsbPort): Promise<void> {
    if (port === this.port) this.restart.hidden = !port.canRestart;
    if (!this.image) return;
    await this.guard(async () => {
      // The disk may have been chosen after the stick.
      this.say(makeStick(this.chosen, this.rules()).text);
      await this.insert(port);
    });
  }

  get ready(): boolean {
    return this.port !== null || (this.choice.isConnected && !this.choice.hidden);
  }

  /** Files dropped on the page. Call it in the event: the list is gone after it. */
  async drop(list: DataTransfer): Promise<void> {
    await this.guard(async () => this.put(await filesOf(list)));
  }

  private take(files: readonly StickFile[]): Promise<void> {
    return this.guard(() => this.put(files));
  }

  private async put(files: readonly StickFile[]): Promise<void> {
    const { blob, text } = makeStick(files, this.rules());
    await this.empty();
    this.set(blob, text);
    this.chosen = files;
    if (this.port) await this.insert(this.port);
  }

  private pull(): Promise<void> {
    return this.guard(async () => {
      await this.empty();
      this.set(null, '');
    });
  }

  private async insert(port: UsbPort): Promise<void> {
    if (!this.image) return;
    const refused = refusal(port, makeStick(this.chosen, this.rules()).update);
    if (refused) {
      this.set(null, refused);
      return;
    }
    try {
      await port.plugUsb(this.image);
      this.holder = port;
    } catch (err) {
      this.set(null, '');
      throw err;
    }
  }

  private async empty(): Promise<void> {
    const { holder } = this;
    this.holder = null;
    if (holder) await holder.unplugUsb();
  }

  /** One change at a time; a failure is shown. */
  private async guard(work: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await work();
    } catch (err) {
      this.say(err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
    }
  }

  private set(image: Blob | null, text: string): void {
    this.image = image;
    if (!image) {
      this.holder = null;
      this.chosen = [];
    }
    for (const p of this.places) p.toggle.setAttribute('aria-pressed', String(image !== null));
    this.say(text);
  }

  private say(text: string): void {
    for (const p of this.places) p.text.textContent = text;
  }
}

function asStickFile(f: File): StickFile {
  // "folder/a.txt" for a chosen folder, else empty.
  return { name: f.webkitRelativePath || f.name, data: f, modified: new Date(f.lastModified) };
}

/** Why a stick with an `update` does not go into this machine, or null. */
export function refusal(port: Pick<UsbPort, 'canRestart'>, update: boolean): string | null {
  return update && !port.canRestart
    ? 'This version of the emulator cannot finish an update, because it cannot restart the printer. The stick was taken out.' : null;
}

/** The stick for `files`, and what the visitor should know about it. */
export function makeStick(files: readonly StickFile[], rules: StickRules): { blob: Blob; text: string; update: boolean } {
  const only = files.length === 1 ? files[0] : undefined;
  if (only && /\.img$/i.test(only.name)) {
    const { size } = only.data;
    if (size === 0 || size % 512 !== 0) throw new StickError(`${only.name} is not a raw image: its size is not a multiple of 512 bytes`);
    return { blob: only.data, update: false, text: `${only.name} is the stick. What the printer writes to it does not change your file.` };
  }
  const { blob, names } = buildUsbStick(inFolder(files));
  const newest = names.map((name, i) => ({ name, at: files[i]?.modified?.getTime() ?? 0 })).sort((a, b) => b.at - a.at);
  const more = names.length > NAMES ? ` and ${names.length - NAMES} more` : '';
  const { text, update } = stickContent(newest.map((n) => n.name), rules);
  return { blob, update, text: `On the stick: ${names.slice(0, NAMES).join(', ')}${more}. ${text}` };
}

/** A single folder stands for the stick itself. */
function inFolder(files: readonly StickFile[]): readonly StickFile[] {
  const top = files[0]?.name.split('/')[0] ?? '';
  if (!files.every((f) => f.name.startsWith(`${top}/`))) return files;
  return files.map((f) => ({ ...f, name: f.name.slice(top.length + 1) }));
}
