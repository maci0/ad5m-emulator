// The selection that the memory map and the 3D view share: one register block,
// or one part of the printer with the blocks behind it.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface BlockId {
  core: number;
  /** First address; region names differ between the backends. */
  base: number;
}

export interface Selection {
  /** What was chosen; the first one is the main one. */
  blocks: readonly BlockId[];
  /** Named parts of the 3D model. */
  parts: readonly string[];
  /** Short name for the mark in the 3D view. */
  label: string;
  from: 'map' | 'scene';
}

type Listener = (s: Selection | null) => void;

class PartLink {
  private readonly fns = new Set<Listener>();
  current: Selection | null = null;
  /** Turns the 3D view to the selection; null on a page without one. */
  reveal: (() => void) | null = null;

  on(fn: Listener): () => void {
    this.fns.add(fn);
    return () => {
      this.fns.delete(fn);
    };
  }

  select(s: Selection | null): void {
    this.current = s;
    for (const fn of this.fns) fn(s);
  }
}

export const link = new PartLink();
