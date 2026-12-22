// Lettering and markings, drawn as text in B612 (SIL OFL). No logo artwork.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';
import { followPlain } from './plain';

type Draw = (c: CanvasRenderingContext2D, w: number, h: number) => void;

function canvasTexture(w: number, h: number, draw: Draw, srgb = true): THREE.CanvasTexture {
  const el = document.createElement('canvas');
  el.width = w;
  el.height = h;
  const c = el.getContext('2d');
  if (!c) throw new Error('2D canvas is not available');
  draw(c, w, h);
  const t = new THREE.CanvasTexture(el);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

function decal(wMm: number, hMm: number, pxPerMm: number, draw: Draw, rough = 0.5): THREE.Mesh {
  const tex = canvasTexture(Math.round(wMm * pxPerMm), Math.round(hMm * pxPerMm), draw);
  const m = new THREE.Mesh(
    new THREE.PlaneGeometry(wMm, hMm),
    followPlain(new THREE.MeshStandardMaterial({ map: tex, transparent: true, roughness: rough, polygonOffset: true, polygonOffsetFactor: -2, depthWrite: false })),
  );
  m.receiveShadow = true;
  m.renderOrder = 2;
  m.name = 'decal';
  return m;
}

export function headerText(): THREE.Mesh {
  return decal(90, 12, 12, (c, w, h) => {
    c.fillStyle = '#c4c7ca';
    c.font = `700 ${h * 0.66}px B612, sans-serif`;
    c.textBaseline = 'middle';
    c.fillText('Adventurer 5M Pro', 6, h / 2, w - 12);
  });
}

/** The symbol moulded into the power button. */
export function powerMark(): THREE.Mesh {
  return decal(8, 8, 32, (c, w, h) => {
    c.strokeStyle = '#08080a';
    c.lineWidth = w * 0.085;
    c.lineCap = 'round';
    c.beginPath();
    c.arc(w / 2, h * 0.54, w * 0.31, -Math.PI / 2 + 0.62, (Math.PI * 3) / 2 - 0.62);
    c.moveTo(w / 2, h * 0.14);
    c.lineTo(w / 2, h * 0.48);
    c.stroke();
  });
}

export function doorText(): THREE.Mesh {
  return decal(134, 14, 8, (c, w, h) => {
    c.fillStyle = '#a9adb1';
    c.font = `700 ${h * 0.7}px B612, sans-serif`;
    c.textBaseline = 'middle';
    c.textAlign = 'center';
    c.fillText('Adventurer 5M Pro', w / 2, h / 2, w - 8);
  });
}

function hotTriangle(c: CanvasRenderingContext2D, x: number, y: number, s: number, ink: string): void {
  c.save();
  c.translate(x, y);
  c.strokeStyle = ink;
  c.lineWidth = s * 0.08;
  c.lineJoin = 'round';
  c.beginPath();
  c.moveTo(0, -s * 0.55);
  c.lineTo(s * 0.6, s * 0.45);
  c.lineTo(-s * 0.6, s * 0.45);
  c.closePath();
  c.stroke();
  c.lineWidth = s * 0.06;
  for (const k of [-1, 0, 1]) {
    c.beginPath();
    const px = k * s * 0.17;
    c.moveTo(px, s * 0.3);
    c.bezierCurveTo(px + s * 0.12, s * 0.17, px - s * 0.12, s * 0.06, px, -s * 0.08);
    c.stroke();
  }
  c.restore();
}

/** Grey print on the front of the build plate, slightly worn. */
export function plateText(): THREE.Mesh {
  const ink = '#6e6f6c';
  return decal(196, 20, 8, (c, w, h) => {
    const mm = w / 196;
    c.fillStyle = ink;
    c.font = `700 ${8.6 * mm}px B612, sans-serif`;
    c.textBaseline = 'middle';
    c.textAlign = 'center';
    c.fillText('Adventurer 5M Pro', w / 2, h * 0.5, 78 * mm);
    c.font = `400 ${2.3 * mm}px B612, sans-serif`;
    for (const [x, t] of [[66, 'Hot surface'], [90, 'Do not touch']] as const) {
      hotTriangle(c, (98 + x) * mm, h * 0.42, 13 * mm, ink);
      c.fillText(t, (98 + x) * mm, h * 0.9);
    }
    c.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 900; i++) {
      c.globalAlpha = 0.25 + 0.5 * ((i * 37) % 10) / 10;
      c.beginPath();
      c.arc((i * 733) % w, (i * 389) % h, 0.8 + ((i * 13) % 10) / 6, 0, 7);
      c.fill();
    }
  }, 0.75);
}

/** Three warning triangles under the part fan: caution, hot, moving gears. */
export function headLabel(): THREE.Mesh {
  return decal(31.8, 9, 40, (c, w, h) => {
    const ink = '#17181a';
    c.fillStyle = '#c6c7c2';
    c.beginPath();
    c.roundRect(0, 0, w, h, h * 0.145);
    c.fill();
    c.beginPath();
    const gear = (x: number, y: number, r: number) => {
      for (let i = 0; i < 24; i++) {
        const a = (i / 24) * Math.PI * 2;
        const q = r * (i % 4 < 2 ? 1 : 0.76);
        if (i) c.lineTo(x + q * Math.cos(a), y + q * Math.sin(a));
        else c.moveTo(x + q, y);
      }
      c.closePath();
      c.moveTo(x + r * 0.32, y);
      c.arc(x, y, r * 0.32, 0, 7);
    };
    for (const k of [-1, 0, 1]) {
      const x = w / 2 + k * w * 0.285;
      const r = h * 0.44;
      c.fillStyle = '#d9ab06';
      c.strokeStyle = ink;
      c.lineJoin = 'round';
      c.lineWidth = h * 0.055;
      c.beginPath();
      c.moveTo(x, h * 0.12);
      c.lineTo(x + r, h * 0.86);
      c.lineTo(x - r, h * 0.86);
      c.closePath();
      c.fill();
      c.stroke();
      c.fillStyle = ink;
      c.lineWidth = h * 0.045;
      c.beginPath();
      if (k < 0) {
        c.rect(x - h * 0.035, h * 0.38, h * 0.07, h * 0.24);
        c.rect(x - h * 0.035, h * 0.68, h * 0.07, h * 0.07);
        c.fill();
      } else if (k > 0) {
        c.lineWidth = h * 0.028;
        gear(x - h * 0.09, h * 0.6, h * 0.13);
        gear(x + h * 0.13, h * 0.69, h * 0.1);
        c.stroke();
      } else {
        for (const q of [-0.12, 0, 0.12]) {
          c.moveTo(x + q * h, h * 0.68);
          c.bezierCurveTo(x + (q + 0.08) * h, h * 0.6, x + (q - 0.08) * h, h * 0.52, x + q * h, h * 0.42);
        }
        c.moveTo(x - h * 0.2, h * 0.76);
        c.lineTo(x + h * 0.2, h * 0.76);
        c.stroke();
      }
    }
  }, 0.5);
}

export function hotendText(): THREE.Mesh {
  return decal(12, 13, 26, (c, w, h) => {
    hotTriangle(c, w / 2, h * 0.36, w * 0.66, '#d5d5d2');
    c.fillStyle = '#d5d5d2';
    c.font = `700 ${h * 0.25}px B612, sans-serif`;
    c.textAlign = 'center';
    c.fillText('0.4', w / 2, h * 0.92);
  }, 0.7);
}

export function ratingPlate(): THREE.Mesh {
  return decal(95, 50, 10, (c, w, h) => {
    c.fillStyle = '#c9c8c2';
    c.fillRect(0, 0, w, h);
    c.strokeStyle = '#17181a';
    c.lineWidth = 3;
    c.strokeRect(8, 8, w - 16, h - 16);
    c.fillStyle = '#17181a';
    c.font = `700 ${h * 0.11}px B612, sans-serif`;
    c.fillText('Adventurer 5M Pro', 30, h * 0.2);
    c.font = `400 ${h * 0.062}px "B612 Mono", monospace`;
    const rows = ['FDM 3D printer', 'Input  100-240 V~  50/60 Hz', 'Output 24 V DC  350 W', 'Build  220 x 220 x 220 mm', 'Nozzle 0.4 mm  max 280 C', 'Digital twin. Not a rating plate.'];
    rows.forEach((r, i) => c.fillText(r, 30, h * (0.33 + i * 0.095)));
    for (let i = 0; i < 74; i++) {
      const bw = 1 + ((i * 7919) % 5);
      c.fillRect(30 + i * 8, h * 0.86, bw, h * 0.08);
    }
  }, 0.4);
}

/** Second label of the rear panel: disconnect before service. */
export function serviceLabel(): THREE.Mesh {
  return decal(53, 30, 12, (c, w, h) => {
    c.fillStyle = '#c9c8c2';
    c.fillRect(0, 0, w, h);
    c.fillStyle = '#e3b507';
    c.fillRect(0, 0, w, h * 0.28);
    c.fillStyle = '#17181a';
    c.font = `700 ${h * 0.17}px B612, sans-serif`;
    c.fillText('Warning', 24, h * 0.2);
    c.font = `400 ${h * 0.1}px B612, sans-serif`;
    ['Unplug the printer before you', 'open the cover. Do not block', 'the air outlets.'].forEach((r, i) => c.fillText(r, 24, h * (0.46 + i * 0.17)));
  }, 0.4);
}

export function supplyLabel(): THREE.Mesh {
  return decal(84, 15, 12, (c, w, h) => {
    c.fillStyle = '#e6e5df';
    c.fillRect(0, 0, w, h);
    c.fillStyle = '#17181a';
    c.font = `700 ${h * 0.24}px B612, sans-serif`;
    c.fillText('SWITCHING POWER SUPPLY', 16, h * 0.32);
    c.font = `400 ${h * 0.17}px "B612 Mono", monospace`;
    c.fillText('INPUT 100-240 V~ 50/60 Hz', 16, h * 0.6);
    c.fillText('OUTPUT 24 V DC 14.6 A', 16, h * 0.84);
  }, 0.4);
}

const CHIP_TEXT: Record<string, string[]> = {
  soc_t113: ['T113-S3', '2x Cortex-A7', '128 MB DDR3'],
  emmc: ['eMMC 5.1', '8 GB'],
  mcu_main: ['N32G455', 'Cortex-M4F', 'mainboard'],
  mcu_tool: ['N32G455', 'eboard'],
  wifi: ['Wi-Fi', '2.4 / 5 GHz'],
  pmic: ['PMIC'],
  tmc_x: ['2209', 'X'],
  tmc_y: ['2209', 'Y'],
  tmc_z: ['2209', 'Z'],
  tmc_e: ['2209', 'E'],
  max31856: ['31856'],
  max31865: ['31865'],
  adxl345: ['345'],
};

export function chipTexture(part: string): THREE.Texture {
  const lines = CHIP_TEXT[part] ?? [];
  const metal = part === 'wifi';
  const t = canvasTexture(256, 256, (c, w, h) => {
    c.fillStyle = metal ? '#a9adb0' : '#1b1b1d';
    c.fillRect(0, 0, w, h);
    c.fillStyle = metal ? '#3b3e42' : '#b9bbb8';
    c.beginPath();
    c.arc(26, 26, 9, 0, 7);
    c.fill();
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    lines.forEach((t, i) => {
      const s = i === 0 ? 46 : 27;
      c.font = `${i === 0 ? 700 : 400} ${s}px "B612 Mono", monospace`;
      c.fillText(t, w / 2, h / 2 + (i - (lines.length - 1) / 2) * 46, w - 28);
    });
  });
  // The chip faces carry glTF texture coordinates, which count from the top.
  t.flipY = false;
  return t;
}

/** Copper pours, tracks and silkscreen for the bare board areas. */
export function boardTexture(wMm: number, hMm: number, base: string, trace: string, silk: string, seed: number): THREE.Texture {
  const k = 8;
  return canvasTexture(wMm * k, hMm * k, (c, w, h) => {
    let s = seed;
    const r = () => {
      s = (s * 16807) % 2147483647;
      return s / 2147483647;
    };
    c.fillStyle = base;
    c.fillRect(0, 0, w, h);
    c.strokeStyle = trace;
    c.lineCap = 'round';
    for (let i = 0; i < 240; i++) {
      c.globalAlpha = 0.35 + r() * 0.5;
      c.lineWidth = r() < 0.15 ? 9 : 1.6 + r() * 1.4;
      let x = Math.round((r() * w) / 10) * 10;
      let y = Math.round((r() * h) / 10) * 10;
      c.beginPath();
      c.moveTo(x, y);
      for (let q = 0; q < 4; q++) {
        const l = 20 + r() * 90;
        const a = (Math.floor(r() * 8) * Math.PI) / 4;
        x += Math.cos(a) * l;
        y += Math.sin(a) * l;
        c.lineTo(x, y);
      }
      c.stroke();
    }
    c.globalAlpha = 0.9;
    for (let i = 0; i < 420; i++) {
      c.fillStyle = r() < 0.6 ? '#8c8a7c' : trace;
      c.beginPath();
      c.arc(r() * w, r() * h, 1.4 + r() * 1.2, 0, 7);
      c.fill();
    }
    c.fillStyle = c.strokeStyle = silk;
    c.lineWidth = 1.4;
    c.font = '400 13px "B612 Mono", monospace';
    const pre = ['R', 'C', 'C', 'R', 'U', 'Q', 'L', 'D', 'J'];
    for (let i = 0; i < 150; i++) {
      const x = r() * w;
      const y = r() * h;
      c.globalAlpha = 0.8;
      c.fillText(`${pre[Math.floor(r() * pre.length)]}${Math.floor(r() * 190)}`, x, y);
      if (r() < 0.4) c.strokeRect(x - 4, y + 4, 16 + r() * 26, 10 + r() * 20);
    }
    c.globalAlpha = 1;
  });
}
