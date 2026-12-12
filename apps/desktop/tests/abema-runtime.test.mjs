// ABEMA's runtime files (#886): fetch, verify, cache and serve, with fixture
// bytes and stand-in transports. Nothing here reaches a provider.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  AbemaRuntimeStore, RUNTIME_MANIFEST, abemaRuntimeLimits, abemaRuntimePins, downloadPinned, electronRuntimeFetch, readBundled,
  runtimeManifest, runtimeRequestName, runtimeUrlAllowed, serveAbemaRuntime,
} from '../dist/abema-runtime.js';
import { loadCore } from '../dist/core.js';
import { manifest as preparedManifest, pins as preparedPins } from '../../web/scripts/prepare-abema-app-runtime.mjs';

const bundles = JSON.parse(await readFile(new URL('../../../providers/abema/bundles.json', import.meta.url), 'utf8'));
// The shared core's pins and limits (#1374).
const core = loadCore();
const ABEMA_RUNTIME_PINS = abemaRuntimePins(core);

// Owned fixture files standing in for the five pins.
const fixture = ['application', 'support', 'legacy', 'utilities', 'dash'].map((role, index) => {
  const bytes = Buffer.from(`/* owned ${role} fixture */\n`.repeat(200 + index * 37));
  return { name: `${role}.js`, url: `https://abema.tv/assets/compat/${String(index + 1).padStart(16, '0')}.${role}.js`,
    size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
});
const pins = fixture.map(({ bytes, ...pin }) => pin);
const byUrl = new Map(fixture.map(item => [item.url, item]));
const JS = { 'content-type': 'text/javascript; charset=utf-8' };
const limits = { maximumBytes: 2 * 1024 * 1024, totalMs: 2000, idleMs: 1000 };

async function* chunks(bytes, size = 997) { for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size); }

// A transport answering from the fixture, counting requests; `override`
// replaces the answer for one URL.
function transport(override = () => undefined) {
  const calls = [];
  const fetch = async (url, signal) => {
    calls.push(url);
    if (signal.aborted) throw Error('aborted');
    const special = await override(url, signal);
    if (special) return special;
    const item = byUrl.get(url);
    return { status: 200, url, headers: { ...JS, 'content-length': String(item.bytes.length) }, body: chunks(item.bytes) };
  };
  return { fetch, calls };
}

const scratches = [];
const scratch = async () => { const path = await mkdtemp(join(tmpdir(), 'tachiai-abema-runtime-')); scratches.push(path); return path; };
test.after(() => Promise.all(scratches.map(path => rm(path, { recursive: true, force: true }))));
const store = (cache, fetch, options = {}) => new AbemaRuntimeStore({ core, cache, fetch, admitted: () => true, pins, limits,
  routeWaitMs: 200, routePollMs: 10, ...options });
const expectFiles = files => {
  assert.ok(files);
  assert.deepEqual([...files.keys()], [...pins.map(pin => pin.name), RUNTIME_MANIFEST]);
  for (const item of fixture) assert.ok(files.get(item.name).equals(item.bytes), item.name);
  assert.equal(files.get(RUNTIME_MANIFEST).toString(), runtimeManifest(pins));
};

test('the desktop pins are the web runtime pins, with the same manifest the prepare script publishes', () => {
  assert.deepEqual(ABEMA_RUNTIME_PINS.map(pin => [pin.name, pin.size, pin.sha256]), preparedPins);
  assert.equal(runtimeManifest(ABEMA_RUNTIME_PINS), preparedManifest);
  const web = ['core', 'eme'].flatMap(set => bundles.bundles.filter(bundle => bundle.web === set));
  assert.deepEqual(ABEMA_RUNTIME_PINS.map(pin => pin.url), web.map(bundle => bundle.url));
  for (const pin of ABEMA_RUNTIME_PINS) assert.ok(runtimeUrlAllowed(pin.url, ABEMA_RUNTIME_PINS), pin.url);
  // Android's limits: 2 MiB, 30 s per file and 10 s without progress.
  assert.deepEqual(abemaRuntimeLimits(core), { maximumBytes: 2 * 1024 * 1024, totalMs: 30000, idleMs: 10000 });
});

test('only the exact pinned https URLs are fetchable', () => {
  const [pin] = ABEMA_RUNTIME_PINS, path = new URL(pin.url).pathname;
  for (const url of [`http://abema.tv${path}`, `https://abema.tv:443${path}`, `https://abema.tv${path}?x=1`, `https://abema.tv${path}#x`,
    `https://u@abema.tv${path}`, `https://www.abema.tv${path}`, `https://abema.tv.example${path}`, `https://ABEMA.tv${path}`,
    'https://abema.tv/assets/compat/0000000000000000.other.js', `https://abema.tv/assets/compat/../compat/${path.split('/').at(-1)}`, 'not a url'])
    assert.ok(!runtimeUrlAllowed(url, ABEMA_RUNTIME_PINS), url);
  assert.ok(!runtimeUrlAllowed(pins[0].url, ABEMA_RUNTIME_PINS), 'a fixture URL is not a real pin');
  assert.ok(runtimeUrlAllowed(pins[0].url, pins));
});

test('a download is verified for status, type, declared length, size and digest', async () => {
  const pin = pins[0], item = fixture[0], admitted = () => true;
  const answer = response => async url => ({ status: 200, url, headers: JS, body: chunks(item.bytes), ...response });
  assert.ok((await downloadPinned(core, pin, transport().fetch, admitted, pins, limits)).equals(item.bytes));
  // Content-Encoding makes the declared length the encoded one; it is not compared.
  assert.ok((await downloadPinned(core, pin, (await answer({ headers: { ...JS, 'content-encoding': 'br', 'content-length': '12' } })), admitted, pins, limits)).equals(item.bytes));
  const refusals = {
    'status 404': { status: 404 },
    'redirect status': { status: 301, headers: { ...JS, location: 'https://abema.tv/elsewhere.js' } },
    'answered from another URL': { url: 'https://abema.tv/assets/compat/0000000000000009.moved.js' },
    'not javascript': { headers: { 'content-type': 'text/html' } },
    'no content type': { headers: {} },
    'declared length differs': { headers: { ...JS, 'content-length': String(item.bytes.length + 1) } },
    'short body (size mismatch)': { body: chunks(item.bytes.subarray(1)) },
    'oversize body': { body: chunks(Buffer.concat([item.bytes, Buffer.from('x')])) },
    'digest mismatch': { body: chunks(Buffer.from(item.bytes).fill(0x20, 0, 1)) },
    'interrupted stream': { body: (async function* () { yield item.bytes.subarray(0, 100); throw Error('reset'); })() },
  };
  for (const [name, response] of Object.entries(refusals))
    await assert.rejects(downloadPinned(core, pin, await answer(response), admitted, pins, limits), /ABEMA runtime unavailable/, name);
});

test('an oversize body is cut off as soon as it passes the pin', async () => {
  const pin = pins[0];
  let pulled = 0;
  const endless = { [Symbol.asyncIterator]: () => ({ next: async () => { pulled++; return { done: false, value: Buffer.alloc(4096, 0x20) }; }, return: async () => ({ done: true }) }) };
  await assert.rejects(downloadPinned(core, pin, async url => ({ status: 200, url, headers: JS, body: endless }), () => true, pins, limits));
  assert.ok(pulled <= Math.ceil(pin.size / 4096) + 1, String(pulled));
});

test('a stalled download times out', async () => {
  const stalled = async (url, signal) => ({ status: 200, url, headers: JS,
    body: (async function* () { yield Buffer.from('/* */'); await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted')))); })() });
  const started = Date.now();
  await assert.rejects(downloadPinned(core, pins[0], stalled, () => true, pins, { maximumBytes: limits.maximumBytes, totalMs: 5000, idleMs: 50 }));
  assert.ok(Date.now() - started < 2000);
});

test('the route is asked before the request and between chunks', async () => {
  const { fetch, calls } = transport();
  await assert.rejects(downloadPinned(core, pins[0], fetch, () => false, pins, limits));
  assert.deepEqual(calls, []);
  let asked = 0;
  await assert.rejects(downloadPinned(core, pins[0], fetch, () => ++asked < 4, pins, limits));
  assert.equal(calls.length, 1);
  // A URL outside the pins is never requested, whatever the route says.
  await assert.rejects(downloadPinned(core, { ...pins[0], url: 'https://abema.tv/assets/compat/0000000000000009.other.js' }, fetch, () => true, pins, limits));
  assert.equal(calls.length, 1);
});

test('the store fetches once, caches verified files and serves the cache next time', async () => {
  const cache = join(await scratch(), 'cache');
  const first = transport();
  const runtime = store(cache, first.fetch);
  // Concurrent requests share one preparation and one fetch per file.
  const [a, b, c] = await Promise.all([runtime.files(), runtime.files(), runtime.files()]);
  expectFiles(a); assert.equal(a, b); assert.equal(b, c);
  assert.deepEqual(first.calls, pins.map(pin => pin.url));
  assert.deepEqual((await readdir(cache)).sort(), pins.map(pin => `${pin.sha256}.js`).sort());
  expectFiles(await runtime.files());
  assert.equal(first.calls.length, pins.length);
  // A new run (a restart) reads and re-verifies the cache without fetching.
  const second = transport();
  expectFiles(await store(cache, second.fetch).files());
  assert.deepEqual(second.calls, []);
  // Without a transport, a complete cache still serves.
  expectFiles(await store(cache, undefined).files());
});

test('a corrupt or truncated cached file is discarded and fetched again', async () => {
  const cache = join(await scratch(), 'cache');
  await store(cache, transport().fetch).files();
  const corrupt = join(cache, `${pins[1].sha256}.js`), truncated = join(cache, `${pins[3].sha256}.js`);
  await writeFile(corrupt, Buffer.from(fixture[1].bytes).fill(0x41, 0, 8));
  await writeFile(truncated, fixture[3].bytes.subarray(0, 10));
  const again = transport();
  expectFiles(await store(cache, again.fetch).files());
  assert.deepEqual(again.calls, [pins[1].url, pins[3].url]);
  assert.ok((await readFile(corrupt)).equals(fixture[1].bytes));
  // Without a transport a corrupt file leaves the runtime unavailable.
  await writeFile(corrupt, 'corrupt');
  assert.equal(await store(cache, undefined).files(), undefined);
});

test('a cached entry that is not a regular file refuses the runtime', async () => {
  const cache = join(await scratch(), 'cache');
  await mkdir(cache, { recursive: true });
  const elsewhere = join(cache, '..', 'elsewhere.js');
  await writeFile(elsewhere, fixture[0].bytes);
  await symlink(elsewhere, join(cache, `${pins[0].sha256}.js`));
  const { fetch, calls } = transport();
  assert.equal(await store(cache, fetch).files(), undefined);
  assert.deepEqual(calls, []);
});

test('nothing partial is served, and a later request tries again', async () => {
  const cache = join(await scratch(), 'cache');
  let broken = true;
  const { fetch, calls } = transport(url => broken && url === pins[2].url ? { status: 200, url, headers: JS, body: chunks(Buffer.from('changed upstream')) } : undefined);
  const runtime = store(cache, fetch);
  assert.equal(await runtime.files(), undefined);
  const response = await serveAbemaRuntime(runtime, new Request('tachiai://abema/harness/abema-app-runtime/application.js'));
  assert.equal(response.status, 404);
  // The verified files fetched before the failure stay cached; the bad one never lands.
  const cached = await readdir(cache);
  assert.ok(cached.includes(`${pins[0].sha256}.js`) && !cached.includes(`${pins[2].sha256}.js`));
  assert.ok(!cached.some(name => name.endsWith('.tmp')));
  broken = false;
  calls.length = 0;
  expectFiles(await runtime.files());
  assert.deepEqual(calls, [pins[2].url, pins[3].url, pins[4].url]);
});

test('a route that is not ready refuses the fetch; one that becomes ready is waited for', async () => {
  const cache = join(await scratch(), 'cache');
  const refusedRoute = transport();
  assert.equal(await store(cache, refusedRoute.fetch, { admitted: () => false }).files(), undefined);
  assert.deepEqual(refusedRoute.calls, []);
  let ready = false;
  setTimeout(() => { ready = true; }, 50);
  const later = transport();
  expectFiles(await store(cache, later.fetch, { admitted: () => ready, routeWaitMs: 2000 }).files());
  assert.equal(later.calls.length, pins.length);
});

test('a verified bundled copy is preferred; any other bundled directory is ignored', async () => {
  const root = await scratch(), bundled = join(root, 'abema-app-runtime'), cache = join(root, 'cache');
  await mkdir(bundled);
  for (const item of fixture) await writeFile(join(bundled, item.name), item.bytes);
  await writeFile(join(bundled, RUNTIME_MANIFEST), runtimeManifest(pins));
  const { fetch, calls } = transport();
  expectFiles(await readBundled(bundled, pins));
  expectFiles(await store(cache, fetch, { bundled }).files());
  assert.deepEqual(calls, []);
  // An extra file, a changed manifest or a changed pin falls back to the cache.
  await writeFile(join(bundled, 'extra.js'), '');
  assert.equal(await readBundled(bundled, pins), undefined);
  await rm(join(bundled, 'extra.js'));
  await writeFile(join(bundled, RUNTIME_MANIFEST), runtimeManifest(pins).trim());
  assert.equal(await readBundled(bundled, pins), undefined);
  await writeFile(join(bundled, RUNTIME_MANIFEST), runtimeManifest(pins));
  await writeFile(join(bundled, 'legacy.js'), 'changed');
  assert.equal(await readBundled(bundled, pins), undefined);
  expectFiles(await store(cache, fetch, { bundled }).files());
  assert.equal(calls.length, pins.length);
  assert.equal(await readBundled(join(root, 'missing'), pins), undefined);
});

test('earlier pins and abandoned temporary files are pruned from the cache', async () => {
  const cache = join(await scratch(), 'cache');
  await mkdir(cache, { recursive: true });
  const old = `${'a'.repeat(64)}.js`, temporary = `.${'b'.repeat(24)}.tmp`, unrelated = 'notes.txt';
  for (const name of [old, temporary, unrelated]) await writeFile(join(cache, name), 'x');
  await store(cache, transport().fetch).files();
  const left = await readdir(cache);
  assert.ok(!left.includes(old) && !left.includes(temporary) && left.includes(unrelated));
});

test('the store refuses malformed pins', () => {
  for (const bad of [[], [{ ...pins[0], url: 'https://example.com/assets/compat/0000000000000001.x.js' }], [{ ...pins[0], size: 3 * 1024 * 1024 }],
    [{ ...pins[0], sha256: 'x' }], [pins[0], pins[0]], [{ ...pins[0], name: RUNTIME_MANIFEST }], [{ ...pins[0], name: '../x.js' }]])
    assert.throws(() => new AbemaRuntimeStore({ cache: '/nonexistent', admitted: () => true, pins: bad }));
});

test('runtime requests are recognised only at the app and ABEMA frame origins', () => {
  const names = ['application.js', RUNTIME_MANIFEST];
  assert.equal(runtimeRequestName('tachiai://app/harness/abema-app-runtime/manifest.json', names), RUNTIME_MANIFEST);
  assert.equal(runtimeRequestName('tachiai://abema/harness/abema-app-runtime/application.js?x#y', names), 'application.js');
  for (const url of ['tachiai://abema/harness/abema-app-runtime/other.js', 'tachiai://abema/harness/abema-app-runtime/',
    'tachiai://abema/harness/abema-app-runtime/%61pplication.js', 'tachiai://abema/harness/abema-app-runtime/x/application.js'])
    assert.equal(runtimeRequestName(url, names), '', url);
  for (const url of ['tachiai://twitch/harness/abema-app-runtime/application.js', 'tachiai://abema:1/harness/abema-app-runtime/application.js',
    'tachiai://u@abema/harness/abema-app-runtime/application.js', 'tachiai://abema/harness/assets/app.js', 'https://abema.tv/harness/abema-app-runtime/application.js',
    'tachiai://abema/other/abema-app-runtime/application.js', 'not a url'])
    assert.equal(runtimeRequestName(url, names), undefined, url);
});

test('the protocol serves only verified files, as script only to ABEMA\'s frame', async () => {
  const runtime = store(join(await scratch(), 'cache'), transport().fetch);
  const get = (url, method = 'GET') => serveAbemaRuntime(runtime, new Request(url, { method }));
  assert.equal(await get('tachiai://app/harness/assets/app.js'), undefined);
  assert.equal(await get('tachiai://abema/harness/abema-app-player.html'), undefined);
  const frame = await get('tachiai://abema/harness/abema-app-runtime/legacy.js');
  assert.equal(frame.status, 200);
  assert.ok(Buffer.from(await frame.arrayBuffer()).equals(fixture[2].bytes));
  assert.equal(frame.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(frame.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(frame.headers.get('content-security-policy'), 'frame-ancestors tachiai://app');
  const app = await get('tachiai://app/harness/abema-app-runtime/legacy.js');
  assert.ok(Buffer.from(await app.arrayBuffer()).equals(fixture[2].bytes));
  assert.equal(app.headers.get('content-type'), 'application/octet-stream');
  assert.equal(app.headers.get('content-security-policy'), "frame-ancestors 'none'");
  const manifest = await get('tachiai://app/harness/abema-app-runtime/manifest.json');
  assert.equal(await manifest.text(), runtimeManifest(pins));
  assert.equal(manifest.headers.get('content-type'), 'application/json; charset=utf-8');
  const head = await get('tachiai://abema/harness/abema-app-runtime/dash.js', 'HEAD');
  assert.equal(head.status, 200); assert.equal(head.headers.get('content-length'), String(fixture[4].bytes.length));
  for (const url of ['tachiai://abema/harness/abema-app-runtime/unknown.js', 'tachiai://abema/harness/abema-app-runtime/'])
    assert.equal((await get(url)).status, 404, url);
  assert.equal((await serveAbemaRuntime(undefined, new Request('tachiai://app/harness/abema-app-runtime/manifest.json'))).status, 404);
  const unavailable = store(join(await scratch(), 'cache'), transport().fetch, { admitted: () => false, routeWaitMs: 0 });
  assert.equal((await serveAbemaRuntime(unavailable, new Request('tachiai://app/harness/abema-app-runtime/manifest.json'))).status, 404);
});

// A stand-in for Electron's ClientRequest.
function electronRequest(script) {
  const seen = { options: undefined, headers: {}, aborted: 0, ended: false, login: [] };
  const request = options => {
    seen.options = options;
    const outgoing = new EventEmitter();
    outgoing.setHeader = (name, value) => { seen.headers[name] = value; };
    outgoing.abort = () => { seen.aborted++; };
    outgoing.end = () => { seen.ended = true; queueMicrotask(() => script(outgoing, seen)); };
    return outgoing;
  };
  return { request, seen };
}

test('the Electron transport sends no cookies, refuses redirects and answers only the dispatcher\'s login', async () => {
  const [pin] = ABEMA_RUNTIME_PINS, signal = new AbortController().signal;
  const credentials = { username: 'u'.repeat(16), password: 'p'.repeat(16) };
  const login = auth => auth.isProxy && auth.host === '127.0.0.1' ? credentials : undefined;
  const ok = electronRequest((outgoing, seen) => {
    outgoing.emit('login', { isProxy: true, scheme: 'basic', host: '127.0.0.1', port: 1, realm: 'r' }, (...args) => seen.login.push(args));
    outgoing.emit('login', { isProxy: false, scheme: 'basic', host: 'abema.tv', port: 443, realm: 'r' }, (...args) => seen.login.push(args));
    const response = Readable.from([Buffer.from('body')]);
    Object.assign(response, { statusCode: 200, headers: { 'Content-Type': 'text/javascript', 'Content-Length': '4' } });
    outgoing.emit('response', response);
  });
  const response = await electronRuntimeFetch(ok.request, login, ABEMA_RUNTIME_PINS, 'session')(pin.url, signal);
  assert.equal(response.status, 200); assert.equal(response.url, pin.url);
  assert.deepEqual(response.headers, { 'content-type': 'text/javascript', 'content-length': '4' });
  const body = []; for await (const chunk of response.body) body.push(chunk);
  assert.equal(Buffer.concat(body).toString(), 'body');
  assert.deepEqual(ok.seen.options, { method: 'GET', url: pin.url, session: 'session', redirect: 'error', useSessionCookies: false,
    cache: 'no-store', referrerPolicy: 'no-referrer' });
  assert.equal(ok.seen.options.credentials, undefined);
  assert.deepEqual(ok.seen.login, [[credentials.username, credentials.password], []]);
  for (const event of ['redirect', 'error', 'abort']) {
    const failing = electronRequest(outgoing => outgoing.emit(event, ...(event === 'redirect' ? [301, 'GET', 'https://abema.tv/x', {}] : [Error('x')])));
    await assert.rejects(electronRuntimeFetch(failing.request, login, ABEMA_RUNTIME_PINS)(pin.url, signal), /ABEMA runtime unavailable/, event);
    assert.ok(failing.seen.aborted >= 1, event);
  }
  // A URL that is not pinned is never requested.
  const never = electronRequest(() => assert.fail());
  await assert.rejects(electronRuntimeFetch(never.request, login, ABEMA_RUNTIME_PINS)(`${pin.url}?x=1`, signal));
  assert.equal(never.seen.options, undefined);
  // Cancelling aborts the request.
  const hanging = electronRequest(() => {}), controller = new AbortController();
  const pending = electronRuntimeFetch(hanging.request, login, ABEMA_RUNTIME_PINS)(pin.url, controller.signal);
  controller.abort();
  await assert.rejects(pending);
  assert.ok(hanging.seen.aborted >= 1);
});
