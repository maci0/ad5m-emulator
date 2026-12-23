// Says what drives the picture, and holds everything that changes it: the
// controls of a recording and the way to a live machine.
// SPDX-License-Identifier: GPL-2.0-or-later

import { machineBytes, publishedFirmware } from '../disk/published';
import { type Again, mountSourcePicker, type SourcePicker } from '../disk/source-picker';
import { isShared } from '../twin/share-link';
import type { OpeningSource, OpeningState, OpeningView } from '../twin/opening';
import { missingFeature } from '../vm/machine';
import type { Note } from './alerts';
import { BootView, speedText } from './boot';
import { button, clock, sentence } from './controls';
import { DisksView } from './disks';
import { drawn } from './icon';
import { type BrowserMachine, unfit } from './machine';
import { SavedView } from './saved';
import { type Place, ShareView } from './share';
import { TimeBar } from './timebar';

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
  live: 'Click the display. With the keyboard: arrow keys and Enter.',
};

/** What stands behind the name of a source that is not live. `machine`: this build can start one. */
export const detail = (source: OpeningSource, machine: boolean): string => (source === 'simulated' && !machine ? NO_MACHINE : DETAIL[source]);

/** Why door, lid and faults do nothing, or null when they work. */
export const inactive = (s: OpeningState): string | null => (s.ended ? 'The machine has stopped' : INACTIVE[s.source]);

/** What a touch on the display does. `finger`: the visitor has no mouse. */
export const touchHint = (s: OpeningState, finger = false): string => {
  if (s.ended) return 'The machine has stopped. It does not react to touch.';
  return finger && s.source === 'live' ? 'Touch the display.' : TOUCH[s.source];
};

/** Only a recording and the simulated run have a speed to choose; a live machine runs as fast as it can. */
export const hasSpeed = (s: OpeningState): boolean => s.source !== 'live';

function text(words: string): HTMLParagraphElement {
  const p = document.createElement('p');
  p.textContent = words;
  return p;
}

const seconds = (ns: bigint) => Number(ns / 1_000_000n) / 1000;

/** State of the page's history entry: open the start panel after a reload, and start this firmware. */
interface Choose { choose: true; start?: string }

export class SourceBar {
  /** One line in the header; the whole sentence opens from it. */
  private readonly tag: HTMLButtonElement;
  private readonly name = document.createElement('strong');
  private readonly brief = document.createElement('span');
  /** Left out where the header has no room for it. */
  private readonly unit = document.createElement('span');
  private readonly about = document.createElement('div');
  private readonly detail = document.createElement('span');
  private readonly problem = document.createElement('p');
  /** Opened by a click or by a problem, so it stays when the mouse leaves. */
  private pinned = false;
  private readonly playing = button('Pause', () => (this.view.state().playing ? this.view.pause() : void this.view.play()));
  private readonly bar: TimeBar;
  private chapterCount = -1;
  private readonly ended = document.createElement('p');
  private readonly open: HTMLButtonElement;
  /** The speed of a live machine that the words tell. */
  private rate: ReturnType<OpeningView['liveRate']> = null;
  private readonly boot: BootView | null;
  private readonly saved: SavedView | null;
  /** null without a machine. */
  readonly disks: DisksView | null;
  readonly share: ShareView | null;
  /** The start panel has opened. */
  onShow: (() => void) | null = null;
  /** Closes the start panel and leaves the focus where it is. */
  readonly shut: () => void;
  private sources: SourcePicker | null = null;
  /** What the start panel is called, once its first heading has scrolled away. */
  private readonly named = text('');

  constructor(
    private readonly view: OpeningView,
    label: HTMLElement,
    private readonly transport: HTMLElement,
    panel: HTMLElement,
    /** false when no recording is published: its absence is then no problem to report. */
    private readonly expected: boolean,
    /** null when the site has no QEMU build. */
    private readonly machine: BrowserMachine | null,
    /** The choice of a USB stick for the machine. */
    stick: HTMLElement | null = null,
    /** What a link to the machine needs of the page. */
    place: Place | null = null,
  ) {
    this.problem.className = 'problem';
    this.about.className = 'about';
    this.about.id = 'source-about';
    this.about.append(this.detail, this.problem);
    this.tag = button('', () => this.tell(!this.pinned, true));
    this.tag.className = 'tag';
    this.unit.textContent = ' speed';
    this.tag.append(this.name, this.brief);
    this.tag.setAttribute('aria-controls', this.about.id);
    label.replaceChildren(this.tag, this.about);
    this.tell(false);
    label.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'mouse') this.tell(true);
    });
    label.addEventListener('pointerleave', () => {
      if (!this.pinned) this.tell(false);
    });
    label.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.tell(false, true);
    });
    document.addEventListener('pointerdown', (e) => {
      // A problem stays until it is closed.
      if (this.pinned && this.problem.hidden && e.target instanceof Node && !label.contains(e.target)) this.tell(false, true);
    });

    this.bar = new TimeBar((at) => {
      const from = this.view.state().recording?.startNs ?? 0n;
      void this.view.seek(from + BigInt(Math.round(at * 1e9)));
    });
    transport.append(this.playing, this.bar.root, this.bar.time);

    const open = button('Live machine', () => show(panel.hidden !== false));
    open.setAttribute('aria-expanded', 'false');
    open.setAttribute('aria-controls', panel.id);
    label.after(open);
    this.open = open;
    this.named.className = 'named';
    this.named.ariaHidden = 'true';
    const boot = (this.boot = machine && new BootView(machine));
    if (boot) open.after(boot.line);
    this.saved = machine && new SavedView(machine);
    this.disks = machine && new DisksView(machine, () => show(true));
    if (this.disks) panel.before(this.disks.full);
    this.share = machine && place && new ShareView(machine, place, () => show(true));
    if (this.share) open.after(this.share.line);
    if (this.saved) this.saved.onChange = () => this.call();
    this.ended.className = 'ended stopped';
    this.ended.setAttribute('role', 'alert');
    this.ended.hidden = true;
    panel.before(this.ended);
    const close = drawn(button('', () => show(false)), 'close', 'Close');
    close.classList.add('shut');
    let mounted = false;
    let wasShown = false;
    /** A start that goes on stands first; of a machine that runs what can be done with it, and the way to stop it below. */
    const order = () => {
      const { sources, saved, share, disks } = this;
      if (!machine || !boot || !sources || !saved || !disks) return;
      const { root } = sources;
      const p = machine.progress();
      const now = p === null || p.ended !== null ? null : p.done && p.shown ? 'on' : 'starting';
      const wanted = now === 'starting' ? [boot.list, root, stick, saved.keep, share?.make, disks.running]
        : now === 'on' ? [saved.keep, share?.make, stick, disks.running, root, boot.list]
          : [root, stick, boot.list, saved.keep, share?.make, disks.running];
      const parts = wanted.filter((e) => e != null);
      if (parts.some((e, i) => i > 0 && parts[i - 1]?.nextElementSibling !== e)) {
        const held = document.activeElement;
        // A part that is moved loses the focus, so the others move around it.
        const at = parts.findIndex((e) => e.contains(held));
        const fixed = parts[at] ?? root;
        const before = parts.indexOf(fixed);
        fixed.before(...parts.slice(0, before));
        fixed.after(...parts.slice(before + 1));
        panel.scrollTop = 0;
        // The button that had the focus stops the machine, and may be out of view.
        if (now && fixed === root && at >= 0) (now === 'on' ? close : boot.title).focus();
        else if (at >= 0) held?.scrollIntoView({ block: 'nearest' });
      }
      if (now) sources.power(now);
    };
    if (machine && boot) machine.onChange = () => {
      this.move();
      boot.update();
      order();
      this.saved?.update();
      this.disks?.update();
      this.share?.update();
      this.call();
      const why = machine.progress()?.ended ?? null;
      if (why !== null) this.sources?.stopped('The machine has stopped', sentence(why), this.again());
      else if (!machine.progress() && machine.failure !== null) this.sources?.stopped('The machine did not start', sentence(machine.failure), this.again());
      // Its files would not outlast the reload that the next machine needs.
      if (stick) stick.hidden = why !== null;
      // The machine's first picture is now behind the panel.
      if (machine.shown && !wasShown && !panel.hidden) {
        const inside = panel.contains(document.activeElement);
        this.shut();
        if (inside) open.focus();
      }
      wasShown = machine.shown;
    };
    // Under its button, as far as the picture reaches.
    const align = () => {
      const [b, p] = [open.getBoundingClientRect(), panel.parentElement!.getBoundingClientRect()];
      panel.style.setProperty('--at', `${Math.round(Math.max(12, Math.min(b.left - p.left, p.width - panel.offsetWidth - 12)))}px`);
    };
    const moved = new ResizeObserver(() => !panel.hidden && align());
    // The button moves when the words before it change.
    for (const e of [panel.parentElement!, label]) moved.observe(e);
    // The close button then stands on a bar with the name of the panel.
    panel.addEventListener('scroll', () => panel.toggleAttribute('data-scrolled', panel.scrollTop > 0), { passive: true });
    this.shut = () => {
      panel.hidden = true;
      open.setAttribute('aria-expanded', 'false');
    };
    const after = history.state as Choose | null;
    const show = (on: boolean) => {
      panel.hidden = !on;
      open.setAttribute('aria-expanded', String(on));
      if (!on) {
        open.focus();
        return;
      }
      this.tell(false, true);
      void this.disks?.refresh();
      void this.saved?.refresh();
      if (!mounted) {
        mounted = true;
        panel.append(this.named, close);
        const missing = missingFeature();
        const shows = this.expected ? 'a recording of a real run' : 'a simulated run';
        const { saved, disks } = this;
        if (!machine || !boot || !saved || !disks) panel.append(text(`The live machine is not available yet. Until it is, this page shows ${shows}.`));
        else if (missing) panel.append(text(`${unfit(missing)} The page goes on with ${shows}.`));
        else {
          if (this.share) panel.append(this.share.offer);
          panel.append(saved.offer, disks.list);
          const { picker } = this.mount(panel, machine, saved);
          saved.attach(picker);
          this.share?.attach(picker);
          order();
          disks.onReset = (d, ran) => {
            void saved.refresh();
            if (ran) this.reload(d.version);
          };
          let start = after?.start;
          picker.subscribe((s) => {
            if (start === undefined || s.phase !== 'choose') return;
            const version = start;
            start = undefined;
            // After this report has reached everyone.
            if (picker.firmware().some((f) => f.version === version)) queueMicrotask(() => void picker.download(version, picker.stored()?.version === version));
          });
        }
      }
      align();
      this.onShow?.();
      close.focus();
    };
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') show(false);
    });
    this.changed(view.state());
    if (after?.choose) history.replaceState(null, '');
    if (after?.choose || this.share?.opened) show(true);
    // A link pasted into the address bar of this page changes only the fragment.
    addEventListener('hashchange', () => { if (isShared(location.hash)) location.reload(); });
  }

  /** Whether the firmware on offer can take Forge-X, before a machine is started from it. */
  get offersAddOns(): boolean {
    return this.sources?.picker.firmware().some((f) => f.recipe.add_ons === true) ?? false;
  }

  /** What the picture says about the run of a link. */
  note(): Note | null {
    return this.share?.report(() => this.open.focus()) ?? null;
  }

  private mount(panel: HTMLElement, machine: BrowserMachine, saved: SavedView): SourcePicker {
    const mounted = mountSourcePicker(panel, {
      machineAvailable: true,
      firmware: publishedFirmware(),
      machineBytes: machineBytes(),
      onDisk: (disk) => {
        const s = mounted.picker.state();
        const version = s.phase === 'ready' ? s.version : null;
        void machine.start(disk, saved.wanted, version, this.share?.take(version) ?? null);
      },
      onRelease: () => machine.stop(),
      keeps: () => this.share?.opening !== true,
    });
    this.sources = mounted;
    mounted.picker.subscribe((s) => {
      if (machine.spent && s.phase === 'choose') this.reload(null);
    });
    return mounted;
  }

  /** The way back to the machine that has stopped. An own image has to be chosen again. */
  private again(): Again | null {
    if (this.share?.opening) return { text: 'Open the link again', go: () => location.reload() };
    const s = this.sources?.picker.state();
    return s?.phase === 'ready' && s.way === 'official' ? { text: `Start firmware ${s.version} again`, go: () => this.reload(s.version) } : null;
  }

  /** Another machine needs a new page. It starts this firmware by itself. */
  private reload(version: string | null): void {
    history.replaceState({ choose: true, ...(version !== null && { start: version }) } satisfies Choose, '',
      this.share?.opened ? location.pathname + location.search : undefined);
    location.reload();
  }

  /** Open or close the whole sentence; `pin` keeps it open or lets it go. */
  private tell(on: boolean, pin = false): void {
    if (pin) this.pinned = on;
    this.about.hidden = !on;
    this.tag.setAttribute('aria-expanded', String(on));
  }

  /** The button says what its panel holds. The yellow tag already names a live machine. */
  private call(): void {
    const s = this.view.state();
    const p = this.machine?.progress() ?? null;
    const words = s.source === 'live' ? (s.ended ? ['Start again'] : p?.done ? ['Save or stop'] : ['Progress']) : this.saved?.has && p === null ? ['Continue', ' the live machine'] : ['Live machine'];
    if (this.open.textContent === words.join('')) return;
    this.named.textContent = words.join('');
    // A phone has room for the first word only; its name stays whole.
    this.open.replaceChildren(...words.map((t, i) => Object.assign(document.createElement('span'), { textContent: t, className: i ? 'rest' : '' })));
  }

  /** Everything but the position; call on every OpeningView state. */
  changed(s: OpeningState): void {
    this.call();
    this.tag.toggleAttribute('data-live', s.source === 'live' && !s.ended);
    this.name.textContent = s.label;
    this.words(s);
    this.open.hidden = s.source === 'live' && this.view.kind === 'native';
    const why = s.problem !== null && (this.expected || !s.problem.startsWith('Recording')) ? sentence(s.problem) : '';
    if (this.problem.textContent !== why) {
      this.problem.textContent = why;
      this.tag.toggleAttribute('data-problem', why !== '');
      // The end of a machine is said over its last picture, a start that failed in the open panel.
      this.tell(why !== '' && !s.ended && this.open.ariaExpanded !== 'true', true);
    }
    this.problem.hidden = why === '';
    if (this.ended.hidden === s.ended) {
      this.ended.textContent = s.ended ? `${sentence((s.problem ?? s.label).replace(/^Live machine: /, ''))} This is the last picture.` : '';
      this.ended.hidden = !s.ended;
    }
    const r = s.recording;
    this.transport.hidden = r === null;
    if (s.playing) drawn(this.playing, 'pause', 'Pause');
    else if (r?.ended) drawn(this.playing, 'again', 'Play again');
    else drawn(this.playing, 'play', 'Play');
    if (r && this.chapterCount !== r.chapters.length) {
      this.chapterCount = r.chapters.length;
      this.bar.set(r.chapters.map((c) => ({ label: c.label, at: seconds(c.ns - r.startNs) })), seconds(r.endNs - r.startNs));
    }
    this.move();
  }

  /** Name of the chapter that is playing, or null without a recording. */
  chapter(): string | null {
    const r = this.view.state().recording;
    if (!r) return null;
    return r.chapters.findLast((c) => c.ns <= r.atNs)?.label ?? 'Power on';
  }

  private words(s: OpeningState): void {
    const live = s.source === 'live' && !s.ended;
    if (live && this.rate) this.brief.replaceChildren(`${this.rate.x.toFixed(2)}×`, this.unit, `, ${clock(seconds(this.rate.atNs))}`);
    else this.brief.textContent = s.source === 'recording' ? 'not live' : '';
    this.detail.textContent = this.describe(s);
  }

  private describe(s: OpeningState): string {
    if (s.ended) return '';
    if (s.source !== 'live') return detail(s.source, this.machine !== null);
    const rate = this.rate ? ` at ${speedText(this.rate.x)}. Its clock: ${clock(seconds(this.rate.atNs))}` : '';
    return `${this.view.kind === 'native' ? NATIVE : this.machine?.own ? OWN_IMAGE : IN_BROWSER}${rate}.`;
  }

  /** The position; call a few times per second. */
  move(): void {
    const s = this.view.state();
    const rate = this.view.liveRate();
    if (rate !== this.rate) {
      this.rate = rate;
      this.words(s);
      this.boot?.update();
    }
    const r = s.recording;
    if (r) this.bar.move(seconds(r.atNs - r.startNs));
  }
}
