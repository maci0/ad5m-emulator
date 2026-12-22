// Entry page: the printer view on a recording or a simulated run, with
// instruments beside it.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { BEAD_VIEWS, PrintGrowth } from './scene/beads';
import { DEMO } from './scene/demo-gcode';
import { LEVELS, QualityControl, startLevel } from './scene/quality';
import { CameraRig, SHOTS, type Shot } from './scene/rig';
import { Stage } from './scene/stage';
import { Timeline } from './scene/timeline';
import fontLicence from './styles/fonts/OFL-B612.txt?url';
import { Ad5mInput } from './twin/layout.gen';
import { OpeningView } from './twin/opening';
import { Callouts } from './ui/callouts';
import { button, FILAMENTS, inkOn, select, showLegend, VIEW_OPTIONS } from './ui/controls';
import { Demo, DemoScreen, layerOf } from './ui/demo';
import { Dock } from './ui/dock';
import { INACTIVE, SourceBar, TOUCH } from './ui/source';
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
/** By Ad5mBootStage. */
const STAGES = ['Off', 'Boot ROM', 'Boot0', 'U-Boot', 'Kernel', 'System', 'Screen', 'Klipper'] as const;

const view = el('view');
const wait = el('wait');
const bar = el<HTMLProgressElement>('wait-bar');
const waitText = el('wait-text');
const read = el('read');
const live = el('live');
const legend = el('legend');
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const licence = document.createElement('a');
licence.href = fontLicence;
licence.textContent = 'Font licence';
el('note').append(' ', licence);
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
  const rig = new CameraRig(stage.camera, canvas, still);
  stage.camera.fov = 26;

  const applyQuality = () => {
    const q = LEVELS[quality.level]!;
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
  line.onReset = () => growth.clear();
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
  const opened = new Set<number>();
  const go = (s: Shot, instant = false) => {
    rig.go(s, instant);
    explodeTo = s.explode ?? 0;
    slider.value = String(explodeTo);
    if (instant) stage.explode = explodeTo;
    stage.openBay(s.bay === true);
    // A view may open the door or lid; the next one closes only what a view
    // opened, never what the visitor did.
    for (const [name, bit] of [['door', Ad5mInput.AD5M_IN_DOOR_CLOSED], ['lid', Ad5mInput.AD5M_IN_LID_CLOSED]] as const) {
      if (s.open === name && isClosed(bit) && twin.state().interactive) {
        setInput(bit, false);
        opened.add(bit);
      } else if (s.open !== name && opened.delete(bit)) setInput(bit, true);
    }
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
    hint.textContent = TOUCH[twin.state().source];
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
  const more = button('Controls', () => {
    const open = tools.toggleAttribute('data-open');
    more.setAttribute('aria-expanded', String(open));
  });
  more.className = 'more';
  more.setAttribute('aria-expanded', 'false');
  room.classList.add('keep');
  tools.append(
    more, room, door, lid, why, apart,
    select('Colour by', VIEW_OPTIONS, 'plastic', (v) => {
      growth.setView(BEAD_VIEWS.find((b) => b === v) ?? 'plastic', false);
      updateLegend();
    }),
    thermal,
    select('Filament', FILAMENTS, fill, setFilament),
    select('Speed', [['1', '1x'], ['4', '4x'], ['16', '16x']], '1', (v) => twin.setSpeed(Number(v))),
  );
  tools.hidden = false;

  const callouts = new Callouts(view, (n) => stage.part(n));
  const dock = new Dock(el('dock'), el<HTMLButtonElement>('dock-toggle'), twin);
  const source = new SourceBar(twin, el('source'), el('transport'), el('start'), recorded);
  let shown = '';
  twin.onState((s) => {
    source.changed(s);
    if (s.source === shown) return;
    shown = s.source;
    document.title = `AD5M digital twin: ${s.label}`;
    const reason = INACTIVE[s.source];
    for (const b of [door, lid]) b.setAttribute('aria-disabled', String(reason !== null));
    why.textContent = reason === null ? '' : `${reason}: door and lid follow it.`;
    why.hidden = reason === null;
    // What a view opened belongs to the previous source.
    opened.clear();
    fbSeq = -1;
    screenDue = sayDue = 0;
    mark();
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
  const frame = (now: number) => {
    requestAnimationFrame(frame);
    const ms = now - last;
    last = now;
    const dt = Math.min(0.1, Math.max(0, ms / 1000));
    demo?.advance(5);
    line.tick(dt);
    const s = line.latest;
    if (s) {
      wait.hidden = true;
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
      if (now >= readDue) {
        readDue = now + 250;
        view.dataset['x'] = S.pos[0].toFixed(2);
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
        live.textContent = `${twin.state().label}: ${what}, nozzle ${s.temp.hotend.toFixed(0)} degrees.`;
      }
    }
    if (Math.abs(explodeTo - stage.explode) > 0.001) {
      stage.explode = still() ? explodeTo : stage.explode + (explodeTo - stage.explode) * (1 - Math.exp(-dt * 4));
    } else stage.explode = explodeTo;
    stage.applyState(dt);
    rig.update(dt);
    growth.update(line.now, S.temp.chamber, stage.camera, stage.post.height);
    stage.render(now / 1000);
    callouts.update(stage.camera, stage.explode);
    touch.update(rig.current?.id === 'screen');
    if (++frames > 40 && (demo?.progress ?? 1) === 1 && quality.frame(ms)) applyQuality();
    if (frames === 20) document.body.dataset['ready'] = '1';
  };
  void twin.start();
  requestAnimationFrame(frame);
  if (import.meta.env.DEV) Object.assign(window, { stage, growth, rig, line, twin, quality, go, SHOTS, setRoom, setThermal, dock });
}

run().catch((e: unknown) => {
  waitText.textContent = e instanceof Error ? e.message : 'The 3D view failed to start.';
  bar.hidden = true;
  wait.hidden = false;
  console.error('Printer view failed', e);
});
