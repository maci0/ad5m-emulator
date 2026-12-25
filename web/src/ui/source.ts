// Says what drives the picture, and holds everything that changes it: the
// switch between the recording and the real firmware, the choice between them
// when the page opens, the controls of a recording and the start of a machine.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type KnownPack, machineBytes, offeredRecipe, publishedFirmware, recipeAt } from '../disk/published';
import { type Again, mountSourcePicker, type SourcePicker } from '../disk/source-picker';
import type { PickerState } from '../disk/source-state';
import { isShared } from '../twin/share-link';
import { Ad5mInput } from '../twin/layout.gen';
import type { OpeningSource, OpeningState, OpeningView } from '../twin/opening';
import type { Note } from './alerts';
import type { Trouble } from '../fetch-bytes';
import { BootView, speedText } from './boot';
import { Choice, loadOf, type Real, realWay } from './choice';
import { button, clock, sentence } from './controls';
import { DisksView, firmwareName } from './disks';
import { drawn, icon } from './icon';
import { type BrowserMachine, obstacle, type Progress } from './machine';
import { isPack, PackFinder, type Printer } from './printers';
import { runAddress } from './run-address';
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
/** Of its disk at the last start. */
const inBrowser = (forgeX: string | null | undefined): string => `The official firmware ${forgeX ? `with Forge-X ${forgeX} ` : ''}runs in this browser`;
const OWN_IMAGE = 'The firmware of your image runs in this browser';
/** It may have Forge-X on its disk, which the page does not know. */
const NATIVE = 'The firmware of the printer runs in QEMU on this computer';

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
export const inactive = (s: OpeningState): string | null => (s.ended ? 'The printer has stopped' : INACTIVE[s.source]);

const SWITCHED_OFF = 'The printer is switched off. Its power button starts it.';

/** What a touch on the display does. `finger`: the visitor has no mouse. `dim`: the printer has turned the light down. */
export const touchHint = (s: OpeningState, finger = false, off = false, dim = false): string => {
  if (off) return SWITCHED_OFF;
  if (s.ended) return 'The printer has stopped. It does not react to touch.';
  if (s.source === 'live' && dim) return `The printer has dimmed its display. ${finger ? 'Touch' : 'Click'} it to light it up.`;
  return finger && s.source === 'live' ? 'Touch the display.' : TOUCH[s.source];
};

/** Only a recording and the simulated run have a speed to choose; a machine runs as fast as it can. */
export const hasSpeed = (s: OpeningState): boolean => s.source !== 'live';

function text(words: string): HTMLParagraphElement {
  const p = document.createElement('p');
  p.textContent = words;
  return p;
}

const seconds = (ns: bigint) => Number(ns / 1_000_000n) / 1000;

/** What "Real firmware" in the switch says beside its name. */
export interface Told {
  /** `unit` is left out where the header has no room for it. */
  brief: readonly [text: string, unit: string, rest: string];
  /** What a click leads to, or null where it leads to the start. */
  act: string | null;
  /** How far a start is, 0 to 1, or null. */
  share: number | null;
}

const stuck = (t: Trouble | null | undefined | false): boolean => !!t && t.state !== 'again';

/** `rate`: speed and clock of the machine that is shown. `load`: the state of the firmware picker. */
export function told(s: Pick<OpeningState, 'source' | 'ended'>, p: (Pick<Progress, 'done' | 'ended' | 'waited' | 'steps'> & Partial<Pick<Progress, 'trouble' | 'off' | 'installs' | 'stands'>>) | null, rate: { x: number; atNs: bigint } | null, load: PickerState | null): Told {
  const [x, at] = rate ? [`${rate.x.toFixed(2)}×`, `, ${clock(seconds(rate.atNs))}`] : ['', ''];
  const share = p && p.steps.filter((q) => q.at !== null).length / p.steps.length;
  const live = s.source === 'live';
  if (live && s.ended) return { brief: ['stopped', '', ''], act: 'Start again', share: null };
  if (p?.stands) return { brief: ['stands still', '', ''], act: p.done ? 'Save or stop' : 'Progress', share: p.done ? null : share };
  if (live && p?.off) return { brief: ['switched off', '', ''], act: 'Save or stop', share: null };
  // The panel can be shut, and nothing goes on without the visitor.
  if (stuck(p?.ended === null ? !p.done && p.trouble : load && 'trouble' in load ? load.trouble : null)) return { brief: ['waiting', ' for a file', ''], act: 'Progress', share };
  if (live) {
    // By the visitor's clock, as before the picture showed it and as in the panel.
    if (p && !p.done) return { brief: [p.installs ? 'installing' : 'starting', x && `, ${x}`, `, ${clock(p.waited)}`], act: 'Progress', share };
    return { brief: [x, x && ' speed', at], act: 'Save or stop', share: null };
  }
  if (p && p.ended === null) return { brief: [`starting, ${clock(p.waited)}`, '', ''], act: 'Progress', share };
  if (load && 'done' in load && load.total > 0) return { brief: [`loading, ${Math.floor((load.done / load.total) * 100)} %`, '', ''], act: 'Progress', share: load.done / load.total };
  if (load && ['connect', 'check', 'unpack'].includes(load.phase)) return { brief: ['loading', '', ''], act: 'Progress', share: 0 };
  return { brief: ['', '', ''], act: null, share: null };
}

/** What leaving a machine that runs costs. `kept`: its disk stays in this browser. `savable`: with its memory too. */
export const leaveText = (kept: boolean, savable: boolean, link = false): string =>
  `${link ? 'The address now holds a link to another printer. Opening it switches this one off.' : 'This switches the printer off.'} ${kept ? 'Its disk stays in this browser. What it does at the moment, for example a print, is lost' : 'Nothing of it is kept'}${savable ? ', unless you save it first' : ''}.`;

/** State of the page's history entry: open the start panel after a reload, and go on with the saved printer or start this firmware with the pack of this recipe; or show the recording without asking. */
interface Choose { choose?: true; resume?: true; unopened?: string; start?: string; recipe?: string | null; watch?: true }

/** Beside the button that starts firmware from the offered pack: what that means for the printers here that have it. */
export function aboutStart(version: string, printers: readonly Printer[]): string | null {
  if (printers.length === 0) return null;
  const goesOn = printers.find((p) => isPack(p.base) && p.base.offered);
  if (!goesOn && printers.some((p) => p.base === 'newer')) return `A printer that you have with firmware ${version} cannot start on this page, and none takes its place before you delete it, see above.`;
  const kept = printers.length === 1 ? 'The one that you have stays as it is, see above.' : 'Those that you have stay as they are, see above.';
  return goesOn ? `Your printer with firmware ${firmwareName(version, goesOn.software)} goes on with its disk as you left it.` : `This starts a new printer. ${kept}`;
}

/** For the end of an emulator that stands: the worker of its disk gets 5 s to finish a write. */
const END_MS = 6000;
/** How long a start waits for what is known of the printers here. */
const LOOK_MS = 3000;

export class SourceBar {
  private readonly packs: PackFinder;
  /** Recipe of the disk that was started last. */
  private recipe: string | null = null;
  /** The recording or the simulated run in the switch; of a machine on this computer, the machine itself. */
  private readonly tag: HTMLButtonElement;
  private readonly name = document.createElement('strong');
  private readonly brief = document.createElement('span');
  /** Left out where the header has no room for it. */
  private readonly unit = document.createElement('span');
  /** The real firmware in the switch; opens and closes the start panel. */
  private readonly open: HTMLButtonElement;
  private readonly about = document.createElement('div');
  private readonly detail = document.createElement('span');
  private readonly problem = document.createElement('p');
  /** The question before a machine is stopped for the recording. */
  private readonly quit = document.createElement('div');
  /** Opened by a click or by a problem, so it stays when the mouse leaves. */
  private pinned = false;
  private readonly playing = button('Pause', () => (this.view.state().playing ? this.view.pause() : void this.view.play()));
  private readonly bar: TimeBar;
  private chapterCount = -1;
  private readonly ended = document.createElement('p');
  /** The speed of a machine that the words tell. */
  private rate: ReturnType<OpeningView['liveRate']> = null;
  /** Why the machine stands still, as the words tell it. */
  private waits: string | null = null;
  private readonly boot: BootView | null;
  private readonly saved: SavedView | null;
  /** null without a machine. */
  readonly disks: DisksView | null;
  readonly share: ShareView | null;
  /** What the page asks when it opens. */
  readonly choice: Choice;
  /** The start panel has opened. */
  onShow: (() => void) | null = null;
  /** The visitor wants to choose a file to print. */
  onPrint: (() => void) | null = null;
  /** The visitor asked to watch the start of the machine, which shows now. */
  onWatch: (() => void) | null = null;
  /** Closes the start panel. A focus in it goes to its button, any other stays. */
  readonly shut: (inside?: boolean) => void;
  private readonly show: (on: boolean) => void;
  /** Fills the start panel. Returns why this browser cannot run a machine, or null. */
  private readonly fill: () => string | null;
  private sources: SourcePicker | null = null;
  /** Waits for the list of firmware. */
  private next: (() => void) | null = null;
  /** The machine is stopped for the recording. */
  private back = false;
  /** This page is left on purpose. */
  private going = false;
  /** The question is about a link in the address. */
  private linked = false;
  /** The visitor has chosen the recording before this page was loaded again. */
  private readonly asked: boolean;
  /** What the start panel is called, once its first heading has scrolled away. */
  private readonly named = text('');
  /** The files that wait for their print, where the panel covers the note about them. */
  private readonly waiting = text('');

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
    this.tag = button('', () => this.other());
    this.unit.className = 'unit';
    this.unit.textContent = ' speed';
    // One line of text: beside each other in the button they would be read with a pause.
    const line = document.createElement('span');
    line.append(this.name, this.brief);
    this.tag.append(line);
    this.brief.className = 'brief';
    this.open = button('', () => this.show(panel.hidden !== false));
    this.open.setAttribute('aria-expanded', 'false');
    this.open.setAttribute('aria-controls', panel.id);
    const both = document.createElement('fieldset');
    both.className = 'switch';
    both.setAttribute('aria-label', 'What this page shows');
    both.append(this.tag, this.open);
    this.quit.className = 'about quit';
    this.quit.id = 'source-quit';
    this.quit.hidden = true;
    label.replaceChildren(both, this.about, this.quit);
    this.tell(false);
    for (const b of [this.tag, this.open]) {
      b.classList.add('tag');
      // The sentence is about what is on.
      b.addEventListener('pointerenter', (e) => {
        if (e.pointerType === 'mouse' && b.ariaPressed === 'true' && panel.hidden) this.tell(true);
      });
    }
    label.addEventListener('pointerleave', () => {
      if (!this.pinned) this.tell(false);
    });
    label.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (this.quit.contains(document.activeElement)) this.tag.focus();
      this.ask(false);
      this.tell(false, true);
    });
    document.addEventListener('pointerdown', (e) => {
      if (!(e.target instanceof Node) || label.contains(e.target)) return;
      this.ask(false);
      // A problem stays until it is closed.
      if (this.pinned && this.problem.hidden) this.tell(false, true);
    });

    this.bar = new TimeBar((at) => {
      const from = this.view.state().recording?.startNs ?? 0n;
      void this.view.seek(from + BigInt(Math.round(at * 1e9)));
    });
    transport.append(this.playing, this.bar.root, this.bar.time);

    this.choice = new Choice(expected ? 'recording' : 'simulated', () => this.tag.focus());
    panel.before(this.choice.root);
    this.named.className = 'named';
    this.named.ariaHidden = 'true';
    this.waiting.hidden = true;
    const boot = (this.boot = machine && new BootView(machine));
    if (boot) boot.onAgain = () => void this.startAgain();
    if (boot) boot.onWatch = () => this.onWatch?.();
    const packs = this.packs = new PackFinder();
    this.saved = machine && new SavedView(machine, undefined, packs);
    this.disks = machine && new DisksView(machine, () => this.show(true), undefined, packs);
    if (this.disks) panel.before(this.disks.full);
    if (this.saved) this.disks?.full.append(this.saved.drop);
    if (boot) panel.before(boot.notice, boot.stands);
    this.share = machine && place && new ShareView(machine, place, () => this.show(true));
    if (this.share) label.after(this.share.line);
    this.ended.className = 'ended stopped';
    this.ended.setAttribute('role', 'alert');
    this.ended.hidden = true;
    panel.before(this.ended);
    const close = drawn(button('', () => this.show(false)), 'close', 'Close');
    close.classList.add('shut');
    let mounted: { why: string | null } | null = null;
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
      if (p && now) sources.power(p.off ? 'switched off' : now, machine.disk?.software, machine.disk?.forgeX);
    };
    if (machine && boot) machine.onChange = () => {
      // "Watch it start" goes with the start and would take the focus along.
      const inside = panel.contains(document.activeElement);
      this.move();
      boot.update();
      order();
      this.saved?.update();
      this.disks?.update();
      this.share?.update();
      this.call();
      const why = machine.progress()?.ended ?? null;
      if (why !== null) this.sources?.stopped('The printer has stopped', sentence(why), this.again());
      else if (!machine.progress() && machine.failure !== null) this.sources?.stopped('The printer did not start', sentence(machine.failure), this.again());
      // Its files would not outlast the reload that the next machine needs.
      if (stick) stick.hidden = why !== null;
      // The machine's first picture is now behind the panel.
      if (machine.shown && !wasShown && !panel.hidden) this.shut(inside);
      wasShown = machine.shown;
    };
    // Under its button, as far as the picture reaches.
    const align = () => {
      const [b, p] = [this.open.getBoundingClientRect(), panel.parentElement!.getBoundingClientRect()];
      // The notes beside it end there too.
      panel.parentElement!.style.setProperty('--at', `${Math.round(Math.max(12, Math.min(b.left - p.left, p.width - panel.offsetWidth - 12)))}px`);
    };
    const moved = new ResizeObserver(() => !panel.hidden && align());
    // The button moves when the words before it change.
    for (const e of [panel.parentElement!, label]) moved.observe(e);
    // The close button then stands on a bar with the name of the panel.
    panel.addEventListener('scroll', () => panel.toggleAttribute('data-scrolled', panel.scrollTop > 0), { passive: true });
    this.shut = (inside = panel.contains(document.activeElement)) => {
      panel.hidden = true;
      this.open.setAttribute('aria-expanded', 'false');
      if (inside) this.open.focus();
    };
    this.fill = () => {
      if (mounted) return mounted.why;
      const why = machine && obstacle();
      mounted = { why };
      panel.append(this.named, close, this.waiting);
      const shows = expected && this.view.state().source !== 'simulated' ? 'a recording of a real run' : 'a simulated run';
      const { saved, disks } = this;
      if (!machine || !boot || !saved || !disks) panel.append(text(`The real firmware is not available here yet. Until it is, this page shows ${shows}.`));
      else if (why !== null) panel.append(text(`${why} The page goes on with ${shows}.`));
      else {
        if (this.share) panel.append(this.share.offer);
        panel.append(saved.offer, disks.list);
        const { picker } = this.mount(panel, machine, saved);
        saved.attach(picker);
        this.share?.attach(picker);
        order();
        disks.onReset = (d, ran) => {
          void saved.refresh();
          const recipe = d.version === null ? null : offeredRecipe(d.version);
          if (ran) this.reload({ choose: true, ...(d.version !== null && recipe !== null && { start: d.version, recipe }) });
        };
        saved.onHeld = () => void disks.refresh();
        // Another tab may have used, saved or deleted a printer meanwhile.
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible' && machine.progress() === null) void Promise.all([disks.refresh(), saved.refresh()]);
        });
        disks.onStart = (d) => void this.goOn(d);
        disks.onChange = () => this.sources?.refresh();
        picker.subscribe((s) => {
          this.call();
          const go = this.next;
          if (s.phase !== 'choose' || !go) return;
          this.next = null;
          // After this report has reached everyone.
          queueMicrotask(go);
        });
      }
      return why;
    };
    this.show = (on) => {
      panel.hidden = !on;
      this.open.setAttribute('aria-expanded', String(on));
      if (!on) {
        this.open.focus();
        return;
      }
      this.tell(false, true);
      this.ask(false);
      this.choice.root.hidden = true;
      this.fill();
      void this.disks?.refresh();
      void this.saved?.refresh();
      align();
      this.onShow?.();
      close.focus();
    };
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.show(false);
    });
    this.changed(view.state());
    const after = history.state as Choose | null;
    if (after?.choose || after?.watch) history.replaceState(null, '');
    this.asked = after?.watch === true;
    if (after?.resume) this.resume(after.unopened);
    else if (after?.start !== undefined) this.run(after.start, after.recipe ?? null);
    else if (after?.choose || this.share?.opened) this.show(true);
    // A reload, another address or a closed tab ends the printer. The browser asks in its own words.
    addEventListener('beforeunload', (e) => {
      const s = this.view.state();
      if (!this.going && s.source === 'live' && !s.ended && this.view.kind !== 'native') e.preventDefault();
    });
    // An address typed over the one of this page can change only the fragment.
    addEventListener('hashchange', () => {
      const live = this.view.state();
      if (!isShared(location.hash)) {
        if (this.linked) this.ask(false);
        if (this.view.kind !== 'native') this.follow();
      } else if (this.view.kind === 'native' || live.source !== 'live' || live.ended) location.reload();
      else {
        this.ask(false);
        this.ask(true, true);
      }
    });
  }

  /** For a page that shows no machine of this computer: starts the firmware if the address says so, else asks what the visitor wants. */
  greet(): void {
    if (this.follow() || !this.machine || this.asked || this.open.ariaExpanded === 'true') return;
    const why = this.fill();
    if (why !== null) this.choice.show(why, () => {}, () => {}, () => {});
    else void this.offer();
  }

  /** The address asks for the real firmware: #run. */
  private follow(): boolean {
    const version = runAddress(location.hash);
    if (version === undefined) return false;
    const p = this.machine?.progress();
    if (p?.ended != null) location.reload();
    else if (p || this.sources?.picker.state().phase === 'download') this.show(true);
    else this.run(version);
    return true;
  }

  /**
   * Opens the panel and starts this firmware there, or the one offered first: the printer that has the recipe, else the
   * one used last, else a new one.
   */
  private run(version: string | null, recipe: string | null = null): void {
    this.next = () => void (async () => {
      const { picker } = this.sources!;
      const which = version ?? picker.firmware()[0]?.version;
      if (which === undefined || picker.firmware().length === 0) return;
      const pack = this.packs.known.find((p) => p.name === recipe && p.version === which);
      if (pack) return this.load(pack);
      await Promise.race([this.disks?.refresh(), new Promise((r) => setTimeout(r, LOOK_MS))]);
      // Something else was chosen meanwhile.
      if (picker.state().phase !== 'choose') return;
      const mine = this.disks?.last(which);
      if (mine) return this.goOn(mine);
      // Not a new printer in place of one that cannot be told yet, or that only a newer page can start. The panel says so.
      if (this.disks?.of(which).some((p) => p.base === 'unread' || p.base === 'newer') !== true) void picker.download(which, picker.stored()?.version === which);
    })();
    this.show(true);
    if (this.sources?.picker.state().phase !== 'choose') return;
    const go = this.next;
    this.next = null;
    go();
  }

  /** Goes on with the saved printer, which the visitor has asked for before this page was loaded again. */
  private resume(unopened?: string): void {
    // The page before this one tried the emulator that replaces this one.
    if (unopened !== undefined && this.machine) this.machine.unopened = unopened;
    this.next = () => void (async () => {
      await this.saved?.refresh();
      // If another tab ran the printer since, the panel says what that would cost, and waits.
      if (this.sources?.picker.state().phase === 'choose' && this.saved?.next) await this.saved.resume();
    })();
    this.show(true);
    if (this.sources?.picker.state().phase !== 'choose') return;
    const go = this.next;
    this.next = null;
    go();
  }

  /** Starts a printer that is kept here. */
  private async goOn(printer: Printer): Promise<void> {
    const { base } = printer;
    if (!isPack(base) || !await this.disks?.free(printer)) return;
    this.load(base);
  }

  private load(pack: KnownPack): void {
    const { picker } = this.sources!;
    // The way to a saved state or a link may still be loading. This was chosen after it.
    if (this.saved) this.saved.wanted = false;
    this.share?.leave();
    // Nor does a start that still waits for the list come after this one.
    this.next = null;
    void picker.download(pack.offered ? pack.version : pack, picker.stored()?.version === pack.version);
  }

  /** Asks as soon as it is known what the visitor has here and what a start loads. */
  private async offer(): Promise<void> {
    const { picker } = this.sources!;
    const list = new Promise<void>((done) => {
      const off = picker.subscribe((s) => {
        if (s.phase === 'loading') return;
        off();
        done();
      });
    });
    let open = true;
    const parts = [list, this.disks?.refresh(), this.saved?.refresh()].map((p) => Promise.resolve(p).catch(() => {}));
    const known = Promise.all(parts).then(() => { open = false; });
    await Promise.race([known, new Promise((r) => setTimeout(r, LOOK_MS))]);
    if (this.open.ariaExpanded === 'true' || this.machine?.progress()) return;
    let { real, printer } = this.way(picker);
    // On a slow network or computer the sizes, the printers and the saved one come after the question.
    if (open) for (const p of parts) void p.then(() => {
      ({ real, printer } = this.way(picker));
      this.choice.tell(real, this.saved?.behind);
    });
    this.choice.show(real, () => {
      // The panel says why there is none, or takes the image.
      if (real.version === null || real.version === '') return this.show(true);
      if (real.kind === 'new') return this.run(real.version);
      this.show(true);
      if (real.kind === 'saved') void this.saved?.resume();
      else if (printer) void this.goOn(printer);
    }, () => this.show(true), () => this.onPrint?.(), open, this.saved?.kept, this.saved?.behind);
  }

  /** The way that suits this visitor, as far as it is known. */
  private way(picker: SourcePicker['picker']): { real: Real; printer: Printer | null } {
    const all = picker.firmware();
    const printer = this.disks?.last() ?? null;
    const way = (load: Parameters<typeof realWay>[1]) => realWay(all[0]?.version ?? '', load, this.saved?.next ?? null, printer);
    const { version, kind } = way(null);
    const firmware = all.find((f) => f.version === version);
    return { printer, real: way(firmware ? loadOf(firmware, picker.storedBytes(firmware.version), machineBytes(),
      kind === 'printer' && printer && isPack(printer.base) ? printer.base.bytes : undefined) : null) };
  }

  /** Whether the firmware on offer can take Forge-X, before a machine is started from it. */
  get offersAddOns(): boolean {
    return this.sources?.picker.firmware().some((f) => f.recipe.add_ons === true) ?? false;
  }

  get offersForgeXReads(): boolean {
    return this.sources?.picker.firmware().some((f) => f.recipe.forge_x_usb === true) ?? false;
  }

  /** Real firmware loads, or its machine starts or runs. */
  get comes(): boolean {
    const p = this.machine?.progress();
    return p ? p.ended === null : ['connect', 'download', 'check', 'unpack'].includes(this.sources?.picker.state().phase ?? '');
  }

  /** Opens the start panel, if no machine runs. */
  begin(): void {
    if (this.view.state().source !== 'live' && this.open.ariaExpanded !== 'true') this.show(true);
  }

  /** What the panel says first, or null. */
  tellWaiting(words: string | null): void {
    this.waiting.hidden = words === null;
    if (words !== null && this.waiting.textContent !== words) this.waiting.textContent = words;
  }

  /** The power button was pressed while no printer runs. */
  powerOn(): void {
    if (this.view.kind === 'native') return;
    const again = this.view.state().ended ? this.again() : null;
    if (again) again.go();
    // The browser gives the focus to the pressed button after this event, and the panel would lose it.
    else if (this.open.ariaExpanded !== 'true') setTimeout(() => this.show(true));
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
        this.recipe = disk.kind === 'recipe' ? recipeAt(disk.packUrl) : null;
        void machine.start(disk, saved.wanted, version, this.share?.take(version) ?? null, saved.wanted ? saved.emulator : null, saved.wanted ? saved.savedBy : null);
      },
      about: (version) => aboutStart(version, this.disks?.of(version) ?? []),
      onRelease: () => machine.stop(),
      keeps: () => this.share?.opening !== true,
      leaving: () => this.lost(),
    });
    this.sources = mounted;
    mounted.picker.subscribe((s) => {
      if (machine.spent && s.phase === 'choose') this.reload(this.back ? { watch: true } : { choose: true });
    });
    return mounted;
  }

  /** The way back to the machine that has stopped. An own image has to be chosen again. */
  private again(): Again | null {
    if (this.share?.opening) return { text: 'Open the link again', go: () => location.reload() };
    const s = this.sources?.picker.state();
    if (s?.phase === 'ready' && s.way === 'official' && this.saved?.unopened) return { text: 'Continue in the emulator that saved it', go: () => this.reload(this.savedState()) };
    return s?.phase === 'ready' && s.way === 'official' ? { text: `Start firmware ${s.version} again`, go: () => this.reload({ choose: true, ...(s.version !== null && { start: s.version, recipe: this.recipe }) }) } : null;
  }

  /** On a new page: the saved printer, in its own emulator if the one that replaces that could not open it here. */
  private savedState(): Choose {
    const unopened = this.machine?.unopened;
    return { choose: true, resume: true, ...(unopened && { unopened }) };
  }

  /** For an emulator that stands: ends it, which gives its disk back, and starts the same on a new page. */
  private async startAgain(): Promise<void> {
    const { machine } = this;
    const p = machine?.progress();
    if (!machine || !p) return;
    const link = this.share?.opening === true;
    const s = this.sources?.picker.state();
    const official = s?.phase === 'ready' && s.way === 'official';
    const next: Choose = !official ? { choose: true }
      : p.stands === 'start' && p.restored ? this.savedState()
      : { choose: true, ...(s.version !== null && { start: s.version, recipe: this.recipe }) };
    this.going = true;
    // The new page ends what is left after that.
    await Promise.race([machine.stop(), new Promise((r) => setTimeout(r, END_MS))]);
    if (link) location.reload();
    else this.reload(next);
  }

  /** Another source needs a new page. The address of a link or of a start is left behind. */
  private reload(state: Choose): void {
    this.going = true;
    history.replaceState(state, '', location.pathname + location.search);
    location.reload();
  }

  /** The recording in the switch: says what it is, or leads back to it. */
  private other(): void {
    const s = this.view.state();
    if (s.source !== 'live' || this.view.kind === 'native') this.tell(!this.pinned, true);
    else if (s.ended) this.leave();
    else this.ask(this.quit.hidden !== false);
  }

  private leave(): void {
    this.back = true;
    void this.sources?.picker.change();
  }

  private lost(link = false): string {
    const disk = this.machine?.disk;
    return leaveText(disk?.stores === true && !disk.shared, this.saved?.keep.hidden === false, link);
  }

  /** Asks before a machine that runs is stopped, for the recording or for the link in the address. */
  private ask(on: boolean, link = false): void {
    if (this.quit.hidden !== on) return;
    this.quit.hidden = !on;
    // Unanswered, a reload would open it without a question.
    if (!on && this.linked && isShared(location.hash)) history.replaceState(history.state, '', location.pathname + location.search);
    this.linked = on && link;
    this.tag.setAttribute('aria-expanded', String(on));
    if (!on) return;
    this.tell(false, true);
    const { saved } = this;
    const savable = saved?.keep.hidden === false;
    const stay = button('Keep it running', () => {
      this.ask(false);
      this.tag.focus();
    });
    const save = button('Save it first', () => {
      this.show(true);
      saved?.focus();
    });
    const buttons = document.createElement('div');
    buttons.className = 'buttons';
    buttons.append(stay, ...(savable ? [save] : []), link ? button('Open the link', () => {
      this.going = true;
      location.reload();
    }) : button('Switch it off', () => this.leave()));
    this.quit.replaceChildren(text(this.lost(link)), buttons);
    // Not on the button that stops it.
    stay.focus();
  }

  /** Open or close the whole sentence; `pin` keeps it open or lets it go. */
  private tell(on: boolean, pin = false): void {
    if (pin) this.pinned = on;
    this.about.hidden = !on;
    this.tag.setAttribute('aria-expanded', String(on || !this.quit.hidden));
  }

  /** What the real firmware does at the moment, in the switch. */
  private call(): void {
    const { brief: [first, unit, rest], act, share } = told(this.view.state(), this.machine?.progress() ?? null, this.rate, this.sources?.picker.state() ?? null);
    this.named.textContent = act ?? 'Real firmware';
    this.open.toggleAttribute('data-starts', share !== null);
    this.open.style.setProperty('--done', `${Math.round((share ?? 0) * 100)}%`);
    const words = `Real firmware${first && ` ${first}`}${unit}${rest}${act === null ? '' : ` ${act}`}`;
    if (this.open.textContent === words) return;
    const part = (className: string, ...children: (string | Node)[]) => {
      const e = document.createElement('span');
      e.className = className;
      e.append(...children);
      return e;
    };
    const name = document.createElement('strong');
    name.textContent = 'Real firmware';
    this.open.replaceChildren(name, ...(first ? [' ', part('now', first, part('unit', unit), rest)] : []), ...(act === null ? [] : [' ', part('act', act), icon('more')]));
  }

  /** Everything but the position; call on every OpeningView state. */
  changed(s: OpeningState): void {
    const [live, native] = [s.source === 'live', this.view.kind === 'native'];
    this.open.hidden = live && native;
    this.open.toggleAttribute('data-live', !s.ended);
    this.open.setAttribute('aria-pressed', String(live));
    this.tag.setAttribute('aria-pressed', String(!live || native));
    this.tag.toggleAttribute('data-live', live && native && !s.ended);
    this.tag.setAttribute('aria-controls', live && !native ? this.quit.id : this.about.id);
    if (live) this.choice.root.hidden = true;
    if (s.source === 'recording' || s.source === 'simulated') this.choice.plays(s.source);
    if (!live || native) this.name.textContent = native && live ? s.label : s.source === 'simulated' ? 'Simulated run' : 'Recording';
    if (!live || s.ended) this.ask(false);
    this.words(s);
    const why = s.problem !== null && (this.expected || !s.problem.startsWith('Recording')) ? sentence(s.problem) : '';
    if (this.problem.textContent !== why) {
      this.problem.textContent = why;
      this.tag.toggleAttribute('data-problem', why !== '');
      // The end of a machine is said over its last picture, a start that failed in the open panel.
      this.tell(why !== '' && !s.ended && this.open.ariaExpanded !== 'true', true);
    }
    this.problem.hidden = why === '';
    if (this.ended.hidden === s.ended) {
      this.ended.textContent = s.ended ? `${sentence((s.problem ?? s.label).replace(/^Real firmware: /, ''))} ${this.machine?.cut ? `${this.machine.cut} ` : ''}This is the last picture.` : '';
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
    this.call();
    const live = s.source === 'live' && !s.ended;
    if (live && this.view.kind === 'native' && this.off()) this.brief.textContent = ' switched off';
    else if (live && this.waits !== null) this.brief.textContent = ' waits';
    else if (live && this.view.kind === 'native' && this.rate) this.brief.replaceChildren(` ${this.rate.x.toFixed(2)}×`, this.unit, `, ${clock(seconds(this.rate.atNs))}`);
    else this.brief.textContent = { loading: ', loading', recording: ', not live', simulated: ', no firmware', live: '' }[s.source];
    this.detail.textContent = this.describe(s);
  }

  private off(): boolean {
    return ((this.view.snapshot()?.inputs ?? 0) & Ad5mInput.AD5M_IN_SWITCHED_OFF) !== 0;
  }

  private describe(s: OpeningState): string {
    if (s.ended) return '';
    if (s.source !== 'live') return detail(s.source, this.machine !== null);
    if (this.off()) return SWITCHED_OFF;
    if (this.waits !== null) return this.waits;
    const rate = this.rate ? ` at ${speedText(this.rate.x)}. Its clock: ${clock(seconds(this.rate.atNs))}` : '';
    return `${this.view.kind === 'native' ? NATIVE : this.machine?.own ? OWN_IMAGE : inBrowser(this.machine?.disk?.forgeX)}${rate}.`;
  }

  /** The position; call a few times per second. */
  move(): void {
    const s = this.view.state();
    const rate = this.view.liveRate();
    const waits = this.view.waits();
    if (rate !== this.rate || waits !== this.waits) {
      this.rate = rate;
      this.waits = waits;
      this.words(s);
      this.boot?.update();
    }
    const r = s.recording;
    if (r) this.bar.move(seconds(r.atNs - r.startNs));
  }
}
