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
  return decal(74, 53, 10, (c, w, h) => {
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

/** Paper on the flange of the spool. It tells at a glance how far the spool has turned. */
export function spoolLabel(): THREE.Mesh {
  return decal(42, 26, 12, (c, w, h) => {
    c.fillStyle = '#e4e2dc';
    c.fillRect(0, 0, w, h);
    c.fillStyle = '#26282b';
    c.font = `700 ${h * 0.24}px B612, sans-serif`;
    c.fillText('Filament', w * 0.07, h * 0.32);
    c.font = `400 ${h * 0.17}px B612, sans-serif`;
    c.fillText('1.75 mm', w * 0.07, h * 0.58);
    c.fillText('1 kg net', w * 0.07, h * 0.82);
  }, 0.85);
}

export function supplyLabel(): THREE.Mesh {
  return decal(86, 18, 12, (c, w, h) => {
    c.fillStyle = '#e7e6e0';
    c.fillRect(0, 0, w, h);
    c.fillStyle = '#b92026';
    c.fillRect(14, 14, h * 0.42, h * 0.42);
    c.fillStyle = '#e7e6e0';
    c.font = `700 ${h * 0.28}px B612, sans-serif`;
    c.fillText('P', 26, h * 0.39);
    c.fillStyle = '#17181a';
    c.font = `700 ${h * 0.21}px B612, sans-serif`;
    c.fillText('SWITCHING POWER SUPPLY', h * 0.62, h * 0.28);
    c.font = `400 ${h * 0.14}px "B612 Mono", monospace`;
    c.fillText('INPUT:  100-240V~  50/60Hz  4.5A', h * 0.62, h * 0.48);
    c.fillText('OUTPUT: +24V === 14.6A   350W', h * 0.62, h * 0.66);
    c.strokeStyle = '#333';
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(14, h * 0.75);
    c.lineTo(w - 14, h * 0.75);
    c.stroke();
    c.font = `700 ${h * 0.14}px "B612 Mono", monospace`;
    c.textAlign = 'center';
    const pins = ['L', 'N', 'FG', '-V', '-V', '-V', '+V', '+V', '+V'];
    pins.forEach((p, i) => c.fillText(p, ((i + 0.5) / pins.length) * (w - 28) + 14, h * 0.92));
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
    c.fillStyle = metal ? '#aeb3b7' : '#1b1c1f';
    c.fillRect(0, 0, w, h);
    if (metal) {
      // Stamped RF shield border seam.
      c.strokeStyle = '#7e8388';
      c.lineWidth = 6;
      c.strokeRect(10, 10, w - 20, h - 20);
    } else {
      c.strokeStyle = '#26282c';
      c.lineWidth = 4;
      c.strokeRect(6, 6, w - 12, h - 12);
    }
    // Pin-1 laser dimple.
    c.fillStyle = metal ? '#484c52' : '#585b60';
    c.beginPath();
    c.arc(28, 28, 9, 0, 7);
    c.fill();
    c.fillStyle = metal ? '#2e3237' : '#9c9f9d';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    lines.forEach((line, i) => {
      const s = i === 0 ? 44 : 26;
      c.font = `${i === 0 ? 700 : 400} ${s}px "B612 Mono", monospace`;
      c.fillText(line, w / 2, h / 2 + (i - (lines.length - 1) / 2) * 44, w - 32);
    });
  });
  // The chip faces carry glTF texture coordinates, which count from the top.
  t.flipY = false;
  return t;
}

/** Copper pours, structured buses, via stitching, solder pads and silkscreen for PCB surfaces. */
export function boardTexture(wMm: number, hMm: number, base: string, trace: string, silk: string, seed: number): THREE.Texture {
  const main = wMm === 124 && hMm === 134;
  const k = main ? 12 : 8;
  return canvasTexture(wMm * k, hMm * k, (c, w, h) => {
    let s = seed;
    const r = () => {
      s = (s * 16807) % 2147483647;
      return s / 2147483647;
    };
    const sx = (u: number) => (u + wMm / 2) * k;
    const sy = (v: number) => (hMm / 2 - v) * k;
    c.fillStyle = base;
    c.fillRect(0, 0, w, h);

    if (main) {
      // Subtle copper ground and 24V power pours under the solder mask (slightly lighter black).
      c.fillStyle = '#17191c';
      for (const [u0, v0, uw, vh] of [
        [-58, -63, 46, 26], [8, -63, 48, 36], [20, 6, 34, 54], [-22, 22, 44, 28],
      ] as const) {
        c.fillRect(sx(u0), sy(v0 + vh), uw * k, vh * k);
      }
      // Structured parallel Manhattan + 45-degree copper buses matching real 4-layer routing.
      const bus = (u0: number, v0: number, u1: number, v1: number, lanes: number, pitch: number, lw = 2.1) => {
        c.strokeStyle = '#25292e';
        c.lineWidth = lw;
        c.lineCap = 'round';
        c.lineJoin = 'round';
        for (let i = 0; i < lanes; i++) {
          const o = (i - (lanes - 1) / 2) * pitch;
          const horiz = Math.abs(u1 - u0) >= Math.abs(v1 - v0);
          const midU = (u0 + u1) / 2;
          const midV = (v0 + v1) / 2;
          c.beginPath();
          if (horiz) {
            c.moveTo(sx(u0), sy(v0 + o));
            c.lineTo(sx(midU - 3), sy(v0 + o));
            c.lineTo(sx(midU + 3), sy(v1 + o));
            c.lineTo(sx(u1), sy(v1 + o));
          } else {
            c.moveTo(sx(u0 + o), sy(v0));
            c.lineTo(sx(u0 + o), sy(midV + 3));
            c.lineTo(sx(u1 + o), sy(midV - 3));
            c.lineTo(sx(u1 + o), sy(v1));
          }
          c.stroke();
        }
      };
      // T113 -> LCD 24-bit RGB bus, T113 -> eMMC 8-bit bus, T113 -> Ethernet, T113 -> N32G455, N32 -> TMC2209s.
      bus(-18, 39, -52, 46, 14, 1.35, 2.0);
      bus(-4, 36, 6, 35, 10, 1.05, 1.8);
      bus(-11, 43, -11, 56, 8, 1.3, 1.8);
      bus(-13, 28, -16, -4, 10, 1.2, 1.8);
      bus(-8, -10, 26, 20, 8, 1.6, 1.8);
      bus(36, 50, 52, 52, 4, 2.4, 3.4);
      bus(36, 33, 52, 36, 4, 2.4, 3.4);
      bus(36, 16, 52, 20, 4, 2.4, 3.4);
      bus(34, -15, 34, -52, 5, 3.0, 4.2);
      bus(-36, -46, -36, -58, 4, 2.5, 3.2);
    }

    // Secondary copper traces across open board areas.
    c.strokeStyle = trace;
    c.lineCap = 'round';
    for (let i = 0; i < (main ? 320 : 220); i++) {
      c.globalAlpha = 0.38 + r() * 0.45;
      c.lineWidth = r() < 0.14 ? (main ? 10 : 8) : (main ? 2.2 : 1.6) + r() * 1.4;
      let x = Math.round((r() * w) / 12) * 12;
      let y = Math.round((r() * h) / 12) * 12;
      c.beginPath();
      c.moveTo(x, y);
      for (let q = 0; q < 4; q++) {
        const l = 24 + r() * 96;
        const a = (Math.floor(r() * 8) * Math.PI) / 4;
        x += Math.cos(a) * l;
        y += Math.sin(a) * l;
        c.lineTo(x, y);
      }
      c.stroke();
    }

    // Metallic silver/gold via stitching and test pads with dark drill centres.
    c.globalAlpha = 0.92;
    const drawVia = (vx: number, vy: number, rad: number, gold = false) => {
      c.fillStyle = gold ? '#b89a52' : '#969894';
      c.beginPath();
      c.arc(vx, vy, rad, 0, 7);
      c.fill();
      c.fillStyle = '#0a0b0c';
      c.beginPath();
      c.arc(vx, vy, rad * 0.42, 0, 7);
      c.fill();
    };
    for (let i = 0; i < (main ? 680 : 380); i++) {
      drawVia(r() * w, r() * h, (main ? 2.2 : 1.5) + r() * 1.4, r() < 0.25);
    }
    if (main) {
      // Thermal via arrays under TMC drivers & MOSFETs and perimeter ground stitching.
      for (const [u, v] of [[31, 50], [31, 33], [31, 16], [14, -51], [-36, -42], [-25, -42], [-14, -42], [-3, -42]] as const) {
        for (let dx = -3; dx <= 3; dx += 2) for (let dy = -3; dy <= 3; dy += 2) drawVia(sx(u + dx), sy(v + dy), 2.3, true);
      }
      for (let u = -54; u <= 54; u += 6) {
        drawVia(sx(u), sy(64.5), 2.1, true);
        drawVia(sx(u), sy(-64.5), 2.1, true);
      }
      // Gold-plated mounting hole annuli with via rings at all 4 corners.
      for (const [u, v] of [[-52, 61], [56, 61], [-52, -61], [56, -61]] as const) {
        c.fillStyle = '#c5a24a';
        c.beginPath();
        c.arc(sx(u), sy(v), 3.9 * k, 0, 7);
        c.fill();
        c.fillStyle = '#0c0d0f';
        c.beginPath();
        c.arc(sx(u), sy(v), 2.0 * k, 0, 7);
        c.fill();
      }
    }

    // Silkscreen reference designators, component courtyards, and functional labels.
    c.fillStyle = c.strokeStyle = silk;
    c.lineWidth = main ? 1.8 : 1.4;
    c.font = `400 ${main ? 15 : 13}px "B612 Mono", monospace`;
    const pre = ['R', 'C', 'C', 'R', 'U', 'Q', 'L', 'D', 'J'];
    for (let i = 0; i < (main ? 180 : 130); i++) {
      const x = r() * w;
      const y = r() * h;
      c.globalAlpha = 0.78;
      c.fillText(`${pre[Math.floor(r() * pre.length)]}${Math.floor(r() * 240)}`, x, y);
      if (r() < 0.35) c.strokeRect(x - 4, y + 4, 18 + r() * 28, 12 + r() * 22);
    }
    if (main) {
      c.globalAlpha = 0.95;
      c.fillStyle = silk;
      c.font = '700 22px "B612 Mono", monospace';
      c.fillText('94V-0', sx(-32), sy(61));
      c.fillText('Main_Board_V3.0', sx(14), sy(61));
      c.font = '700 17px "B612 Mono", monospace';
      const labels: readonly (readonly [string, number, number])[] = [
        ['LCD', -48, 46],
        ['ETHERNET', -22, 53],
        ['USB', -48, 22],
        ['WIFI', -56, 10],
        ['Debug', -2, 24],
        ['USB0', 8, 14],
        ['ISP', -4, -14],
        ['SWD', -24, -30],
        ['X-MOT', 42, 52],
        ['Y-MOT', 42, 36],
        ['Z-MOT', 42, 20],
        ['Extruder CON', 32, -8],
        ['DC24V', 43, -27],
        ['BED-CON', 2, -55],
      ];
      for (const [text, u, v] of labels) c.fillText(text, sx(u), sy(v));
      // White PN/SN box outline + printed label lines.
      c.fillStyle = '#d8dad5';
      c.fillRect(sx(-3), sy(17), 8 * k, 22 * k);
      c.fillStyle = '#222';
      c.font = '700 13px "B612 Mono", monospace';
      c.fillText('PN', sx(-2), sy(14));
      c.fillText('SN', sx(-2), sy(-2));
    }
    c.globalAlpha = 1;
  });
}
