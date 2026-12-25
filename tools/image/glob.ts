// Paths with shell patterns, as the manifests have them.
// SPDX-License-Identifier: GPL-2.0-or-later

export const isGlob = (path: string): boolean => /[*?[]/.test(path);

/** A shell pattern in which * also stands for "/". */
export function globPattern(glob: string): RegExp {
  const parts = glob.replace(/\[(!?)(\]?[^\]]*)\]|[^]/g, (all, not?: string, set?: string) => {
    if (set !== undefined) return `[${not ? '^' : ''}${set.replace(/[\\\]^]/g, '\\$&')}]`;
    return all === '*' ? '.*' : all === '?' ? '.' : all.replace(/[.+^${}()|[\]\\/]/g, '\\$&');
  });
  return new RegExp(`^${parts}$`, 's');
}
