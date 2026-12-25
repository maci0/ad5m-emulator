// Console panel: xterm.js attached to UART3.
// SPDX-License-Identifier: GPL-2.0-or-later

import { type ITheme, Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { TwinBackend } from '../twin/backend';
import { make, section } from './dom';
import type { Panel } from './panel';

/** Room that the terminal keeps for its scroll bar, px. */
const SCROLLBAR = 14;
/** Dark in every room, as programs expect it when they choose from the sixteen colours. */
const THEME: ITheme = {
  background: '#0d1214', foreground: '#d3dad8', cursor: '#e3d51c', cursorAccent: '#0d1214', selectionBackground: '#2c5966',
  black: '#1c2427', red: '#f2776b', green: '#7ccf93', yellow: '#e3c25b', blue: '#78aef2', magenta: '#cf97e0', cyan: '#6fcbd6', white: '#c5cdcb',
  brightBlack: '#7d8b8a', brightRed: '#ff9a8f', brightGreen: '#9fe6b2', brightYellow: '#f5dc85', brightBlue: '#a3caff', brightMagenta: '#e5baf2', brightCyan: '#9be5ee', brightWhite: '#f6f9f8',
};

const live = (twin: TwinBackend): boolean => twin.kind === 'wasm' || twin.kind === 'native';

/** One per source, so that closing the instruments keeps the place and what is selected. */
class Screen {
  readonly host = make('div', 'inst-term');
  private readonly term: Terminal;
  private off: (() => void) | null = null;

  constructor(private readonly twin: TwinBackend) {
    const term = this.term = new Terminal({
      cols: 80,
      rows: 10,
      scrollback: 5000,
      cursorBlink: !matchMedia('(prefers-reduced-motion: reduce)').matches,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || 'ui-monospace, monospace',
      fontSize: 11,
      lineHeight: 1.15,
      theme: THEME,
    });
    term.attachCustomKeyEventHandler((e) => {
      // Without a way out the keyboard would end here.
      if (!live(twin) || (e.key === 'Tab' && e.shiftKey)) return false;
      // The browser copies and pastes. Without a selection Ctrl+C is the printer's.
      const key = e.ctrlKey && !e.altKey && !e.metaKey ? e.key.toLowerCase() : '';
      return key !== 'v' && !(key === 'c' && term.hasSelection());
    });
    const enc = new TextEncoder();
    term.onData((data) => twin.consoleInput(enc.encode(data)));
    new ResizeObserver(() => this.fit()).observe(this.host);
  }

  /** The panel is open. */
  show(): void {
    this.term.options.disableStdin = !live(this.twin);
    if (!this.off) {
      this.term.reset();
      this.off = this.twin.onConsole((bytes) => {
        this.term.write(bytes);
        // The source has changed out of sight.
        if (!this.host.isConnected) this.hide();
      });
    }
    // The terminal measures its letters once, when it opens.
    if (!this.term.element) void document.fonts.load(`${this.term.options.fontSize}px ${this.term.options.fontFamily}`).catch(() => []).then(() => {
      if (!this.host.isConnected || this.term.element) return;
      this.term.open(this.host);
      this.fit();
    });
  }

  /** The panel is closed. The text of a recording is loaded for an open console only. */
  hide(): void {
    if (live(this.twin)) return;
    this.off?.();
    this.off = null;
  }

  /** As many letters and lines as the place holds. A serial line does not carry the size, so the shell goes on taking 80 columns for its own command line. */
  private fit(): void {
    const { term, host } = this;
    const screen = host.querySelector<HTMLElement>('.xterm-screen');
    const [w, h] = [(screen?.offsetWidth ?? 0) / term.cols, (screen?.offsetHeight ?? 0) / term.rows];
    if (w > 0 && h > 0) term.resize(Math.max(30, Math.floor((host.clientWidth - SCROLLBAR - 7) / w)), Math.max(10, Math.floor((host.clientHeight - 10) / h)));
  }
}

const screens = new WeakMap<TwinBackend, Screen>();

export const consolePanel: Panel = {
  id: 'console',
  title: 'Console (UART3)',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = section('Serial Console UART3', 'Console (ttyS3, UART3)');
    let screen = screens.get(twin);
    if (!screen) screens.set(twin, (screen = new Screen(twin)));
    root.append(make('p', 'inst-small', 'The serial console of the printer, 115200 baud: boot loader, U-Boot and Linux share it. The two controller boards have none. Their SWD pins are for a debugger and print no text.'), make('p', 'inst-small', live(twin) ? 'Click it and type. Tab and Escape go to the printer, Shift+Tab leaves. The login of the official firmware has a password that FlashForge set; it is not known here. With Forge-X it is root, with the password root.' : 'What the printer writes. Only the real firmware takes input.'), screen.host);
    host.append(root);
    screen.show();
    return () => {
      root.remove();
      screen.hide();
    };
  },
};
