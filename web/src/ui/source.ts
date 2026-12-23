// Says what drives the picture, and holds everything that changes it: the
// controls of a recording and the way to a live machine.
// SPDX-License-Identifier: GPL-2.0-or-later

import { publishedFirmware } from '../disk/published';
import { mountSourcePicker, type SourcePicker } from '../disk/source-picker';
import type { OpeningSource, OpeningState, OpeningView } from '../twin/opening';
import { missingFeature } from '../vm/machine';
import { BootView, speedText } from './boot';
import { button, clock } from './controls';
import { type BrowserMachine, unfit } from './machine';
import { SavedView } from './saved';

const DETAIL: Record<OpeningSource, string> = {
  loading: '',
  recording: 'The official firmware ran in the emulator when this was recorded. It is not running now.',
  simulated: 'The official printer firmware is not running now.',
  live: '',
};
const NO_MACHINE = 'The official printer firmware is not running in this version yet.';
const IN_BROWSER = 'The official firmware runs in this browser';
const OWN_IMAGE = 'The firmware of your image runs in this browser';
const NATIVE = 'The official firmware runs in QEMU on this computer';
/** Wall time over which the speed of a live machine is measured. */
const RATE_MS = 2000;

const INACTIVE: Record<OpeningSource, string | null> = {
  loading: 'Nothing is running yet',
  recording: 'A recording cannot be changed',
  simulated: null,
  live: null,
};

const TOUCH: Record<OpeningSource, string> = {
  loading: '',
  recording: 'A recording does not react to touch.',
  simulated: 'Touch works, but no firmware is there to answer. The picture marks the place.',
  live: 'Touch the display. With the keyboard: arrow keys and Enter.',
};

/** What stands behind the name of a source that is not live. `machine`: this build can start one. */
export const detail = (source: OpeningSource, machine: boolean): string => (source === 'simulated' && !machine ? NO_MACHINE : DETAIL[source]);

/** Why door, lid and faults do nothing, or null when they work. */
export const inactive = (s: OpeningState): string | null => (s.ended ? 'The machine has stopped' : INACTIVE[s.source]);

/** What a touch on the display does. */
export const touchHint = (s: OpeningState): string => (s.ended ? 'The machine has stopped. It does not react to touch.' : TOUCH[s.source]);

/** Only a recording and the simulated run have a speed to choose; a live machine runs as fast as it can. */
export const hasSpeed = (s: OpeningState): boolean => s.source !== 'live';

function text(words: string): HTMLParagraphElement {
  const p = document.createElement('p');
  p.textContent = words;
  return p;
}

const seconds = (ns: bigint) => Number(ns / 1_000_000n) / 1000;

/** State of the page's history entry: open the start panel after a reload. */
const CHOOSE = { choose: true };

export class SourceBar {
  private readonly name = document.createElement('strong');
  private readonly detail = document.createElement('span');
  private readonly problem = document.createElement('span');
  private readonly playing = button('Pause', () => (this.view.state().playing ? this.view.pause() : void this.view.play()));
  private readonly slider = document.createElement('input');
  private readonly time = document.createElement('output');
  private readonly chapters = document.createElement('div');
  private chapterCount = -1;
  private held = false;
  private readonly ended = document.createElement('p');
  private readonly open: HTMLButtonElement;
  private rateFrom: { wall: number; ns: bigint } | null = null;
  private rate = '';
  private readonly saved: SavedView | null;

  constructor(
    private readonly view: OpeningView,
    label: HTMLElement,
    private readonly transport: HTMLElement,
    panel: HTMLElement,
    /** false when no recording is published: its absence is then no problem to report. */
    private readonly expected: boolean,
    /** null when the site has no QEMU build. */
    private readonly machine: BrowserMachine | null,
  ) {
    this.problem.className = 'problem';
    label.replaceChildren(this.name, ' ', this.detail, this.problem);

    this.slider.type = 'range';
    this.slider.min = '0';
    this.slider.step = '0.1';
    this.slider.setAttribute('aria-label', 'Position in the recording');
    this.slider.addEventListener('input', () => {
      this.held = true;
      this.time.value = this.clock(Number(this.slider.value));
    });
    this.slider.addEventListener('change', () => {
      const from = this.view.state().recording?.startNs ?? 0n;
      this.held = false;
      void this.view.seek(from + BigInt(Math.round(Number(this.slider.value) * 1e9)));
    });
    this.chapters.className = 'row chapters';
    transport.append(this.playing, this.slider, this.time, this.chapters);

    const open = button('Live machine', () => show(panel.hidden !== false));
    open.setAttribute('aria-expanded', 'false');
    open.setAttribute('aria-controls', panel.id);
    label.after(open);
    this.open = open;
    const boot = machine && new BootView(machine);
    if (boot) open.after(boot.line);
    this.saved = machine && new SavedView(machine);
    const name = () => {
      open.textContent = this.saved?.has && machine?.progress() === null ? 'Continue the live machine' : 'Live machine';
    };
    if (this.saved) this.saved.onChange = name;
    name();
    this.ended.className = 'ended';
    this.ended.setAttribute('role', 'alert');
    this.ended.hidden = true;
    panel.before(this.ended);
    const close = button('Close', () => show(false));
    let mounted = false;
    let wasShown = false;
    if (machine && boot) machine.onChange = () => {
      boot.update();
      this.saved?.update();
      name();
      // The machine's first picture is now behind the panel.
      if (machine.shown && !wasShown && !panel.hidden) {
        const inside = panel.contains(document.activeElement);
        panel.hidden = true;
        open.setAttribute('aria-expanded', 'false');
        if (inside) open.focus();
      }
      wasShown = machine.shown;
    };
    const show = (on: boolean) => {
      panel.hidden = !on;
      open.setAttribute('aria-expanded', String(on));
      if (!on) {
        open.focus();
        return;
      }
      if (!mounted) {
        mounted = true;
        const missing = missingFeature();
        const shows = this.expected ? 'a recording of a real run' : 'a simulated run';
        const { saved } = this;
        if (!machine || !boot || !saved) panel.append(text(`The live machine is not available yet. Until it is, this page shows ${shows}.`));
        else if (missing) panel.append(text(`${unfit(missing)} The page goes on with ${shows}.`));
        else {
          panel.append(saved.offer);
          saved.attach(this.mount(panel, machine, saved).picker);
          panel.append(boot.list, saved.keep);
        }
        panel.append(close);
      }
      close.focus();
    };
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') show(false);
    });
    this.changed(view.state());
    if ((history.state as typeof CHOOSE | null)?.choose) {
      history.replaceState(null, '');
      show(true);
    }
  }

  private mount(panel: HTMLElement, machine: BrowserMachine, saved: SavedView): SourcePicker {
    const mounted = mountSourcePicker(panel, {
      machineAvailable: true,
      firmware: publishedFirmware(),
      onDisk: (disk) => void machine.start(disk, saved.wanted),
      onRelease: () => machine.stop(),
    });
    mounted.picker.subscribe((s) => {
      if (!machine.spent || s.phase !== 'choose') return;
      history.replaceState(CHOOSE, '');
      location.reload();
    });
    return mounted;
  }

  private clock(at: number): string {
    return `${clock(at)} of ${clock(Number(this.slider.max))}`;
  }

  /** Everything but the position; call on every OpeningView state. */
  changed(s: OpeningState): void {
    this.name.textContent = `${s.label}.`;
    this.detail.textContent = this.describe(s);
    this.open.hidden = s.source === 'live' && this.view.kind === 'native';
    const why = s.problem !== null && (this.expected || !s.problem.startsWith('Recording')) ? s.problem : '';
    this.problem.textContent = why;
    this.problem.hidden = why === '';
    if (this.ended.hidden === s.ended) {
      this.ended.textContent = s.ended ? `${s.problem ?? s.label} This is its last picture.` : '';
      this.ended.hidden = !s.ended;
    }
    const r = s.recording;
    this.transport.hidden = r === null;
    this.playing.textContent = s.playing ? 'Pause' : r?.ended ? 'Play again' : 'Play';
    if (r && this.chapterCount !== r.chapters.length) {
      this.chapterCount = r.chapters.length;
      this.slider.max = seconds(r.endNs - r.startNs).toFixed(1);
      this.chapters.replaceChildren(...r.chapters.map((c) => button(c.label, () => void this.view.seek(c.ns))));
    }
    this.move();
  }

  /** Name of the chapter that is playing, or null without a recording. */
  chapter(): string | null {
    const r = this.view.state().recording;
    if (!r) return null;
    return r.chapters.findLast((c) => c.ns <= r.atNs)?.label ?? 'Power on';
  }

  private describe(s: OpeningState): string {
    if (s.ended) return '';
    if (s.source !== 'live') return detail(s.source, this.machine !== null);
    return `${this.view.kind === 'native' ? NATIVE : this.machine?.own ? OWN_IMAGE : IN_BROWSER}${this.rate}.`;
  }

  /** Virtual against wall time of a live machine. The words change every 2 s, so that they can be read. */
  private measure(s: OpeningState): void {
    const ns = this.view.machineTimeNs();
    const wall = performance.now();
    if (s.source !== 'live' || s.ended || ns === null) {
      this.rateFrom = null;
      return;
    }
    if (this.rateFrom && wall - this.rateFrom.wall < RATE_MS) return;
    if (this.rateFrom) {
      const x = seconds(ns - this.rateFrom.ns) / ((wall - this.rateFrom.wall) / 1000);
      this.rate = ` at ${speedText(x)}. Its clock: ${clock(seconds(ns))}`;
      this.detail.textContent = this.describe(s);
    }
    this.rateFrom = { wall, ns };
  }

  /** The position; call a few times per second. */
  move(): void {
    this.measure(this.view.state());
    const r = this.view.state().recording;
    if (!r || this.held) return;
    const at = seconds(r.atNs - r.startNs);
    this.slider.value = String(at);
    this.time.value = this.clock(at);
    this.slider.setAttribute('aria-valuetext', this.time.value);
  }
}
