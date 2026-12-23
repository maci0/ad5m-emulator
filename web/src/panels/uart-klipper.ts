// UART / Klipper Protocol panel: decodes UART1 and UART5 frames into named
// messages with parameters and raw hex, and marks those with a bad checksum.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinBackend } from '../twin/backend';
import { KlipperStreamDecoder, type DecodedKlipperFrame } from './klipper-proto';
import { make, section } from './dom';
import type { Panel } from './panel';
import { isHostVisible } from './visibility';

const MAX_FRAMES = 100;

export const uartKlipperPanel: Panel = {
  id: 'uart-klipper',
  title: 'Klipper messages',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = section('Klipper messages', 'Klipper messages, UART1 and UART5');
    const list = make('div', 'inst-log');
    list.setAttribute('role', 'log');
    list.setAttribute('aria-label', 'Klipper messages, newest first');
    root.append(list);
    host.append(root);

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
        const from = `U${f.port} ${f.dir === 0 ? 'TX' : 'RX'} `;
        if (f.text !== undefined) {
          frag.append(make('div', '', make('i', '', `${from}    `), f.text));
          continue;
        }
        const hex = Array.from(f.raw).map((b) => b.toString(16).padStart(2, '0')).join(' ');
        const params = Object.entries(f.params).map(([k, v]) => `${k}=${v}`).join(' ');
        const row = make('div', '', make('i', '', `${from}${`s${f.seq}`.padStart(3)} `));
        if (!f.crcOk) row.append(make('strong', '', 'bad CRC '));
        // The longest name of the stock dictionary that comes often has 19 letters.
        row.append(make('b', '', f.name), `${' '.repeat(Math.max(1, 20 - f.name.length))}${params}${params && ' '}`, make('i', '', hex));
        frag.append(row);
      }
      if (frames.length === 0) frag.append(make('p', '', 'No messages yet.'));
      list.replaceChildren(frag);
    }, 250);

    return () => {
      clearInterval(timer);
      unsub();
      root.remove();
    };
  },
};
