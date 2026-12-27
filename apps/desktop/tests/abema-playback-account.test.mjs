// Desktop ABEMA playback with the saved account (#1856): what main hands the
// page for a feed, and when a feed's lease ends. Synthetic tokens only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AbemaPlaybackAccounts } from '../dist/abema-playback-account.js';
import { loadCore } from '../dist/core.js';
import { ABEMA_PLAYBACK_CHANNELS, installAbemaPlaybackIpc } from '../dist/abema-playback-ipc.js';
import { APP_ENTRY } from '../dist/policy.js';

const core = loadCore();
const NOW = 1_800_000_000_000;
const USER = 'user_1-A';
const INSTANCE = '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
const segment = value => Buffer.from(JSON.stringify(value)).toString('base64url');
// A synthetic unsigned JWT; nothing here is a real token.
const token = (extra = {}) => `${segment({ alg: 'none' })}.${segment({ sub: USER, exp: NOW / 1000 + 3600, dev: 'device-1', ...extra })}.c2lnbmF0dXJl`;
const record = (bearer = token(), generation = 1) => ({ userId: USER, bearer, expiresAtMs: NOW + 3_600_000, acceptedAtMs: NOW - 1000, generation });
const plans = JSON.parse(readFileSync(new URL('../../../conformance/provider/abema/account-slot-plan.json', import.meta.url)));
const slotCase = name => plans.cases.find(entry => entry.name === name).input;

function fixture({ saved = record(), replies = {}, follows } = {}) {
  const state = { saved, requests: [], ended: [], timers: [], now: NOW, elapsed: 1000 };
  const host = {
    read: async () => { if (state.saved === 'unreadable') throw Error('unreadable'); return state.saved; },
    follows: follows ?? ((_id, held, current) => held.bearer === current.bearer && held.generation === current.generation),
    readiness: async () => 'ready',
    request: async (_id, url, bearer) => {
      const path = new URL(url).pathname;
      state.requests.push({ path, bearer });
      const reply = replies[path] ?? (path.endsWith('/email') ? { status: 200, body: '{"email":"a@example.com"}' } :
        path === `/v1/users/${USER}` ? { status: 200, body: `{"profile":{"userId":"${USER}"}}` } :
        path === '/v1/media/token' ? { status: 200, body: '{"token":"media-token-1"}' } : { status: 404 });
      if (reply === 'fail') throw Error('network');
      return reply;
    },
  };
  const clock = { now: () => state.now, elapsed: () => state.elapsed,
    setInterval: (run, ms) => { state.timers.push({ run, ms }); return state.timers.length; }, clearInterval: () => {} };
  const accounts = new AbemaPlaybackAccounts(host, core, () => {}, clock);
  const acquire = () => accounts.acquire(INSTANCE, 'en', 'Asia/Tokyo', new AbortController().signal, lease => state.ended.push(lease));
  return { accounts, state, acquire };
}

test('without a saved account a feed plays as a guest and nothing is requested', async () => {
  const { state, acquire } = fixture({ saved: null });
  assert.deepEqual(await acquire(), { kind: 'guest' });
  assert.deepEqual(state.requests, []);
});

test('a saved account is checked, and the page gets only a lease, the user, the bearer\'s device and the media token', async () => {
  const { accounts, state, acquire } = fixture();
  const answer = await acquire();
  assert.equal(answer.kind, 'account');
  assert.deepEqual(Object.keys(answer).sort(), ['deviceId', 'kind', 'lease', 'mediaToken', 'userId']);
  assert.deepEqual([answer.userId, answer.deviceId, answer.mediaToken], [USER, 'device-1', 'media-token-1']);
  assert.ok(!JSON.stringify(answer).includes(state.saved.bearer));
  // Android's order: the profile, its email registration, then the media token, each with the bearer.
  assert.deepEqual(state.requests.map(request => request.path), [`/v1/users/${USER}`, `/v1/users/${USER}/email`, '/v1/media/token']);
  assert.ok(state.requests.every(request => request.bearer === state.saved.bearer));
  // Main checks the lease at the core's authorization cadence.
  assert.equal(state.timers[0].ms, core.playbackLimits().authorizationPollMs);
  assert.equal(accounts.current(answer.lease), true);
  assert.equal(accounts.release(answer.lease), true);
  assert.equal(accounts.current(answer.lease), false);
  await assert.rejects(accounts.program(answer.lease, 'episode-1'));
});

test('a failed account fails the feed and never plays as a guest', async () => {
  for (const [replies, failure] of [[{ [`/v1/users/${USER}`]: { status: 401 } }, 'refused'],
    [{ [`/v1/users/${USER}`]: { status: 200, body: '{"profile":{"userId":"someone_else"}}' } }, 'refused'],
    [{ [`/v1/users/${USER}/email`]: { status: 200, body: '{"email":null}' } }, 'refused'],
    [{ [`/v1/users/${USER}`]: 'fail' }, 'temporary']]) {
    const { acquire } = fixture({ replies });
    assert.deepEqual(await acquire(), { kind: 'failed', failure }, JSON.stringify(replies));
  }
  // An expired account fails as expired without a request; an unreadable record is a storage failure.
  const expired = fixture({ saved: { ...record(), expiresAtMs: NOW - 1 } });
  assert.equal((await expired.acquire()).kind, 'failed');
  assert.deepEqual(expired.state.requests, []);
  const unreadable = fixture({ saved: 'unreadable' });
  assert.equal((await unreadable.acquire()).kind, 'failed');
});

test('Forget, another sign-in or the expiry ends the lease; a renewal of the same account keeps it', async () => {
  const { accounts, state, acquire } = fixture({ follows: (_id, held, current) => current.userId === held.userId && current.generation >= held.generation });
  const { lease } = await acquire();
  // A renewal's successor keeps the feed playing.
  state.saved = record(token(), 2);
  await accounts.checkAll();
  assert.deepEqual(state.ended, []);
  // Forget ends it.
  state.saved = null;
  await accounts.checkAll();
  assert.deepEqual(state.ended, [lease]);
  assert.equal(accounts.current(lease), false);
  // Its expiry ends another.
  state.saved = record();
  const second = await acquire();
  state.now = NOW + 3_600_000;
  await accounts.checkAll();
  assert.deepEqual(state.ended, [lease, second.lease]);
});

test('an episode\'s program is read with the bearer for the page\'s rules', async () => {
  const { accounts, state, acquire } = fixture({ replies: { '/v1/video/programs/episode-1': { status: 200, body: '{"id":"episode-1"}' } } });
  const { lease } = await acquire();
  assert.deepEqual(await accounts.program(lease, 'episode-1'), { ok: true, body: '{"id":"episode-1"}' });
  assert.deepEqual(state.requests.at(-1), { path: '/v1/video/programs/episode-1', bearer: state.saved.bearer });
  assert.deepEqual(await accounts.program(lease, 'missing'), { ok: false, status: 404 });
  await assert.rejects(accounts.program(lease, '../x'));
});

test('a broadcast slot reads the profile again for its subscriptions, then is planned by the core', async () => {
  for (const [name, expected] of [["an ended slot's Free catch-up", { ok: true, plan: { kind: 'catchUp',
    playlists: { dash: 'https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd', yospace: null }, expiresAtMs: 1_800_003_600_000 } }],
  ['an airing slot plays its channel', { ok: true, plan: { kind: 'linear' } }],
  ['a future slot waits for its start', { ok: false, refusal: { kind: 'notStarted', startMs: 1_800_000_060_000 } }],
  ['a closed Free window', { ok: false, refusal: { kind: 'windowClosed' } }]]) {
    const input = slotCase(name);
    const { accounts, state, acquire } = fixture({ replies: { [`/v1/media/slots/${input.slotId}`]: { status: 200, body: input.bodyText } } });
    const { lease } = await acquire();
    state.requests.length = 0;
    assert.deepEqual(await accounts.slot(lease, input.channelId, input.slotId), expected, name);
    assert.deepEqual(state.requests.map(request => request.path), [`/v1/users/${USER}`, `/v1/media/slots/${input.slotId}`], name);
    // A lease holds one planned slot.
    if (expected.ok) await assert.rejects(accounts.slot(lease, input.channelId, input.slotId));
  }
  // A refused profile fails the slot as not verified, never as a guest.
  const input = slotCase('an airing slot plays its channel'), replies = {};
  const { accounts, acquire } = fixture({ replies });
  const { lease } = await acquire();
  replies[`/v1/users/${USER}`] = { status: 401 };
  assert.deepEqual(await accounts.slot(lease, input.channelId, input.slotId), { ok: false, failure: 'notVerified' });
});

test('the bridge answers only the app page with exactly its arguments, and never with the bearer', async () => {
  const { accounts, state } = fixture();
  const listeners = new Map(), sent = [];
  const sender = { id: 7, mainFrame: { processId: 1, routingId: 1 }, isDestroyed: () => false, send: (...args) => sent.push(args),
    once: (name, listener) => listeners.set(name, listener) };
  const handlers = new Map();
  installAbemaPlaybackIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, new Set([sender]), accounts);
  const app = { sender, senderFrame: { url: APP_ENTRY, origin: 'tachiai://app', parent: null, processId: 1, routingId: 1 } };
  const provider = { sender, senderFrame: { url: 'tachiai://abema/abema-app-player.html', origin: 'tachiai://abema', parent: {}, processId: 1, routingId: 2 } };
  const acquire = handlers.get(ABEMA_PLAYBACK_CHANNELS.acquire);
  await assert.rejects(acquire(provider, INSTANCE, 'en', 'Asia/Tokyo'));
  await assert.rejects(acquire(app, INSTANCE, 'en'));
  await assert.rejects(acquire(app, 'not-an-instance', 'en', 'Asia/Tokyo'));
  await assert.rejects(acquire(app, INSTANCE, 'en us', 'Asia/Tokyo'));
  const answer = await acquire(app, INSTANCE, 'en', 'Asia/Tokyo');
  assert.equal(answer.kind, 'account');
  assert.ok(!JSON.stringify(answer).includes(state.saved.bearer));
  assert.throws(() => handlers.get(ABEMA_PLAYBACK_CHANNELS.program)(app, 'not-a-lease', 'episode-1'));
  assert.throws(() => handlers.get(ABEMA_PLAYBACK_CHANNELS.slot)(app, answer.lease, 'abema-news', 'a/b'));
  // Forget ends the lease, which the page is told by its handle only.
  state.saved = null;
  await accounts.checkAll();
  assert.deepEqual(sent, [[ABEMA_PLAYBACK_CHANNELS.ended, answer.lease]]);
  // A page that reloads drops its leases.
  state.saved = record();
  const second = await acquire(app, INSTANCE, 'en', 'Asia/Tokyo');
  listeners.get('did-navigate')();
  assert.equal(accounts.current(second.lease), false);
  // A lease still being made when the page went away is released, never handed over.
  listeners.clear();
  const pending = acquire(app, INSTANCE, 'en', 'Asia/Tokyo');
  listeners.get('did-navigate')();
  await assert.rejects(pending);
  assert.deepEqual(accounts['leases'].size, 0);
  // Readiness takes the page's token; a renewal sends only that token.
  const check = randomUUID();
  assert.deepEqual(await handlers.get(ABEMA_PLAYBACK_CHANNELS.readiness)(app, INSTANCE, check), { readiness: 'ready' });
  await assert.rejects(handlers.get(ABEMA_PLAYBACK_CHANNELS.readiness)(provider, INSTANCE, check));
});

test('a stopped readiness check answers at once while a renewal goes on', async () => {
  const { accounts } = fixture();
  accounts['host'].readiness = () => new Promise(() => {});
  const stop = new AbortController();
  const answer = accounts.readiness(INSTANCE, stop.signal, () => {});
  stop.abort();
  assert.equal(await answer, 'temporaryFailure');
});

test('a lease check that cannot decide ends the lease', async () => {
  const { accounts, state, acquire } = fixture();
  const { lease } = await acquire();
  accounts['host'].follows = () => { throw Error('broken'); };
  await accounts.checkAll();
  assert.deepEqual(state.ended, [lease]);
});
