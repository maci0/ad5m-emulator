// UART / Klipper Protocol panel: decodes UART1 and UART5 frames into named
// messages with parameters, CRC status and raw hex.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinBackend } from '../twin/backend';
import { KlipperStreamDecoder, type DecodedKlipperFrame } from './klipper-proto';
import type { Panel } from './panel';
import { isHostVisible } from './visibility';

const MAX_FRAMES = 100;

export const uartKlipperPanel: Panel = {
  id: 'uart-klipper',
  title: 'UART / Klipper',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = document.createElement('section');
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'UART Klipper protocol decoder');
    root.style.cssText =
      'display:flex;flex-direction:column;gap:6px;background:var(--surface);color:var(--text);' +
      'border:1px solid var(--line);border-radius:var(--radius);padding:10px;font-family:var(--font-mono);font-size:11px;';

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;';
    const title = document.createElement('strong');
    title.style.fontFamily = 'var(--font-ui)';
    title.style.fontSize = '13px';
    title.textContent = 'UART / Klipper (UART1 & UART5)';
    const hint = document.createElement('span');
    hint.style.cssText = 'font-size:10px;color:var(--muted);';
    hint.textContent = 'CRC OK / BAD';
    header.append(title, hint);

    const list = document.createElement('div');
    list.setAttribute('role', 'log');
    list.setAttribute('aria-label', 'Decoded Klipper UART frames');
    list.style.cssText =
      'height:180px;overflow-y:auto;background:var(--surface-2);border:1px solid var(--line);border-radius:3px;padding:4px;';

    root.append(header, list);
    host.appendChild(root);

    const dec1 = new KlipperStreamDecoder();
    const dec5 = new KlipperStreamDecoder();
    const frames: DecodedKlipperFrame[] = [];

    const unsub = twin.onUart((events) => {
      for (const ev of events) {
        if (ev.port !== 1 && ev.port !== 5) continue;
        const dec = ev.port === 1 ? dec1 : dec5;
        const f = dec.push(ev.port, ev.dir, ev.byte);
        if (f) {
          frames.push(f);
          if (frames.length > MAX_FRAMES) frames.shift();
        }
      }
    });

    const timer = setInterval(() => {
      if (!isHostVisible(host)) return;
      const frag = document.createDocumentFragment();
      for (let i = frames.length - 1; i >= Math.max(0, frames.length - 50); i--) {
        const f = frames[i]!;
        const row = document.createElement('div');
        row.style.cssText = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
        const crcTag = f.crcOk ? 'OK' : 'BAD';
        const crcColor = f.crcOk ? 'var(--ok)' : 'var(--danger)';
        const hex = Array.from(f.raw).map((b) => b.toString(16).padStart(2, '0')).join(' ');
        const params = Object.entries(f.params).map(([k, v]) => `${k}=${v}`).join(' ');
        row.innerHTML =
          `<span style="color:var(--muted)">U${f.port} ${f.dir === 0 ? 'TX' : 'RX'} s${f.seq}</span> ` +
          `<span style="color:${crcColor}">[${crcTag}]</span> ` +
          `<strong>${f.name}</strong> ${params} ` +
          `<span style="color:var(--muted)">${hex}</span>`;
        frag.appendChild(row);
      }
      list.replaceChildren(frag);
    }, 250);

    return () => {
      clearInterval(timer);
      unsub();
      root.remove();
    };
  },
};
