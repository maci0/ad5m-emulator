// The few icons of the page, drawn with one stroke on a 12 px square.
// SPDX-License-Identifier: GPL-2.0-or-later

const PATHS = {
  play: 'M3.5 2v8l6.5-4z',
  pause: 'M3.75 2v8M8.25 2v8',
  again: 'M9.8 6A3.8 3.8 0 1 1 8.6 3.2M8.8 1v2.4H6.4',
  close: 'M2.5 2.5l7 7M9.5 2.5l-7 7',
  more: 'M2.5 4.5L6 8l3.5-3.5',
  lit: 'M4.9 8.7C4 8.2 3.6 7.4 3.6 6.4a2.4 2.4 0 0 1 4.8 0c0 1-.4 1.8-1.3 2.3zM5.1 10.9h1.8M6 1v1.1M1.3 6.2h1M9.7 6.2h1M2.6 2.8l.8.8M9.4 2.8l-.8.8',
  unlit: 'M4.9 8.7C4 8.2 3.6 7.4 3.6 6.4a2.4 2.4 0 0 1 4.8 0c0 1-.4 1.8-1.3 2.3zM5.1 10.9h1.8',
  loud: 'M1.5 4.6v2.8h1.7l2.5 2.1v-7L3.2 4.6zM7.8 4.5a2.2 2.2 0 0 1 0 3M9.3 3a4.3 4.3 0 0 1 0 6',
  mute: 'M1.5 4.6v2.8h1.7l2.5 2.1v-7L3.2 4.6zM8 4.8l2.4 2.4M10.4 4.8L8 7.2',
  adjust: 'M1.5 3.6h4.4M9.1 3.6h1.4M1.5 8.4h1.4M6.1 8.4h4.4M7.5 2.2v2.8M4.5 7v2.8',
  power: 'M6 1.3v4.2M3.6 3a4 4 0 1 0 4.8 0',
  nozzle: 'M4 1.2h4v3L6.6 6H5.4L4 4.2zM3 8.2h6M1.5 10.6h9',
} as const;

export type IconName = keyof typeof PATHS;

export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  if (name === 'play') svg.classList.add('solid');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}

/**
 * Pictures for a button that has no room for its words on a phone; base.css
 * chooses. With two pictures the first shows that it is on.
 */
export function pictured(b: HTMLButtonElement, on: IconName, off?: IconName): HTMLButtonElement {
  const words = document.createElement('span');
  words.className = 'words';
  words.append(...b.childNodes);
  const pictures = [on, ...(off ? [off] : [])].map((name) => {
    const svg = icon(name);
    svg.classList.add('pic');
    return svg;
  });
  b.append(...pictures, words);
  return b;
}

/** Give a button a picture instead of its words, which stay its name. */
export function drawn(b: HTMLButtonElement, name: IconName, label: string): HTMLButtonElement {
  if (b.dataset['icon'] === name && b.getAttribute('aria-label') === label) return b;
  b.dataset['icon'] = name;
  b.setAttribute('aria-label', label);
  b.title = label;
  b.classList.add('square');
  b.replaceChildren(icon(name));
  return b;
}
