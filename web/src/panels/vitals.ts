// Vitals panel: virtual time, ratio to wall time, boot stage timeline,
// and dropped-record warnings.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TwinBackend } from '../twin/backend';
import { OpeningView } from '../twin/opening';
import type { Panel } from './panel';
import { isHostVisible } from './visibility';

const STAGES = ['OFF', 'BROM', 'BOOT0', 'UBOOT', 'KERNEL', 'USER', 'UI', 'KLIPPER'];

export const vitalsPanel: Panel = {
  id: 'vitals',
  title: 'Vitals',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = document.createElement('section');
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Emulator vitals and boot timeline');
    root.style.cssText =
      'display:flex;flex-direction:column;gap:6px;background:var(--surface);color:var(--text);' +
      'border:1px solid var(--line);border-radius:var(--radius);padding:10px;font-family:var(--font-mono);font-size:11px;';

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;';
    const title = document.createElement('strong');
    title.style.cssText = 'font-family:var(--font-ui);font-size:13px;';
    title.textContent = 'Vitals';
    const badge = document.createElement('span');
    badge.style.cssText = 'font-size:10px;padding:1px 6px;border-radius:3px;border:1px solid var(--line);color:var(--accent);';
    badge.textContent = twin.kind.toUpperCase();
    header.append(title, badge);

    const metrics = document.createElement('div');
    metrics.style.cssText = 'display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;';

    const timeline = document.createElement('div');
    timeline.style.cssText = 'display:grid;grid-template-columns:repeat(8,1fr);gap:2px;';
    const pills = STAGES.map((s) => {
      const el = document.createElement('div');
      el.textContent = s;
      el.style.cssText =
        'text-align:center;font-size:9px;padding:3px 2px;border:1px solid var(--line);border-radius:2px;color:var(--muted);';
      timeline.appendChild(el);
      return el;
    });

    const warn = document.createElement('div');
    warn.setAttribute('role', 'status');
    warn.style.cssText = 'font-size:10px;color:var(--muted);';
    warn.textContent = 'Dropped deposition records: 0';

    root.append(header, metrics, timeline, warn);
    host.appendChild(root);

    const timer = setInterval(() => {
      if (!isHostVisible(host)) return;
      const snap = twin.snapshot();
      if (!snap) return;
      badge.textContent = twin.kind.toUpperCase();
      const vSec = Number((twin instanceof OpeningView ? twin.machineTimeNs() : null) ?? snap.vtimeNs) / 1e9;
      metrics.textContent =
        `Virtual time: ${vSec.toFixed(2)} s | ` +
        `Speed vs wall clock: ${snap.timeRatio.toFixed(2)}x | ` +
        `Framebuffer sequence: ${snap.fbSeq}`;
      pills.forEach((p, i) => {
        const active = i <= snap.bootStage;
        const current = i === snap.bootStage;
        p.style.background = current ? 'var(--accent)' : active ? 'var(--surface-2)' : 'transparent';
        p.style.color = current ? 'var(--bg)' : active ? 'var(--ok)' : 'var(--muted)';
        p.style.fontWeight = current ? '700' : '400';
      });
      warn.textContent = `Dropped deposition records: ${snap.depDropped}`;
      warn.style.color = snap.depDropped > 0 ? 'var(--danger)' : 'var(--muted)';
    }, 150);

    return () => {
      clearInterval(timer);
      root.remove();
    };
  },
};
