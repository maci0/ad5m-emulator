// Entry page: the printer view on a recording or a simulated run, with
// instruments beside it.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { Sound } from './audio/sound';
import { BEAD_VIEWS, PrintGrowth } from './scene/beads';
import { DEMO } from './scene/demo-gcode';
import { KY, NOZZLE_Y } from './scene/dims';
import { apartFrom, follow, type Frame, frameOf } from './scene/framing';
import { LEVELS, Pacer, QualityControl, startLevel } from './scene/quality';
import { CameraRig, SHOTS, type Shot } from './scene/rig';
import { Stage } from './scene/stage';
import { Timeline } from './scene/timeline';
import type { TwinSnapshot } from './twin/backend';
import { Ad5mFault, Ad5mInput } from './twin/layout.gen';
import { openSource } from './twin/native-page';
import { OpeningView } from './twin/opening';
import { Alerts, alertsOf } from './ui/alerts';
import { Callouts, PartNote } from './ui/callouts';
import { button, FILAMENTS, inkOn, select, showLegend, VIEW_OPTIONS } from './ui/controls';
import { Demo, DemoScreen, layerOf } from './ui/demo';
import { Dock } from './ui/dock';
import { link } from './ui/link';
import { blockName, CHIPS, PICKABLE, partName, selectionOf, underFinger } from './ui/map/blocks';
import { BrowserMachine, machineMaker, STAGES } from './ui/machine';
import { hasSpeed, inactive, SourceBar, touchHint } from './ui/source';
import { StickControl } from './ui/stick';
import { TouchInput } from './ui/touch';

function el<T extends HTMLElement>(id: string): T {
  const e = document.getElementById(id);
  if (!e) throw new Error(`Missing #${id}`);
  return e as T;
}

/** Where the published recording lies; set when the site is built. */
const RECORDING: unknown = import.meta.env['VITE_OPENING'];
/** An empty manifest: OpeningView goes to the simulated run without a failing request. */
const NO_RECORDING = 'data:application/json,{}#';
/**
 * Directory with qemu-system-arm.js, its .wasm and eboard_iap_64k.bin
 * (scripts/build-iap.sh); set when the site is built. One build of QEMU per
 * name. Without it the page has no live machine.
 */
const MACHINE: unknown = import.meta.env['VITE_MACHINE'];

/** Parts that the Electronics view shows. */
const ON_MAINBOARD: ReadonlySet<string> = new Set(['soc_t113', 'mcu_main', 'emmc', 'wifi', 'tmc_x', 'tmc_y', 'tmc_z']);

const view = el('view');
const wait = el('wait');
const bar = el<HTMLProgressElement>('wait-bar');
const waitText = el('wait-text');
const read = el('read');
const live = el('live');
const legend = el('legend');
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const nextFrame = () => new Promise<number>((r) => requestAnimationFrame(r));

/**
 * On a first visit twin/isolation.ts installs a service worker and reloads
 * the page. Loading the model before that would be wasted; go on after 4 s if
 * the reload does not come.
 */
async function settled(): Promise<void> {
  const reloads = !crossOriginIsolated && isSecureContext && 'serviceWorker' in navigator && !navigator.serviceWorker.controller;
  if (reloads) await new Promise((r) => setTimeout(r, 4000));
}

async function run(): Promise<void> {
  await settled();
  const canvas = document.createElement('canvas');
  canvas.id = 'stage';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', '3D view of the printer. Arrow keys turn the view, Shift and arrow keys move it, plus and minus zoom.');
  view.prepend(canvas);
  let stage: Stage;
  try {
    stage = new Stage(canvas);
  } catch (e) {
    canvas.remove();
    throw new Error('This browser cannot start WebGL 2, which the 3D view needs.', { cause: e });
  }
  const growth = new PrintGrowth();
  const quality = new QualityControl(startLevel(stage.renderer.getContext()));
  const pacer = new Pacer(stage.renderer.getContext() as WebGL2RenderingContext);
  const rig = new CameraRig(stage.camera, canvas, still);
  stage.camera.fov = 26;
  let framed: Frame | null = null;
  rig.live = (s, dt) => {
    if (!s.follows) {
      framed = null;
      return s;
    }
    const want = frameOf(growth.extent(), stage.state.pos, stage.camera.aspect, s.az);
    // With reduced motion the picture stands still until it has to move.
    if (!still()) framed = follow(framed, want, dt);
    else if (!framed || dt === Infinity || apartFrom(framed, want) > 15) framed = want;
    return { ...s, target: [framed.x, NOZZLE_Y + framed.up, -KY - framed.y], w: framed.w, h: framed.h };
  };

  const applyQuality = () => {
    const q = LEVELS[quality.level]!;
    if (quality.level === 0) {
      stage.simplify();
      el('plain').hidden = false;
    }
    stage.configure(q);
    stage.shadowEvery = q.shadowEvery;
    growth.lodPx = q.lod;
    fit();
  };
  const fit = () => {
    const w = Math.max(1, view.clientWidth);
    const h = Math.max(1, view.clientHeight);
    const q = LEVELS[quality.level]!;
    stage.resize(w, h, q.dpr < 1 ? q.dpr : Math.min(devicePixelRatio, q.dpr));
    rig.reframe();
  };
  applyQuality();
  rig.go(SHOTS[0]!, true);
  await stage.load((f) => (bar.value = f));
  stage.bedSpace.add(growth.group);
  stage.onProbe = (map, gain) => growth.setEnvironment(map, gain);
  stage.renewProbe();
  stage.state.led = 0.85;
  stage.applyState(0);
  rig.update(0);
  stage.render(0);
  waitText.textContent = 'Preparing the first run';
  bar.removeAttribute('value');
  await nextFrame();

  // Made only when there is no recording to show.
  let demo: Demo | null = null;
  const recorded = typeof RECORDING === 'string' && RECORDING !== '';
  const twin = new OpeningView(recorded ? RECORDING : NO_RECORDING, { fallback: () => (demo = new Demo()).twin });
  const line = new Timeline(twin);
  line.onRecords = (r) => growth.add(r);
  /** Index into growth.layers while an earlier layer is shown, else null. */
  let look: number | null = null;
  line.onReset = () => {
    growth.clear();
    look = null;
    stage.stale = true;
  };
  twin.onReset(() => line.reset());
  const screen = new DemoScreen();
  let fbSeq = -1;

  const setFilament = (hex: string) => {
    growth.setStyle({ color: new THREE.Color(hex), roughness: 0.34 });
    stage.setFilament(hex);
    document.documentElement.style.setProperty('--fill', hex);
    document.documentElement.style.setProperty('--on-fill', inkOn(hex));
    fill = hex;
    screenDue = 0;
  };
  let fill: string = FILAMENTS[0][0];
  let screenDue = 0;
  setFilament(fill);

  // Camera views.
  const shots = el('shots');
  let explodeTo = 0;
  const slider = document.createElement('input');
  const setInput = (bit: number, on: boolean) => {
    if (twin.state().interactive) twin.send({ op: 'input', bit, active: on });
  };
  const isClosed = (bit: number) => ((twin.snapshot()?.inputs ?? bit) & bit) !== 0;
  const go = (s: Shot, instant = false) => {
    rig.go(s, instant);
    explodeTo = s.explode ?? 0;
    slider.value = String(explodeTo);
    if (instant) stage.explode = explodeTo;
    stage.openBay(s.bay === true);
    stage.seeThrough = s.through ?? null;
    mark();
  };
  const hint = el('hint');
  const shotButtons = SHOTS.map((s) => button(s.label, () => go(s), s === rig.current));
  const screenButton = shotButtons[SHOTS.findIndex((s) => s.id === 'screen')]!;
  const touch = new TouchInput(
    stage,
    canvas,
    () => twin.state().interactive,
    (p) => {
      twin.send({ op: 'touch', ...p });
      screen.touch = p;
      screenDue = 0;
      view.dataset['touch'] = `${p.x},${p.y},${p.down ? 'down' : 'up'}`;
    },
    () => screenButton.focus(),
  );
  // From the keyboard, the way to the display leads on to its keys.
  screenButton.addEventListener('click', (e) => {
    if (e.detail !== 0) return;
    touch.update(true);
    touch.pad.focus();
  });
  const mark = () => {
    SHOTS.forEach((s, i) => shotButtons[i]!.setAttribute('aria-pressed', String(s === rig.current)));
    hint.textContent = touchHint(twin.state());
    hint.hidden = rig.current?.id !== 'screen';
  };
  rig.onFree = mark;
  shots.append(...shotButtons);
  shots.hidden = false;

  // Printer and view controls.
  const tools = el('tools');
  const door = button('Door open', () => setInput(Ad5mInput.AD5M_IN_DOOR_CLOSED, !isClosed(Ad5mInput.AD5M_IN_DOOR_CLOSED)), false);
  const lid = button('Lid open', () => setInput(Ad5mInput.AD5M_IN_LID_CLOSED, !isClosed(Ad5mInput.AD5M_IN_LID_CLOSED)), false);
  const why = document.createElement('span');
  why.className = 'why';
  const stick = new StickControl();
  // A file dropped beside a file field would replace the page, and with it the machine.
  const drop = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files') || e.target instanceof HTMLInputElement) return;
    e.preventDefault();
    if (e.type === 'drop') void stick.plug([...e.dataTransfer.files]);
    else e.dataTransfer.dropEffect = stick.ready ? 'copy' : 'none';
  };
  addEventListener('dragover', drop);
  addEventListener('drop', drop);
  const thermal = button('Thermal view', () => setThermal(!stage.thermal), false);
  const setThermal = (on: boolean) => {
    stage.setThermal(on);
    thermal.setAttribute('aria-pressed', String(on));
    updateLegend();
  };
  const room = button('Room lights', () => setRoom(stage.room === 'dark'), true);
  const setRoom = (lit: boolean) => {
    stage.setRoom(lit ? 'studio' : 'dark');
    document.documentElement.dataset['room'] = lit ? 'studio' : 'dark';
    room.setAttribute('aria-pressed', String(lit));
    dock.refresh();
  };
  const updateLegend = () => {
    const v = growth.getView();
    const r: readonly [number, number] = stage.thermal ? stage.post.range : v === 'plastic' ? [0, 0] : growth.ranges[v];
    showLegend(legend, v, r, stage.thermal);
  };
  slider.type = 'range';
  slider.min = '0';
  slider.max = '1';
  slider.step = '0.01';
  slider.value = '0';
  slider.addEventListener('input', () => {
    explodeTo = Number(slider.value);
    stage.explode = explodeTo;
  });
  const apart = document.createElement('label');
  apart.className = 'tool';
  apart.append('Take apart', slider);
  const layer = document.createElement('input');
  layer.type = 'range';
  layer.min = '0';
  layer.max = layer.value = '0';
  const layerText = document.createElement('output');
  layer.addEventListener('input', () => {
    look = Number(layer.value) >= growth.layers.length - 1 ? null : Number(layer.value);
    readDue = 0;
  });
  const back = document.createElement('label');
  back.className = 'tool';
  back.append('Layer', layer, layerText);
  const sound = new Sound((part, out) => stage.part(part).getWorldPosition(out));
  const loud = button('Sound', () => {
    sound.toggle(!sound.on);
    loud.setAttribute('aria-pressed', String(sound.on));
  }, false);
  const more = button('Controls', () => {
    const open = tools.toggleAttribute('data-open');
    more.setAttribute('aria-expanded', String(open));
  });
  more.className = 'more';
  more.setAttribute('aria-expanded', 'false');
  // Always in reach; on a phone only the first, and the speed of a recording.
  room.classList.add('keep');
  loud.classList.add('keep-wide');
  const speed = select('Speed', [['1', '1x'], ['4', '4x'], ['16', '16x']], '1', (v) => twin.setSpeed(Number(v)));
  speed.classList.add('keep-wide');
  tools.append(
    more, room, loud, speed, door, lid, why, stick.toggle, stick.text, apart, back,
    select('Colour by', VIEW_OPTIONS, 'plastic', (v) => {
      growth.setView(BEAD_VIEWS.find((b) => b === v) ?? 'plastic', false);
      stage.stale = true;
      updateLegend();
    }),
    thermal,
    select('Filament', FILAMENTS, fill, setFilament),
  );
  tools.hidden = false;

  const callouts = new Callouts(view, (n) => stage.part(n));
  const dock = new Dock(el('dock'), el<HTMLButtonElement>('dock-toggle'), twin);

  // One selection for the memory map and the 3D view.
  const partNote = new PartNote(view, () => dock.reveal('memory'), () => link.select(null));
  link.on((s) => {
    stage.mark(s?.parts ?? []);
    const regions = twin.mmioRegions();
    const names = (s?.blocks ?? []).flatMap((b) => {
      const at = regions.find((q) => q.core === b.core && q.base >>> 0 === b.base);
      return at ? [`${blockName(at)} of ${CHIPS[b.core]!.name}`] : [];
    });
    partNote.set(s ? partName(s.parts[0]!) : null, names.length ? names.join(', ') : 'Open the memory map');
  });
  link.reveal = () => {
    const part = link.current?.parts[0];
    if (!part) return;
    const own = SHOTS.find((q) => q.id === (part === 'screen_glass' ? 'screen' : ON_MAINBOARD.has(part) ? 'boards' : ''));
    if (own) {
      go(own);
      return;
    }
    const { centre, size } = stage.extent(part, 1);
    const across = Math.max(60, size.length());
    go({ id: 'part', label: partName(part), target: [centre.x, centre.y, centre.z], az: -24, el: 18, w: across * 3, h: across * 2.4, explode: 1 });
  };
  // A click that does not turn the view picks a part.
  let press: { x: number; y: number } | null = null;
  canvas.addEventListener('pointerdown', (e) => {
    press = e.isPrimary && e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
  });
  canvas.addEventListener('pointerup', (e) => {
    // A finger is less steady than a mouse.
    if (!press || Math.hypot(e.clientX - press.x, e.clientY - press.y) > (e.pointerType === 'mouse' ? 5 : 12)) return;
    press = null;
    const r = canvas.getBoundingClientRect();
    const at = (dx: number, dy: number) => stage.pick(((e.clientX + dx - r.left) / r.width) * 2 - 1, 1 - ((e.clientY + dy - r.top) / r.height) * 2, PICKABLE);
    const hit = e.pointerType === 'mouse' ? at(0, 0) : underFinger(at);
    if (hit) link.select(selectionOf(hit));
    else if (link.current) link.select(null);
  });
  const alerts = new Alerts(view);
  const machine = typeof MACHINE === 'string' && MACHINE !== '' ? new BrowserMachine(twin, machineMaker(MACHINE, () => chamberPicture(), () => growth.kept())) : null;
  const source = new SourceBar(twin, el('source'), el('transport'), el('start'), recorded, machine);
  let shown = '';
  twin.onState((s) => {
    source.changed(s);
    const key = s.ended ? 'ended' : s.source;
    if (key === shown) return;
    shown = key;
    // Before the machine reports new plastic.
    growth.keeps = key === 'live' && machine !== null;
    const plastic = key === 'live' ? machine?.takePlastic() : null;
    if (plastic) growth.restore(plastic, line.now);
    document.title = `AD5M digital twin: ${s.label}`;
    const reason = inactive(s);
    for (const b of [door, lid]) b.setAttribute('aria-disabled', String(reason !== null));
    why.textContent = reason === null ? '' : `${reason}: door and lid ${s.ended ? 'stay as they are' : 'follow it'}.`;
    why.hidden = reason === null;
    // A recording is long: its speed stays in reach on a phone.
    speed.classList.toggle('keep', s.source === 'recording');
    speed.hidden = !hasSpeed(s);
    stick.use(s.source === 'live' && !s.ended ? machine?.port ?? null : null);
    fbSeq = -1;
    screenDue = sayDue = 0;
    mark();
    dock.locked = reason;
    dock.refresh();
  });
  new ResizeObserver(fit).observe(view);

  const names: HTMLElement[] = [];
  const rows = ['Nozzle', 'Bed', 'Layer', 'Height'].map((k) => {
    const dt = document.createElement('dt');
    dt.textContent = k;
    names.push(dt);
    const dd = document.createElement('dd');
    const pair = document.createElement('div');
    pair.append(dt, dd);
    read.append(pair);
    return dd;
  });
  read.hidden = false;

  // Recordings carry chapters, not all of them a boot stage.
  const stageOf = (n: number) => source.chapter() ?? STAGES[n] ?? String(n);

  const S = stage.state;
  let last = performance.now();
  let readDue = 0;
  let sayDue = 0;
  let frames = 0;
  /** Wall time since the last picture, s, and the machine time it showed. */
  let since = 0;
  let clock = NaN;
  let drew = false;
  /** Machine time of the picture: now, or the end of the layer looked back at. */
  let showing = 0;
  const nozzle: [number, number, number] = [0, 0, 0];
  let heard = NaN;
  let quiet = 0;
  let faults = 0;
  /** Bring the scene's state up to the machine's, `dt` seconds after the last call. */
  const catchUp = (dt: number): TwinSnapshot | null => {
    line.tick(dt);
    const s = line.latest;
    if (!s) return null;
    S.pos = [line.pose[0]!, line.pose[1]!, line.pose[2]!];
    S.steps = [line.steps[0]!, line.steps[1]!, line.steps[2]!, line.steps[3]!];
    S.filamentMm = line.pose[3]!;
    S.temp = s.temp;
    S.fan = s.fan;
    S.led = s.ledChamber;
    S.backlight = s.lcdBacklight;
    S.servoDeg = s.servoDeg;
    S.doorClosed = (s.inputs & Ad5mInput.AD5M_IN_DOOR_CLOSED) !== 0;
    S.lidClosed = (s.inputs & Ad5mInput.AD5M_IN_LID_CLOSED) !== 0;
    S.stalled = s.motorStalled;
    S.stepHz = s.motorStepHz;
    S.hotendSensorLoose = (s.faults & Ad5mFault.AD5M_FAULT_THERM_HOTEND_LOOSE) !== 0;
    S.bedSensorLoose = (s.faults & Ad5mFault.AD5M_FAULT_THERM_BED_LOOSE) !== 0;
    S.filament = (s.inputs & Ad5mInput.AD5M_IN_FILAMENT) !== 0;
    S.usbStick = (s.inputs & Ad5mInput.AD5M_IN_USB_STICK) !== 0;
    growth.setLoose((s.faults & Ad5mFault.AD5M_FAULT_BED_DETACH) !== 0);
    const past = look === null ? undefined : growth.layers[look];
    if (past && growth.pose(past.tEnd, nozzle)) {
      S.pos = [...nozzle];
      S.stalled = 0;
      showing = past.tEnd;
    } else {
      look = null;
      showing = line.now;
    }
    return s;
  };
  const frame = (now: number) => {
    requestAnimationFrame(frame);
    const ms = now - last;
    last = now;
    const dt = Math.min(0.1, Math.max(0, ms / 1000));
    demo?.advance(5);
    const s = catchUp(dt);
    if (s) {
      wait.hidden = true;
      if (shown === 'simulated') {
        if (now >= screenDue) {
          screenDue = now + 500;
          stage.uploadScreen(screen.draw(s, fill));
        }
      } else if (s.fbSeq !== fbSeq) {
        const px = twin.framebuffer();
        if (px) stage.uploadScreen(px);
        fbSeq = s.fbSeq;
      }
      if (line.now !== heard) quiet = now + 300;
      heard = line.now;
      sound.update(s, now < quiet, stage.camera);
      if (now >= readDue) {
        readDue = now + 250;
        const top = growth.layers.length - 1;
        layer.max = String(Math.max(0, top));
        layer.value = String(look ?? Math.max(0, top));
        layerText.textContent = look === null ? 'now' : `${look + 1} of ${top + 1}`;
        layer.setAttribute('aria-valuetext', look === null ? 'now' : `layer ${look + 1} of ${top + 1}`);
        alerts.update(s, shown === 'simulated', look === null ? null : `Looking back at layer ${look + 1}. The printer goes on at layer ${top + 1}.`);
        if (s.faults !== faults) sayDue = 0;
        faults = s.faults;
        view.dataset['x'] = S.pos[0].toFixed(2);
        view.dataset['camera'] = rig.where();
        view.dataset['beads'] = String(growth.records);
        const third = shown === 'simulated' ? `${layerOf(s.pos[2])} of ${DEMO.layers}` : stageOf(s.bootStage);
        names[2]!.textContent = shown === 'simulated' ? 'Layer' : 'Stage';
        const text = [`${s.temp.hotend.toFixed(0)} °C`, `${s.temp.bed.toFixed(0)} °C`, third, `${s.pos[2].toFixed(2)} mm`];
        source.move();
        rows.forEach((r, i) => (r.textContent = text[i]!));
        door.setAttribute('aria-pressed', String(!S.doorClosed));
        lid.setAttribute('aria-pressed', String(!S.lidClosed));
      }
      if (now >= sayDue) {
        sayDue = now + 30000;
        const what = shown === 'simulated' ? `layer ${layerOf(s.pos[2])} of ${DEMO.layers}` : `stage ${stageOf(s.bootStage)}`;
        live.textContent = `${twin.state().label}: ${what}, nozzle ${s.temp.hotend.toFixed(0)} degrees. ${alertsOf(s, shown === 'simulated').join(' ')}`;
      }
    }
    if (Math.abs(explodeTo - stage.explode) > 0.001) {
      stage.explode = still() ? explodeTo : stage.explode + (explodeTo - stage.explode) * (1 - Math.exp(-dt * 4));
    } else stage.explode = explodeTo;
    rig.update(dt);
    since += dt;
    const free = pacer.free(now);
    const draw = free && stage.changed(showing);
    if (draw) {
      stage.applyState(since, line.now !== clock);
      since = 0;
      clock = line.now;
      growth.update(showing, S.temp.chamber, stage.camera, stage.post.height, look === null ? S.pos : null);
      stage.render(now / 1000);
      pacer.drew(now);
      callouts.update(stage.camera, stage.explode);
      touch.update(rig.current?.id === 'screen');
      const part = link.current?.parts[0];
      if (part) partNote.update(stage.spot(part));
    }
    frames++;
    // Only frames in a row, or one measured to its end, say what drawing costs.
    const took = pacer.took() ?? (draw && drew ? ms : null);
    drew = draw;
    if (took !== null && frames > 40 && (demo?.progress ?? 1) === 1 && quality.frame(took)) applyQuality();
    if (frames >= 20 && free) document.body.dataset['ready'] = '1';
  };
  /** For the emulated USB camera, once a live machine asks for pictures. */
  const chamberPicture = () => {
    // No animation frames come while the tab is hidden, so nothing else follows the machine.
    if (document.hidden) {
      const now = performance.now();
      catchUp((now - last) / 1000);
      last = now;
    }
    const colour = growth.getView();
    return stage.chamberPicture([line.pose[0]!, line.pose[1]!, line.pose[2]!], (view, height) => {
      const page = view === stage.camera;
      growth.setView(page ? colour : 'plastic', false);
      growth.update(page ? showing : line.now, S.temp.chamber, view, height);
    });
  };
  openSource(twin);
  requestAnimationFrame(frame);
  if (import.meta.env.DEV) Object.assign(window, { applyQuality, chamberPicture, sound, stage, growth, rig, line, twin, quality, go, SHOTS, link, setRoom, setThermal, dock });
}

run().catch((e: unknown) => {
  waitText.textContent = e instanceof Error ? e.message : 'The 3D view failed to start.';
  bar.hidden = true;
  wait.hidden = false;
  console.error('Printer view failed', e);
});
