// Console panel: xterm.js attached to UART3.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { TwinBackend } from '../twin/backend';
import type { Panel } from './panel';

export const consolePanel: Panel = {
  id: 'console',
  title: 'Console (UART3)',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = document.createElement('section');
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Serial Console UART3');
    root.style.cssText =
      'display:flex;flex-direction:column;gap:6px;background:var(--surface);color:var(--text);' +
      'border:1px solid var(--line);border-radius:var(--radius);padding:10px;';

    const title = document.createElement('strong');
    title.style.cssText = 'font-family:var(--font-ui);font-size:13px;';
    title.textContent = 'Console (ttyS3 / UART3)';

    const termHost = document.createElement('div');
    termHost.style.cssText = 'height:180px;background:var(--bg);border:1px solid var(--line);border-radius:3px;overflow:hidden;';
    root.append(title, termHost);
    host.appendChild(root);

    const cs = getComputedStyle(document.documentElement);
    const term = new Terminal({
      cols: 80,
      rows: 10,
      fontFamily: cs.getPropertyValue('--font-mono').trim() || 'ui-monospace, monospace',
      fontSize: 12,
      theme: {
        background: cs.getPropertyValue('--bg').trim() || '#0b0d10',
        foreground: cs.getPropertyValue('--text').trim() || '#e8ecef',
        cursor: cs.getPropertyValue('--accent').trim() || '#ff7a1a',
      },
    });
    term.open(termHost);

    const enc = new TextEncoder();
    const dataDisp = term.onData((data) => {
      twin.consoleInput(enc.encode(data));
    });

    const unsub = twin.onConsole((bytes) => {
      term.write(bytes);
    });

    return () => {
      unsub();
      dataDisp.dispose();
      term.dispose();
      root.remove();
    };
  },
};
