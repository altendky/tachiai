// The main process can load the shared Rust core's Node build and call it
// with plain objects. Conformance vectors run in packages/core-web/tests.
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { coreDirectory, loadCore } from '../dist/core.js';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');

test('the main process loads the shared core and gets plain results', () => {
  const core = loadCore();
  const context = {
    positionMs: 5000, durationMs: 10000, windowStartMs: null, defaultPositionMs: null,
    live: false, seekable: true, canSeekDefault: false, playingAd: false,
  };
  assert.deepEqual(core.planRelativeSeek(context, 1000), { kind: 'requested', targetMs: 6000 });
  assert.deepEqual(core.planAbsoluteSeek(context, 50000), { kind: 'clamped', targetMs: 10000 });
  assert.equal(core.contentTimeMs(context), null);
  assert.throws(() => core.planRelativeSeek(context, 0.5), TypeError);
});

test('a packaged app loads it from its archive, beside dist', () => {
  assert.equal(coreDirectory(true), join(desktop, 'core'));
  assert.equal(coreDirectory(false), join(desktop, '..', '..', 'build', 'core', 'node'));
});
