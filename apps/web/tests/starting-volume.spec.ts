import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';
import { PROVIDER_FRAME_STARTING_VOLUME, startingVolume } from '../src/starting-volume';
import type { TimingCore } from '../src/player';

// A player starts at the core's default mix for one feed; the ABEMA provider
// frame's copy must give the same volume (#1495).
test('the provider frame starts players at the core starting volume', () => {
  const core: TimingCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');
  expect(startingVolume(core)).toBe(0.5);
  expect(PROVIDER_FRAME_STARTING_VOLUME).toBe(startingVolume(core));
});
