import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  APP_ENTRY, ROUTE_PROVIDER_HOSTS, appFrameSender, parseSidecarRecord, routeAllowedHosts, routeCiphertextUsable,
  routeEncryptionUsable, routeHostMatches, routePacScript, routePacUrl, routeProviderOf, validRouteId, validRouteName, validRouteText,
} from '../dist/policy.js';
import { ROUTE_CHANNELS, installRouteIpc } from '../dist/route-ipc.js';
import { RouteStore } from '../dist/route-store.js';

const pac = assignments => {
  const context = vm.createContext({});
  vm.runInContext(routePacScript(assignments), context);
  return host => context.FindProxyForURL(`https://${host}/`, host);
};

const ABEMA_HOSTS = ['abema.tv', 'api.p-c3-e.abema-tv.com', 'api.abema.io', 'streaming-api-cf.p-c2-x.abema-tv.com',
  'license.p-c3-e.abema-tv.com', 'vod-abematv.akamaized.net', 'ds-vod-abematv.akamaized.net', 'image.p-c2-x.abema-tv.com'];
const TWITCH_HOSTS = ['id.twitch.tv', 'api.twitch.tv', 'gql.twitch.tv', 'usher.ttvnw.net', 'video-edge-1.abc.ttvnw.net', 'ttvnw.net',
  'static.twitchcdn.net', 'twitchcdn.net', 'dgeft87wbj63p.cloudfront.net', 'd1m7jfoe9zdc1j.cloudfront.net'];
const UNROUTED = ['example.com', 'www.twitch.tv', 'twitch.tv', 'auth.abema.tv', 'abema.tv.example', 'evilabema.tv', 'vod.abematv.akamaized.net',
  'a.b-abematv.akamaized.net', '-abematv.akamaized.net', 'evilttvnw.net', 'ttvnw.net.example', 'other.cloudfront.net', 'd123.cloudfront.net',
  'dx.dgeft87wbj63p.cloudfront.net', 'api.p-c3-e.abema-tv.com.example', '127.0.0.1', '192.0.2.1', 'localhost', ''];

test('the PAC script sends each routed provider only to its own sidecar, with no direct fallback', () => {
  const both = pac([{ provider: 'abema', port: 4001 }, { provider: 'twitch', port: 4002 }]);
  for (const host of ABEMA_HOSTS) assert.equal(both(host), 'PROXY 127.0.0.1:4001', host);
  for (const host of TWITCH_HOSTS) assert.equal(both(host), 'PROXY 127.0.0.1:4002', host);
  for (const host of UNROUTED) assert.equal(both(host), 'DIRECT', host);
  // Chromium passes the host as in the URL; case never moves it off the route.
  assert.equal(both('ABEMA.TV'), 'PROXY 127.0.0.1:4001');
  assert.equal(both('abema.tv.'), 'PROXY 127.0.0.1:4001');
  assert.equal(routeProviderOf('Usher.TTVNW.net.'), 'twitch');
  const abema = pac([{ provider: 'abema', port: 4001 }]);
  for (const host of TWITCH_HOSTS) assert.equal(abema(host), 'DIRECT', host);
  assert.equal(pac([])('abema.tv'), 'DIRECT');
  assert.ok(!routePacScript([{ provider: 'abema', port: 4001 }]).includes('DIRECT;'));
  assert.match(routePacUrl('x'), /^data:application\/x-ns-proxy-autoconfig;base64,/);
  for (const invalid of [[{ provider: 'abema', port: 0 }], [{ provider: 'abema', port: 65536 }], [{ provider: 'abema', port: 1.5 }],
    [{ provider: 'other', port: 1 }], [{ provider: 'abema', port: 1 }, { provider: 'abema', port: 2 }]])
    assert.throws(() => routePacScript(invalid), JSON.stringify(invalid));
});

test('host matching agrees between the main process, the PAC script and the sidecar grammar', () => {
  const both = pac([{ provider: 'abema', port: 4001 }, { provider: 'twitch', port: 4002 }]);
  for (const host of [...ABEMA_HOSTS, ...TWITCH_HOSTS, ...UNROUTED]) {
    const provider = routeProviderOf(host);
    assert.equal(both(host), provider ? `PROXY 127.0.0.1:${provider === 'abema' ? 4001 : 4002}` : 'DIRECT', host);
  }
  assert.ok(routeHostMatches('*.ttvnw.net', 'a.ttvnw.net'));
  assert.ok(!routeHostMatches('*.ttvnw.net', 'ttvnw.net'));
  assert.ok(!routeHostMatches('*.example.com', 'a.example.com'), 'only the sidecar suffix patterns are patterns');
});

test('provider host sets are the sidecar grammar, disjoint and within its limits', () => {
  const token = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+|\*\.(?:ttvnw|twitchcdn)\.net|\*\.abema-tv\.com|\*-abematv\.akamaized\.net|d\*\.cloudfront\.net)$/;
  for (const [provider, hosts] of Object.entries(ROUTE_PROVIDER_HOSTS)) {
    for (const host of hosts) assert.match(host, token, `${provider} ${host}`);
    const allowed = routeAllowedHosts(provider);
    assert.ok(allowed.length <= 4096 && allowed.split(',').length <= 64 && new Set(hosts).size === hosts.length);
  }
  for (const host of ABEMA_HOSTS) assert.equal(routeProviderOf(host), 'abema', host);
  for (const host of TWITCH_HOSTS) assert.equal(routeProviderOf(host), 'twitch', host);
});

test('sidecar records are accepted only in their exact shapes', () => {
  assert.deepEqual(parseSidecarRecord('{"phase":"starting"}'), { phase: 'starting' });
  assert.deepEqual(parseSidecarRecord('{"phase":"ready","port":4321}'), { phase: 'ready', port: 4321 });
  assert.deepEqual(parseSidecarRecord('{"phase":"closed","reason":"STOP","cleanup":"CONFIRMED"}'),
    { phase: 'closed', reason: 'STOP', cleanup: 'CONFIRMED' });
  for (const line of ['', 'null', '[]', '{}', 'starting', '{"phase":"ready"}', '{"phase":"ready","port":0}', '{"phase":"ready","port":65536}',
    '{"phase":"ready","port":"80"}', '{"phase":"ready","port":80,"extra":1}', '{"phase":"starting","port":1}',
    '{"phase":"closed","reason":"stop","cleanup":"CONFIRMED"}', '{"phase":"closed","reason":"STOP","cleanup":"MAYBE"}',
    '{"phase":"closed","reason":"STOP"}', `{"phase":"starting","x":"${'a'.repeat(300)}"}`])
    assert.equal(parseSidecarRecord(line), undefined, line);
});

test('arguments are bounded before main parses them', () => {
  assert.ok(validRouteName('Japan route'));
  for (const name of ['', ' x', 'x ', 'a'.repeat(49), 'a\u0000', 'a‮', 1, null]) assert.ok(!validRouteName(name), String(name));
  assert.ok(validRouteText('http://127.0.0.1:9') && validRouteText('é'.repeat(4096)));
  for (const text of ['x'.repeat(8193), 'é'.repeat(4097), '\ud800', 3, undefined]) assert.ok(!validRouteText(text), String(text).slice(0, 10));
  assert.ok(validRouteId('0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60'));
  for (const id of ['', '../x', '0B5F9D0E-7A3C-4D5E-8F6A-1B2C3D4E5F60', 7]) assert.ok(!validRouteId(id), String(id));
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
  const sender = { id: 7, mainFrame: { processId: 1, routingId: 1 } }, windows = new Set([sender]);
  const calls = [];
  const store = { list: async () => (calls.push(['list']), { ok: true, value: [] }), add: async (...args) => (calls.push(['add', ...args]), 'added'),
    remove: async id => (calls.push(['remove', id]), 'removed') };
  const sessions = { start: async (...args) => (calls.push(['start', ...args]), 'f1b7d8c2-4a7e-4f4b-9c1d-2e3f4a5b6c7d'), stop: async (...args) => (calls.push(['stop', ...args]), true) };
  const { ipc, handlers } = fakeIpc();
  installRouteIpc(ipc, windows, store, sessions);
  assert.deepEqual([...handlers.keys()].sort(), Object.values(ROUTE_CHANNELS).filter(name => name !== ROUTE_CHANNELS.changed).sort());
  const id = '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
  const app = { sender, senderFrame: frame(APP_ENTRY) };
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.list)(app), { ok: true, value: [] });
  assert.equal(await handlers.get(ROUTE_CHANNELS.add)(app, 'Name', 'http://127.0.0.1:9'), 'added');
  assert.equal(await handlers.get(ROUTE_CHANNELS.remove)(app, id), 'removed');
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.start)(app, 'abema', id), { ok: true, token: 'f1b7d8c2-4a7e-4f4b-9c1d-2e3f4a5b6c7d' });
  assert.deepEqual(await handlers.get(ROUTE_CHANNELS.stop)(app, id), { ok: true });
  assert.deepEqual(calls, [['list'], ['add', 'Name', 'http://127.0.0.1:9'], ['remove', id], ['start', 7, 'abema', id], ['stop', 7, id]]);
  calls.length = 0;
  const refused = [
    // Senders other than the app window's top frame at the app origin.
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false, [2, 5]) }],
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html') }],
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame(APP_ENTRY, false, [1, 2]) }],
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame(APP_ENTRY, true, [3, 3]) }],
    [ROUTE_CHANNELS.list, { sender, senderFrame: frame('https://abema.tv/') }],
    [ROUTE_CHANNELS.list, { sender, senderFrame: null }],
    [ROUTE_CHANNELS.list, { sender: { id: 8, mainFrame: { processId: 1, routingId: 1 } }, senderFrame: frame(APP_ENTRY) }],
    // Wrong arity, types or sizes.
    [ROUTE_CHANNELS.list, app, 'extra'],
    [ROUTE_CHANNELS.add, app, 'Name'], [ROUTE_CHANNELS.add, app, 'Name', 'x', 'extra'], [ROUTE_CHANNELS.add, app, ' Name', 'x'],
    [ROUTE_CHANNELS.add, app, 'Name', 'x'.repeat(8193)], [ROUTE_CHANNELS.add, app, 'Name', { toString: () => 'x' }],
    [ROUTE_CHANNELS.remove, app, 'id'], [ROUTE_CHANNELS.remove, app],
    [ROUTE_CHANNELS.start, app, 'other', id], [ROUTE_CHANNELS.start, app, 'abema', 'system'], [ROUTE_CHANNELS.start, app, 'abema'],
    [ROUTE_CHANNELS.stop, app, 'token'],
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

test('the route store keeps only canonical profiles, encrypted, and returns summaries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-route-store-'));
  try {
    let changes = 0;
    const crypto = encryption(), store = new RouteStore(directory, crypto, () => changes++);
    assert.deepEqual(await store.list(), { ok: true, value: [] });
    const added = await store.add('Proxy', 'socks5://PRIVATE_user:PRIVATE_pass@PROXY.example.test:01080/');
    assert.equal(added.ok, true);
    assert.deepEqual(added.value.map(({ id, ...rest }) => rest), [{ name: 'Proxy', kind: 'socks5', endpoint: 'proxy.example.test:1080' }]);
    assert.ok(!JSON.stringify(added).includes('PRIVATE'));
    assert.equal(changes, 1);
    const raw = await readFile(join(directory, 'route-profiles.bin'));
    assert.ok(!raw.toString('latin1').includes('PRIVATE') && !raw.toString('latin1').includes('example'));
    // The private profile is the parser's canonical text, for main only.
    assert.deepEqual(await store.profile(added.value[0].id), { ok: true,
      value: { kind: 'socks5', configuration: 'socks5://PRIVATE_user:PRIVATE_pass@proxy.example.test:1080' } });
    assert.deepEqual(await store.profile('0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60'), { ok: false, category: 'MISSING' });
    assert.deepEqual(await store.add('Bad', 'https://proxy.example.test:443'), { ok: false, category: 'FORMAT' });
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
    await writeFile(join(directory, 'route-profiles.bin'), await crypto.encrypt(JSON.stringify({ schema: 1, entries: [
      { id: '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', name: 'Raw', kind: 'http-connect', configuration: 'http://127.0.0.1:9 ' }] })));
    assert.deepEqual(await store.list(), { ok: false, category: 'STORAGE' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
