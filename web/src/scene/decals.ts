// Lettering and markings, drawn as text in B612 (SIL OFL). No logo artwork.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as THREE from 'three';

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
    new THREE.MeshStandardMaterial({ map: tex, transparent: true, roughness: rough, polygonOffset: true, polygonOffsetFactor: -2, depthWrite: false }),
  );
  m.receiveShadow = true;
  m.renderOrder = 2;
  m.name = 'decal';
  return m;
}

export function headerText(): THREE.Mesh {
  return decal(92, 14, 12, (c, w, h) => {
    c.fillStyle = '#e8eaec';
    c.font = `400 ${h * 0.56}px B612, sans-serif`;
    c.textBaseline = 'middle';
    c.fillText('Adventurer 5M Pro', 4, h / 2, w - 8);
  });
}

export function doorText(): THREE.Mesh {
  return decal(150, 16, 8, (c, w, h) => {
    c.fillStyle = '#c9ccd0';
    c.font = `700 ${h * 0.5}px B612, sans-serif`;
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

/** White print on the front of the build plate, slightly worn. */
export function plateText(): THREE.Mesh {
  return decal(190, 22, 8, (c, w, h) => {
    c.fillStyle = '#dcdcd8';
    c.font = `700 ${h * 0.42}px B612, sans-serif`;
    c.textBaseline = 'middle';
    c.fillText('Adventurer 5M Pro', w * 0.25, h * 0.5, w * 0.42);
    hotTriangle(c, w * 0.8, h * 0.44, h * 0.62, '#dcdcd8');
    hotTriangle(c, w * 0.9, h * 0.44, h * 0.62, '#dcdcd8');
    c.font = `400 ${h * 0.12}px B612, sans-serif`;
    c.textAlign = 'center';
    c.fillText('Hot surface', w * 0.8, h * 0.88);
    c.fillText('Do not touch', w * 0.9, h * 0.88);
    c.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 260; i++) {
      c.globalAlpha = 0.25 + 0.4 * ((i * 37) % 10) / 10;
      c.beginPath();
      c.arc((i * 733) % w, (i * 389) % h, 0.8 + ((i * 13) % 10) / 6, 0, 7);
      c.fill();
    }
  }, 0.7);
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
  return decal(50, 32, 14, (c, w, h) => {
    c.fillStyle = '#ecebe6';
    c.fillRect(0, 0, w, h);
    c.strokeStyle = '#17181a';
    c.lineWidth = 3;
    c.strokeRect(8, 8, w - 16, h - 16);
    c.fillStyle = '#17181a';
    c.font = `700 ${h * 0.1}px B612, sans-serif`;
    c.fillText('Adventurer 5M Pro', 26, h * 0.18);
    c.font = `400 ${h * 0.062}px "B612 Mono", monospace`;
    const rows = ['FDM 3D printer', 'Input  100-240 V~  50/60 Hz', 'Output 24 V DC  350 W', 'Build  220 x 220 x 220 mm', 'Nozzle 0.4 mm  max 280 C', 'Digital twin. Not a rating plate.'];
    rows.forEach((r, i) => c.fillText(r, 26, h * (0.32 + i * 0.1)));
    for (let i = 0; i < 74; i++) {
      const bw = 1 + ((i * 7919) % 4);
      c.fillRect(26 + i * 7, h * 0.86, bw, h * 0.08);
    }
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
  return canvasTexture(256, 256, (c, w, h) => {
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
