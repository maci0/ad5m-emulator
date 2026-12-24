// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, test } from 'bun:test';
import { releaseName } from './published';

test('the first four releases have numbers for people, all later ones are named by their tag', () => {
  expect(['machine-1', 'machine-4', 'v1.0.0', 'v1.10.2'].map(releaseName)).toEqual(['v0.1.0', 'v0.4.0', 'v1.0.0', 'v1.10.2']);
});
