// The USB stick of the machine in this browser: files of the visitor, put on
// an image by disk/usb-stick.ts. They stay in the browser.
// SPDX-License-Identifier: GPL-2.0-or-later

import { buildUsbStick, STICK_EXTENSIONS } from '../disk/usb-stick';
import { button } from './controls';

/** The part of WasmBackend that takes a stick. */
export interface UsbPort {
  plugUsb(image: Blob): Promise<void>;
  /** Settles when nothing reads the image any more. */
  unplugUsb(): Promise<void>;
}

export class StickControl {
  readonly toggle: HTMLButtonElement;
  readonly text = document.createElement('span');
  private readonly input = document.createElement('input');
  private port: UsbPort | null = null;
  private plugged = false;
  private busy = false;

  constructor() {
    this.toggle = button('USB stick in', () => (this.plugged ? void this.pull() : this.input.click()), false);
    this.input.type = 'file';
    this.input.multiple = true;
    this.input.accept = STICK_EXTENSIONS.join(',');
    this.input.addEventListener('change', () => {
      const files = [...(this.input.files ?? [])];
      this.input.value = '';
      if (files.length > 0) void this.plug(files);
    });
    this.text.className = 'why';
    this.text.setAttribute('role', 'status');
    this.use(null);
  }

  /** The machine that is shown, or null when it has no port to use. */
  use(port: UsbPort | null): void {
    if (port !== this.port) this.set(false, '');
    this.port = port;
    this.toggle.hidden = this.text.hidden = port === null;
  }

  get ready(): boolean {
    return this.port !== null;
  }

  async plug(files: readonly File[]): Promise<void> {
    const { port } = this;
    if (!port || this.busy) return;
    this.busy = true;
    try {
      const { blob, names } = buildUsbStick(files.map((f) => ({ name: f.name, data: f, modified: new Date(f.lastModified) })));
      if (this.plugged) await port.unplugUsb();
      this.set(false, 'Plugging in the stick');
      await port.plugUsb(blob);
      if (this.port === port) this.set(true, `On the stick: ${names.join(', ')}. Start the print on the display.`);
    } catch (err) {
      this.text.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      this.busy = false;
    }
  }

  private async pull(): Promise<void> {
    const { port } = this;
    if (!port || this.busy) return;
    this.busy = true;
    try {
      await port.unplugUsb();
      this.set(false, '');
    } catch (err) {
      this.text.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      this.busy = false;
    }
  }

  private set(plugged: boolean, text: string): void {
    this.plugged = plugged;
    this.toggle.setAttribute('aria-pressed', String(plugged));
    this.text.textContent = text;
  }
}
