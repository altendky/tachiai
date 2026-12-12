import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  APP_ENTRY, ROUTE_FIXTURE_HOSTS, appFrameSender, routeAllowedHosts, routeCiphertextUsable,
  routeEncryptionUsable, routeProviderHosts, routeProviderOf, validRouteId, validRouteInstances, validRouteText, validRunEvent,
  validRunFeeds, validStartupInstances,
} from '../dist/policy.js';
import { ROUTE_CHANNELS, installRouteIpc } from '../dist/route-ipc.js';
import { RouteStore } from '../dist/route-store.js';
import { parseAppRoute, validAppRouteName } from '../dist/shared/app-route-profile.js';
import { loadCore, loadModel } from '../dist/core.js';
import { parseRouteKinds, routeEnvironment } from '../dist/route-process.js';

// The route engine's tests (internal/hostmatch) read the same vectors, so
// main and the dispatcher classify every host alike.
const core = loadCore(), model = loadModel();
const vectors = name => JSON.parse(readFileSync(new URL(`../../../conformance/routes/${name}.json`, import.meta.url), 'utf8')).cases;

test('main classifies hosts exactly as the route engine does, on the shared vectors', () => {
  const hosts = routeProviderHosts(core);
  assert.deepEqual(Object.fromEntries(vectors('provider-hosts').map(({ input, expected }) => [input.provider, expected])), hosts);
  for (const { name, input, expected } of vectors('host-match')) {
    assert.deepEqual(core.routeHostMatch(input.hosts, input.host), expected, name);
    // Cases on a provider's list: a host it claims is that provider's alone;
    // no provider claims the others.
    const provider = Object.keys(hosts).find(key => hosts[key].join(',') === input.hosts.join(','));
    if (provider) assert.equal(routeProviderOf(core, input.host, hosts), expected.claimed ? provider : undefined, name);
  }
  assert.equal(routeProviderOf(core, 'owned-abema.localhost', ROUTE_FIXTURE_HOSTS), 'abema');
  assert.equal(routeProviderOf(core, 'abema.tv', ROUTE_FIXTURE_HOSTS), undefined);
  assert.equal(routeProviderOf(core, 'ABEMA.TV.', hosts), 'abema');
  assert.equal(routeProviderOf(core, 'a_b.ttvnw.net', hosts), 'twitch');
  assert.equal(routeProviderOf(core, 'example.com', hosts), undefined);
});

test('provider host sets fit the engine limits', () => {
  const hosts = routeProviderHosts(core);
  for (const provider of Object.keys(hosts)) {
    assert.ok(core.routeHostListValid([...hosts[provider]]));
    assert.equal(routeAllowedHosts(provider, hosts), hosts[provider].join(','));
  }
});

test('route processes get only the environment the OS needs', () => {
  assert.deepEqual(routeEnvironment({ SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: '/bin', HTTPS_PROXY: 'http://x', HOME: '/h', GODEBUG: 'x' }),
    { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows' });
  assert.deepEqual(routeEnvironment({}), {});
});

// The core's rule (route_sidecar_record), as main's Node build reads it.
test('sidecar records are accepted only in their exact shapes', () => {
  assert.deepEqual(core.routeSidecarRecord('{"phase":"starting"}'), { kind: 'starting' });
  assert.deepEqual(core.routeSidecarRecord('{"phase":"ready","port":4321}'), { kind: 'ready', port: 4321 });
  assert.deepEqual(core.routeSidecarRecord('{"phase":"applied","revision":3}'), { kind: 'applied', revision: 3 });
  assert.deepEqual(core.routeSidecarRecord('{"phase":"closed","reason":"STOP","cleanup":"CONFIRMED"}'),
    { kind: 'closed', reason: 'STOP', cleanup: 'confirmed' });
  for (const line of ['', 'null', '[]', '{}', 'starting', '{"phase":"ready"}', '{"phase":"ready","port":0}', '{"phase":"ready","port":65536}',
    '{"phase":"ready","port":"80"}', '{"phase":"ready","port":80,"extra":1}', '{"phase":"starting","port":1}',
    '{"phase":"closed","reason":"stop","cleanup":"CONFIRMED"}', '{"phase":"closed","reason":"STOP","cleanup":"MAYBE"}',
    '{"phase":"closed","reason":"STOP"}', '{"phase":"applied","revision":0}', '{"phase":"applied"}', '{"phase":"applied","revision":1,"port":2}', `{"phase":"starting","x":"${'a'.repeat(300)}"}`])
    assert.equal(core.routeSidecarRecord(line), null, line);
});

test('arguments are bounded before main parses them', () => {
  const model = loadModel();
  assert.ok(validAppRouteName(model, 'Japan route') && validAppRouteName(model, 'あ'.repeat(48)));
  for (const name of ['', ' x', 'x ', 'a'.repeat(49), 'a\u0000', 'a‮', 1, null]) assert.ok(!validAppRouteName(model, name), String(name));
  assert.ok(validRouteText(model, 'http://127.0.0.1:9') && validRouteText(model, 'é'.repeat(4096)));
  for (const text of ['x'.repeat(8193), 'é'.repeat(4097), '\ud800', 3, undefined]) assert.ok(!validRouteText(model, text), String(text).slice(0, 10));
  assert.ok(validRouteId('0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60'));
  for (const id of ['', '../x', '0B5F9D0E-7A3C-4D5E-8F6A-1B2C3D4E5F60', 7]) assert.ok(!validRouteId(id), String(id));
  const id = '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', instance = 'a0000000-0000-4000-8000-000000000001';
  // The page's provider instances and their ordered routes.
  for (const value of [[], [{ id: instance, service: 'abema', routes: ['system', id] }], [{ id: instance, service: 'twitch', routes: [] }],
    Array.from({ length: 16 }, (_, index) => ({ id: `a0000000-0000-4000-8000-${String(index).padStart(12, '0')}`, service: 'twitch', routes: ['system'] }))])
    assert.ok(validRouteInstances(model, value), JSON.stringify(value));
  for (const value of [null, {}, [{ id: instance, service: 'abema' }], [{ id: instance, service: 'other', routes: [] }],
    [{ id: instance, service: 'abema', routes: ['direct'] }], [{ id: instance, service: 'abema', routes: [id, id] }],
    [{ id: instance, service: 'abema', routes: Array.from({ length: 9 }, () => 'system') }], [{ id: 'x', service: 'abema', routes: [] }],
    [{ id: instance, service: 'abema', routes: [] }, { id: instance, service: 'twitch', routes: [] }],
    [{ id: instance, service: 'abema', routes: [], extra: 1 }], [Object.assign(Object.create({}), { id: instance, service: 'abema', routes: [] })],
    Array.from({ length: 17 }, (_, index) => ({ id: `a0000000-0000-4000-8000-${String(index).padStart(12, '0')}`, service: 'twitch', routes: [] }))])
    assert.ok(!validRouteInstances(model, value), JSON.stringify(value));
  // Watch's instances and its run's feeds.
  assert.ok(validStartupInstances(core, [{ instanceId: instance, service: 'abema' }]));
  for (const value of [[], [{ instanceId: instance, service: 'abema' }, { instanceId: instance, service: 'twitch' }], [{ instanceId: instance }]])
    assert.ok(!validStartupInstances(core, value), JSON.stringify(value));
  assert.ok(validRunFeeds(core, [{ feed: 0, instanceId: instance, service: 'abema' }, { feed: 1, instanceId: instance, service: 'abema' }]));
  for (const value of [[], [{ feed: 2, instanceId: instance, service: 'abema' }], [{ feed: 0.5, instanceId: instance, service: 'abema' }], [{ feed: 0, instanceId: instance, service: 'abema' }, { feed: 0, instanceId: instance, service: 'abema' }]])
    assert.ok(!validRunFeeds(core, value), JSON.stringify(value));
  // A playback event: only a feed's own closed failure, never route names
  // or startup refusals, which are the engine's.
  const failure = { reason: 'networkFailed', httpStatus: null, player: null, transientPreparation: false, scheduledStartEpochMs: null, routes: [], startup: null };
  for (const event of [{ kind: 'feedReady', feed: 0 }, { kind: 'userRetry', feed: 1 }, { kind: 'manualRetry', feed: 0 }, { kind: 'streamRemoved', feed: 0 }, { kind: 'paused', paused: true },
    { kind: 'burstsCancelled' },
    { kind: 'feedObserved', feed: 0, sample: null, blocked: false }, { kind: 'feedsRetired', switch: 3, confirmed: true },
    { kind: 'feedObserved', feed: 1, sample: { activity: 'ready', playing: true, playWhenReady: true, error: false, clockMs: 120, liveClock: true }, blocked: true },
    { kind: 'feedObserved', feed: 0, sample: { activity: 'idle', playing: false, playWhenReady: true, error: true, clockMs: null, liveClock: null }, blocked: false },
    { kind: 'feedFailed', feed: 0, failure, waiting: false, retryable: true, live: true },
    { kind: 'feedFailed', feed: 1, failure: { ...failure, reason: 'httpRejected', httpStatus: 503 }, waiting: false, retryable: false, live: false },
    { kind: 'feedFailed', feed: 0, failure: { ...failure, reason: 'notLiveYet', scheduledStartEpochMs: 1_700_000_000_000 }, waiting: true, retryable: true, live: true }])
    assert.ok(validRunEvent(core, event), JSON.stringify(event));
  for (const event of [null, { kind: 'feedReady', feed: 2 }, { kind: 'feedReady' }, { kind: 'other', feed: 0 }, { kind: 'paused', paused: 1 }, { kind: 'burstsCancelled', feed: 0 },
    { kind: 'feedFailed', feed: 0, failure: { ...failure, routes: [{ kind: 'imported', title: 'X' }] }, waiting: false, retryable: true, live: true },
    { kind: 'feedFailed', feed: 0, failure: { ...failure, startup: 'transport' }, waiting: false, retryable: true, live: true },
    { kind: 'feedFailed', feed: 0, failure: { ...failure, reason: 'unknownReason' }, waiting: false, retryable: true, live: true },
    { kind: 'feedFailed', feed: 0, failure: { ...failure, httpStatus: 99 }, waiting: false, retryable: true, live: true },
    // The core's record rules: a scheduled start only on notLiveYet, and a whole status.
    { kind: 'feedFailed', feed: 0, failure: { ...failure, scheduledStartEpochMs: 1_700_000_000_000 }, waiting: false, retryable: true, live: true },
    { kind: 'feedFailed', feed: 0, failure: { ...failure, reason: 'httpRejected', httpStatus: 503.5 }, waiting: false, retryable: true, live: true },
    { kind: 'feedFailed', feed: 0, failure: { ...failure, transientPreparation: 'no' }, waiting: false, retryable: true, live: true },
    { kind: 'feedFailed', feed: 0, failure, waiting: false, retryable: true }, { kind: 'feedReady', feed: 0, extra: 1 },
    { kind: 'feedFailed', feed: 0, failure, waiting: false, retryable: true, live: true, playedAgoMs: 120 },
    { kind: 'feedHealthy', feed: 0, sustained: true }, { kind: 'feedObserved', feed: 0, sample: null },
    { kind: 'feedObserved', feed: 0, sample: { activity: 'playing', playing: true, playWhenReady: true, error: false, clockMs: 0, liveClock: null }, blocked: false },
    { kind: 'feedObserved', feed: 0, sample: { activity: 'ready', playing: true, playWhenReady: true, error: false, clockMs: -1, liveClock: null }, blocked: false },
    { kind: 'feedObserved', feed: 0, sample: { activity: 'ready', playing: true, playWhenReady: true, error: false, clockMs: 0, liveClock: null, extra: 1 }, blocked: false },
    // Only plain JSON data: the core reads the value's JSON text.
    { kind: 'feedReady', feed: 0, extra: undefined }, Object.assign(Object.create({ inherited: 1 }), { kind: 'feedReady', feed: 0 }),
    new Map([['kind', 'burstsCancelled']]), { kind: 'feedsRetired', switch: Number.NaN, confirmed: true }])
    assert.ok(!validRunEvent(core, event), JSON.stringify(event));
});

test('OS encryption must be real: Linux fixed-key storage is refused unless a test allows it', () => {
  assert.ok(routeEncryptionUsable('darwin', true, undefined));
  assert.ok(routeEncryptionUsable('linux', true, 'gnome_libsecret'));
  assert.ok(routeEncryptionUsable('linux', true, 'kwallet6'));
  for (const [platform, available, backend] of [['darwin', false, undefined], ['linux', true, 'basic_text'], ['linux', true, 'unknown'],
    ['linux', true, undefined], ['linux', false, 'gnome_libsecret']])
    assert.ok(!routeEncryptionUsable(platform, available, backend), `${platform} ${backend}`);
  assert.ok(routeEncryptionUsable('linux', true, 'basic_text', true));
  assert.ok(routeCiphertextUsable('linux', Buffer.from('v11xyz')));
  assert.ok(!routeCiphertextUsable('linux', Buffer.from('v10xyz')));
  assert.ok(routeCiphertextUsable('linux', Buffer.from('v10xyz'), true));
  assert.ok(routeCiphertextUsable('darwin', Buffer.from('v10xyz')));
  assert.ok(!routeCiphertextUsable('darwin', Buffer.alloc(0)));
});

const frame = (url, top = true, ids = [1, 1]) => ({ url, origin: new URL(url).protocol === 'tachiai:' ? `tachiai://${new URL(url).host}` : new URL(url).origin,
  parent: top ? null : {}, processId: ids[0], routingId: ids[1] });
function fakeIpc() {
  const handlers = new Map();
  return { handlers, ipc: { handle: (channel, handler) => handlers.set(channel, handler) } };
}

test('the routes bridge answers only the app window top frame, with exact arguments', async () => {
  const sender = Object.assign(new EventEmitter(), { id: 7, mainFrame: { processId: 1, routingId: 1 } }), windows = new Set([sender]);
  const calls = [];
  const store = { list: async () => (calls.push(['list']), { ok: true, value: [] }), add: async (...args) => (calls.push(['add', ...args]), 'added'),
    remove: async id => (calls.push(['remove', id]), 'removed'), validName: value => validAppRouteName(loadModel(), value) };
  const routes = { settings: async value => { calls.push(['settings', value]); }, ready: async (...args) => (calls.push(['ready', ...args]), true),
    current: () => ({ abema: null, twitch: null }),
    readEvidence: async (...args) => (calls.push(['evidence', ...args]), { failure: 'dns', phase: 'dns', localCancellation: false }),
    advance: (...args) => (calls.push(['advance', ...args]), true),
    walkStatuses: () => ({ abema: { instanceId: 'a0000000-0000-4000-8000-000000000001', status: { kind: 'allFailed' }, progress: 3 }, twitch: null }),
    routesStopping: () => true, routeCleanupUnconfirmed: () => true, bind: async (...args) => (calls.push(['bind', ...args]), 3), check: async (...args) => (calls.push(['check', ...args]), true),
    unbind: (...args) => { calls.push(['unbind', ...args]); }, release: prefix => { calls.push(['release', prefix]); },
    startup: async (key, instances, progress) => { calls.push(['startup', key, instances]); progress(instances[0].instanceId, { kind: 'waitingForRoute' }, false); return [{ instanceId: instances[0].instanceId, scope: 4 }]; },
    play: (owner, startup, feeds, sink) => { calls.push(['play', owner, startup, feeds]); sink(9).effects([{ kind: 'notice' }]); return 9; },
    event: (...args) => (calls.push(['event', ...args]), true), stopPlayback: (...args) => { calls.push(['stop', ...args]); }, kinds: ['socks5', 'wireguard'] };
  const sent = [];
  sender.send = (channel, value) => sent.push([channel, value]); sender.isDestroyed = () => false;
  const { ipc, handlers } = fakeIpc();
  installRouteIpc(ipc, windows, store, routes, core, loadModel);
  assert.deepEqual([...handlers.keys()].sort(), Object.values(ROUTE_CHANNELS).filter(name => ![ROUTE_CHANNELS.changed, ROUTE_CHANNELS.progress, ROUTE_CHANNELS.run].includes(name)).sort());
  const id = '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', instance = 'a0000000-0000-4000-8000-000000000001';
  const app = { sender, senderFrame: frame(`${APP_ENTRY}?x=1#routes`) };
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.list)(app), { ok: true, value: [] });
  assert.equal(await handlers.get(ROUTE_CHANNELS.add)(app, 'Name', 'http://127.0.0.1:9'), 'added');
  assert.equal(await handlers.get(ROUTE_CHANNELS.remove)(app, id), 'removed');
  const instances = [{ id: instance, service: 'abema', routes: [id, 'system'] }];
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.settings)(app, instances), { ok: true });
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.ready)(app, 'abema'), { ok: true });
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.kinds)(app), ['socks5', 'wireguard']);
  // Each provider's route, its latest walk for Connection, whether a
  // released route is still stopping, which holds Watch back, and whether a
  // stop was unconfirmed, which blocks playback until the app restarts.
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.current)(app), { abema: null, twitch: null,
    walks: { abema: { instanceId: 'a0000000-0000-4000-8000-000000000001', status: { kind: 'allFailed' }, progress: 3 }, twitch: null },
    stopping: true, cleanupUnconfirmed: true });
  assert.deepEqual(calls, [['list'], ['add', 'Name', 'http://127.0.0.1:9'], ['remove', id], ['settings', instances], ['ready', 'abema']]);
  calls.length = 0;
  // A failed read's evidence by provider and time only, and its walk on to the next route.
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.evidence)(app, 'twitch', 1700000000000),
    { ok: true, evidence: { failure: 'dns', phase: 'dns', localCancellation: false } });
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.advance)(app, instance, 'twitch', 1), { ok: true });
  assert.deepEqual(calls, [['evidence', 'twitch', 1700000000000], ['advance', instance, 'twitch', 1]]);
  calls.length = 0;
  // Bindings, Watch's startup and its run belong to the window that made them.
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.bind)(app, instance, 'twitch'), { ok: true, binding: 3 });
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.check)(app, 3), { ok: true });
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.unbind)(app, 3), { ok: true });
  const token = '4c5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.startup)(app, token, [{ instanceId: instance, service: 'abema' }]),
    { ok: true, progress: [{ startup: token, instanceId: instance, status: { kind: 'waitingForRoute' }, final: false }] });
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.play)(app, token, [{ feed: 0, instanceId: instance, service: 'abema' }]), { ok: true, run: 9 });
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.event)(app, 9, { kind: 'feedReady', feed: 0 }), { ok: true });
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.stop)(app, 9), { ok: true });
  assert.deepEqual(calls, [['bind', '7/', instance, 'twitch'], ['check', '7/', 3], ['unbind', '7/', 3],
    ['startup', `7/${token}`, [{ instanceId: instance, service: 'abema' }]], ['play', '7/', `7/${token}`, [{ feed: 0, instanceId: instance, service: 'abema' }]],
    ['event', '7/', 9, { kind: 'feedReady', feed: 0 }], ['stop', '7/', 9]]);
  assert.deepEqual(sent, [[ROUTE_CHANNELS.progress, { startup: token, instanceId: instance, status: { kind: 'waitingForRoute' }, final: false }],
    [ROUTE_CHANNELS.run, { run: 9, effects: [{ kind: 'notice' }] }]]);
  calls.length = 0;
  // A window's startups, runs and bindings end when its page navigates or
  // reloads, its renderer is gone, or it is destroyed; once registered, never twice.
  for (const event of ['did-navigate', 'render-process-gone', 'destroyed']) sender.emit(event);
  assert.deepEqual(calls, [['release', '7/'], ['release', '7/'], ['release', '7/']]);
  assert.equal(sender.listenerCount('did-navigate'), 1);
  calls.length = 0;
  const refused = [
    // Senders other than the app window's top frame at the app origin.
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false, [2, 5]) }],
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html') }],
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame(APP_ENTRY, false, [1, 2]) }],
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame(APP_ENTRY, true, [3, 3]) }],
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame('https://abema.tv/') }],
    // Other app pages (harness and developer pages) are not the app.
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame('tachiai://app/harness/index.html') }],
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame('tachiai://app/harness/pair.html') }],
    [ROUTE_CHANNELS.list, { sender, senderFrame: null }],
    [ROUTE_CHANNELS.list, { sender: { id: 8, mainFrame: { processId: 1, routingId: 1 } }, senderFrame: frame(APP_ENTRY) }],
    // Wrong arity, types or sizes.
    [ROUTE_CHANNELS.list, app, 'extra'], [ROUTE_CHANNELS.kinds, app, 'extra'],
    [ROUTE_CHANNELS.add, app, 'Name'], [ROUTE_CHANNELS.add, app, 'Name', 'x', 'extra'], [ROUTE_CHANNELS.add, app, ' Name', 'x'],
    [ROUTE_CHANNELS.add, app, 'Name', 'x'.repeat(8193)], [ROUTE_CHANNELS.add, app, 'Name', { toString: () => 'x' }],
    [ROUTE_CHANNELS.remove, app, 'id'], [ROUTE_CHANNELS.remove, app],
    [ROUTE_CHANNELS.ready, app, 'other'], [ROUTE_CHANNELS.ready, app, 'abema', id], [ROUTE_CHANNELS.ready, app],
    [ROUTE_CHANNELS.settings, app, [{ id: instance, service: 'abema', routes: ['direct'] }]], [ROUTE_CHANNELS.settings, app, instances, 'extra'],
    [ROUTE_CHANNELS.current, app, 'extra'], [ROUTE_CHANNELS.evidence, app, 'abema'], [ROUTE_CHANNELS.evidence, app, 'other', 1],
    [ROUTE_CHANNELS.evidence, app, 'abema', 'https://owned-abema.localhost/'], [ROUTE_CHANNELS.evidence, app, 'abema', 1.5],
    [ROUTE_CHANNELS.advance, app, instance, 'abema'], [ROUTE_CHANNELS.advance, app, 'x', 'abema', 1], [ROUTE_CHANNELS.advance, app, instance, 'abema', 0],
    [ROUTE_CHANNELS.bind, app, 'x', 'twitch'], [ROUTE_CHANNELS.bind, app, instance, 'other'],
    [ROUTE_CHANNELS.check, app, 0], [ROUTE_CHANNELS.check, app, '3'], [ROUTE_CHANNELS.unbind, app, -1],
    [ROUTE_CHANNELS.startup, app, 'token', [{ instanceId: instance, service: 'abema' }]], [ROUTE_CHANNELS.startup, app, token, []],
    [ROUTE_CHANNELS.cancel, app, 'token'], [ROUTE_CHANNELS.play, app, token, [{ feed: 3, instanceId: instance, service: 'abema' }]],
    [ROUTE_CHANNELS.event, app, 9, { kind: 'feedReady', feed: 0, extra: 1 }], [ROUTE_CHANNELS.event, app, 0, { kind: 'feedReady', feed: 0 }],
    [ROUTE_CHANNELS.stop, app, 'run'],
    [ROUTE_CHANNELS.event, { sender, senderFrame: frame('https://abema.tv/') }, 9, { kind: 'feedReady', feed: 0 }],
  ];
  for (const [channel, event, ...args] of refused) assert.throws(() => handlers.get(channel)(event, ...args), /Refused/, `${channel} ${args}`);
  assert.deepEqual(calls, []);
  assert.ok(!appFrameSender(undefined, true));
  assert.ok(!appFrameSender({ url: APP_ENTRY, origin: 'tachiai://app', top: true }, false));
});

// A real cipher stands in for safeStorage, so stored bytes are opaque.
function encryption(state = { available: true }) {
  const key = randomBytes(32);
  return { state, available: async () => state.available,
    encrypt: async text => { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), body]); },
    decrypt: async data => { const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)); decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'); } };
}

// RFC 7748 section 6.1 (Alice), the vector Android's X25519 test uses, and a
// throwaway pair from `wg genkey | tee private | wg pubkey`.
const PUBLIC_KEY_VECTORS = [
  ['dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo=', 'hSDwCYkwp1R0i33ctD73Wg2/Og0mOBr066SpjqqbTmo='],
  ['WLtrhYmFsE8J66M2FT2ByYKBWcvw5eEoxezihBKZaHc=', 'NykjbORXFNbxG2TNL74v2p8JAxmPOLlR1VG2H4s9pUY='],
];
const wireGuard = privateKey => `[Interface]\nPrivateKey = ${privateKey}\nAddress = 10.0.0.2/32\nDNS = 10.0.0.1\n\n` +
  '[Peer]\nPublicKey = 3p7bfXt9wbTTW2HC7OQ1Nz+DQ8hbeGdNrfx+FG+IK08=\nAllowedIPs = 0.0.0.0/0\nEndpoint = 203.0.113.1:51820\n';

test('a WireGuard route\'s public key is derived from its private key, as wg pubkey prints it', () => {
  const model = loadModel();
  for (const [privateKey, publicKey] of PUBLIC_KEY_VECTORS) assert.equal(parseAppRoute(model, wireGuard(privateKey)).publicKey, publicKey);
  assert.equal(parseAppRoute(model, 'socks5://proxy.example.test:1080').publicKey, null);
});

// Android's WireGuard admit rules apply to new imports in main too; stored
// profiles saved before them stay usable.
test('main admits a WireGuard import only with DNS routed through the peer, and restores older profiles', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-route-store-'));
  try {
    const crypto = encryption(), store = new RouteStore(directory, crypto, () => {});
    const unrouted = wireGuard(PUBLIC_KEY_VECTORS[0][0]).replace('AllowedIPs = 0.0.0.0/0', 'AllowedIPs = 192.0.2.0/24');
    assert.deepEqual(await store.add('Tunnel', unrouted), { ok: false, category: 'DNS' });
    const older = wireGuard(PUBLIC_KEY_VECTORS[0][0]).replace('DNS = 10.0.0.1\n', '');
    assert.deepEqual(await store.add('Tunnel', older), { ok: false, category: 'DNS' });
    await writeFile(join(directory, 'route-profiles.bin'), await crypto.encrypt(JSON.stringify({ schema: 1, entries: [
      { id: '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', name: 'Older', kind: 'wireguard', configuration: older }] })));
    const listed = await store.list();
    assert.deepEqual(listed.ok && listed.value.map(({ name, endpoint, publicKey }) => ({ name, endpoint, publicKey })),
      [{ name: 'Older', endpoint: '203.0.113.1:51820', publicKey: PUBLIC_KEY_VECTORS[0][1] }]);
    // It stays listed, but the model gives no values to run it with, as the
    // sidecar refused it before (#1499).
    assert.equal((await store.profile('0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60')).value.transport, null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('saved WireGuard summaries carry the public key and never the private key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-route-store-'));
  try {
    const store = new RouteStore(directory, encryption(), () => {});
    const [privateKey, publicKey] = PUBLIC_KEY_VECTORS[1];
    await store.add('Proxy', 'http://127.0.0.1:9');
    const added = await store.add('Tunnel', wireGuard(privateKey));
    assert.equal(added.ok, true);
    assert.deepEqual(added.value.map(({ id, ...rest }) => rest), [{ name: 'Proxy', kind: 'http-connect', endpoint: '127.0.0.1:9', publicKey: null },
      { name: 'Tunnel', kind: 'wireguard', endpoint: '203.0.113.1:51820', publicKey }]);
    const listed = await store.list();
    assert.deepEqual(listed, added);
    assert.ok(!JSON.stringify(listed).includes(privateKey));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the route store saves canonical profiles, encrypted, and returns summaries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-route-store-'));
  try {
    let changes = 0;
    const crypto = encryption(), store = new RouteStore(directory, crypto, () => changes++);
    assert.deepEqual(await store.list(), { ok: true, value: [] });
    const added = await store.add('Proxy', 'socks5://PRIVATE_user:PRIVATE_pass@PROXY.example.test:01080/');
    assert.equal(added.ok, true);
    assert.deepEqual(added.value.map(({ id, ...rest }) => rest), [{ name: 'Proxy', kind: 'socks5', endpoint: 'proxy.example.test:1080', publicKey: null }]);
    assert.ok(!JSON.stringify(added).includes('PRIVATE'));
    assert.equal(changes, 1);
    const raw = await readFile(join(directory, 'route-inventory.bin'));
    assert.ok(!raw.toString('latin1').includes('PRIVATE') && !raw.toString('latin1').includes('example'));
    // The private profile is the parser's canonical text, for main only.
    assert.deepEqual(await store.profile(added.value[0].id), { ok: true,
      value: { kind: 'socks5', configuration: 'socks5://PRIVATE_user:PRIVATE_pass@proxy.example.test:1080',
        transport: '{"host":"proxy.example.test","port":1080,"username":"PRIVATE_user","password":"PRIVATE_pass"}' } });
    assert.deepEqual(await store.profile('0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60'), { ok: false, category: 'MISSING' });
    assert.deepEqual(await store.add('Bad', 'https://proxy.example.test:443'), { ok: false, category: 'FORMAT' });
    // A kind this build does not run is not saved.
    const limited = new RouteStore(directory, crypto, () => {}, kind => kind !== 'wireguard' && kind !== 'socks5');
    assert.deepEqual(await limited.add('Other', 'socks5://PRIVATE_user:PRIVATE_pass@proxy.example.test:1080'), { ok: false, category: 'KIND' });
    assert.deepEqual(await store.add('', 'http://127.0.0.1:9'), { ok: false, category: 'NAME' });
    for (let index = 1; index < 8; index++) assert.equal((await store.add(`Route ${index}`, `http://127.0.0.1:${index}`)).ok, true);
    assert.deepEqual(await store.add('Ninth', 'http://127.0.0.1:9'), { ok: false, category: 'LIMIT' });
    assert.deepEqual(await store.remove('0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60'), { ok: false, category: 'MISSING' });
    const removed = await store.remove(added.value[0].id);
    assert.equal(removed.ok && removed.value.length, 7);
    // Reopened with the same key it reads back; tampering or a lost key fails closed.
    assert.equal((await new RouteStore(directory, crypto, () => {}).list()).value.length, 7);
    assert.deepEqual(await new RouteStore(directory, encryption(), () => {}).list(), { ok: false, category: 'STORAGE' });
    crypto.state.available = false;
    assert.deepEqual(await store.list(), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.add('Other', 'http://127.0.0.1:9'), { ok: false, category: 'STORAGE' });
    crypto.state.available = true;
    // A former profile only has to restore as its kind (Android); its
    // private profile is the restored canonical text.
    const stored = async configuration => { await rm(join(directory, 'route-inventory.bin'), { force: true });
      return crypto.encrypt(JSON.stringify({ schema: 1, entries: [
        { id: '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', name: 'Raw', kind: 'http-connect', configuration }] })); };
    await writeFile(join(directory, 'route-profiles.bin'), await stored('http://127.0.0.1:9 '));
    assert.deepEqual((await store.list()).value.map(({ id, ...rest }) => rest), [{ name: 'Raw', kind: 'http-connect', endpoint: '127.0.0.1:9', publicKey: null }]);
    assert.deepEqual(await store.profile('0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60'), { ok: true, value: { kind: 'http-connect', configuration: 'http://127.0.0.1:9',
      transport: '{"host":"127.0.0.1","port":9,"authorization":null}' } });
    await writeFile(join(directory, 'route-profiles.bin'), await stored('socks5://127.0.0.1:9'));
    assert.deepEqual(await store.list(), { ok: false, category: 'STORAGE' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// The former schema-1 file migrates once into the shared model's route
// inventory document (#991, core-data-model.md "Migration"), with no way back
// (Q5). former-route-profiles.json is the plaintext the store of 5d32f8d
// wrote for three routes (the credentials and keys are synthetic).
const FORMER_ROUTES = JSON.parse(readFileSync(new URL('./former-route-profiles.json', import.meta.url), 'utf8'));
test('a former route file migrates once into the model document, keeping every route and its configuration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-route-store-'));
  try {
    const crypto = encryption();
    await writeFile(join(directory, 'route-profiles.bin'), await crypto.encrypt(JSON.stringify(FORMER_ROUTES)));
    const store = new RouteStore(directory, crypto, () => {}), listed = await store.list();
    assert.deepEqual(listed.ok && listed.value.map(({ id, name, kind, endpoint }) => [id, name, kind, endpoint]), [
      [FORMER_ROUTES.entries[0].id, 'Japan proxy', 'socks5', 'proxy.example.test:1080'],
      [FORMER_ROUTES.entries[1].id, 'Office HTTP', 'http-connect', '127.0.0.1:9'],
      [FORMER_ROUTES.entries[2].id, 'Tunnel', 'wireguard', '203.0.113.1:51820']]);
    const inventory = await store.inventory();
    assert.deepEqual(inventory.ok && inventory.value.map(({ transport, ...entry }) => entry), FORMER_ROUTES.entries);
    // Each sidecar gets the model's values for its route (#1499).
    assert.deepEqual(inventory.value.map(({ transport }) => Object.keys(JSON.parse(transport))), [['host', 'port', 'username', 'password'],
      ['host', 'port', 'authorization'], ['privateKey', 'publicKey', 'presharedKey', 'endpointHost', 'endpointPort', 'addresses', 'dns', 'mtu',
        'allowedIps', 'persistentKeepalive']]);
    // The former file is gone; the document is what remains, and reads again.
    await assert.rejects(readFile(join(directory, 'route-profiles.bin')), { code: 'ENOENT' });
    assert.deepEqual(await new RouteStore(directory, crypto, () => {}).list(), listed);
    const document = JSON.parse(await crypto.decrypt(await readFile(join(directory, 'route-inventory.bin'))));
    assert.equal(document.format, 'tachiai-route-inventory');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a former route file the model refuses stays as it was, and the routes are unavailable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-route-store-'));
  try {
    const crypto = encryption(), refused = structuredClone(FORMER_ROUTES);
    refused.entries[1].id = refused.entries[0].id;
    const raw = await crypto.encrypt(JSON.stringify(refused));
    await writeFile(join(directory, 'route-profiles.bin'), raw);
    const store = new RouteStore(directory, crypto, () => {});
    assert.deepEqual(await store.list(), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.add('Another', 'http://127.0.0.1:9'), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await readFile(join(directory, 'route-profiles.bin')), raw);
    await assert.rejects(readFile(join(directory, 'route-inventory.bin')), { code: 'ENOENT' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a sidecar build reports only known kinds, once each, or none at all', () => {
  assert.deepEqual(parseRouteKinds('{"kinds":["http-connect","socks5","wireguard"]}\n'), ['http-connect', 'socks5', 'wireguard']);
  assert.deepEqual(parseRouteKinds('{"kinds":["openvpn","openconnect"]}'), ['openvpn', 'openconnect']);
  for (const text of ['', 'null', '[]', '{}', '{"kinds":"socks5"}', '{"kinds":["socks5","socks5"]}', '{"kinds":["telnet"]}',
    '{"kinds":["socks5"],"extra":1}', '{"kinds":[1]}', 'not json'])
    assert.deepEqual(parseRouteKinds(text), [], text);
});

// D6: the startup walk's attempt reads a saved route's own answer to a tunnel
// request; a feed's evidence is Chromium's error for the provider's request.
test('a route attempt reads the route\'s tunnel answer, and Chromium\'s refused tunnel is the route\'s connect failure', async () => {
  const { createServer } = await import('node:net');
  const { probeRoute, ROUTE_CANCELLED, ROUTE_REFUSED, ROUTE_TIMED_OUT } = await import('../dist/route-probe.js');
  const { loadCore } = await import('../dist/core.js');
  const answers = ['HTTP/1.1 200 Connection established\r\n\r\n', 'HTTP/1.1 502 Bad Gateway\r\n\r\n', 'close', 'silent'];
  const seen = [];
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', chunk => {
      seen.push(chunk.toString('latin1'));
      const answer = answers.shift();
      if (answer === 'close') socket.destroy(); else if (answer !== 'silent') socket.write(answer);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    assert.equal(await probeRoute(port, 'Basic dXNlcjpwYXNz', 'owned-twitch.localhost:443', 2000), undefined);
    assert.equal(seen[0], 'CONNECT owned-twitch.localhost:443 HTTP/1.1\r\nHost: owned-twitch.localhost:443\r\nProxy-Authorization: Basic dXNlcjpwYXNz\r\n\r\n');
    assert.deepEqual(await probeRoute(port, 'Basic x', 'owned-twitch.localhost:443', 2000), ROUTE_REFUSED);
    assert.deepEqual(await probeRoute(port, 'Basic x', 'owned-twitch.localhost:443', 2000), ROUTE_REFUSED);
    assert.deepEqual(await probeRoute(port, 'Basic x', 'owned-twitch.localhost:443', 200), ROUTE_TIMED_OUT);
    const controller = new AbortController(); controller.abort();
    assert.deepEqual(await probeRoute(port, 'Basic x', 'owned-twitch.localhost:443', 2000, controller.signal), ROUTE_CANCELLED);
  } finally { server.close(); }
  // Nothing listening is the route's connect failure too.
  assert.deepEqual(await probeRoute(port, 'Basic x', 'owned-twitch.localhost:443', 2000), ROUTE_REFUSED);
  // The walk moves on after a refused or timed-out tunnel, and stops on a cancellation.
  const core = loadCore(), retryable = evidence => core.startupRejectionRetryable({ reason: 'transport', transport: evidence });
  assert.deepEqual([ROUTE_REFUSED, ROUTE_TIMED_OUT, ROUTE_CANCELLED].map(retryable), [true, true, false]);
  // What Chromium reported for the dispatcher's and a route's refusals in
  // the Electron routing fixture (routes.spec.ts) is retryable route evidence.
  assert.deepEqual(core.chromiumTransportEvidence('net::ERR_TUNNEL_CONNECTION_FAILED'), ROUTE_REFUSED);
  assert.equal(core.routeTransportRetryable(core.chromiumTransportEvidence('net::ERR_TUNNEL_CONNECTION_FAILED')), true);
  // Main's own refusal is recorded by main as the route refusing; Chromium's
  // name for it is no evidence of its own.
  assert.equal(core.chromiumTransportEvidence('net::ERR_BLOCKED_BY_CLIENT'), null);
});
