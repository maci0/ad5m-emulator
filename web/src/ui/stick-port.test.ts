// The visitor's stick and the ports of machines: also one that others use too, as
// on the machine that runs on this computer. The page's elements are stand-ins.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Ad5mBootStage, Ad5mInput, Ad5mTwinStateLayout as State } from '../twin/layout.gen';
import type { TwinSnapshot } from '../twin/backend';
import { NativeTwinBackend } from '../twin/native-backend';
import { StickStore } from '../disk/stick-store';
import type { FatRead } from '../disk/fat32';
import { buildUsbStick, STICK_BYTES, type StickFile, type UsbImage } from '../disk/usb-stick';
import { type PrinterRules, StickControl, type UsbPort } from './stick';

class Element {
  textContent = '';
  hidden = false;
  private readonly attributes = new Map<string, string>();
  private readonly heard = new Map<string, () => void>();
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  addEventListener(name: string, fn: () => void) { this.heard.set(name, fn); }
  append() {}
  replaceChildren() {}
  click() { this.heard.get('click')?.(); }
}

const before = Object.getOwnPropertyDescriptor(globalThis, 'document');
beforeAll(() => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => new Element() } });
});
afterAll(() => {
  if (before) Object.defineProperty(globalThis, 'document', before);
  else Reflect.deleteProperty(globalThis, 'document');
});

/** One port, seen by any number of pages. */
class Port implements UsbPort {
  readonly canRestart = true;
  readonly keepsUsb = true;
  readonly calls: string[] = [];
  private readonly fns = new Set<(plugged: boolean) => void>();
  constructor(public plugged: boolean | null) {}
  tell(plugged: boolean) {
    if (plugged === this.plugged) return;
    this.plugged = plugged;
    for (const fn of this.fns) fn(plugged);
  }
  onUsb(fn: (plugged: boolean) => void) {
    this.fns.add(fn);
    if (this.plugged !== null) fn(this.plugged);
    return () => { this.fns.delete(fn); };
  }
  async plugUsb() {
    this.calls.push('in');
    this.tell(false);
    this.tell(true);
  }
  async unplugUsb() {
    if (this.plugged !== false) this.calls.push('out');
    this.tell(false);
  }
  send() {}
}

const file = (name: string): StickFile => ({ name, data: new Blob(['x']), modified: new Date(2026, 1, 1) });

async function page(port: UsbPort | null, more: Partial<PrinterRules> = {}, store = new StickStore(null, '')) {
  const control = new StickControl(() => ({ forgeX: true, startedOnce: true, printing: false, shows: null, forgeXReads: true, forgeXRuns: false, ...more }), async () => store);
  control.use(port);
  await settled();
  const [toggle, , , text] = control.tools as unknown as readonly Element[];
  return { control, store, toggle: toggle!, ticked: () => toggle!.getAttribute('aria-pressed') === 'true', text: () => text!.textContent };
}
/** Turns of the event loop, not a time: on a busy computer a time can pass without any of them. */
const settled = async () => { for (let i = 0; i < 20; i++) await Bun.sleep(0); };
/** Longer than a stick stays out for a change. */
const back = async () => { await Bun.sleep(1100); await settled(); };

describe('a port that others use too', () => {
  test('a stick from the start of the program is ticked, and a click takes it out', async () => {
    const port = new Port(true);
    const p = await page(port);
    expect([p.ticked(), p.text()]).toEqual([true, expect.stringContaining('--usb')]);
    p.toggle.click();
    await settled();
    expect([port.calls, p.ticked(), p.text()]).toEqual([['out'], false, 'The stick is empty.']);
    p.toggle.click();
    await settled();
    expect([port.calls, p.ticked()]).toEqual([['out', 'in'], true]);
  });

  test('the port tells late', async () => {
    const port = new Port(null);
    const p = await page(port);
    p.toggle.click();
    await settled();
    expect(port.calls).toEqual([]);
    port.tell(true);
    await settled();
    expect(p.text()).toContain('--usb');
    // The wish of this page does not come true behind the back of the other stick.
    port.tell(false);
    await settled();
    expect([port.calls, p.ticked()]).toEqual([[], false]);
  });

  test('the stick of this page takes the place of another one only when asked for', async () => {
    const port = new Port(true);
    const p = await page(port);
    for (const yes of [false, true]) {
      const done = p.control.bring([file('a.gcode')]);
      await settled();
      expect([port.calls, p.control.question?.text]).toEqual([[], expect.stringContaining('Another stick is in the port')]);
      p.control.question!.answer(yes);
      await done;
      await settled();
    }
    expect([port.calls, p.text()]).toEqual([['out', 'in'], expect.stringContaining('On the stick: a.gcode.')]);
  });

  test('a second page puts a stick in and takes it out', async () => {
    const port = new Port(false);
    const [one, two] = [await page(port), await page(port)];
    await one.control.bring([file('a.gcode')]);
    await settled();
    expect(one.text()).toStartWith('On the stick: a.gcode.');
    expect([one.ticked(), two.ticked()]).toEqual([true, true]);
    expect(two.text()).toContain('another page');
    two.toggle.click();
    await settled();
    expect([one.ticked(), two.ticked(), port.calls]).toEqual([false, false, ['in', 'out']]);
  });

  test('a lost machine clears a stick from elsewhere, and the next connection tells anew', async () => {
    const port = new Port(true);
    const p = await page(port);
    p.control.use(null);
    expect(p.ticked()).toBe(false);
    port.tell(false);
    p.control.use(port);
    expect(p.ticked()).toBe(false);
    p.control.use(new Port(true));
    await settled();
    expect(p.ticked()).toBe(true);
    port.tell(true);
    port.tell(false);
    expect(p.ticked()).toBe(true);
  });

  test('a stick that does not come out stays ticked and says why', async () => {
    const port = new Port(true);
    port.unplugUsb = () => Promise.reject(new Error('It is stuck'));
    const p = await page(port);
    p.toggle.click();
    await settled();
    expect([p.ticked(), p.text()]).toEqual([true, expect.stringContaining('It is stuck')]);
  });
});

/** Tells nothing, as that of the machine in the browser. `slow`: each step takes this long, ms. */
class Quiet implements UsbPort {
  readonly calls: string[] = [];
  readonly keepsUsb = false;
  used = false;
  inside = false;
  constructor(readonly slow = 0, readonly canRestart = true) {}
  async plugUsb() {
    expect(this.inside).toBe(false);
    await Bun.sleep(this.slow);
    this.inside = true;
    this.calls.push('in');
  }
  async unplugUsb() {
    await Bun.sleep(this.slow);
    this.inside = false;
    this.calls.push('out');
  }
  usbUsed() { return this.used; }
  send() {}
}

describe('the port of the machine in the browser', () => {
  test('a stick from before the start goes in at power on, and into the next machine', async () => {
    const p = await page(null);
    await p.control.bring([file('a.gcode')]);
    const [one, two] = [new Quiet(), new Quiet()];
    p.control.started(one);
    p.control.use(one);
    await settled();
    p.control.use(null);
    p.control.started(two);
    await settled();
    expect([one.calls, two.calls, p.ticked()]).toEqual([['in'], ['in'], true]);
    p.control.ended();
    p.toggle.click();
    await settled();
    expect([two.calls, p.ticked()]).toEqual([['in'], false]);
  });

  test('fast clicks end where the switch stands', async () => {
    for (const clicks of [7, 8]) {
      const port = new Quiet(3);
      const p = await page(port);
      for (let i = 0; i < clicks; i++) {
        p.toggle.click();
        await Bun.sleep(i % 3);
      }
      for (let i = 0; i < 2 * clicks; i++) await Bun.sleep(port.slow);
      await settled();
      expect([port.inside, p.ticked()]).toEqual([clicks % 2 === 1, clicks % 2 === 1]);
    }
  });

  test('several changes in a row take it out once', async () => {
    const port = new Quiet();
    const p = await page(port);
    await p.control.plug();
    await settled();
    await Promise.all([p.control.add([file('a.gx')], ''), p.control.change((s) => s.makeFolder('b'))]);
    await p.control.change((s) => s.rename('a.gx', 'c.gx'));
    expect([port.calls, p.ticked()]).toEqual([['in', 'out'], true]);
    expect(p.text()).toContain('was out of the port for the change');
    await back();
    expect([port.calls, p.text()]).toEqual([['in', 'out', 'in'], 'On the stick: c.gx. Start the print on the display.']);
  });

  test('for a slow printer it stays out for a second of its own clock', async () => {
    const port = Object.assign(new Quiet(), { at: 0n, snapshot() { return { vtimeNs: this.at }; } });
    const p = await page(port);
    await p.control.plug();
    await settled();
    await p.control.add([file('a.gx')], '');
    await back();
    expect(port.calls).toEqual(['in', 'out']);
    port.at = 1_000_000_000n;
    await Bun.sleep(150);
    expect(port.calls).toEqual(['in', 'out', 'in']);
  });

  test('a refused change says why and puts the stick back', async () => {
    const port = new Quiet();
    const p = await page(port);
    await p.control.plug();
    await settled();
    expect(await p.control.change((s) => s.rename('none', 'x'))).toBe(false);
    await back();
    expect([port.calls, p.text()]).toEqual([['in', 'out', 'in'], expect.stringContaining('none is not on the stick any more')]);
  });

  test.each([
    ['reads', { used: true }, {}, true],
    ['prints with unknown firmware', { used: false }, { printing: true }, true],
    ['prints with the official firmware', { used: false }, { printing: true, shows: 'official' as const }, false],
  ])('a printer that %s', async (_name, { used }, rules, asks) => {
    const port = new Quiet();
    const p = await page(port, rules);
    await p.control.plug();
    await settled();
    port.used = used;
    const done = p.control.add([file('a.gx')], '');
    await settled();
    expect(p.control.question !== null).toBe(asks);
    if (!asks) return;
    p.control.question!.answer(false);
    expect([await done, port.calls, p.store.entries.length]).toEqual([false, ['in'], 0]);
  });

  test('an update stays out of an emulator that cannot restart the printer', async () => {
    const port = new Quiet(0, false);
    const p = await page(port);
    await p.control.bring([file('Adventurer5MPro-1.tgz')]);
    await settled();
    expect([port.calls, p.ticked(), p.text()]).toEqual([[], false, expect.stringContaining('cannot finish an update')]);
  });

  test('an image is the whole stick or a file on it, as the visitor says', async () => {
    const image: StickFile = { name: 'my.img', data: new Blob([new Uint8Array(1024)]) };
    const p = await page(null);
    for (const whole of [false, true]) {
      const done = p.control.bring([image]);
      await settled();
      p.control.question!.answer(whole);
      await done;
      expect([p.store.image?.name, p.store.entries.length]).toEqual([whole ? 'my.img' : undefined, 1]);
    }
    const done = p.control.bring([file('a.gx')]);
    await settled();
    p.control.question!.answer(true);
    await done;
    expect([p.store.image, p.store.entries.map((e) => e.path)]).toEqual([null, ['my.img', 'a.gx']]);
  });
});

describe('a G-code file', () => {
  const idle = { bootStage: Ad5mBootStage.AD5M_STAGE_KLIPPER, duty: { bed: 0, hotend: 0 }, motorStepHz: [0, 0, 0, 0] } as unknown as TwinSnapshot;
  const heats = { ...idle, duty: { ...idle.duty, bed: 0.5 } };
  const moves: TwinSnapshot = { ...idle, motorStepHz: [900, 0, 0, 0] };

  test('goes in, shows the way, and the way goes with the print', async () => {
    const port = new Quiet();
    const p = await page(port, { shows: 'official' });
    let told = 0;
    p.control.onPrint = () => { told++; };
    await p.control.bring([file('a.gcode')]);
    await settled();
    expect([port.calls, told, p.control.toPrint]).toEqual([['in'], 1, true]);
    expect(p.control.wayNow({ ...idle, bootStage: Ad5mBootStage.AD5M_STAGE_UI })).toBe('a.gcode is on the stick. The printer is starting.');
    // Heating by hand or moving alone is no print.
    for (const s of [idle, heats, moves]) expect(p.control.wayNow(s)).toBe('On the display: the printing symbol on the left, the tab with the USB stick, a.gcode, the green button.');
    expect(p.control.wayNow({ ...heats, motorStepHz: moves.motorStepHz })).toBeNull();
    expect(p.control.wayNow(idle)).toBeNull();
    await p.control.bring([file('b.gcode')]);
    p.toggle.click();
    await settled();
    expect(p.control.wayNow(idle)).toBeNull();
  });

  test('waits on the stick for the real firmware', async () => {
    const p = await page(null);
    await p.control.bring([file('a.gx'), file('b.gx')]);
    expect(p.control.wayNow({ ...heats, motorStepHz: moves.motorStepHz })).toBe('2 files are on the stick. Start the real firmware to print.');
    const port = new Quiet();
    p.control.started(port);
    p.control.use(port);
    await settled();
    expect([port.calls, p.control.wayNow(idle)]).toEqual([['in'], expect.stringContaining('the file, the green button. With Forge-X: MENU')]);
  });

  test('that is none, stays off the stick and says why; the others go on it', async () => {
    const p = await page(new Quiet());
    await p.control.bring([file('a.stl')]);
    expect([p.store.entries.length, p.control.toPrint, p.control.said]).toEqual([0, false, expect.stringContaining('Slice it first')]);
    await p.control.bring([file('a.stl'), file('b.gcode'), file('x.txt'), file('models/c.stl')]);
    expect(p.store.entries.map((e) => e.path)).toEqual(['b.gcode', 'x.txt', 'models', 'models/c.stl']);
    expect(p.control.said).toStartWith('a.stl is a model');
    await p.control.bring([file('שלום.gcode')]);
    expect([p.control.said, p.store.entries.at(-1)?.path]).toEqual([expect.stringContaining('On the stick it is print.gcode.'), 'print.gcode']);
  });
});

/** Of the machine on this computer: the stick outlives the page. The printer writes as `write` says. */
class Lasting extends Port {
  mark: string | null = null;
  image: UsbImage | null = null;
  reads = 0;
  constructor(plugged = false) { super(plugged); }
  override async plugUsb(image?: UsbImage, mark = '') {
    this.image = image ?? null;
    this.mark = mark;
    await super.plugUsb();
  }
  /** The stick with these files instead. */
  write(...files: StickFile[]) { this.image = buildUsbStick(files, new Date(), { bytes: STICK_BYTES }); }
  override async unplugUsb(used?: (read: FatRead) => Promise<void>) {
    await super.unplugUsb();
    if (!used) return;
    this.reads++;
    await used(async (at, n) => {
      const out = new Uint8Array(n);
      out.set(new Uint8Array(await this.image!.blob.slice(at, at + n).arrayBuffer()));
      return out;
    });
  }
  async usbMark() { return this.mark; }
}

describe('what the printer writes to the stick', () => {
  const until = async (ok: () => boolean) => { for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(5); expect(ok()).toBe(true); };
  const names = (s: StickStore) => s.entries.map((e) => e.path).sort();

  test('is in the store once the stick is out, whoever took it out', async () => {
    for (const other of [false, true]) {
      const port = new Lasting();
      const p = await page(port);
      await p.control.bring([file('a.gcode'), file('b.gcode')]);
      await until(() => port.plugged === true);
      port.write(file('a.gcode'), file('log.txt'));
      if (other) port.tell(false);
      else p.toggle.click();
      await until(() => p.text().includes('The printer wrote log.txt. The printer deleted b.gcode.'));
      expect([names(p.store), p.ticked(), port.reads]).toEqual([['a.gcode', 'log.txt'], false, 1]);
    }
  });

  test('comes before a change of the visitor, who loses none of it', async () => {
    const port = new Lasting();
    const p = await page(port);
    await p.control.bring([file('a.gcode')]);
    await until(() => port.plugged === true);
    port.write(file('a.gcode'), file('log.txt'));
    await p.control.add([file('c.gcode')], '');
    expect(names(p.store)).toEqual(['a.gcode', 'c.gcode', 'log.txt']);
    await until(() => port.plugged === true);
  });

  test('is not lost when the page is opened again, with the stick in or out by then', async () => {
    for (const plugged of [true, false]) {
      const port = new Lasting();
      const one = await page(port);
      await one.control.bring([file('a.gcode')]);
      await until(() => port.plugged === true);
      one.control.use(null);
      port.write(file('a.gcode'), file('log.txt'));
      port.tell(plugged);
      if (!plugged) one.store.setPlugged(false);
      const two = await page(port, {}, one.store);
      expect(two.text()).not.toContain('before the page opened');
      expect(two.ticked()).toBe(plugged);
      if (plugged) two.toggle.click();
      await until(() => names(two.store).includes('log.txt'));
      expect(port.calls).toEqual(plugged ? ['in', 'out'] : ['in']);
    }
  });

  test('to the stick of someone else stays there', async () => {
    const port = new Lasting(true);
    port.mark = 'other';
    const store = new StickStore(null, '');
    await store.add([file('a.gcode')]);
    store.lend('mine');
    const p = await page(port, {}, store);
    expect(p.text()).toContain('--usb');
    p.toggle.click();
    await settled();
    expect([port.calls, port.reads, names(store)]).toEqual([['out'], 0, ['a.gcode']]);
  });

  test('is not mixed up with the stick that another page has put in meanwhile', async () => {
    const port = new Lasting();
    const p = await page(port);
    await p.control.bring([file('a.gcode')]);
    await until(() => port.plugged === true);
    port.write(file('theirs.gcode'));
    port.mark = 'theirs';
    port.tell(false);
    await settled();
    expect([port.reads, names(p.store), p.ticked()]).toEqual([1, ['a.gcode'], false]);
  });

  test('that cannot be read is said, and the files stay', async () => {
    const port = new Lasting();
    const p = await page(port);
    await p.control.bring([file('a.gcode')]);
    await until(() => port.plugged === true);
    port.image = { blob: new Blob(['nonsense']), size: STICK_BYTES };
    p.toggle.click();
    await until(() => p.text().includes('its file system is damaged. Your files are as before.'));
    expect([names(p.store), p.ticked()]).toEqual([['a.gcode'], false]);
  });
});

test('the native backend tells the port from its first state and at each change', async () => {
  let inputs: number = Ad5mInput.AD5M_IN_USB_STICK;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response(null, { status: 400 })),
    websocket: { message() {}, open: (ws) => state(ws) },
  });
  const state = (ws: { sendBinary(b: Uint8Array): number }) => {
    const frame = new Uint8Array(8 + 260);
    const v = new DataView(frame.buffer);
    v.setUint8(0, 1);
    v.setUint8(1, 1);
    v.setUint32(4, 260, true);
    v.setUint32(8 + State.inputs, inputs, true);
    ws.sendBinary(frame);
  };
  const heard: boolean[] = [];
  const twin = new NativeTwinBackend(`ws://127.0.0.1:${server.port}/`);
  try {
    twin.onUsb((plugged) => heard.push(plugged));
    expect(heard).toEqual([]);
    const until = async (n: number) => { for (let i = 0; i < 200 && heard.length < n; i++) await Bun.sleep(5); };
    await twin.start();
    await until(1);
    expect(heard).toEqual([true]);
    const late: boolean[] = [];
    twin.onUsb((plugged) => late.push(plugged))();
    expect(late).toEqual([true]);
    // Connected again, after the stick went out unseen.
    twin.dispose();
    inputs = 0;
    await twin.start();
    await until(2);
    expect(heard).toEqual([true, false]);
  } finally {
    twin.dispose();
    await server.stop(true);
  }
});
