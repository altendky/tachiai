// Pure owned SDK fixtures; no provider, browser, sockets or saved profiles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { SAFE_SHAKA_PIN, prepareSafeShaka, safeShakaAliases, sanitizePinnedShaka } from '../../apps/web/scripts/prepare-safe-shaka.mjs';

const webRoot = fileURLToPath(new URL('../../apps/web/', import.meta.url));
const require = createRequire(join(webRoot, 'package.json'));
const sdkRoot = dirname(require.resolve('shaka-player/package.json'));
const original = readFileSync(join(sdkRoot, 'dist', 'shaka-player.compiled.js'), 'utf8');
const digest = value => createHash('sha256').update(value).digest('hex');

function fixture(action) {
  const root = mkdtempSync(join(tmpdir(), 'tachiai-safe-shaka-'));
  try {
    const sdk = join(root, 'node_modules', 'shaka-player'); mkdirSync(join(sdk, 'dist'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    writeFileSync(join(sdk, 'package.json'), JSON.stringify({ name: 'shaka-player', version: SAFE_SHAKA_PIN.version }));
    writeFileSync(join(sdk, 'dist', 'shaka-player.compiled.js'), original);
    return action(root, sdk);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('the exact installed release pin loses only its logger binding and stale source-map directive', () => {
  assert.equal(JSON.parse(readFileSync(join(sdkRoot, 'package.json'), 'utf8')).version, '5.4.0');
  assert.equal(digest(original), SAFE_SHAKA_PIN.sha256);
  const safe = sanitizePinnedShaka(original);
  const prefix = original.slice(0, original.indexOf('self.console&&((new Map)'));
  const suffix = original.slice(original.indexOf('function gb(')).replace('//# sourceMappingURL=shaka-player.compiled.map', '');
  assert.ok(safe.startsWith(prefix)); assert.ok(safe.endsWith(suffix));
  assert.equal((safe.match(/SPDX-License-Identifier: Apache-2\.0/g) ?? []).length,
    (original.match(/SPDX-License-Identifier: Apache-2\.0/g) ?? []).length);
  assert.ok(safe.includes('Xa("Missing EXT-X-PROGRAM-DATE-TIME for stream",e.U(),"Expect AV sync issues!")'));
  assert.ok(!safe.includes('//# sourceMappingURL='));
});

test('unknown dependency versions and any original byte changes fail closed without reflecting input', () => {
  fixture((root, sdk) => {
    for (const version of ['5.3.4', 'PRIVATE_SENTINEL']) {
      writeFileSync(join(sdk, 'package.json'), JSON.stringify({ name: 'shaka-player', version }));
      assert.throws(() => prepareSafeShaka(root), error => error.message.startsWith('Pinned Shaka 5.4.0 logger input refused;') && !error.message.includes('PRIVATE_SENTINEL'));
    }
    writeFileSync(join(sdk, 'package.json'), JSON.stringify({ name: 'shaka-player', version: '5.4.0' }));
    for (const changed of [original + 'PRIVATE_SENTINEL', original.replace('Missing EXT-X-PROGRAM-DATE-TIME', 'PRIVATE_SENTINEL')]) {
      writeFileSync(join(sdk, 'dist', 'shaka-player.compiled.js'), changed);
      assert.throws(() => prepareSafeShaka(root), error => !error.message.includes('PRIVATE_SENTINEL'));
    }
  });
});

test('cache generation is deterministic, CommonJS compatible and repairs only its own generated output', () => {
  fixture(root => {
    const output = prepareSafeShaka(root), safe = sanitizePinnedShaka(original), first = statSync(output).mtimeMs;
    assert.equal(readFileSync(output, 'utf8'), safe);
    assert.equal(JSON.parse(readFileSync(join(dirname(output), 'package.json'), 'utf8')).type, 'commonjs');
    assert.equal(prepareSafeShaka(root), output); assert.equal(statSync(output).mtimeMs, first);
    writeFileSync(output, 'OWNED_CACHE_CORRUPTION');
    assert.equal(prepareSafeShaka(root), output); assert.equal(digest(readFileSync(output)), digest(safe));
    assert.equal(digest(readFileSync(join(root, 'node_modules', 'shaka-player', 'dist', 'shaka-player.compiled.js'))), SAFE_SHAKA_PIN.sha256);
  });
});

test('all release spellings share one alias without changing the existing debug SDK boundary', () => {
  fixture(root => {
    const [alias] = safeShakaAliases(root);
    for (const specifier of ['shaka-player', 'shaka-player/dist/shaka-player.compiled', 'shaka-player/dist/shaka-player.compiled.js'])
      assert.equal(specifier.replace(alias.find, alias.replacement), alias.replacement);
    for (const specifier of ['shaka-player/dist/shaka-player.compiled.debug', 'shaka-player/dist/shaka-player.compiled.debug.js', 'shaka-player/dist/shaka-player.compiled.map'])
      assert.equal(alias.find.test(specifier), false);
    assert.equal(createRequire(join(root, 'package.json')).resolve(alias.replacement), resolve(alias.replacement));
  });
});

function ownedSdk(source) {
  const calls = [], console = Object.freeze(Object.fromEntries(['error', 'warn', 'info', 'log', 'debug'].map(name => [name, (...args) => calls.push({ name, args })])));
  const sandbox = { console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, TextDecoder, URL, URLSearchParams,
    navigator: { userAgent: 'Owned SDK logging fixture', platform: 'Linux', vendor: '' }, exports: {},
    location: { href: 'https://owned.invalid/', protocol: 'https:', hostname: 'owned.invalid' },
    document: { currentScript: null }, btoa, atob };
  sandbox.self = sandbox.window = sandbox.global = sandbox;
  // Test-only access to the unchanged private HLS PDT helper in this exact pin.
  // No product or generated SDK exports this helper or sees a test sentinel.
  assert.equal(source.split('function $L(a,b){').length, 2);
  const owned = source.replace('function $L(a,b){', 'globalThis.ownedHlsPdt=$L;globalThis.ownedSdkWarn=Ya;function $L(a,b){');
  const context = vm.createContext(sandbox);
  // This pin calls Map.prototype.getOrInsertComputed, which the app gets from
  // Shaka's polyfills. A minimal stand-in lets the helper run in this context.
  vm.runInContext(`if (!Map.prototype.getOrInsertComputed) Map.prototype.getOrInsertComputed = function (key, make) {
    if (!this.has(key)) this.set(key, make(key)); return this.get(key); };`, context);
  vm.runInContext(owned, context, { timeout: 10000 });
  return { context, calls, console };
}

test('actual pinned HLS mixed-PDT path logs a sentinel before sanitization and cannot log it afterward', () => {
  const sentinel = 'https://owned.invalid/playlist.m3u8?sig=PRIVATE_OWNED_LOG_SENTINEL';
  for (const [source, leaks] of [[original, true], [sanitizePinnedShaka(original), false]]) {
    const sdk = ownedSdk(source), error = sdk.console.error, warn = sdk.console.warn;
    sdk.context.ownedSentinel = sentinel;
    vm.runInContext(`
      const reference = time => ({ h: time, startTime: 0 });
      const index = time => ({ Rb: () => reference(time), *[Symbol.iterator]() {} });
      const present = { type: 'video', stream: { segmentIndex: index(10) }, Gg: new Map(), Gd: 0, hd: 0, U: () => ['https://owned.invalid/public.m3u8'] };
      const missing = { type: 'audio', stream: { segmentIndex: index(null) }, Gg: new Map(), Gd: 0, hd: 0, U: () => [ownedSentinel] };
      const parser = { ka: Infinity, l: new Map([['present', present], ['missing', missing]]),
        h: { hls: { ignoreManifestProgramDateTime: false, ignoreManifestProgramDateTimeForTypes: [] } } };
      ownedHlsPdt(parser, [present, missing]);
    `, sdk.context, { timeout: 1000 });
    assert.equal(sdk.calls.some(call => JSON.stringify(call.args).includes(sentinel)), leaks);
    sdk.calls.length = 0;
    vm.runInContext('ownedSdkWarn("Owned SDK request fixture", { uris: [ownedSentinel], body: new Uint8Array([1,2,3]) });', sdk.context);
    assert.equal(sdk.calls.some(call => JSON.stringify(call.args).includes(sentinel)), leaks);
    assert.equal(sdk.console.error, error); assert.equal(sdk.console.warn, warn);
    sdk.console.error('OWNED_EXTERNAL_CONSOLE');
    assert.equal(sdk.calls.at(-1).args[0], 'OWNED_EXTERNAL_CONSOLE');
    assert.equal(sdk.context.exports.Player.version, 'v5.4.0');
  }
});
