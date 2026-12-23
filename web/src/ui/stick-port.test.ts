// The button of the stick on a port that others use too, as on the machine that
// runs on this computer. The page's elements are stand-ins.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Ad5mInput, Ad5mTwinStateLayout as State } from '../twin/layout.gen';
import { NativeTwinBackend } from '../twin/native-backend';
import { StickControl, type UsbPort } from './stick';

class Element {
  textContent = '';
  hidden = false;
  isConnected = false;
  value = '';
  files: File[] = [];
  clicks = 0;
  private readonly attributes = new Map<string, string>();
  private readonly heard = new Map<string, () => void>();
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  addEventListener(name: string, fn: () => void) { this.heard.set(name, fn); }
  append() {}
  click() {
    this.clicks++;
    this.heard.get('click')?.();
  }
  choose(files: File[]) {
    this.files = files;
    this.heard.get('change')?.();
  }
}

let made: Element[] = [];
const before = Object.getOwnPropertyDescriptor(globalThis, 'document');
beforeAll(() => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => {
    const e = new Element();
    made.push(e);
    return e;
  } } });
});
afterAll(() => {
  if (before) Object.defineProperty(globalThis, 'document', before);
  else Reflect.deleteProperty(globalThis, 'document');
});
beforeEach(() => { made = []; });

/** One port, seen by any number of pages. */
class Port implements UsbPort {
  readonly canRestart = true;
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
    this.calls.push('out');
    this.tell(false);
  }
  send() {}
}

function page(port: UsbPort | null) {
  made = [];
  const control = new StickControl(() => ({ forgeX: true, startedOnce: true }));
  const [files] = made;
  control.use(port);
  const [toggle, , , text] = control.tools as unknown as readonly Element[];
  return { control, toggle: toggle!, files: files!, ticked: () => toggle!.getAttribute('aria-pressed') === 'true', text: () => text!.textContent };
}
const settled = () => Bun.sleep(1);

describe('a port that others use too', () => {
  test('a stick from the start of the program is ticked, and a click takes it out', async () => {
    const port = new Port(true);
    const p = page(port);
    expect(p.ticked()).toBe(true);
    expect(p.text()).toContain('--usb');
    p.toggle.click();
    await settled();
    expect(port.calls).toEqual(['out']);
    expect(p.files.clicks).toBe(0);
    expect([p.ticked(), p.text()]).toEqual([false, '']);
    p.toggle.click();
    expect(p.files.clicks).toBe(1);
  });

  test('the port tells late', () => {
    const port = new Port(null);
    const p = page(port);
    expect(p.ticked()).toBe(false);
    port.tell(true);
    expect(p.ticked()).toBe(true);
    expect(p.text()).toContain('--usb');
  });

  test('a second page puts a stick in and takes it out', async () => {
    const port = new Port(false);
    const [one, two] = [page(port), page(port)];
    one.files.choose([new File(['x'], 'a.gcode')]);
    await settled();
    expect(one.text()).toStartWith('On the stick: a.gcode.');
    expect([one.ticked(), two.ticked()]).toEqual([true, true]);
    expect(two.text()).toContain('another page');
    expect(two.text()).not.toContain('--usb');
    two.toggle.click();
    await settled();
    expect([one.ticked(), two.ticked()]).toEqual([false, false]);
    expect([one.text(), two.text()]).toEqual(['', '']);
    two.files.choose([new File(['x'], 'b.gcode')]);
    await settled();
    expect(two.text()).toStartWith('On the stick: b.gcode.');
    expect(one.text()).toContain('another page');
  });

  test('a lost machine clears the button, and the next connection tells anew', () => {
    const port = new Port(true);
    const p = page(port);
    p.control.use(null);
    expect([p.ticked(), p.text()]).toEqual([false, '']);
    port.tell(false);
    p.control.use(port);
    expect(p.ticked()).toBe(false);
    p.control.use(new Port(true));
    expect(p.ticked()).toBe(true);
    port.tell(true);
    port.tell(false);
    expect(p.ticked()).toBe(true);
  });

  test('a stick that does not come out stays ticked and says why', async () => {
    const port = new Port(true);
    port.unplugUsb = () => Promise.reject(new Error('It is stuck'));
    const p = page(port);
    p.toggle.click();
    await settled();
    expect([p.ticked(), p.text()]).toEqual([true, 'It is stuck']);
  });
});

test('a port of the browser machine: only what this page put in counts', async () => {
  const calls: string[] = [];
  const port: UsbPort = { canRestart: true, plugUsb: async () => void calls.push('in'), unplugUsb: async () => void calls.push('out'), send: () => {} };
  const p = page(null);
  p.files.choose([new File(['x'], 'a.gcode')]);
  await settled();
  expect(p.ticked()).toBe(true);
  p.control.use(port);
  await p.control.started(port);
  expect([calls, p.ticked()]).toEqual([['in'], true]);
  p.toggle.click();
  await settled();
  expect([calls, p.ticked()]).toEqual([['in', 'out'], false]);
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
