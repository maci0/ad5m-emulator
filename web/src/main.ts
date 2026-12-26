// Entry page: the printer view on a recording or a simulated run, with
// instruments beside it.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { Sound } from './audio/sound';
import { shownBy } from './disk/gcode-file';
import { keepFiles } from './disk/private-window';
import { FORGE_X_DISK, takes } from './disk/room';
import { BEAD_VIEWS, PrintGrowth } from './scene/beads';
import { cameraHint, PICTURE } from './scene/chamber';
import { DEMO } from './scene/demo-gcode';
import { fanDuty } from './scene/fans';
import { apartFrom, boxOf, follow, type Frame, frameOf, frameOfPart, hasLeft, type Inset, LOW, nameRoom, taken, throughDoor } from './scene/framing';
import { LEVELS, Pacer, QualityControl, startLevel } from './scene/quality';
import { apartShot, CameraRig, SHOTS, type Shot } from './scene/rig';
import { STAGES } from './panels/stages';
import { fmtFixed } from './panels/visibility';
import { Stage } from './scene/stage';
import { Timeline } from './scene/timeline';
import type { TwinSnapshot } from './twin/backend';
import { isHome } from './twin/chapters';
import { Ad5mBootStage, Ad5mFault, Ad5mInput } from './twin/layout.gen';
import { openSource } from './twin/native-page';
import { OpeningView } from './twin/opening';
import { Alerts, Telling, alertsOf, wrong } from './ui/alerts';
import { Callouts, PartNote } from './ui/callouts';
import { button, FILAMENTS, inkOn, select, showLegend, VIEW_OPTIONS } from './ui/controls';
import { Demo, DemoScreen, layerOf } from './ui/demo';
import { DisplayView } from './ui/display';
import { Dock } from './ui/dock';
import { icon, pictured } from './ui/icon';
import { link } from './ui/link';
import { blockName, CHIPS, PICKABLE, partName, selectionOf, underFinger } from './ui/map/blocks';
import { BrowserMachine, machineMaker } from './ui/machine';
import { startsForgeX } from './disk/stick-content';
import { PowerButton } from './ui/power';
import { hasSpeed, inactive, SourceBar, touchHint } from './ui/source';
import { isWarm, type PrinterRules, StickControl, touchedLately } from './ui/stick';
import { StickFiles } from './ui/stick-files';
import { Installers } from './ui/installers';
import { Examples } from './ui/examples';
import { newerText, watchNewer } from './ui/newer';
import { version } from '../../tools/package.json' with { type: 'json' };
import { readLeftStick } from './vm/machine';
import { TouchInput, type TouchPoint } from './ui/touch';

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
 * name. Without it the page cannot run the real firmware.
 */
const MACHINE: unknown = import.meta.env['VITE_MACHINE'];
/** What the programs of the release give. Only the systems that it has a program for. */
const LOCALLY = 'The printer as a program on your own computer: faster, works offline after the first start, and slicers can reach it. For Linux.';

/** Parts that the Electronics view shows. */
const ON_MAINBOARD: ReadonlySet<string> = new Set(['soc_t113', 'mcu_main', 'emmc', 'wifi', 'tmc_x', 'tmc_y', 'tmc_z']);

const view = el('view');
const wait = el('wait');
const bar = el<HTMLProgressElement>('wait-bar');
const waitText = el('wait-text');
const read = el('read');
const live = el('live');
const legend = el('legend');
/** How long after a request the software counts as reading the camera, s of the printer's time: it takes one picture a second. */
const READS = 5;
const TURNS = '3D view of the printer. Arrow keys turn the view, Shift and arrow keys move it, plus and minus zoom.';
const word = (text: string) => Object.assign(document.createElement('span'), { textContent: text });
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
/** Whether one lies over the other, as far as both are shown. */
const meet = (a: Element, b: Element): boolean => {
  const [p, q] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
  return p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom;
};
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
  canvas.setAttribute('aria-label', TURNS);
  view.prepend(canvas);
  let stage: Stage;
  try {
    stage = new Stage(canvas);
  } catch (e) {
    canvas.remove();
    throw new Error('This browser cannot start WebGL 2, which the 3D view needs. Switch on hardware acceleration in its settings, or open the page in a current Chrome, Edge, Firefox or Safari.', { cause: e });
  }
  const growth = new PrintGrowth();
  const quality = new QualityControl(startLevel(stage.renderer.getContext()));
  const pacer = new Pacer(stage.renderer.getContext() as WebGL2RenderingContext);
  const rig = new CameraRig(stage.camera, canvas, still);
  stage.camera.fov = 26;
  let framed: Frame | null = null;
  /** The head has left the part. */
  let alone = false;
  rig.live = (s, dt) => {
    if (!s.follows) {
      framed = null;
      return s;
    }
    const part = alone ? growth.lies() : null;
    const want = part ? frameOfPart(part, stage.state.pos[2]) : frameOf(growth.extent(), stage.state.pos, stage.camera.aspect, s.az);
    // With reduced motion the picture stands still until it has to move.
    if (!still()) framed = follow(framed, want, dt);
    else if (!framed || dt === Infinity || apartFrom(framed, want) > 15) framed = want;
    return { ...s, ...throughDoor(framed, s.az, s.el, stage.camera.fov, stage.camera.aspect), w: framed.w, h: framed.h };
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
  /** What the legend, the notes and the controls lie over in the view. */
  const covered = { above: 0, left: 0, below: 0, beside: 0, middle: false };
  /** What lies over the edges of the picture: the note, on a low screen the views, on a phone the open controls. */
  const inset = (w: number, h: number): Inset => {
    const side = Math.max(12, w * 0.04);
    const box = view.getBoundingClientRect();
    const s = el('shots').getBoundingClientRect();
    const over = s.height > 0 && s.top < box.bottom && s.left < box.left + w / 2;
    const { right, bottom } = taken(w, h, covered);
    return { top: Math.max(10, h * 0.04), right: Math.max(side, right + 8), bottom: Math.max(el('note').offsetHeight + 16, bottom + 8), left: over ? s.right - box.left + 10 : side };
  };
  /** The view "Camera" is on. Its picture has the shape of the camera's, in the middle of a dark ground. */
  let eye = false;
  /** The canvas in the view, px. */
  let box = { x: 0, y: 0, w: 1, h: 1 };
  const fit = () => {
    const w = Math.max(1, view.clientWidth);
    const h = Math.max(1, view.clientHeight);
    rig.picture = { w, h, inset: inset(w, h), names: nameRoom(w, h, covered), taken: taken(w, h, covered), beside: covered.beside, notes: { w: covered.left && covered.left + 8, h: covered.above + 8, keeps: 0.8 } };
    const q = LEVELS[quality.level]!;
    if (eye) {
      const { top, right, bottom, left } = inset(w, h);
      const shape = PICTURE.width / PICTURE.height;
      // Its line stands below it, above the note about the project; in a low picture between the views and the right edge there is room beside it.
      if (h < LOW && w > h) box = { ...boxOf(shape, w, h, { top: 6, right: taken(w, h, covered).right && right, bottom: 34, left }), x: Math.round(left) };
      else box = boxOf(shape, w, h, { top, right: 0, bottom: Math.max(bottom, 64), left: 0 });
    } else box = { x: 0, y: 0, w, h };
    Object.assign(canvas.style, eye ? { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` } : { left: '', top: '', width: '', height: '' });
    for (const [name, px] of [['left', box.x], ['top', box.y], ['right', box.x + box.w], ['bottom', box.y + box.h]] as const) view.style.setProperty(`--box-${name}`, `${px}px`);
    if (stage.resize(box.w, box.h, q.dpr < 1 ? q.dpr : Math.min(devicePixelRatio, q.dpr))) quality.again();
    rig.reframe();
  };
  applyQuality();
  rig.go(SHOTS[0]!, true);
  await stage.load((f) => (bar.value = f)).catch((cause: unknown) => {
    throw new Error('The printer model did not load. Check the connection and reload the page.', { cause });
  });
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
  const sound = new Sound((part, out) => stage.part(part).getWorldPosition(out), () => loud.setAttribute('aria-pressed', 'false'));
  line.onRecords = (r) => {
    growth.add(r);
    sound.records(r, r.tEnd[r.count - 1]!);
  };
  /** Index into growth.layers while an earlier layer is shown, else null. */
  let look: number | null = null;
  /** When the machine on this page last asked for a picture of its camera, s of its time. */
  let pictureAsked = -Infinity;
  line.onReset = () => {
    growth.clear();
    sound.forget();
    pictureAsked = -Infinity;
    // By the clock of another run.
    touchedNs = null;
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
    if (eye !== (s.eye === true)) {
      eye = s.eye === true;
      stage.asChamber(eye);
      view.toggleAttribute('data-eye', eye);
      canvas.setAttribute('aria-label', eye ? 'What the camera in the chamber sees. This view does not turn.' : TURNS);
      fit();
    }
    rig.go(s, instant);
    explodeTo = s.explode ?? 0;
    slider.value = String(explodeTo);
    if (instant || eye) stage.explode = explodeTo;
    stage.openBay(s.bay === true);
    stage.seeThrough = s.through ?? null;
    mark();
  };
  const hint = el('hint');
  const shotButtons = SHOTS.map((s) => button(s.label, () => {
    // The mark of a part belongs to the picture it was chosen in, unless the map shows it.
    if (!dock.shows('memory')) link.select(null);
    go(s);
  }, s === rig.current));
  const screenButton = shotButtons[SHOTS.findIndex((s) => s.id === 'screen')]!;
  /** The printer's clock at the last touch. */
  let touchedNs: bigint | null = null;
  const takesTouch = () => twin.state().interactive && S.power;
  const touched = (p: TouchPoint) => {
    twin.send({ op: 'touch', ...p });
    touchedNs = line.latest?.vtimeNs ?? null;
    screen.touch = p;
    screenDue = 0;
    view.dataset['touch'] = `${p.x},${p.y},${p.down ? 'down' : 'up'}`;
  };
  const touch = new TouchInput(stage, canvas, takesTouch, touched, () => screenButton.focus());
  let powerHeld = false;
  const power = new PowerButton((down) => {
    powerHeld = down;
    const s = twin.state();
    if (s.source === 'live' && !s.ended) setInput(Ad5mInput.AD5M_IN_POWER_BTN, down);
    else if (down) source.powerOn();
  }, undefined, () => (twin.state().source === 'live' && !twin.state().ended && line.latest ? Number(line.latest.vtimeNs / 1_000_000n) : Infinity));
  power.onPicture(stage, canvas);
  const powerSwitch = () => {
    const b = power.wire(button('Power', () => {}));
    b.classList.add('power');
    b.title = 'The power button of the printer. It is down for as long as you hold it. The official firmware asks before it switches off, Forge-X does not, also during a print.';
    return b;
  };
  const panelScreen = new DisplayView(takesTouch, touched, () => el('tab-display').focus(), powerSwitch());
  // From the keyboard, the way to the display leads on to its keys.
  screenButton.addEventListener('click', (e) => {
    if (e.detail !== 0) return;
    touch.update(true);
    touch.pad.focus();
  });
  const mark = () => {
    SHOTS.forEach((s, i) => shotButtons[i]!.setAttribute('aria-pressed', String(s.id === rig.current?.id)));
    sayHint();
  };
  /** Forge-X turns the backlight from 0.80 down to 0.30 after a minute without a touch. */
  const DIM = 0.5;
  let dim = false;
  const sayHint = () => {
    // Of a printer that is switched off the note at the top tells it.
    hint.hidden = !eye && (rig.current?.id !== 'screen' || !S.power);
    if (hint.hidden) return;
    const s = twin.state();
    // Only the machine on this page tells when it wants a picture.
    const reads = s.source === 'live' && !s.ended && line.now - pictureAsked < READS;
    const words = eye ? cameraHint(reads) : touchHint(s, matchMedia('(pointer: coarse)').matches, false, dim);
    if (hint.textContent !== words) hint.textContent = words;
  };
  rig.onFree = mark;
  rig.swung = () => stage.swung();
  shots.append(...shotButtons);
  shots.hidden = false;
  fit();

  // Printer and view controls.
  const tools = el('tools');
  const door = button('Door open', () => setInput(Ad5mInput.AD5M_IN_DOOR_CLOSED, !isClosed(Ad5mInput.AD5M_IN_DOOR_CLOSED)), false);
  const lid = button('Lid open', () => setInput(Ad5mInput.AD5M_IN_LID_CLOSED, !isClosed(Ad5mInput.AD5M_IN_LID_CLOSED)), false);
  const why = document.createElement('span');
  why.className = 'why';
  keepFiles();
  const stick = new StickControl(() => ({
    forgeX: twin.usb?.addOns ?? (machine?.progress() ? machine.addOns : source.offersAddOns),
    startedOnce: machine?.progress()?.done === true || (machine?.disk?.startedOnce ?? null),
    printing: shown === 'live' && line.latest !== null && line.latest.temp.hotend > 150 && line.latest.motorStepHz.some((hz) => hz !== 0),
    warm: shown === 'live' && line.latest !== null && isWarm(line.latest),
    moves: shown === 'live' && line.latest !== null && line.latest.motorStepHz.some((hz) => hz !== 0),
    installs: machine?.progress()?.installs === true,
    forgeXBegins: ((p) => p?.forgeX === true && !p.done && p.ended === null)(machine?.progress()),
    restored: machine?.progress()?.restored === true,
    touched: shown === 'live' && line.latest !== null && touchedLately(line.latest.vtimeNs, touchedNs),
    ...display(),
  }), undefined, readLeftStick);
  stick.roomForForgeX = async () => machine?.disk?.stores ? takes(Math.max(0, FORGE_X_DISK - machine.disk.bytes)) : null;
  /** The page has seen the home screen of the official firmware since this start of the printer. */
  let stockHome = false;
  function display(): Pick<PrinterRules, 'shows' | 'home' | 'comes' | 'forgeXRuns' | 'forgeXStarts' | 'forgeXReads' | 'off'> {
    const live = shown === 'live';
    const shows = live ? shownBy(machine?.disk?.forgeX, machine?.own === true, stockHome) : null;
    return { shows, home: live && stockHome, comes: source.comes, off: !S.power || (!source.comes && (!live || twin.state().ended)), forgeXRuns: shows === 'forge-x', forgeXStarts: startsForgeX(live ? machine?.disk?.forgeX : undefined, machine?.progress()?.installs === true), forgeXReads: twin.usb?.forgeXReads ?? (machine?.progress() ? machine.forgeXReads : source.offersForgeXReads) };
  }
  const installers = new Installers(stick);
  const examples = new Examples(stick);
  const files = new StickFiles(stick, examples.folded(), installers.view());
  const { toggle, list } = examples.folded();
  // Beside "Print a G-code file".
  stick.choice.querySelector('button')?.after(toggle);
  stick.choice.querySelector('.why')?.before(list, installers.view());
  stick.onFiles = () => dock.reveal(files.id);
  stick.onQuestion = () => {
    if (extra.hidden && !stick.ready) dock.reveal(files.id);
  };
  /** To the display, with nothing over it. */
  const toDisplay = () => {
    if (meet(extra, view)) showExtra(false);
    if (meet(el('start'), view)) source.shut();
    if (matchMedia('(max-width: 600px)').matches && !el('dock').hidden) dock.show(false);
    if (rig.current?.id !== 'screen') go(SHOTS.find((s) => s.id === 'screen')!);
  };
  stick.onPrint = () => {
    if (stick.usable) toDisplay();
    else source.begin();
  };
  // A file dropped beside a file field would replace the page, and with it the machine.
  const drop = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files') || e.target instanceof HTMLInputElement) return;
    e.preventDefault();
    if (e.type === 'drop') void stick.drop(e.dataTransfer, files.dropFolder(e.target));
    else e.dataTransfer.dropEffect = 'copy';
  };
  addEventListener('dragover', drop);
  addEventListener('drop', drop);
  const thermal = button('Thermal view', () => setThermal(!stage.thermal), false);
  const setThermal = (on: boolean) => {
    stage.setThermal(on);
    stage.applyState(0);
    thermal.setAttribute('aria-pressed', String(on));
    view.toggleAttribute('data-thermal', on);
    updateLegend();
  };
  const room = button('Room lights', () => setRoom(stage.room === 'dark'), true);
  const setRoom = (lit: boolean) => {
    stage.setRoom(lit ? 'studio' : 'dark');
    document.documentElement.dataset['room'] = lit ? 'studio' : 'dark';
    room.setAttribute('aria-pressed', String(lit));
    dock.refresh();
  };
  const around = button('Room', () => {
    const on = stage.surroundings === 'paper';
    stage.setSurroundings(on ? 'room' : 'paper');
    rig.indoors = on;
    around.setAttribute('aria-pressed', String(on));
  }, true);
  around.title = 'Off: a plain background';
  let heat = '';
  const updateLegend = () => {
    const v = growth.getView();
    const r: readonly [number, number] = stage.thermal ? stage.post.range : v === 'plastic' ? [0, 0] : growth.ranges[v];
    showLegend(legend, v, r, stage.thermal);
    heat = stage.post.range.join();
  };
  slider.type = 'range';
  slider.min = '0';
  slider.max = '1';
  slider.step = '0.01';
  slider.value = '0';
  slider.addEventListener('input', () => {
    explodeTo = Number(slider.value);
    stage.explode = explodeTo;
    // The view goes back as the parts go out. One that the visitor has turned stays.
    const to = apartShot(explodeTo);
    if (rig.current?.whole) rig.change(to);
    else if (rig.current) go(to);
    mark();
  });
  const apart = document.createElement('label');
  apart.className = 'tool';
  apart.append(word('Take apart'), slider);
  const layer = document.createElement('input');
  layer.type = 'range';
  layer.min = '0';
  layer.max = layer.value = '0';
  layer.disabled = true;
  const layerText = document.createElement('output');
  layer.addEventListener('input', () => {
    look = Number(layer.value) >= growth.layers.length - 1 ? null : Number(layer.value);
    readDue = 0;
  });
  const back = document.createElement('label');
  back.className = 'tool';
  back.append(word('Layer'), layer, layerText);
  const loud = button('Sound', () => {
    sound.toggle(!sound.on);
    loud.setAttribute('aria-pressed', String(sound.on));
  }, false);
  // Rare controls wait behind one button.
  const extra = el('extra');
  const more = button('Controls', () => showExtra(extra.hidden !== false));
  more.append(icon('more'));
  pictured(more, 'adjust');
  more.className = 'more';
  more.setAttribute('aria-controls', extra.id);
  more.setAttribute('aria-expanded', 'false');
  const showExtra = (on: boolean) => {
    extra.hidden = !on;
    more.setAttribute('aria-expanded', String(on));
    if (on && meet(extra, el('start'))) source.shut();
  };
  for (const part of [more, extra]) {
    part.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || extra.hidden) return;
      showExtra(false);
      more.focus();
    });
  }
  const speed = select('Speed', [['1', '1×'], ['4', '4×'], ['16', '16×']], '1', (v) => twin.setSpeed(Number(v)));
  // It says itself what it is.
  speed.firstElementChild!.className = 'sr';
  tools.append(pictured(powerSwitch(), 'power'), speed, pictured(room, 'lit', 'unlit'), pictured(loud, 'loud', 'mute'), more);
  const switches = document.createElement('div');
  switches.className = 'switches';
  switches.append(door, lid, thermal, around);
  const usb = document.createElement('div');
  usb.className = 'usb';
  const [inside, open, restart, contents, asked, print] = stick.tools;
  const whole = document.createElement('div');
  whole.className = 'whole';
  whole.append(restart);
  usb.append(inside, open, contents, asked, whole);
  pictured(print, 'nozzle');
  const filament = select('Filament', FILAMENTS, fill, setFilament);
  /** From a link: only a colour of the list. */
  const chooseFilament = (hex: string) => {
    const field = filament.querySelector('select');
    if (!field || !FILAMENTS.some(([value]) => value === hex)) return;
    field.value = hex;
    setFilament(hex);
  };
  // For the public page: hidden where the page comes from this computer already.
  const locally = el<HTMLAnchorElement>('locally');
  locally.title = LOCALLY;
  const local = document.createElement('p');
  local.className = 'local';
  local.hidden = true;
  const toLocal = locally.cloneNode(true) as HTMLAnchorElement;
  toLocal.removeAttribute('id');
  toLocal.removeAttribute('title');
  toLocal.hidden = false;
  local.append(toLocal, ` ${LOCALLY}`);
  const about = document.createElement('p');
  about.className = 'local';
  about.textContent = `Version ${version}`;
  const newer = document.createElement('p');
  newer.className = 'local';
  newer.hidden = true;
  watchNewer((version) => {
    newer.textContent = newerText(version);
    const inHead = el('newer');
    inHead.textContent = `Version ${version} is out`;
    inHead.title = newerText(version);
    inHead.hidden = newer.hidden = false;
  });
  extra.append(
    filament,
    select('Colour by', VIEW_OPTIONS, 'plastic', (v) => {
      growth.setView(BEAD_VIEWS.find((b) => b === v) ?? 'plastic', false);
      stage.stale = true;
      updateLegend();
    }),
    back, apart, switches, usb, why, local, about, newer,
  );
  tools.hidden = false;

  const callouts = new Callouts(view, (n) => stage.part(n));
  const dock = new Dock(el('dock'), el<HTMLButtonElement>('dock-toggle'), twin, [panelScreen, files]);

  // One selection for the memory map and the 3D view.
  // Escape in a panel is the panel's. After a click into the picture, on a view or on "Instruments" it shuts what was laid over it, then the instruments.
  document.addEventListener('keydown', (e) => {
    const at = document.activeElement;
    if (e.key !== 'Escape' || e.defaultPrevented || (at !== document.body && at !== canvas && !at?.closest('#shots, #dock-toggle'))) return;
    if (!el('start').hidden) source.shut();
    else if (!extra.hidden) showExtra(false);
    else if (!el('dock').hidden) dock.show(false);
  });
  dock.onOpen = (id) => id !== 'memory' && link.select(null);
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
    // The port of a machine takes the stick, as with the switch.
    if (hit === 'usb' && stick.usable && !dock.shows('memory')) void stick.toggle(true);
    else if (hit) link.select(selectionOf(hit));
    else if (link.current) link.select(null);
  });
  const alerts = new Alerts(view);
  let picture: Promise<unknown> = Promise.resolve();
  /** For the printer's software, which asks for each. One at a time, also when a new connection takes the place of another. */
  const askedPicture = () => {
    const next = picture.then(() => {
      pictureAsked = line.now;
      return chamberPicture();
    });
    picture = next.catch(() => {});
    return next;
  };
  const machine = typeof MACHINE === 'string' && MACHINE !== '' ? new BrowserMachine(twin, machineMaker(MACHINE, askedPicture, () => growth.kept())) : null;
  if (machine) {
    machine.onRun = (port) => stick.started(port);
    machine.onEnd = () => stick.ended();
    machine.packaged = () => stick.packaged;
  }
  const source = new SourceBar(twin, el('source'), el('transport'), el('start'), recorded, machine, stick.choice,
    typeof MACHINE === 'string' ? { dir: MACHINE, filament: { get: () => fill, set: chooseFilament } } : null);
  // Both lead into the start panel, which on a phone lies under the controls.
  for (const part of [source.disks, source.share]) {
    if (!part) continue;
    whole.append(part.control);
    part.control.addEventListener('click', () => showExtra(false));
  }
  source.onPrint = () => stick.choosePrints();
  source.choice.examples = examples.list();
  // A start is text for most of its time, and the display dark.
  source.onWatch = () => dock.reveal('console');
  source.onShow = () => {
    if (meet(extra, el('start'))) showExtra(false);
  };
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
    speed.hidden = !hasSpeed(s);
    // Beside the clock of a recording.
    if (s.recording) el('transport').append(speed);
    else tools.prepend(speed);
    stick.use(s.source === 'live' && !s.ended ? machine?.port ?? twin.usb : null);
    // A main function of a printer that runs: in sight, not behind "Controls".
    if (stick.usable) more.before(print);
    else usb.prepend(print);
    if (stick.usable && stick.toPrint) toDisplay();
    fbSeq = -1;
    screenDue = 0;
    mark();
    dock.locked = reason;
    dock.refresh();
  });
  new ResizeObserver(fit).observe(view);
  const notes = new ResizeObserver(() => {
    const shown = [legend, alerts.list].filter((e) => e.offsetHeight > 0);
    const above = Math.max(0, ...shown.map((e) => e.offsetTop + e.offsetHeight));
    const middle = !source.choice.root.hidden;
    const [all, box] = [view, middle ? source.choice.root : extra].map((e) => e.getBoundingClientRect()) as [DOMRect, DOMRect];
    const [below, beside] = extra.hidden && !middle ? [0, 0] : [all.bottom - box.top, all.right - box.left];
    // Beside notes across nearly all that the controls leave, nothing is free.
    const across = Math.max(0, ...shown.map((e) => e.offsetLeft + e.offsetWidth));
    const left = across < (all.width - beside) * 0.8 ? across : 0;
    if (above === covered.above && left === covered.left && below === covered.below && beside === covered.beside && middle === covered.middle) return;
    Object.assign(covered, { above, left, below, beside, middle });
    stage.stale = true;
    fit();
  });
  for (const e of [legend, alerts.list, extra, source.choice.root]) notes.observe(e);

  const names: HTMLElement[] = [];
  const rows = ['Layer', 'Nozzle', 'Bed', 'Height'].map((k) => {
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

  // Recordings carry chapters, not all of them a boot stage. Of a printer that is ready the last stage tells nothing.
  const stageOf = (n: number) => !S.power ? 'Switched off' : source.chapter() ?? (shown === 'live' && (machine?.progress()?.done ?? stockHome) ? 'Running' : STAGES[n] ?? String(n));

  const S = stage.state;
  let last = performance.now();
  let readDue = 0;
  const telling = new Telling();
  let frames = 0;
  /** Wall time since the last picture, s, and the machine time it showed. */
  let since = 0;
  let clock = NaN;
  let drew = false;
  /** Machine time of the picture: now, or the end of the layer looked back at. */
  let showing = 0;
  const nozzle: [number, number, number] = [0, 0, 0];
  const newPicture = (px: Uint8ClampedArray) => {
    stage.uploadScreen(px);
    panelScreen.draw(px);
  };
  let heard = -1n;
  let quiet = 0;
  /** Bring the scene's state up to the machine's, `dt` seconds after the last call. */
  const catchUp = (dt: number): TwinSnapshot | null => {
    line.tick(dt);
    const s = line.latest;
    if (!s) return null;
    S.pos = [line.pose[0]!, line.pose[1]!, line.pose[2]!];
    S.steps = [line.steps[0]!, line.steps[1]!, line.steps[2]!, line.steps[3]!];
    S.filamentMm = line.pose[3]!;
    S.temp = s.temp;
    S.led = s.ledChamber;
    S.backlight = s.lcdBacklight;
    // Before Klipper is up nobody has dimmed it: it is not lit yet.
    dim = s.bootStage >= Ad5mBootStage.AD5M_STAGE_KLIPPER && s.lcdBacklight < DIM;
    S.servoDeg = s.servoDeg;
    S.doorClosed = (s.inputs & Ad5mInput.AD5M_IN_DOOR_CLOSED) !== 0;
    S.lidClosed = (s.inputs & Ad5mInput.AD5M_IN_LID_CLOSED) !== 0;
    S.stalled = s.motorStalled;
    S.stepHz = s.motorStepHz;
    S.hotendSensorLoose = (s.faults & Ad5mFault.AD5M_FAULT_THERM_HOTEND_LOOSE) !== 0;
    S.bedSensorLoose = (s.faults & Ad5mFault.AD5M_FAULT_THERM_BED_LOOSE) !== 0;
    S.filament = (s.inputs & Ad5mInput.AD5M_IN_FILAMENT) !== 0;
    S.power = (s.inputs & Ad5mInput.AD5M_IN_SWITCHED_OFF) === 0;
    S.fan = fanDuty(s, S.power);
    S.powerButton = powerHeld || (s.inputs & Ad5mInput.AD5M_IN_POWER_BTN) !== 0;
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
          newPicture(screen.draw(s, fill));
        }
      } else if (s.fbSeq !== fbSeq) {
        const px = twin.framebuffer();
        if (px) newPicture(px);
        fbSeq = s.fbSeq;
      }
      // The clock of the picture glides to a halt; that of the machine stands at once.
      if (s.vtimeNs !== heard) quiet = now + 300;
      heard = s.vtimeNs;
      sound.update(s, line.now, now < quiet, look === null, stage.camera);
      if (now >= readDue) {
        readDue = now + 250;
        const top = growth.layers.length - 1;
        layer.max = String(Math.max(0, top));
        layer.value = String(look ?? Math.max(0, top));
        layer.disabled = top < 1;
        layerText.textContent = top < 0 ? 'none yet' : look === null ? 'now' : `${look + 1} of ${top + 1}`;
        layer.setAttribute('aria-valuetext', look === null ? 'now' : `layer ${look + 1} of ${top + 1}`);
        const shared = source.note();
        if (s.bootStage < Ad5mBootStage.AD5M_STAGE_UI) stockHome = false;
        else if (shown === 'live' && !stockHome) stockHome = isHome(twin.framebuffer() ?? new Uint8ClampedArray());
        const way = stick.wayNow(s);
        const waits = twin.waits();
        alerts.update(s, shown === 'simulated', [
          ...(shared ? [shared] : []),
          ...(stick.note === '' || stick.ready || !extra.hidden || dock.shows(files.id) ? [] : [{ text: stick.note, close: () => { stick.hush(); } }]),
          ...(waits === null ? [] : [{ text: waits }]),
          ...(S.power ? [] : [{ text: 'The printer has switched itself off. Its power button starts it again.' }]),
          ...(way === null || !S.power ? [] : [{ text: way }]),
          ...(look === null ? [] : [{ text: `Showing layer ${look + 1}. The printer goes on at layer ${top + 1}.` }]),
        ]);
        if (!source.choice.root.hidden) source.choice.tellTrouble(stick.failure, alerts.list);
        source.tellWaiting(way !== null && !stick.usable && !alerts.list.checkVisibility({ visibilityProperty: true }) ? way : null);
        view.dataset['x'] = S.pos[0].toFixed(2);
        view.dataset['camera'] = rig.where();
        view.dataset['beads'] = String(growth.records);
        // The layer when there is one. Before that the stage, which the time bar of a recording names already.
        const layers = shown === 'simulated' ? `${layerOf(s.pos[2])} of ${DEMO.layers}` : top < 0 ? null : String(top + 1);
        names[0]!.textContent = layers === null ? 'Stage' : 'Layer';
        names[0]!.parentElement!.hidden = layers === null && shown === 'recording';
        // "12" needs less room than "12 of 50" or the name of a stage.
        rows[0]!.toggleAttribute('data-short', layers !== null && shown !== 'simulated');
        const text = [layers ?? stageOf(s.bootStage), `${s.temp.hotend.toFixed(0)} °C`, `${s.temp.bed.toFixed(0)} °C`, `${fmtFixed(s.pos[2], 2)} mm`];
        if (stage.thermal && stage.post.range.join() !== heat) updateLegend();
        sayHint();
        panelScreen.tell(S.power ? S.backlight : 0, touchHint(twin.state(), matchMedia('(pointer: coarse)').matches, !S.power, dim));
        source.move();
        rows.forEach((r, i) => (r.textContent = text[i]!));
        door.setAttribute('aria-pressed', String(!S.doorClosed));
        lid.setAttribute('aria-pressed', String(!S.lidClosed));
        const step = stageOf(s.bootStage);
        if (telling.due(now, `${shown} ${step}`, `${wrong(s)} ${waits}`)) {
          const what = shown === 'simulated' ? `layer ${layerOf(s.pos[2])} of ${DEMO.layers}` : `stage ${step}`;
          live.textContent = `${twin.state().label}: ${what}, nozzle ${s.temp.hotend.toFixed(0)} degrees. ${waits === null ? '' : `${waits} `}${alertsOf(s, shown === 'simulated').join(' ')}`;
        }
      }
    }
    if (Math.abs(explodeTo - stage.explode) > 0.001) {
      stage.explode = still() ? explodeTo : stage.explode + (explodeTo - stage.explode) * (1 - Math.exp(-dt * 4));
    } else stage.explode = explodeTo;
    const part = look === null ? growth.lies() : null;
    const left = part !== null && hasLeft(part, S.pos, growth.idle(showing));
    if (left !== alone) {
      alone = left;
      // The same calm way as to another view.
      if (rig.current?.follows) rig.go(rig.current);
    }
    rig.update(dt);
    since += dt;
    const free = pacer.free(now);
    let draw = false;
    let plastic = false;
    if (free) {
      // Each has to be asked at every picture that is due.
      const scene = stage.changed(showing);
      plastic = growth.changed(showing);
      draw = scene || plastic || !quality.settled;
      if (!draw) {
        stage.rest(since, line.now !== clock);
        since = 0;
        clock = line.now;
      }
    }
    if (draw) {
      stage.settle();
      stage.applyState(since, line.now !== clock);
      since = 0;
      clock = line.now;
      if (plastic) stage.invalidateView();
      growth.update(showing, S.temp.chamber, stage.camera, stage.post.height, look === null ? S.pos : null);
      stage.render(now / 1000, !plastic && quality.settled);
      pacer.drew(now);
      callouts.update(stage.camera, stage.explode, covered);
      view.toggleAttribute('data-apart', stage.explode > 0.5);
      touch.update(rig.current?.id === 'screen');
      const part = link.current?.parts[0];
      if (part) {
        const at = stage.spot(part);
        partNote.update(at && { x: (box.x + at.x * box.w) / view.clientWidth, y: (box.y + at.y * box.h) / view.clientHeight });
      }
    }
    frames++;
    // Only frames in a row, or one measured to its end, say what drawing costs.
    const took = pacer.took() ?? (draw && drew ? ms : null);
    drew = draw;
    if (took !== null && frames > 40 && (demo?.progress ?? 1) === 1 && quality.frame(took)) applyQuality();
    if (frames >= 20 && free && document.body.dataset['ready'] !== '1') {
      document.body.dataset['ready'] = '1';
      // Its first pixels stand there already. Without it they stay.
      void stage.sharpen().catch((e: unknown) => console.warn('The photograph of the room did not load:', e));
    }
  };
  /** For the emulated USB camera, once a machine asks for pictures. */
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
  const native = openSource(twin, askedPicture);
  if (!native) source.greet();
  // tools/local.ts sends the page with this name.
  locally.hidden = local.hidden = native || 'AD5M_LOCAL' in globalThis;
  requestAnimationFrame(frame);
  if (import.meta.env.DEV) Object.assign(window, { machine, applyQuality, chamberPicture, sound, stage, growth, rig, line, twin, quality, go, SHOTS, link, setRoom, setThermal, dock });
}

run().catch((e: unknown) => {
  waitText.textContent = e instanceof Error ? e.message : 'The 3D view failed to start.';
  bar.hidden = true;
  wait.hidden = false;
  // Nothing answers these any more.
  for (const id of ['source', 'dock-toggle']) el(id).hidden = true;
  console.error('Printer view failed', e);
});
