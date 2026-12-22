// Says what drives the picture, and holds everything that changes it: the
// controls of a recording and the way to a live machine.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mountSourcePicker } from '../disk/source-picker';
import type { OpeningSource, OpeningState, OpeningView } from '../twin/opening';
import { button } from './controls';

const DETAIL: Record<OpeningSource, string> = {
  loading: '',
  recording: 'The official firmware ran in the emulator when this was recorded. It is not running now.',
  simulated: 'The official printer firmware is not running in this version yet.',
  live: 'The official firmware is running in this browser.',
};
const NATIVE = 'The official firmware is running in QEMU on this computer';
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

/** Why door, lid and faults do nothing, or null when they work. */
export const inactive = (s: OpeningState): string | null => (s.ended ? 'The machine has stopped' : INACTIVE[s.source]);

/** What a touch on the display does. */
export const touchHint = (s: OpeningState): string => (s.ended ? 'The machine has stopped. It does not react to touch.' : TOUCH[s.source]);

/** Only a recording and the simulated run have a speed to choose; a live machine runs as fast as it can. */
export const hasSpeed = (s: OpeningState): boolean => s.source !== 'live';

const seconds = (ns: bigint) => Number(ns / 1_000_000n) / 1000;

function clock(s: number): string {
  const t = Math.max(0, Math.floor(s));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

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

  constructor(
    private readonly view: OpeningView,
    label: HTMLElement,
    private readonly transport: HTMLElement,
    panel: HTMLElement,
    /** false when no recording is published: its absence is then no problem to report. */
    private readonly expected: boolean,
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

    // The live machine is not part of this build yet; the picker says so.
    const open = button('Live machine', () => show(panel.hidden !== false));
    open.setAttribute('aria-expanded', 'false');
    open.setAttribute('aria-controls', panel.id);
    label.after(open);
    this.open = open;
    this.ended.className = 'ended';
    this.ended.setAttribute('role', 'alert');
    this.ended.hidden = true;
    panel.before(this.ended);
    const close = button('Close', () => show(false));
    let mounted = false;
    const show = (on: boolean) => {
      panel.hidden = !on;
      open.setAttribute('aria-expanded', String(on));
      if (!on) {
        open.focus();
        return;
      }
      if (!mounted) {
        mounted = true;
        mountSourcePicker(panel, {
          machineAvailable: false,
          firmware: [],
          onDisk: () => {
            throw new Error('This build has no browser machine');
          },
          onRelease: () => {},
        });
        panel.append(close);
      }
      close.focus();
    };
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') show(false);
    });
    this.changed(view.state());
  }

  private clock(at: number): string {
    return `${clock(at)} of ${clock(Number(this.slider.max))}`;
  }

  /** Everything but the position; call on every OpeningView state. */
  changed(s: OpeningState): void {
    this.name.textContent = `${s.label}.`;
    this.detail.textContent = this.describe(s);
    this.open.hidden = s.source === 'live';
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
    return s.source === 'live' && this.view.kind === 'native' ? `${NATIVE}${this.rate}.` : DETAIL[s.source];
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
      this.rate = `: ${clock(seconds(ns))} of its own time, now ${x.toFixed(2)} s per second`;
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
