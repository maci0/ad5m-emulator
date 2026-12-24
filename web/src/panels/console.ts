// Console panel: xterm.js attached to UART3.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { TwinBackend } from '../twin/backend';
import { make, section } from './dom';
import type { Panel } from './panel';

/** Room that the terminal keeps for its scroll bar, px. */
const SCROLLBAR = 14;

export const consolePanel: Panel = {
  id: 'console',
  title: 'Console (UART3)',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = section('Serial Console UART3', 'Console (ttyS3, UART3)');
    const termHost = make('div', 'inst-term');
    // The dock mounts its panels again when the source changes.
    const takes = twin.kind === 'wasm' || twin.kind === 'native';
    root.append(make('p', 'inst-small', takes ? 'Click it and type. Tab and Escape go to the printer, Shift+Tab leaves. The login of the official firmware has a password that FlashForge set; it is not known here.' : 'What the printer writes. Only the real firmware takes input.'), termHost);
    host.append(root);

    const cs = getComputedStyle(document.documentElement);
    const term = new Terminal({
      cols: 80,
      rows: 10,
      disableStdin: !takes,
      fontFamily: cs.getPropertyValue('--font-mono').trim() || 'ui-monospace, monospace',
      fontSize: 12,
      theme: {
        background: cs.getPropertyValue('--bg').trim() || '#0b0d10',
        foreground: cs.getPropertyValue('--text').trim() || '#e8ecef',
        cursor: cs.getPropertyValue('--accent').trim() || '#ff7a1a',
      },
    });
    // As many letters and lines as the place holds. A serial line does not carry
    // the size, so the shell goes on taking 80 columns for its own command line.
    const fit = () => {
      const screen = termHost.querySelector<HTMLElement>('.xterm-screen');
      const [w, h] = [(screen?.offsetWidth ?? 0) / term.cols, (screen?.offsetHeight ?? 0) / term.rows];
      if (w > 0 && h > 0) term.resize(Math.max(30, Math.floor((termHost.clientWidth - SCROLLBAR - 7) / w)), Math.max(10, Math.floor((termHost.clientHeight - 10) / h)));
    };
    const size = new ResizeObserver(fit);
    let gone = false;
    // The terminal measures its letters once, when it opens.
    void document.fonts.load(`${term.options.fontSize}px ${term.options.fontFamily}`).catch(() => []).then(() => {
      if (gone) return;
      term.open(termHost);
      size.observe(termHost);
    });

    // Without a way out the keyboard would end here.
    term.attachCustomKeyEventHandler((e) => takes && !(e.key === 'Tab' && e.shiftKey));
    const enc = new TextEncoder();
    const dataDisp = term.onData((data) => {
      twin.consoleInput(enc.encode(data));
    });

    const unsub = twin.onConsole((bytes) => {
      term.write(bytes);
    });

    return () => {
      gone = true;
      size.disconnect();
      unsub();
      dataDisp.dispose();
      term.dispose();
      root.remove();
    };
  },
};
