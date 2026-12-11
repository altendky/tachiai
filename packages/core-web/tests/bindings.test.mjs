// The generated JavaScript bindings under Node: the browser ES modules (given
// the wasm bytes) and the Node modules used by Electron's main process, one of
// each for the playback core and for the data model. Together they must reach
// every #[export] function, each from its own crate's module, and pass every
// conformance vector, rendering the core's English with the web's renderer.
// This is not a browser compatibility test.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadExports, loadSuites, runSuites } from './conformance.mjs';
import { hostText, textCases, tokenFormats } from './text-vectors.mjs';
import { BEFORE_CORE, renderText } from '../../../apps/web/src/core-text.ts';

const root = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const output = path.join(root, 'build/core');
const exports = await loadExports(path.join(output, 'exports.json'));
const suites = await loadSuites(path.join(root, 'conformance'));

const MODULES = { tachiai_core: 'tachiai_core_web', tachiai_model: 'tachiai_model_web' };
const require = createRequire(import.meta.url);
const web = {};
const node = {};
for (const [module, file] of Object.entries(MODULES)) {
  web[module] = await import(pathToFileURL(path.join(output, `web/${file}.js`)));
  web[module].initSync({ module: await readFile(path.join(output, `web/${file}_bg.wasm`)) });
  node[module] = require(path.join(output, `node/${file}.js`));
}
const MAX = Number.MAX_SAFE_INTEGER;

// A text function's result as the vectors' `text`: lines join with a line
// break, and no text is null.
const english = value => value === null ? null : Array.isArray(value) ?
  value.map(line => renderText(line, tokenFormats)).join('\n') || null : renderText(value, tokenFormats);

for (const [name, modules] of [['browser modules', web], ['Node modules', node]]) {
  const core = modules.tachiai_core;
  const model = modules.tachiai_model;

  test(`${name}: every export is reachable from its own module only`, () => {
    assert.ok(exports.functions.length > 0);
    for (const entry of exports.functions) {
      for (const [module, exported] of Object.entries(modules)) {
        if (module !== entry.module) {
          assert.equal(exported[entry.binding], undefined, `${entry.binding} in ${module}`);
          continue;
        }
        assert.equal(typeof exported[entry.binding], 'function', entry.binding);
        assert.equal(exported[entry.binding].length, entry.parameters.length, entry.binding);
      }
    }
  });

  test(`${name}: every vector's text renders through the core and the web's renderer`, () => {
    const cases = textCases(suites);
    assert.ok(cases.length > 400);
    for (const item of cases) {
      const entry = exports.functions.find(value => value.rust === item.function);
      assert.ok(entry, `${item.file}: ${item.function} is not exported`);
      const value = item.value === null ? null : core[entry.binding](item.value, ...hostText(entry.parameters));
      assert.equal(english(value), item.text, `${item.file}: ${item.name}`);
    }
  });

  test(`${name}: the web's lines before the core loads are the core's`, () => {
    assert.equal(renderText(core.routeStartupStatusText({ kind: 'waitingForRoute' })), BEFORE_CORE.waitingForRoute);
    assert.equal(renderText(core.playbackNoticeText({ kind: 'setupUnreadable' })), BEFORE_CORE.setupUnreadable);
    assert.equal(renderText(core.playbackNoticeText({ kind: 'routeStoppingWait' })), BEFORE_CORE.routeStoppingWait);
    assert.equal(renderText(core.catalogNoticeText('streamsSaveFailed')), BEFORE_CORE.streamsSaveFailed);
    assert.deepEqual(core.pickerStatusLines(core.pickerStatus(null, true, false, false)).map(line => renderText(line)),
      [BEFORE_CORE.setupUnread]);
    assert.equal(renderText(core.catalogFailureText(core.catalogFailureNotice('temporary', null))), BEFORE_CORE.catalogUnloaded);
    assert.equal(renderText(core.collectionEpisodesFailureText(core.collectionEpisodesFailure('temporary'))), BEFORE_CORE.episodesUnloaded);
    assert.equal(renderText(core.twitchAccountStatusText('reading')), BEFORE_CORE.twitchAccountReading);
    assert.equal(renderText(core.routeSettingsText({ kind: 'savedRoutesUnreadable' })), BEFORE_CORE.savedRoutesUnreadable);
    assert.equal(renderText(core.routeSettingsText({ kind: 'savedRoutesUnavailable' })), BEFORE_CORE.savedRoutesUnavailable);
    assert.equal(renderText(core.settingsText({ kind: 'savedRouteUnavailable' })), BEFORE_CORE.savedRouteUnavailable);
    assert.equal(renderText(core.settingsText({ kind: 'readingStreams' })), BEFORE_CORE.readingStreams);
    assert.equal(renderText(core.settingsText({ kind: 'chooseRoute' })), BEFORE_CORE.chooseRoute);
  });

  test(`${name}: every conformance vector passes`, () => {
    const failures = runSuites(modules, suites, exports);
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

  test(`${name}: thrown errors, bytes and opaque handles`, () => {
    const instance = '3f9c2b7e-1d2a-4c5b-8e6f-0a1b2c3d4e5f';
    // An Err is thrown as an Error named after its type, with the canonical
    // value as `detail` and no input value in its text.
    assert.throws(() => model.abemaGrantEmpty('CANARY-not-an-id'), error => error instanceof Error
      && error.name === 'RecordError'
      && isDeepStrictEqual(error.detail, { kind: 'invalid', error: { path: 'instance', reason: { kind: 'pattern' } } })
      && !String(error).includes('CANARY'));
    // Bytes are Uint8Array in both directions; arrays of numbers are refused.
    const grant = model.abemaGrantEmpty(instance);
    const stored = model.abemaGrantToStorageBytes(grant);
    assert.ok(stored instanceof Uint8Array);
    assert.throws(() => model.abemaGrantFromStorageBytes(Array.from(stored), instance), TypeError);
    const restored = model.abemaGrantFromStorageBytes(stored, instance);
    // Opaque handles are classes holding only a pointer; they print no fields.
    assert.equal(model.abemaGrantInfo(restored).connected, false);
    assert.ok(!JSON.stringify(restored).includes(instance));
    assert.throws(() => model.abemaGrantInfo({ instance }), Error);
    grant.free();
    restored.free();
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
