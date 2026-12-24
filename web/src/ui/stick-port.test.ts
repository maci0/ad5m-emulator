// The visitor's stick and the ports of machines: also one that others use too, as
// on the machine that runs on this computer. The page's elements are stand-ins.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Ad5mBootStage, Ad5mInput, Ad5mTwinStateLayout as State } from '../twin/layout.gen';
import type { TwinSnapshot } from '../twin/backend';
import { NativeTwinBackend } from '../twin/native-backend';
import { DiskChanges } from '../disk/changes';
import { type StickPlace, StickStore } from '../disk/stick-store';
import type { FatRead } from '../disk/fat32';
import { buildUsbStick, STICK_BYTES, type StickFile, type UsbImage } from '../disk/usb-stick';
import { isWarm, type PrinterRules, type ReadLeft, StickControl, touchedLately, type UsbPort } from './stick';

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
  send(c: { op: string }) { this.calls.push(c.op); }
}

const file = (name: string): StickFile => ({ name, data: new Blob(['x']), modified: new Date(2026, 1, 1) });

async function page(port: UsbPort | null, more: Partial<PrinterRules> = {}, store = new StickStore(null, ''), left?: ReadLeft) {
  const control = new StickControl(() => ({ forgeX: true, startedOnce: true, printing: false, shows: null, home: true, comes: false, forgeXReads: true, forgeXRuns: false, forgeXStarts: false, ...more }), async () => store, left);
  control.use(port);
  await settled();
  const [toggle, , , text] = control.tools as unknown as readonly Element[];
  return { control, store, toggle: toggle!, ticked: () => toggle!.getAttribute('aria-pressed') === 'true', text: () => text!.textContent };
}
/** Turns of the event loop, not a time: on a busy computer a time can pass without any of them. */
const settled = async () => { for (let i = 0; i < 20; i++) await Bun.sleep(0); };
/** Longer than a stick stays out for a change. */
const back = async () => { await Bun.sleep(1100); await settled(); };

test('tells of a package only while it is in the port', async () => {
  const { control, toggle } = await page(new Port(false));
  await control.change((s) => s.add([file('part.gcode')], ''));
  expect(control.packaged).toBe(false);
  await control.change((s) => s.add([file('Adventurer5MPro-1.tgz')], ''));
  expect(control.packaged).toBe(false);
  toggle.click();
  await back();
  expect(control.packaged).toBe(true);
  toggle.click();
  await settled();
  expect(control.packaged).toBe(false);
});

test('files that do not get onto the stick leave the reason in the note, a question that was refused none', async () => {
  const store = new StickStore(null, '');
  const { control } = await page(null, {}, store);
  const add = store.add.bind(store);
  store.add = async () => { throw new Error('No room.'); };
  expect(await control.bring([file('a.gcode')])).toBe(false);
  expect([control.note, control.failure, control.text.split('No room.').length]).toEqual(['No room.', 'No room.', 2]);
  control.hush();
  expect([control.note, control.failure]).toEqual(['', '']);
  await control.bring([file('a.gcode')]);
  store.add = add;
  await store.setImage({ name: 'whole.img', data: new Blob(['x'.repeat(512)]) });
  const done = control.bring([file('a.gcode')]);
  await settled();
  control.question!.answer(false);
  expect([await done, control.note]).toEqual([false, '']);
});

test('a restart asks first while the printer prints', async () => {
  const press = async (printing: boolean, answer?: boolean) => {
    const port = new Port(null);
    const { control } = await page(port, { printing });
    (control.tools[2] as unknown as Element).click();
    await settled();
    if (answer !== undefined) {
      expect(control.question?.text).toBe('The printer is printing. A restart ends it.');
      expect(port.calls).toEqual([]);
      control.question!.answer(answer);
      await settled();
    }
    expect(control.question).toBeNull();
    return port.calls;
  };
  expect(await press(false)).toEqual(['reset']);
  expect(await press(true, false)).toEqual([]);
  expect(await press(true, true)).toEqual(['reset']);
});

test('a restart also asks while a print is paused or heats up', async () => {
  const port = new Port(null);
  const { control } = await page(port, { warm: true });
  (control.tools[2] as unknown as Element).click();
  await settled();
  expect(control.question?.text).toBe('The printer is warm or heating, so a print may be paused or about to begin. A restart ends it.');
  control.question!.answer(false);
  await settled();
  expect(port.calls).toEqual([]);
  const at = (hotend: number, bed: number, duty = 0) => isWarm({ duty: { hotend: 0, bed: duty }, temp: { hotend, bed, chamber: 30, ambient: 25 } });
  // As the emulator showed a print of 35 °C on the bed, two minutes after the pause.
  expect(at(131, 35)).toBe(true);
  expect([at(25, 25), at(26, 27), at(26, 35), at(190, 25), at(25, 25, 0.4)]).toEqual([false, false, true, true, true]);
});

test('the offer of a restart goes with a restart that comes in another way, or it would cut the install short', async () => {
  const at = (bootStage: number) => ({ duty: { bed: 0, hotend: 0 }, motorStepHz: [0, 0, 0, 0], bootStage, vtimeNs: 1n }) as unknown as TwinSnapshot;
  for (const way of ['the button beside it', 'the display or the power button', 'the end of the printer'] as const) {
    const port = new Port(false);
    const { control } = await page(port, { warm: false });
    control.wayNow(at(Ad5mBootStage.AD5M_STAGE_KLIPPER));
    const done = control.install(file('Adventurer5MPro-1.tgz'));
    for (let i = 0; i < 100 && !control.question; i++) await Bun.sleep(5);
    expect(control.question?.yes).toBe('Restart it');
    control.wayNow(at(Ad5mBootStage.AD5M_STAGE_KLIPPER));
    expect(control.question).not.toBeNull();
    if (way === 'the button beside it') (control.tools[2] as unknown as Element).click();
    else if (way === 'the end of the printer') { control.use(null); control.ended(); }
    else control.wayNow(at(Ad5mBootStage.AD5M_STAGE_BOOT0));
    await settled();
    expect([way, control.question]).toEqual([way, null]);
    await done;
    expect(port.calls.filter((c) => c === 'reset')).toHaveLength(way === 'the button beside it' ? 1 : 0);
  }
});

test('a printer that is switched off prints nothing: neither a restart nor taking the stick out asks', async () => {
  const port = new Port(false);
  const { control, toggle } = await page(port, { off: true, warm: true, touched: true, shows: 'forge-x' });
  toggle.click();
  await settled();
  (control.tools[2] as unknown as Element).click();
  await control.toggle(true);
  await settled();
  expect(control.question).toBeNull();
  expect(port.calls).toEqual(['in', 'reset', 'out']);
});

test('a restart also asks in the seconds before a print heats', async () => {
  const asks = async (rules: Partial<PrinterRules>) => {
    const { control } = await page(new Port(null), rules);
    (control.tools[2] as unknown as Element).click();
    await settled();
    return control.question?.text ?? null;
  };
  expect(await asks({ moves: true })).toBe('The printer is moving, so a print may be about to begin. A restart ends it.');
  expect(await asks({ touched: true })).toBe('The display was touched a moment ago, so a print may be about to begin. A restart ends it.');
  expect(await asks({})).toBeNull();
  // Measured with 5.2.0: 3 s from the touch to the first step.
  const s = 1_000_000_000n;
  expect([touchedLately(103n * s, 100n * s), touchedLately(111n * s, 100n * s), touchedLately(5n * s, 100n * s), touchedLately(5n * s, null)]).toEqual([true, false, false, false]);
});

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
  send(c: { op: string }) { this.calls.push(c.op); }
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
    // A busy computer needs longer than the page.
    for (let i = 0; i < 200 && port.calls.length < 3; i++) await Bun.sleep(20);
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

  test('files that are not to print are named too', async () => {
    const p = await page(null);
    await p.control.bring([file('photo.jpg')]);
    expect(p.control.note).toBe('On the stick: photo.jpg. Nothing on it starts by itself.');
    p.control.hush();
    expect(p.control.note).toBe('');
    await p.control.bring([file('Adventurer5MPro-1.tgz')]);
    expect(p.control.note).toContain('The printer installs Adventurer5MPro-1.tgz when it starts');
    await p.control.bring([file('a.gcode')]);
    expect(p.control.note).toBe('');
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

describe('a ready-made stick', () => {
  const runs = { vtimeNs: 0n, bootStage: Ad5mBootStage.AD5M_STAGE_KLIPPER, duty: { bed: 0, hotend: 0 }, motorStepHz: [0, 0, 0, 0] } as unknown as TwinSnapshot;
  const FORGE_X = 'Adventurer5MPro-ForgeX-1.4.2.tgz';

  test('an update goes in and offers the restart', async () => {
    for (const answer of [true, false]) {
      const port = new Quiet();
      const p = await page(port);
      const done = p.control.install(file('Adventurer5MPro-5.2.0.tgz'));
      await settled();
      expect(p.control.question?.text).toBe('The printer installs the package when it starts. Restart it now?');
      p.control.question!.answer(answer);
      await done;
      expect(port.calls).toEqual(answer ? ['in', 'reset'] : ['in']);
    }
  });

  test('an update waits in the port of a printer that is off', async () => {
    const port = new Quiet();
    const p = await page(port, { off: true });
    await p.control.install(file('Adventurer5MPro-5.2.0.tgz'));
    expect([port.calls, p.control.question]).toEqual([['in'], null]);
  });

  test('Forge-X goes in only after the official software has started', async () => {
    const now: Partial<PrinterRules> = { startedOnce: false, home: false };
    const store = new StickStore(null, '');
    const control = new StickControl(() => ({ forgeX: true, startedOnce: null, printing: false, shows: null, home: false, comes: false, forgeXReads: true, forgeXRuns: false, forgeXStarts: false, ...now }), async () => store);
    await control.install(file(FORGE_X));
    const port = new Quiet();
    control.started(port);
    control.use(port);
    await settled();
    control.wayNow(runs);
    await settled();
    expect([port.calls, store.entries.map((e) => e.path)]).toEqual([[], [FORGE_X]]);
    for (const text of [control.text, control.note]) {
      expect(text).toContain('goes into the port once the official software has started');
      expect(text).not.toContain('Before that');
    }
    now.startedOnce = true;
    control.wayNow(runs);
    await settled();
    expect(control.question?.yes).toBe('Restart it');
    control.question!.answer(true);
    await settled();
    expect(port.calls).toEqual(['in', 'reset']);
    expect(control.note).toStartWith('On the stick: Adventurer5MPro-ForgeX-1.4.2.tgz.');
    // The restart into the install is a new start.
    now.startedOnce = false;
    expect(control.text).not.toContain('Before that');
    await control.toggle();
    await settled();
    control.wayNow({ ...runs, bootStage: Ad5mBootStage.AD5M_STAGE_KERNEL });
    expect(control.note).toContain('INSTALLATION COMPLETE');
    control.wayNow(runs);
    expect(control.note).toBe('');
  });

  test('a browser without room for Forge-X is told so before the restart, and only then', async () => {
    for (const [name, room, asks] of [[FORGE_X, false, /too little room.*Restart it anyway\?$/], [FORGE_X, true, /5 to 6\. Restart it now\?$/], [FORGE_X, null, /5 to 6\. Restart it now\?$/], ['Adventurer5MPro-5.1.8-2.2.3-20241014-Factory.tgz', false, /starts\. Restart it now\?$/]] as const) {
      const { control } = await page(new Quiet(), { startedOnce: true });
      control.roomForForgeX = async () => room;
      control.wayNow(runs);
      void control.install(file(name));
      await settled();
      expect(control.question?.text).toMatch(asks);
    }
  });

  test('the note leads through an install of Forge-X, until its first start is over', async () => {
    const now: Partial<PrinterRules> = { startedOnce: true };
    const store = new StickStore(null, '');
    const control = new StickControl(() => ({ forgeX: true, startedOnce: null, printing: false, shows: null, home: false, comes: false, forgeXReads: true, forgeXRuns: false, forgeXStarts: false, ...now }), async () => store);
    const port = new Quiet();
    control.started(port);
    control.use(port);
    await settled();
    control.wayNow(runs);
    void control.install(file(FORGE_X));
    await settled();
    expect(control.question?.text).toBe('The printer installs the package when it starts. On a fast computer that takes about 5 minutes, and the first start of Forge-X after it 5 to 6. Restart it now?');
    control.question!.answer(true);
    await settled();
    let drawn = 0;
    control.onChange = () => { drawn++; };
    const kernel = { ...runs, bootStage: Ad5mBootStage.AD5M_STAGE_KERNEL };
    Object.assign(now, { installs: true, forgeXStarts: null });
    control.wayNow(kernel);
    expect(control.note).toContain(`The printer has found ${FORGE_X} and installs it`);
    expect(drawn).toBe(1);
    await control.toggle();
    await settled();
    expect(control.note).toContain('press REBOOT on it. Leave the stick out');
    // REBOOT: Forge-X is on the disk now.
    Object.assign(now, { installs: false, forgeXStarts: true, forgeXBegins: true });
    control.wayNow(kernel);
    expect(control.note).toContain('Let the first start of Forge-X finish');
    // Its Klipper is up long before its first screen.
    control.wayNow(runs);
    control.wayNow(runs);
    expect(control.note).toContain('Let the first start of Forge-X finish');
    now.forgeXBegins = false;
    control.wayNow(runs);
    expect(control.note).toBe('');
    expect(control.text).toContain('Forge-X is on the printer. Leave the stick out');
  });
});

test('a stick that is in when a link is opened waits until the run is repeated', async () => {
  const port = new class extends Quiet {
    repeats = true;
    override async plugUsb() {
      if (this.repeats) throw new Error('The printer is not ready');
      await super.plugUsb();
    }
  }();
  const store = new StickStore(null, '');
  await store.add([file('a.txt')]);
  store.setPlugged(true);
  const { control, text } = await page(port, {}, store);
  expect([port.calls, store.plugged]).toEqual([[], true]);
  expect(text()).toStartWith('The stick goes into the port once the run of the link is over. On the stick: a.txt.');
  port.repeats = false;
  control.started(port);
  await settled();
  expect([port.calls, store.plugged]).toEqual([['in'], true]);
  expect(text()).toStartWith('On the stick: a.txt.');
});

describe('a G-code file', () => {
  const idle = { vtimeNs: 0n, bootStage: Ad5mBootStage.AD5M_STAGE_KLIPPER, duty: { bed: 0, hotend: 0 }, motorStepHz: [0, 0, 0, 0] } as unknown as TwinSnapshot;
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

  test('that takes long to write is not said to be in the port', async () => {
    let written = () => {};
    const port = new Port(false);
    const plug = port.plugUsb.bind(port);
    port.plugUsb = async () => {
      await new Promise<void>((resolve) => { written = resolve; });
      await plug();
    };
    const p = await page(port);
    await p.control.bring([file('a.gcode')]);
    const said = 'The stick is on its way into the port, which can take some seconds.';
    for (const end = Date.now() + 5000; !p.text().includes(said) && Date.now() < end;) await Bun.sleep(20);
    expect(p.text()).toContain(said);
    expect(p.control.wayNow({ ...idle, vtimeNs: 200_000_000_000n })).toBe('a.gcode is on the way to the printer.');
    p.toggle.click();
    await settled();
    expect(p.text()).not.toContain(said);
    p.toggle.click();
    written();
    await settled();
    expect([port.calls, p.text().includes(said)]).toEqual([['in'], false]);
    expect(p.control.wayNow({ ...idle, vtimeNs: 200_000_000_000n })).toStartWith('On the display');
  });

  test('is not told to start a firmware that is on its way', async () => {
    const now = { off: true };
    const p = await page(null, now);
    Object.defineProperty(p.control, 'told', { value: () => ({ forgeX: true, startedOnce: true, printing: false, shows: null, home: false, comes: !now.off, forgeXReads: true, forgeXRuns: false, forgeXStarts: false, ...now }) });
    await p.control.bring([file('a.gcode')]);
    await settled();
    p.control.wayNow(idle);
    expect(p.text()).toEndWith('Start the real firmware, then the print on its display.');
    now.off = false;
    p.control.wayNow(idle);
    expect(p.text()).toEndWith('Start the print on the display.');
  });

  test('says that Forge-X will not print a file that does not home', async () => {
    const p = await page(new Quiet(), { shows: 'forge-x' });
    await p.control.bring([{ name: 'a.gcode', data: new Blob(['G90\nG1 X1 Y1\n']) }]);
    await settled();
    expect(p.control.wayNow({ ...idle, vtimeNs: 200_000_000_000n })).toStartWith('Forge-X will stop a.gcode');
    await p.control.bring([{ name: 'b.gcode', data: new Blob(['G28\nG1 X1 Y1\n']) }]);
    await settled();
    expect(p.control.wayNow({ ...idle, vtimeNs: 300_000_000_000n })).toStartWith('On the display: MENU');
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

  test('names the state on the way to the menu of the display', async () => {
    const rules = { shows: null, home: false, comes: false } as Partial<PrinterRules>;
    const store = new StickStore(null, '');
    let now: Partial<PrinterRules> = rules;
    const control = new StickControl(() => ({ forgeX: true, startedOnce: true, printing: false, shows: null, home: false, comes: false, forgeXReads: true, forgeXRuns: false, forgeXStarts: false, ...now }), async () => store);
    await control.bring([file('a.gcode')]);
    const says = (vtimeS: number, bootStage: number = Ad5mBootStage.AD5M_STAGE_KLIPPER) => control.wayNow({ ...idle, bootStage, vtimeNs: BigInt(vtimeS) * 1_000_000_000n });
    expect(says(0)).toEndWith('Start the real firmware to print.');
    now = { comes: true };
    expect(says(0)).toEndWith('The real firmware is on its way.');
    const port = new Quiet();
    control.started(port);
    expect(says(0)).toEndWith('The printer is starting.');
    control.use(port);
    expect([says(5, Ad5mBootStage.AD5M_STAGE_UI), says(20), says(49)]).toEqual(Array(3).fill('a.gcode is on the stick. The printer is starting.'));
    now = { installs: true };
    expect(says(20)).toEndWith('The printer installs a package first, its display tells how far it is.');
    now = { home: true, shows: 'official' };
    expect(says(49)).toStartWith('On the display: the printing symbol');
    // Forge-X has no home screen that the page knows. One that goes on from a save is past its start.
    now = { shows: 'forge-x', restored: true };
    expect(says(20)).toStartWith('On the display: MENU');
    now = { shows: 'forge-x' };
    expect(says(50)).toStartWith('On the display: MENU');
    // A restart.
    expect([says(1, Ad5mBootStage.AD5M_STAGE_UI), says(60)]).toEqual(Array(2).fill('a.gcode is on the stick. The printer is starting.'));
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
    // The way on the display names the file as the stick has it.
    await p.control.bring([file('<b>a?.gcode')]);
    expect([p.control.said, p.store.entries.at(-1)?.path, p.control.wayNow(idle)])
      .toEqual(['A USB stick cannot take the name <b>a?.gcode. On the stick it is _b_a_.gcode.', '_b_a_.gcode', expect.stringContaining('the USB stick, _b_a_.gcode, the green button')]);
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

  test('is not lost with the page or its machine, also when the image is built again', async () => {
    const place: StickPlace & { text: string | null; files: Map<number, Blob> } = {
      plugged: false, lent: null, text: null, files: new Map(),
      async index() { return this.text; }, async setIndex(t) { this.text = t; }, async get(id) { return this.files.get(id)!; },
      async put(id, data) { this.files.set(id, data); return data; }, async ids() { return [...this.files.keys()]; }, async remove(id) { this.files.delete(id); },
    };
    const port = new Lasting();
    const one = await page(Object.assign(port, { usbMark: undefined }), {}, await StickStore.from(place));
    await one.control.bring([file('dir/a.gx'), file('b.gcode'), file('c.gcode')]);
    await until(() => port.plugged === true);
    const mark = port.mark!;
    expect(place.lent).toBe(mark);
    // The printer deletes b.gcode, as sectors over the image.
    const memory = () => {
      let bytes = new Uint8Array();
      const grow = (n: number) => { const next = new Uint8Array(n); next.set(bytes.subarray(0, n)); bytes = next; };
      return {
        read(into: Uint8Array, { at }: { at: number }) { const part = bytes.subarray(at, at + into.length); into.set(part); return part.length; },
        write(data: Uint8Array, { at }: { at: number }) { if (at + data.length > bytes.length) grow(at + data.length); bytes.set(data, at); return data.length; },
        getSize: () => bytes.length, truncate: grow, flush() {},
      };
    };
    const changes = new DiskChanges(memory(), memory(), STICK_BYTES);
    const image = new Uint8Array(await port.image!.blob.arrayBuffer());
    const at = Buffer.from(image).toString('latin1').search(/B.{7}GCO/s);
    expect(at).toBeGreaterThan(0);
    const sector = image.slice(at - at % 512, at - at % 512 + 512);
    sector[at % 512] = 0xe5;
    changes.write(at - at % 512, sector);
    changes.commit();
    // A later visit, before any machine runs.
    await Bun.sleep(1100);
    const asked: string[] = [];
    const left: ReadLeft = async ({ blob }, id, used) => {
      asked.push(id);
      await used((offset, length) => changes.read(offset, length, async (o, n) => {
        const out = new Uint8Array(n);
        out.set(new Uint8Array(await blob.slice(o, o + n).arrayBuffer()));
        return out;
      }));
      return true;
    };
    const two = await page(null, {}, await StickStore.from(place), left);
    await until(() => two.text().includes('The printer deleted b.gcode.'));
    expect([names(two.store), two.ticked(), asked, place.lent]).toEqual([['c.gcode', 'dir', 'dir/a.gx'], true, [mark], null]);

    // With a content missing the image is another one.
    place.lent = 'x';
    place.files.delete([...place.files.keys()][0]!);
    expect((await StickStore.from(place)).lent).toBeNull();
    expect(place.lent).toBeNull();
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
