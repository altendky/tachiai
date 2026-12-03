// The generated JavaScript bindings under Node: the browser ES module (given
// the wasm bytes) and the Node module used by Electron's main process. Each
// must reach every #[export] function and pass every conformance vector.
// This is not a browser compatibility test.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadExports, loadSuites, runSuites } from './conformance.mjs';
import { TEXT_FUNCTIONS, textCases } from './text-vectors.mjs';

const root = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const output = path.join(root, 'build/core');
const exports = await loadExports(path.join(output, 'exports.json'));
const suites = await loadSuites(path.join(root, 'conformance'));

const web = await import(pathToFileURL(path.join(output, 'web/tachiai_core_web.js')));
web.initSync({ module: await readFile(path.join(output, 'web/tachiai_core_web_bg.wasm')) });
const node = createRequire(import.meta.url)(path.join(output, 'node/tachiai_core_web.js'));
const MAX = Number.MAX_SAFE_INTEGER;

test('every structured message vector pins its English', () => {
  const cases = textCases(suites);
  assert.deepEqual([...new Set(cases.map(item => item.function))].sort(), [...TEXT_FUNCTIONS].sort());
  for (const item of cases) {
    assert.ok(typeof item.text === 'string' || item.text === null, `${item.file}: ${item.name}`);
  }
});

for (const [name, core] of [['browser module', web], ['Node module', node]]) {
  test(`${name}: every export is reachable`, () => {
    assert.ok(exports.functions.length > 0);
    for (const entry of exports.functions) {
      assert.equal(typeof core[entry.binding], 'function', entry.binding);
      assert.equal(core[entry.binding].length, entry.parameters.length, entry.binding);
    }
  });

  test(`${name}: every conformance vector passes`, () => {
    const failures = runSuites(core, suites, exports);
    assert.deepEqual(failures, []);
  });

  test(`${name}: records and plans are plain values`, () => {
    const context = {
      positionMs: 5000, durationMs: 10000, windowStartMs: 100000, defaultPositionMs: 9000,
      live: true, seekable: true, canSeekDefault: true, playingAd: false,
    };
    const plan = core.planRelativeSeek(context, 1000);
    assert.deepEqual(plan, { kind: 'requested', targetMs: 6000 });
    assert.equal(Object.getPrototypeOf(plan), Object.prototype);
    assert.equal(core.contentTimeMs(context), 105000);
    // An absent clock may be omitted, undefined or null; results use null.
    const { windowStartMs: _omitted, ...withoutOrigin } = context;
    for (const absent of [withoutOrigin, { ...context, windowStartMs: undefined }, { ...context, windowStartMs: null }]) {
      assert.equal(core.contentTimeMs(absent), null);
    }
    assert.deepEqual(core.planAbsoluteSeek(undefined, 0), { kind: 'unavailable' });
    assert.deepEqual(core.planAbsoluteSeek(null, 0), { kind: 'unavailable' });
    assert.equal(core.eventMarkOffsetMs(100, 175, 5000, 5050), 25);
  });

  test(`${name}: integers outside the safe range or of the wrong type are refused`, () => {
    const context = {
      positionMs: 0, durationMs: MAX, windowStartMs: 0, defaultPositionMs: MAX,
      live: true, seekable: true, canSeekDefault: true, playingAd: false,
    };
    for (const invalid of [MAX + 1, -MAX - 2, 1.5, Number.NaN, Infinity, '1', true, {}, 2n ** 64n]) {
      assert.throws(() => core.planAbsoluteSeek(context, invalid), TypeError, String(invalid));
      assert.throws(() => core.planAbsoluteSeek({ ...context, positionMs: invalid }, 0), TypeError, String(invalid));
      for (let field = 0; field < 4; field++) {
        const clocks = [0, 0, 0, 0];
        clocks[field] = invalid;
        assert.throws(() => core.eventMarkOffsetMs(...clocks), TypeError, String(invalid));
      }
    }
    assert.throws(() => core.planAbsoluteSeek({ ...context, live: undefined }, 0), TypeError);
    assert.throws(() => core.planAbsoluteSeek(context, undefined), TypeError);
    // A rejected value is never quoted back.
    assert.throws(() => core.planAbsoluteSeek(context, 'secret-value'), error => !String(error.message).includes('secret-value'));
    // A result that JavaScript cannot represent exactly is refused, not rounded.
    assert.throws(() => core.contentTimeMs({ ...context, windowStartMs: MAX, positionMs: MAX }), RangeError);
    assert.equal(core.contentTimeMs({ ...context, windowStartMs: MAX, positionMs: 0 }), MAX);
  });
}
