// Memory Map panel: centrepiece instrument.
// Draws the T113-S3 address space and both N32G455 maps on a legible
// non-linear (log-compressed) zoomable scale, with stub regions hatched and
// labelled, read/write heat with decay, a 64x64 DRAM page heat grid, hover/focus
// details, and the eMMC partition strip alongside.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MmioRegion, TwinBackend } from '../twin/backend';
import type { Panel } from './panel';
import { fmtHex, fmtSize, isHostVisible } from './visibility';

const EMMC_PARTITIONS = [
  { name: 'boot0', size: '64 KiB', offset: '0x00002000', role: 'SPL' },
  { name: 'toc1', size: '2 MiB', offset: '0x00100000', role: 'U-Boot' },
  { name: 'env', size: '128 KiB', offset: '0x00300000', role: 'Env' },
  { name: 'boot', size: '16 MiB', offset: '0x00400000', role: 'uImage/DTB' },
  { name: 'rootfs', size: '256 MiB', offset: '0x01400000', role: 'mmcblk0p6' },
  { name: 'data', size: '7.4 GiB', offset: '0x11400000', role: 'User data' },
];

const CORE_LABELS: Record<number, string> = {
  0: 'T113-S3 (2x Cortex-A7)',
  1: 'N32G455 Mainboard (M4F)',
  2: 'N32G455 Eboard (M4F)',
};

export const memoryMapPanel: Panel = {
  id: 'memory-map',
  title: 'Memory Map',
  mount(host: HTMLElement, twin: TwinBackend): () => void {
    const root = document.createElement('section');
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Memory Map');
    root.style.cssText =
      'display:flex;flex-direction:column;gap:8px;font-family:var(--font-ui);color:var(--text);' +
      'background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:10px;';

    // Header + zoom control
    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;';
    const title = document.createElement('strong');
    title.textContent = 'Memory Map';
    title.style.fontSize = '13px';

    const controls = document.createElement('div');
    controls.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11px;color:var(--muted);';
    const zoomLabel = document.createElement('label');
    zoomLabel.textContent = 'Scale ';
    const zoomInput = document.createElement('input');
    zoomInput.type = 'range';
    zoomInput.min = '1';
    zoomInput.max = '4';
    zoomInput.step = '0.25';
    zoomInput.value = '1';
    zoomInput.setAttribute('aria-label', 'Memory map zoom scale');
    zoomLabel.appendChild(zoomInput);

    const legend = document.createElement('span');
    legend.innerHTML = 'R:<span style="color:var(--read)">&#9632;</span> W:<span style="color:var(--write)">&#9632;</span> STUB:////';
    controls.append(legend, zoomLabel);
    header.append(title, controls);

    // Main layout: address spaces + right column (DRAM 64x64 grid + eMMC strip)
    const body = document.createElement('div');
    body.style.cssText = 'display:grid;grid-template-columns:1fr 220px;gap:10px;align-items:start;';

    const mapsCol = document.createElement('div');
    mapsCol.style.cssText = 'display:flex;flex-direction:column;gap:8px;min-width:0;';

    const sideCol = document.createElement('div');
    sideCol.style.cssText = 'display:flex;flex-direction:column;gap:8px;';

    // DRAM 64x64 heat grid
    const dramWrap = document.createElement('div');
    dramWrap.style.cssText = 'background:var(--surface-2);border:1px solid var(--line);border-radius:var(--radius);padding:6px;';
    const dramTitle = document.createElement('div');
    dramTitle.textContent = 'DRAM 128 MiB (64x64, 32 KiB/page)';
    dramTitle.style.cssText = 'font-size:10px;color:var(--muted);margin-bottom:4px;font-family:var(--font-mono);';
    const dramCanvas = document.createElement('canvas');
    dramCanvas.width = 64;
    dramCanvas.height = 64;
    dramCanvas.setAttribute('role', 'img');
    dramCanvas.setAttribute('aria-label', 'DRAM 64 by 64 page heat grid');
    dramCanvas.style.cssText = 'width:100%;aspect-ratio:1/1;image-rendering:pixelated;border:1px solid var(--line);display:block;';
    dramWrap.append(dramTitle, dramCanvas);

    // eMMC partition strip
    const emmcWrap = document.createElement('div');
    emmcWrap.style.cssText = 'background:var(--surface-2);border:1px solid var(--line);border-radius:var(--radius);padding:6px;';
    const emmcTitle = document.createElement('div');
    emmcTitle.textContent = 'eMMC Partitions (SMHC0)';
    emmcTitle.style.cssText = 'font-size:10px;color:var(--muted);margin-bottom:4px;font-family:var(--font-mono);';
    const emmcList = document.createElement('div');
    emmcList.style.cssText = 'display:flex;flex-direction:column;gap:2px;font-size:10px;font-family:var(--font-mono);';
    for (const p of EMMC_PARTITIONS) {
      const row = document.createElement('div');
      row.style.cssText =
        'display:flex;justify-content:space-between;padding:2px 4px;border:1px solid var(--line);border-radius:3px;background:var(--surface);';
      row.textContent = `${p.name} (${p.role})`;
      const sz = document.createElement('span');
      sz.style.color = 'var(--muted)';
      sz.textContent = p.size;
      row.appendChild(sz);
      emmcList.appendChild(row);
    }
    emmcWrap.append(emmcTitle, emmcList);
    sideCol.append(dramWrap, emmcWrap);

    // Detail bar for hover / keyboard focus
    const detail = document.createElement('div');
    detail.setAttribute('role', 'status');
    detail.setAttribute('aria-live', 'polite');
    detail.style.cssText =
      'font-family:var(--font-mono);font-size:11px;color:var(--text);background:var(--surface-2);' +
      'border:1px solid var(--line);border-radius:var(--radius);padding:6px 8px;min-height:20px;';
    detail.textContent = 'Hover or focus a region to inspect base, size, counts and stub status.';

    // Build block elements per core
    const regions = twin.mmioRegions();
    const blockEls: { el: HTMLButtonElement; idx: number; reg: MmioRegion; barR: HTMLDivElement; barW: HTMLDivElement }[] = [];
    const byCore = new Map<number, { idx: number; reg: MmioRegion }[]>();
    regions.forEach((reg, idx) => {
      const arr = byCore.get(reg.core) ?? [];
      arr.push({ idx, reg });
      byCore.set(reg.core, arr);
    });

    const coreContainers: HTMLDivElement[] = [];
    for (const core of [0, 1, 2]) {
      const list = byCore.get(core);
      if (!list || list.length === 0) continue;
      const box = document.createElement('div');
      box.style.cssText = 'background:var(--surface-2);border:1px solid var(--line);border-radius:var(--radius);padding:6px;';
      const lbl = document.createElement('div');
      lbl.textContent = CORE_LABELS[core] ?? `Core ${core}`;
      lbl.style.cssText = 'font-size:11px;font-weight:600;color:var(--muted);margin-bottom:4px;';
      const strip = document.createElement('div');
      strip.style.cssText = 'display:flex;flex-wrap:wrap;gap:3px;align-items:stretch;';
      box.append(lbl, strip);

      for (const { idx, reg } of list) {
        const el = document.createElement('button');
        el.type = 'button';
        el.dataset.idx = String(idx);
        const logW = Math.max(1, Math.round(Math.log2(Math.max(1024, reg.size)) * 6));
        el.style.cssText =
          `position:relative;flex:1 1 ${logW}px;min-width:52px;height:28px;padding:2px 4px;` +
          'border:1px solid var(--line);border-radius:3px;background:var(--surface);color:var(--text);' +
          'font-family:var(--font-mono);font-size:9px;text-align:left;cursor:pointer;overflow:hidden;' +
          'white-space:nowrap;text-overflow:ellipsis;';
        if (reg.stub) {
          el.style.backgroundImage =
            'repeating-linear-gradient(45deg,transparent,transparent 4px,var(--line) 4px,var(--line) 6px)';
        }
        el.setAttribute('aria-label', `${reg.name} ${fmtHex(reg.base)} ${fmtSize(reg.size)}${reg.stub ? ' stub' : ''}`);
        const nameSpan = document.createElement('span');
        nameSpan.style.cssText = 'position:relative;z-index:2;';
        nameSpan.textContent = reg.stub ? `${reg.name} [S]` : reg.name;
        const barR = document.createElement('div');
        barR.style.cssText = 'position:absolute;left:0;bottom:0;height:3px;width:0%;background:var(--read);pointer-events:none;';
        const barW = document.createElement('div');
        barW.style.cssText = 'position:absolute;left:0;bottom:3px;height:3px;width:0%;background:var(--write);pointer-events:none;';
        el.append(barR, barW, nameSpan);

        const showDetail = () => {
          const counts = twin.mmioCounts();
          const reads = counts ? (counts[idx * 2] ?? 0) : 0;
          const writes = counts ? (counts[idx * 2 + 1] ?? 0) : 0;
          detail.textContent =
            `${reg.name} | ${CORE_LABELS[reg.core] ?? `Core ${reg.core}`} | ` +
            `base ${fmtHex(reg.base)} | size ${fmtSize(reg.size)} | ` +
            `R: ${reads} W: ${writes}${reg.stub ? ' | STUB (latches only)' : ''}`;
        };
        el.addEventListener('mouseenter', showDetail);
        el.addEventListener('focus', showDetail);
        strip.appendChild(el);
        blockEls.push({ el, idx, reg, barR, barW });
      }
      coreContainers.push(box);
      mapsCol.appendChild(box);
    }

    zoomInput.addEventListener('input', () => {
      const z = Number(zoomInput.value);
      for (const b of blockEls) {
        const baseW = Math.max(52, Math.round(Math.log2(Math.max(1024, b.reg.size)) * 6 * z));
        b.el.style.minWidth = `${baseW}px`;
      }
    });

    body.append(mapsCol, sideCol);
    root.append(header, body, detail);
    host.appendChild(root);

    // Responsive check for narrow viewports
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 600;
      body.style.gridTemplateColumns = w < 560 ? '1fr' : '1fr 220px';
    });
    ro.observe(root);

    // Heat update loop with decay (no work while hidden)
    const heatR = new Float32Array(regions.length);
    const heatW = new Float32Array(regions.length);
    const prevR = new Uint32Array(regions.length);
    const prevW = new Uint32Array(regions.length);
    const dramCtx = dramCanvas.getContext('2d');
    const dramImg = dramCtx ? dramCtx.createImageData(64, 64) : null;

    const timer = setInterval(() => {
      if (!isHostVisible(host)) return;
      const counts = twin.mmioCounts();
      if (counts) {
        for (const b of blockEls) {
          const r = counts[b.idx * 2] ?? 0;
          const w = counts[b.idx * 2 + 1] ?? 0;
          if (r > (prevR[b.idx] ?? 0)) heatR[b.idx] = Math.min(1, (heatR[b.idx] ?? 0) + 0.45);
          else heatR[b.idx] = (heatR[b.idx] ?? 0) * 0.88;
          if (w > (prevW[b.idx] ?? 0)) heatW[b.idx] = Math.min(1, (heatW[b.idx] ?? 0) + 0.45);
          else heatW[b.idx] = (heatW[b.idx] ?? 0) * 0.88;
          prevR[b.idx] = r;
          prevW[b.idx] = w;
          b.barR.style.width = `${Math.round((heatR[b.idx] ?? 0) * 100)}%`;
          b.barW.style.width = `${Math.round((heatW[b.idx] ?? 0) * 100)}%`;
        }
      }

      if (dramCtx && dramImg) {
        const dram = twin.dramHeat();
        if (dram) {
          const d = dramImg.data;
          for (let i = 0; i < 4096; i++) {
            const h = dram[i] ?? 0;
            const p = i * 4;
            d[p] = h;
            d[p + 1] = Math.round(h * 0.48);
            d[p + 2] = Math.round((255 - h) * 0.18 + h * 0.1);
            d[p + 3] = 255;
          }
          dramCtx.putImageData(dramImg, 0, 0);
        }
      }
    }, 100);

    return () => {
      clearInterval(timer);
      ro.disconnect();
      root.remove();
    };
  },
};
