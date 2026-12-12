const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const assets = path.resolve(__dirname, '../../apps/android/app/src/main/assets/abema');
// The host puts the shared core's one-request limit in place of its token
// (AbemaHelperScripts.kt, #1258); its conformance vector states the value.
const requestMs = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../conformance/provider/abema/request-limits.json'), 'utf8'))
  .cases[0].expected.requestMs;
const source = fs.readFileSync(path.join(assets, 'native-bootstrap.js'), 'utf8').replaceAll('__ABEMA_REQUEST_MS__', String(requestMs));
const nonce = '1234567890abcdef1234567890abcdef';
// The provider app version Kotlin hands the page from the shared core (#1374).
const appVersion = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../providers/abema/bundles.json'), 'utf8')).appVersion;
// The request URLs Kotlin builds with the shared core and hands the page (#1374).
const urls = {
  channels: 'https://api.abema.io/v1/channels',
  region: 'https://abema.tv/now-on-air/abema-news',
  slot: id => 'https://api.p-c3-e.abema-tv.com/v1/media/slots/' + id + '?include=payperview',
  program: (id, configured) => configured ? 'https://api.p-c3-e.abema-tv.com/v1/video/programs/' + id :
    'https://api.abema.io/v1/video/programs/394-72_s10_p8529',
  gateway: arin => 'https://streaming-api-cf.p-c2-x.abema-tv.com/v1/playbackResources/' + arin,
  mediaToken: (language, timeZone) => 'https://api.p-c3-e.abema-tv.com/v1/media/token?' + new URLSearchParams({
    osName: 'pc', osVersion: '1.0.0', osLang: language, osTimezone: timeZone, appVersion }),
  modernChannels: (division, dtid) => {
    const query = new URLSearchParams();
    if (division) query.set('division', '1');
    if (dtid !== null) query.set('dtid', dtid);
    return 'https://api.p-c3-e.abema-tv.com/v1/channels' + (String(query) ? '?' + query : '');
  },
  license: (token, cid, ct) => 'https://license.p-c3-e.abema-tv.com/abematv-dash?' + new URLSearchParams({ t: token, cid, ct }),
};
// The account Kotlin hands the page: a Chase candidate without its
// authorities, which Kotlin claims itself (#1374).
const pageAccount = account => {
  if (!account?.slotChase) return account;
  const { authorityIds, ...chase } = account.slotChase;
  return { ...account, slotChase: chase };
};
const name = '__tachiaiNative_' + nonce;
// Entirely synthetic protocol fixtures, never provider responses or credentials.
const kid = 'AAAAAAAAAAAAAAAAAAAAAA';
const syntheticKey = 'BBBBBBBBBBBBBBBBBBBBBB';
const challenge = Buffer.from(JSON.stringify({ kids: [kid], type: 'temporary' })).toString('base64');
const fixtureNow = 1800000000000;
const futureSeconds = fixtureNow / 1000 + 600;
const freeProgram = (id = '394-72_s10_p8529') => ({
  id, playback: { arin: 'TEST_ARIN' },
  label: { free: true }, mediaStatus: { drm: true, downloadOnlyDrm: false },
  freeEndAt: futureSeconds, endAt: futureSeconds,
  partnerContentViewingAuthorities: [],
  terms: [{ onDemandType: 3, endAt: futureSeconds }],
});
const liveChannel = () => ({ id: 'abema-news', viewingOpened: true,
  playback: { dash: 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd' },
  status: { drm: true } });
const configuredLinearChannel = id => ({ id, viewingOpened: true,
  playback: { dash: `https://linear-abematv.akamaized.net/channel/${id}/manifest.mpd` }, status: { drm: false } });
const freeSlot = (channelId = 'sumo', id = 'fixture-slot') => ({
  id, channelId, title: 'Synthetic broadcast', startAt: fixtureNow / 1000 - 600,
  endAt: fixtureNow / 1000 - 300, timeshiftEndAt: futureSeconds,
  flags: { timeshift: true, timeshiftFree: true }, mark: {},
  broadcastRegionPolicies: { timeshift: 1 },
  playback: { dash: `https://ds-vod-abematv.akamaized.net/occurrence/${id}/manifest.mpd` },
});
const slotRegion = overrides => '<script>window.__CLIENT_REGION__=' + JSON.stringify({
  isAllowed: true, status: false, isoCountryCode: 'JP', divisionCode: 0,
  cdnURL: 'https://ds-glb-linear-abematv.akamaized.net/region', ...overrides,
}) + ';</script>';
const replayStream = (overrides = {}) => ({ streamingTechnology: 'FIXTURE_DASH',
  drm: { systemId: 'FIXTURE_CUSTOM' }, rawKey: false,
  manifestChain: [{ url: 'https://linear-abematv.akamaized.net/synthetic-replay/manifest.mpd',
    adInsertion: { mode: 0 } }], ...overrides });
const savedAccount = () => ({ userId: 'ACCOUNT_USER', bearer: 'ACCOUNT_BEARER',
  deviceId: 'ACCOUNT_DEVICE', expiresAtMs: fixtureNow + 600000 });
const slotPremiumAccount = (expiresAtMs = fixtureNow + 300000) => ({ ...savedAccount(),
  slotPremium: { channelId: 'sumo', slotId: 'fixture-slot', expiresAtMs } });
const slotChaseAccount = (expiresAtMs = fixtureNow + 300000, authorityIds = ['CHASE_AUTHORITY']) => ({ ...savedAccount(),
  slotChase: { channelId: 'sumo', slotId: 'fixture-slot', expiresAtMs, authorityIds } });
const chaseSlot = () => ({ ...freeSlot(), endAt: futureSeconds,
  flags: { chasePlay: true }, timeshiftFreeEndAt: futureSeconds,
  broadcastRegionPolicies: { linear: 1, timeshift: 1 }, chasePlayFeatureAuthorityIds: ['CHASE_AUTHORITY'],
  chasePlayback: { dash: 'https://ds-vod-abematv.akamaized.net/growing/fixture-slot/manifest.mpd' } });
const continuousSlotOptions = extra => ({ configuredSlot: true, continuousSlotPlayback: true,
  account: savedAccount(), forbidGuest: true,
  slot: { id: 'fixture-slot', channelId: 'sumo', startAt: fixtureNow / 1000 - 600,
    endAt: fixtureNow / 1000 + 1, flags: {}, broadcastRegionPolicies: { linear: 1 } },
  channels: { channels: [configuredLinearChannel('sumo')] }, ...extra });

const availability = value => {
  const text = value.evaluate(`window['${name}'].playbackAvailability()`);
  return text === null ? null : JSON.parse(text);
};

test('configured replay publishes its earliest free or advertising term expiry without a five-minute minimum', async () => {
  const id = 'fixture-episode';
  for (const earliest of ['free', 'term']) {
    const program = { ...freeProgram(id), endAt: fixtureNow / 1000 - 1,
      freeEndAt: fixtureNow / 1000 + (earliest === 'free' ? 1 : 3),
      terms: [{ onDemandType: 3, endAt: fixtureNow / 1000 + 2 },
        { onDemandType: 3, endAt: fixtureNow / 1000 + 4 }] };
    const options = { program };
    const value = fixture(options); value.start(true, id); await waitFor(value, 'READY');
    const source = JSON.parse(value.evaluate(`window['${name}'].sourceBinding()`));
    assert.deepEqual(Object.keys(source), ['episodeId', 'uri']);
    assert.deepEqual(availability(value), { uri: source.uri,
      expiresAtMs: fixtureNow + (earliest === 'free' ? 1000 : 2000) });
    options.nowMs = availability(value).expiresAtMs;
    assert.equal(availability(value), null);
    options.nowMs = fixtureNow;
    assert.equal(availability(value), null); assert.equal(value.begin(challenge), 'REFUSED');
  }
});

test('historical replay availability includes its separately validated content end and rejects wall rollback', async () => {
  const options = { program: { ...freeProgram(), endAt: fixtureNow / 1000 + 1 } };
  const value = fixture(options); value.start(true); await waitFor(value, 'READY');
  assert.equal(availability(value).expiresAtMs, fixtureNow + 1000);
  options.nowMs = fixtureNow + 500;
  assert.ok(availability(value));
  options.nowMs = fixtureNow + 499;
  assert.equal(availability(value), null);
  options.nowMs = fixtureNow + 501;
  assert.equal(availability(value), null);
});

test('ended Free and Premium slots publish only their active provider windows', async () => {
  for (const premium of [false, true]) {
    const slot = { ...freeSlot(), timeshiftEndAt: fixtureNow / 1000 + 3,
      timeshiftFreeEndAt: fixtureNow / 1000 + (premium ? -1 : 1) };
    if (premium) slot.flags.timeshiftFree = false;
    const options = { configuredSlot: true, slot,
      account: premium ? slotPremiumAccount(fixtureNow + 2000) : savedAccount() };
    const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
    const binding = JSON.parse(value.evaluate(`window['${name}'].slotBinding()`));
    assert.deepEqual(availability(value), { uri: binding.uri, expiresAtMs: fixtureNow + (premium ? 2000 : 1000) });
    options.nowMs = fixtureNow + (premium ? 2000 : 1000);
    assert.equal(availability(value), null);
  }
});

test('Chase availability uses the active free or Premium window and its current authority lifetime', async () => {
  for (const premium of [false, true]) {
    const slot = { ...chaseSlot(), timeshiftEndAt: fixtureNow / 1000 + 1,
      timeshiftFreeEndAt: fixtureNow / 1000 + 2 };
    const account = { ...slotChaseAccount(fixtureNow + (premium ? 4000 : 500)),
      ...(premium ? { slotPremium: slotPremiumAccount(fixtureNow + 3000).slotPremium } : {}) };
    const options = { configuredSlot: true, slot, account };
    const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
    assert.equal(availability(value).expiresAtMs, fixtureNow + (premium ? 1000 : 500));
    options.nowMs = fixtureNow + (premium ? 1000 : 500);
    assert.equal(availability(value), null);
  }
});

// The native account lease enforces account expiry and follows a same-account
// renewal, so the selected playback window does not end at the grant's expiry.
test('continuing linear availability ignores old occurrence, unused rights and account expiry', async () => {
  const options = continuousSlotOptions({ account: { ...slotPremiumAccount(fixtureNow + 500),
    slotChase: slotChaseAccount(fixtureNow + 500).slotChase } });
  const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
  options.nowMs = fixtureNow + 2000;
  const bound = availability(value);
  assert.equal(bound.expiresAtMs, null);
  assert.equal(bound.uri, JSON.parse(value.evaluate(`window['${name}'].slotBinding()`)).uri);
});

test('guest channels publish explicit null availability and takeover or stop cannot reuse the projection', async () => {
  for (const linear of [false, true]) {
    const value = fixture(linear ? continuousSlotOptions({ account: undefined, forbidGuest: false }) : {});
    if (linear) value.startSlot('sumo/fixture-slot'); else value.start();
    assert.equal(availability(value), null);
    await waitFor(value, 'READY');
    const bound = availability(value);
    assert.deepEqual(Object.keys(bound), ['uri', 'expiresAtMs']);
    assert.equal(bound.expiresAtMs, null);
    assert.equal(bound.uri, value.evaluate(`window['${name}'].selectedSource()`));
    assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
    assert.ok(value.take()); assert.equal(availability(value), null);
  }
  const stopped = fixture(); stopped.start(); await waitFor(stopped, 'READY'); stopped.stop();
  assert.equal(availability(stopped), null);
});

test('ongoing selected broadcast opens modern continuous channel without Chase metadata and binds channel license', async () => {
  const channel = configuredLinearChannel('sumo'); delete channel.viewingOpened;
  const options = continuousSlotOptions({ channels: { channels: [channel] } });
  const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
  assert.deepEqual(value.requests.map(({ uri }) => uri.pathname), ['/v1/media/token', '/now-on-air/abema-news',
    '/v1/media/slots/fixture-slot', '/v1/media/deviceTypeId', '/v1/channels']);
  assert.equal(value.requests[4].uri.origin, 'https://api.p-c3-e.abema-tv.com');
  assert.equal(value.requests[4].request.headers, undefined);
  assert.equal(new Headers(value.requests[3].request.headers).get('Authorization'), 'bearer ACCOUNT_BEARER');
  const binding = JSON.parse(value.evaluate(`window['${name}'].slotBinding()`));
  assert.deepEqual(Object.keys(binding), ['channelId', 'slotId', 'uri', 'linear']);
  assert.equal(binding.channelId, 'sumo'); assert.equal(binding.slotId, 'fixture-slot'); assert.equal(binding.linear, true);
  assert.equal(new URL(binding.uri).pathname, '/channel/sumo/manifest.mpd');
  assert.equal(new URL(binding.uri).searchParams.get('dtid'), 'SYNTHETIC_DEVICE');
  assert.equal(value.evaluate('observed.legacy[0].sourceParam.contentId'), 'sumo');
  options.nowMs = fixtureNow + 2000;
  assert.equal(value.evaluate(`window['${name}'].slotBinding()`), JSON.stringify(binding));
  assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
  const license = value.requests.at(-1);
  assert.equal(license.uri.pathname, '/abematv-dash');
  assert.equal(license.uri.searchParams.get('ct'), 'channel'); assert.equal(license.uri.searchParams.get('cid'), 'sumo');
  assert.equal(license.uri.searchParams.get('t'), 'TEST_MEDIA');
  assert.equal(value.evaluate('observed.operation[0].user'), 'ACCOUNT_USER');
  assert.ok(value.take()); assert.equal(value.evaluate('localStorage.length + sessionStorage.length'), 0);
  assert.equal(value.persistentStorageTouches(), 0);
});

test('a future slot reports only its start, for waiting, and still refuses playback', async () => {
  const start = fixtureNow / 1000 + 600;
  for (const continuous of [true, false]) {
    const options = continuousSlotOptions({ continuousSlotPlayback: continuous });
    options.slot.startAt = start; options.slot.endAt = start + 3600;
    const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
    const metadata = value.metadata();
    assert.equal(metadata.phase, 'SLOT_NOT_STARTED'); assert.equal(metadata.startAt, start);
    assert.equal(metadata.failure, 'UNKNOWN'); assert.equal(metadata.http, 200);
    assert.deepEqual(Object.keys(metadata).sort(), ['failure', 'http', 'lastModule', 'modules', 'phase', 'startAt']);
    assert.equal(value.requests.some(({ uri }) => ['/v1/channels', '/v1/media/deviceTypeId'].includes(uri.pathname)), false);
    assert.equal(value.begin(challenge), 'REFUSED');
  }
  // A malformed (fractional) start is refused before the waiting check and carries no start.
  const options = continuousSlotOptions(); options.slot.startAt = fixtureNow / 1000 + 0.5;
  const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
  assert.notEqual(value.metadata().phase, 'SLOT_NOT_STARTED');
  assert.equal('startAt' in value.metadata(), false);
});

test('genuine guest continuous slot keeps legacy channel preparation without modern device or account fallback', async () => {
  const value = fixture(continuousSlotOptions({ account: undefined, forbidGuest: false }));
  value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
  assert.equal(value.requests[0].uri.pathname, '/api/auth/login/guest');
  const channels = value.requests.find(({ uri }) => uri.pathname === '/v1/channels');
  assert.equal(channels.uri.origin, 'https://api.abema.io');
  assert.equal(value.requests.some(({ uri }) => uri.pathname === '/v1/media/deviceTypeId'), false);
  assert.equal(JSON.parse(value.evaluate(`window['${name}'].slotBinding()`)).linear, true);
  assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
  assert.equal(value.evaluate('observed.operation[0].user'), 'TEST_USER'); assert.ok(value.take());
});

test('continuous intent never switches a refused upcoming or restricted broadcast into channel playback', async () => {
  for (const core of [refusal(null, 'RESPONSE_VALIDATION_REFUSED'), refusal(null), refusal('SLOT_RESTRICTIONS'),
    refusal('SLOT_NOT_STARTED', 'UNKNOWN', fixtureNow / 1000 + 60)]) {
    const value = fixture(continuousSlotOptions({ core: { slot: core } })); value.startSlot('sumo/fixture-slot');
    await waitFor(value, 'FAILED');
    assert.equal(value.requests.some(({ uri }) => ['/v1/channels', '/v1/media/deviceTypeId'].includes(uri.pathname)), false);
    assert.equal(value.evaluate('observed.legacy.length'), 0); assert.equal(value.begin(challenge), 'REFUSED');
    assert.equal(value.metadata().phase, core.refusal[0] ?? 'CONTENT'); assert.equal(value.metadata().failure, core.refusal[1]);
  }
});
test('continuous linear never activates unused Premium or Chase lifetimes including candidates expired before slot response', async () => {
  for (const expiry of [fixtureNow - 1, fixtureNow + 1000]) {
    const account = { ...slotPremiumAccount(expiry), slotChase: slotChaseAccount(expiry).slotChase };
    const options = continuousSlotOptions({ account, deferSlot: true });
    const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitForRequests(value, 3);
    options.nowMs = fixtureNow + 2000; options.slot.endAt = fixtureNow / 1000 + 10;
    value.release(); await waitFor(value, 'READY'); options.nowMs = fixtureNow + 11000;
    assert.equal(JSON.parse(value.evaluate(`window['${name}'].slotBinding()`)).linear, true);
    assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE'); assert.ok(value.take());
  }
});

test('continuous intent leaves ended ordinary Free Premium and default Chase behavior unchanged', async () => {
  for (const account of [savedAccount(), slotPremiumAccount()]) {
    const slot = freeSlot(); if (account.slotPremium) slot.flags.timeshiftFree = false;
    const value = fixture(continuousSlotOptions({ account, slot }));
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
    const binding = JSON.parse(value.evaluate(`window['${name}'].slotBinding()`));
    assert.deepEqual(Object.keys(binding), ['channelId', 'slotId', 'uri']);
    assert.equal(new URL(binding.uri).pathname, '/occurrence/fixture-slot/manifest.mpd');
    assert.equal(value.requests.some(({ uri }) => uri.pathname === '/v1/channels'), false);
    assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
    assert.equal(value.requests.at(-1).uri.searchParams.get('ct'), 'slot'); assert.ok(value.take());
  }
  const value = fixture(continuousSlotOptions({ continuousSlotPlayback: false, slot: chaseSlot(), account: slotChaseAccount() }));
  value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
  assert.equal(JSON.parse(value.evaluate(`window['${name}'].slotBinding()`)).chase, true);
  assert.equal(value.requests.some(({ uri }) => uri.pathname === '/v1/channels'), false); value.stop();
  const expired = fixture(continuousSlotOptions({ slot: freeSlot(), account: slotPremiumAccount(fixtureNow - 1) }));
  expired.startSlot('sumo/fixture-slot'); await waitFor(expired, 'FAILED');
  assert.equal(expired.requests.some(({ uri }) => uri.pathname === '/v1/channels'), false);
});

test('continuous intent is strict scoped and immutable after initialization', async () => {
  for (const continuousSlotPlayback of [null, 0, 1, 'true', {}, []]) {
    const value = fixture(continuousSlotOptions({ continuousSlotPlayback })); value.startSlot('sumo/fixture-slot');
    assert.equal(value.requests.length, 0); assert.equal(value.status(), undefined);
  }
  for (const extra of [{ channelDiagnostic: true }, { modernChannelContext: true }]) {
    const value = fixture(continuousSlotOptions(extra)); value.startSlot('sumo/fixture-slot');
    assert.equal(value.requests.length, 0); assert.equal(value.status(), undefined);
  }
  for (const start of [value => value.startChannel('sumo'), value => value.start(true, 'fixture-episode')]) {
    const value = fixture(continuousSlotOptions()); start(value); assert.equal(value.requests.length, 0);
  }
  const options = continuousSlotOptions({ deferSlot: true }); const value = fixture(options);
  value.startSlot('sumo/fixture-slot'); await waitForRequests(value, 3);
  options.continuousSlotPlayback = false; value.release(); await waitFor(value, 'READY');
  assert.equal(JSON.parse(value.evaluate(`window['${name}'].slotBinding()`)).linear, true); value.stop();
});

test('continuous modern channel refusal never falls back and cannot publish mismatched source token device or channel', async () => {
  for (const extra of [{ account: null }, { statuses: { '/v1/media/deviceTypeId': 401 } },
    { channels: { channels: [configuredLinearChannel('other')] } },
    { channels: { channels: [{ ...configuredLinearChannel('sumo'), status: { drm: true } }] } },
    { selectedURL: 'https://linear-abematv.akamaized.net/channel/other/manifest.mpd?t=TEST_MEDIA&enc=clear&dt=pc_chrome&ut=1&dtid=SYNTHETIC_DEVICE' },
    { selectedURL: 'https://linear-abematv.akamaized.net/channel/sumo/manifest.mpd?t=OTHER&enc=clear&dt=pc_chrome&ut=1&dtid=SYNTHETIC_DEVICE' },
    { selectedURL: 'https://linear-abematv.akamaized.net/channel/sumo/manifest.mpd?t=TEST_MEDIA&enc=clear&dt=pc_chrome&ut=1&dtid=OTHER' }]) {
    const value = fixture(continuousSlotOptions(extra)); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
    assert.equal(value.requests.some(({ uri }) => uri.origin === 'https://api.abema.io' || uri.pathname === '/api/auth/login/guest'), false);
    assert.equal(value.evaluate(`window['${name}'].slotBinding()`), null); assert.equal(value.begin(challenge), 'REFUSED');
    assert.equal(value.evaluate('observed.refresh'), 0);
  }
});

test('continuous slot still revokes on account expiry rollback or cancellation during modern preparation', async () => {
  for (const nowMs of [fixtureNow + 600000, fixtureNow - 1]) {
    const options = continuousSlotOptions(); const value = fixture(options);
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY'); options.nowMs = nowMs;
    assert.equal(value.evaluate(`window['${name}'].slotBinding()`), null); assert.equal(value.begin(challenge), 'REFUSED');
    assert.equal(value.metadata().failure, 'TIMER_EXPIRED');
  }
  for (const deferred of ['deferEme', 'deferDevice', 'deferChannels']) {
    const value = fixture(continuousSlotOptions({ [deferred]: true })); value.startSlot('sumo/fixture-slot');
    await waitForRequests(value, deferred === 'deferEme' ? 3 : deferred === 'deferDevice' ? 4 : 5);
    await waitUntil(() => value.evaluate('observed.deviceCalls') === 1);
    const count = value.requests.length; value.stop(); value.release(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(value.requests.length, count); assert.equal(value.evaluate(`window['${name}'].slotBinding()`), null);
    assert.equal(value.begin(challenge), 'REFUSED'); assert.equal(value.evaluate('localStorage.length + sessionStorage.length'), 0);
  }
});

test('configured playback uses one validated account identity through token source and opaque exchange', async () => {
  const value = fixture({ account: savedAccount(), forbidGuest: true });
  value.start(true, '89-70_s111_p4016'); await waitFor(value, 'READY');
  assert.equal(value.requests.some(({ uri }) => uri.pathname === '/api/auth/login/guest'), false);
  const token = value.requests.find(({ uri }) => uri.pathname === '/v1/media/token');
  const program = value.requests.find(({ uri }) => uri.pathname.startsWith('/v1/video/programs/'));
  assert.equal(token.request.headers.Authorization, 'Bearer ACCOUNT_BEARER');
  assert.equal(program.request.headers.Authorization, 'Bearer ACCOUNT_BEARER');
  assert.equal(value.evaluate('observed.clients[0].device.id'), 'ACCOUNT_DEVICE');
  assert.equal(value.evaluate('observed.clients[0].user.id'), 'ACCOUNT_USER');
  assert.equal(value.evaluate('observed.clients[0].user.mediaToken'), 'TEST_MEDIA');
  assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
  assert.equal(value.evaluate('observed.operation[0].user'), 'ACCOUNT_USER');
  const license = value.requests.find(({ uri }) => uri.pathname === '/abematv-dash');
  assert.equal(license.uri.searchParams.get('t'), 'TEST_MEDIA');
  assert.equal(license.uri.searchParams.get('cid'), '89-70_s111_p4016');
  assert.ok(value.take()); assert.equal(value.status(), 'STOPPED');
});

const encodedAccount = account => Buffer.from(JSON.stringify(account)).toString('base64');

test('deferred host loads modules, waits without requests and plays with the later account (#603)', async () => {
  const value = fixture({ accountDeferred: true, forbidGuest: true });
  value.start(true, '89-70_s111_p4016'); await waitFor(value, 'WAITING_ACCOUNT');
  assert.equal(value.requests.length, 0); assert.equal(value.metadata().phase, 'ACCOUNT');
  assert.equal(value.begin(challenge), 'REFUSED');
  assert.equal(value.account(encodedAccount(savedAccount())), 'ACCEPTED');
  await waitFor(value, 'READY');
  assert.equal(value.requests.some(({ uri }) => uri.pathname === '/api/auth/login/guest'), false);
  const token = value.requests.find(({ uri }) => uri.pathname === '/v1/media/token');
  assert.equal(token.request.headers.Authorization, 'Bearer ACCOUNT_BEARER');
  assert.equal(value.evaluate('observed.clients[0].device.id'), 'ACCOUNT_DEVICE');
  assert.equal(value.account(encodedAccount(savedAccount())), 'REFUSED'); assert.equal(value.status(), 'READY');
  assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE'); assert.ok(value.take());
});

test('a deferred account offered before the host waits is kept for it', async () => {
  const value = fixture({ accountDeferred: true, forbidGuest: true });
  value.start(true, '89-70_s111_p4016');
  assert.equal(value.account(encodedAccount(savedAccount())), 'ACCEPTED');
  await waitFor(value, 'READY');
  assert.equal(value.requests.some(({ uri }) => uri.pathname === '/api/auth/login/guest'), false);
});

test('a deferred GUEST result uses the guest login once', async () => {
  const value = fixture({ accountDeferred: true });
  value.start(true, '89-70_s111_p4016'); await waitFor(value, 'WAITING_ACCOUNT');
  assert.equal(value.account('GUEST'), 'ACCEPTED'); await waitFor(value, 'READY');
  assert.equal(value.requests[0].uri.pathname, '/api/auth/login/guest');
  assert.equal(value.account('GUEST'), 'REFUSED');
});

test('a deferred slot host receives its Premium slot account and continuous linear account', async () => {
  const slot = { ...freeSlot(), timeshiftEndAt: fixtureNow / 1000 + 3, timeshiftFreeEndAt: fixtureNow / 1000 - 1 };
  slot.flags.timeshiftFree = false;
  const ended = fixture({ configuredSlot: true, slot, accountDeferred: true });
  ended.startSlot('sumo/fixture-slot'); await waitFor(ended, 'WAITING_ACCOUNT');
  assert.equal(ended.requests.length, 0);
  assert.equal(ended.account(encodedAccount(slotPremiumAccount(fixtureNow + 2000))), 'ACCEPTED');
  await waitFor(ended, 'READY');
  const binding = JSON.parse(ended.evaluate(`window['${name}'].slotBinding()`));
  assert.deepEqual(availability(ended), { uri: binding.uri, expiresAtMs: fixtureNow + 2000 });
  const linear = fixture(continuousSlotOptions({ account: undefined, accountDeferred: true }));
  linear.startSlot('sumo/fixture-slot'); await waitFor(linear, 'WAITING_ACCOUNT');
  assert.equal(linear.account(encodedAccount(savedAccount())), 'ACCEPTED'); await waitFor(linear, 'READY');
  assert.equal(linear.requests.some(({ uri }) => uri.pathname === '/api/auth/login/guest'), false);
});

test('a malformed deferred account fails without requests or guest fallback', async () => {
  for (const encoded of ['!!!', '', 'R1VFU1Q', encodedAccount([]), encodedAccount(null), 'A'.repeat(16388)]) {
    const value = fixture({ accountDeferred: true });
    value.start(true, '89-70_s111_p4016'); await waitFor(value, 'WAITING_ACCOUNT');
    assert.equal(value.account(encoded), 'REFUSED'); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, 0); assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED');
  }
  for (const account of [{ ...savedAccount(), extra: true }, { ...savedAccount(), expiresAtMs: fixtureNow }]) {
    const value = fixture({ accountDeferred: true });
    value.start(true, '89-70_s111_p4016'); await waitFor(value, 'WAITING_ACCOUNT');
    assert.equal(value.account(encodedAccount(account)), 'ACCEPTED'); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, 0); assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED');
  }
});

test('a stopped deferred host refuses a late account', async () => {
  const value = fixture({ accountDeferred: true });
  value.start(true, '89-70_s111_p4016'); await waitFor(value, 'WAITING_ACCOUNT');
  value.stop(); assert.equal(value.status(), 'STOPPED');
  assert.equal(value.account(encodedAccount(savedAccount())), 'REFUSED');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(value.requests.length, 0); assert.equal(value.status(), 'STOPPED');
});

test('deferral is strict and excludes an initial account or diagnostic channel modes', async () => {
  for (const options of [{ accountDeferred: true, account: savedAccount() }, { accountDeferred: 'true' },
    { accountDeferred: true, channelDiagnostic: true }, { accountDeferred: true, modernChannelContext: true }]) {
    const value = fixture(options); value.start(true, '89-70_s111_p4016');
    assert.equal(value.status(), undefined); assert.equal(value.requests.length, 0);
  }
  const plain = fixture({ accountDeferred: false }); plain.start(true, '89-70_s111_p4016'); await waitFor(plain, 'READY');
});

test('isolate mode passes the opaque license response and identity out without running the page helper (#598)', async () => {
  for (const account of [savedAccount(), undefined]) {
    const value = fixture({ account, isolateHelper: true, ...(account ? { forbidGuest: true } : {}) });
    value.start(true, '89-70_s111_p4016'); await waitFor(value, 'READY');
    assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
    assert.equal(value.evaluate('observed.operation.length'), 0);
    const payload = JSON.parse(Buffer.from(value.take(), 'base64').toString());
    assert.deepEqual(Object.keys(payload).sort(), ['input', 'userId']);
    assert.equal(payload.userId, account ? 'ACCOUNT_USER' : 'TEST_USER');
    const license = value.requests.find(({ uri }) => uri.pathname === '/abematv-dash');
    assert.ok(license); assert.ok(JSON.parse(Buffer.from(payload.input, 'base64').toString()));
    assert.equal(value.status(), 'STOPPED'); assert.equal(value.take(), null);
  }
  for (const isolateHelper of ['true', 1, null]) {
    const value = fixture({ isolateHelper }); value.start(true, '89-70_s111_p4016');
    assert.equal(value.status(), undefined); assert.equal(value.requests.length, 0);
  }
});

test('malformed or expired explicit account never falls back to guest', async () => {
  for (const account of [null, false, [], {}, { ...savedAccount(), extra: true },
    { ...savedAccount(), bearer: '' }, { ...savedAccount(), userId: 'bad user' },
    { ...savedAccount(), deviceId: '' }, { ...savedAccount(), deviceId: 'bad\n' },
    { ...savedAccount(), expiresAtMs: fixtureNow }, { ...savedAccount(), expiresAtMs: fixtureNow + 0.5 }]) {
    const value = fixture({ account }); value.start(true, '89-70_s111_p4016'); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, 0); assert.equal(value.begin(challenge), 'REFUSED');
    assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED');
  }
});

test('account expiry and rollback revoke a ready source before license admission', async () => {
  for (const nowMs of [fixtureNow + 600000, fixtureNow - 1]) {
    const options = { account: savedAccount(), forbidGuest: true };
    const value = fixture(options); value.start(true, '89-70_s111_p4016'); await waitFor(value, 'READY');
    const count = value.requests.length; options.nowMs = nowMs;
    assert.equal(value.evaluate(`window['${name}'].sourceBinding()`), null);
    assert.equal(value.begin(challenge), 'REFUSED'); assert.equal(value.requests.length, count);
    assert.equal(value.status(), 'FAILED'); assert.equal(value.metadata().failure, 'TIMER_EXPIRED');
  }
});

test('late token after account expiry cannot start source preparation', async () => {
  const options = { account: savedAccount(), forbidGuest: true, deferToken: true };
  const value = fixture(options); value.start(true, '89-70_s111_p4016'); await waitForRequests(value, 1);
  options.nowMs = fixtureNow + 600000; value.release(); await waitFor(value, 'FAILED');
  assert.equal(value.requests.length, 1); assert.equal(value.evaluate('observed.sources.length'), 0);
  assert.equal(value.metadata().failure, 'TIMER_EXPIRED');
});

test('late license after expiry never invokes opaque helper or publishes a response', async () => {
  const options = { account: savedAccount(), forbidGuest: true, deferLicense: true };
  const value = fixture(options); value.start(true, '89-70_s111_p4016'); await waitFor(value, 'READY');
  value.begin(challenge); await waitForRequests(value, 4);
  options.nowMs = fixtureNow + 600000; value.release(); await waitFor(value, 'FAILED');
  assert.equal(value.evaluate('observed.operation.length'), 0); assert.equal(value.take(), null);
});

test('account expiry between response completion and take clears unpublished response', async () => {
  const options = { account: savedAccount(), forbidGuest: true };
  const value = fixture(options); value.start(true, '89-70_s111_p4016'); await waitFor(value, 'READY');
  value.begin(challenge); await waitFor(value, 'RESPONSE'); options.nowMs = fixtureNow + 600000;
  assert.equal(value.take(), null); assert.equal(value.status(), 'FAILED');
  assert.equal(value.metadata().failure, 'TIMER_EXPIRED');
});

test('connected account does not relax explicit free content admission', async () => {
  const value = fixture({ account: savedAccount(), forbidGuest: true,
    program: { ...freeProgram('89-70_s111_p4016'), label: { free: false } } });
  value.start(true, '89-70_s111_p4016'); await waitFor(value, 'FAILED');
  assert.equal(value.requests.length, 2); assert.equal(value.evaluate('observed.sources.length'), 0);
  assert.equal(value.begin(challenge), 'REFUSED');
});

// Kotlin's driver for these fixtures (#1300). The shared core reads the
// provider answers in the app (AbemaBootstrapDriver.kt; core vectors under
// conformance/provider/abema/bootstrap-*.json state its rules). This stand-in
// reads the synthetic fixtures just enough to hand the page each next step;
// a test states a core refusal with options.core[step].
const refusal = (phase, failure = 'UNKNOWN', startAt) => ({ refusal: [phase, failure, startAt] });
const tick = () => new Promise(resolve => setImmediate(resolve));
function standIn(value, options, kind, id) {
  const modes = { continuous: options.continuousSlotPlayback === true, diagnostic: options.channelDiagnostic === true,
    modern: options.modernChannelContext === true };
  const call = (fn, ...args) => {
    const api = value.context[name];
    return api ? api[fn](...args) : null;
  };
  const now = () => options.nowMs ?? fixtureNow;
  const parsed = text => { try { return JSON.parse(text); } catch { return undefined; } };
  const core = (step, read) => {
    const override = options.core?.[step];
    if (override !== undefined) return typeof override === 'function' ? override() : override;
    return read();
  };
  const refuse = ([phase, failure, startAt]) => {
    value.driven.push('refuse');
    return startAt === undefined ? call('refuse', phase, failure) : call('refuse', phase, failure, startAt);
  };
  const read = async (handle, keep = false) => {
    for (let attempt = 0; attempt < 5000; attempt++) {
      const reply = call('reply', handle);
      if (reply === null) return null;
      const state = JSON.parse(reply);
      if (state.state === 'DONE') {
        let text = '';
        while (text.length < state.length) {
          const part = call('body', handle, text.length);
          if (typeof part !== 'string' || !part) return null;
          text += part;
        }
        if (!keep) call('release', handle);
        return text;
      }
      await tick();
    }
    return null;
  };
  const step = async (fn, ...args) => {
    value.driven.push(fn);
    const handle = call(fn, ...args);
    return typeof handle === 'number' ? handle : null;
  };
  const account = () => value.deliveredAccount ?? options.account;
  const timelineOf = (item, kind, id) => {
    const component = item?.timelineThumbComponent;
    if (!component || component.extension !== 'png' || typeof component.urlPrefix !== 'string') return null;
    const expected = 'https://image.p-c2-x.abema-tv.com/media/' + kind + '/' + id + '/';
    return component.urlPrefix.startsWith(expected) &&
      /^[A-Za-z0-9_-]{1,64}\/timeline$/.test(component.urlPrefix.slice(expected.length)) ? component.urlPrefix : null;
  };
  let token, regionObject;
  // A channel or slot's legacy license is Kotlin's core-built URL; a
  // replay's is the provider's, which Kotlin checks before ready (#1374).
  const license = (url = null, check = uri => uri === url) => {
    value.driven.push('license');
    const result = call('license', url);
    if (result === null) return null;
    const verdict = options.core?.license;
    const uri = JSON.parse(result).uri;
    if (!(verdict !== undefined ? verdict(uri) : check(uri))) return refuse([null, 'UNKNOWN']);
    return call('ready');
  };
  const legacyLicense = (cid, ct) => license(urls.license(token, cid, ct));
  // The core's checks (bootstrap-*-source.json) in outline: the owner in the
  // path and each query name once, with the current token.
  const selectedCheck = (which, uri, owner, ...rest) => {
    const verdict = options.core?.[which];
    if (verdict !== undefined) return typeof verdict === 'function' ? verdict(uri, owner, ...rest) : verdict;
    let url;
    try { url = new URL(uri); } catch { return false; }
    const names = [...url.searchParams.keys()];
    if (new Set(names).size !== names.length || url.searchParams.get('t') !== token || url.hash || url.pathname.includes('%')) return false;
    if (which === 'channelSource') {
      const [modern, dtid] = rest;
      return url.pathname.startsWith('/channel/' + owner + '/') && url.searchParams.get('enc') === 'clear' &&
        (modern ? url.searchParams.get('dtid') === dtid : !url.searchParams.has('dtid'));
    }
    if (which === 'slotSource') return url.pathname.split('/').includes(owner) && url.searchParams.get('enc') === 'clear';
    return new RegExp('(^|/)' + owner + '([/.]|$)').test(url.pathname);
  };
  const region = async () => {
    const handle = await step('region', urls.region);
    const text = handle && await read(handle);
    if (text === null || text === undefined) return false;
    const result = core('region', () => {
      if (text.includes('com-application-SorryPage')) return refusal(null);
      const match = /window\.__CLIENT_REGION__\s*=\s*(\{.*?\})\s*;/s.exec(text);
      const object = match && text.split('window.__CLIENT_REGION__').length === 2 && parsed(match[1]);
      if (!object) return refusal(null, 'RESPONSE_VALIDATION_REFUSED');
      if (object.isAllowed !== true || object.isoCountryCode !== 'JP' || object.divisionCode !== 0 ||
        typeof object.status !== 'boolean' || !['https://ds-glb-linear-abematv.akamaized.net/region',
          'https://ds-linear-abematv.akamaized.net/region'].includes(object.cdnURL)) return refusal(null);
      return { status: object.status, cdnUrl: object.cdnURL, objectJson: JSON.stringify(object) };
    });
    if (result.refusal) { refuse(result.refusal); return false; }
    regionObject = result.objectJson;
    if (result.status) {
      const check = await step('regionCheck', result.cdnUrl);
      if (!check || await read(check) === null) return false;
    }
    return true;
  };
  const channel = async (handle, channelId, configured, diagnostic, modern) => {
    const text = handle && await read(handle);
    if (text === null || text === undefined) return;
    const result = core('channels', () => {
      const root = parsed(text);
      if (!root) return refusal(null, 'RESPONSE_VALIDATION_REFUSED');
      const matching = Array.isArray(root.channels) ? root.channels.filter(item => item?.id === channelId) : [];
      if (matching.length !== 1) return refusal(diagnostic ? 'CHANNEL_SELECTION_REFUSED' : null);
      if (!modern && matching[0].viewingOpened !== true) return refusal('CHANNEL_UNAVAILABLE');
      if (typeof matching[0].playback?.dash !== 'string') return refusal(diagnostic ? 'CHANNEL_PLAYLIST_REFUSED' : null);
      if (configured && matching[0].status?.drm === true) return refusal(diagnostic ? 'CHANNEL_DRM_REFUSED' : null);
      return { channelJson: JSON.stringify(matching[0]) };
    });
    if (result.refusal) return refuse(result.refusal);
    value.driven.push('channelSource');
    const chosen = call('channelSource', result.channelJson);
    if (chosen === null) return;
    const { uri, dtid } = JSON.parse(chosen);
    if (configured && !selectedCheck('channelSource', uri, channelId, modern, dtid)) return refuse([null, 'UNKNOWN']);
    return legacyLicense(channelId, 'channel');
  };
  const slot = async (channelId, slotId) => {
    if (!await region()) return;
    const handle = await step('slot', urls.slot(slotId));
    const text = handle && await read(handle);
    if (text === null || text === undefined) return;
    const saved = account();
    const premium = saved?.slotPremium?.expiresAtMs;
    const chase = saved?.slotChase && saved.slotChase.expiresAtMs > now() ? saved.slotChase.authorityIds : null;
    const continuous = modes.continuous;
    const result = core('slot', () => {
      const root = parsed(text);
      const item = root?.slot;
      if (!item || item.id !== slotId || item.channelId !== channelId) return refusal(null, 'RESPONSE_VALIDATION_REFUSED');
      if (item.startAt * 1000 > now()) return refusal('SLOT_NOT_STARTED', 'UNKNOWN', item.startAt);
      const airing = now() < item.endAt * 1000;
      if (airing && continuous) return { kind: 'linear' };
      if (continuous && premium !== undefined && premium <= now()) return refusal(null, 'TIMER_EXPIRED');
      if (airing) {
        if (item.flags?.chasePlay !== true) return refusal('SLOT_FREE');
        if (!chase || !item.chasePlayFeatureAuthorityIds?.some(held => chase.includes(held))) return refusal('SLOT_WINDOW');
        return { kind: 'chase', playlistsJson: JSON.stringify(item.chasePlayback),
          expiresAtMs: (premium !== undefined ? item.timeshiftEndAt : item.timeshiftFreeEndAt) * 1000 };
      }
      if (item.flags?.timeshift !== true || (premium === undefined && item.flags.timeshiftFree !== true)) return refusal('SLOT_FREE');
      const free = premium === undefined && item.timeshiftFreeEndAt !== undefined && item.timeshiftFreeEndAt !== 0;
      if (item.timeshiftEndAt * 1000 <= now() || (free && item.timeshiftFreeEndAt * 1000 <= now())) return refusal('SLOT_WINDOW');
      return { kind: 'catchUp', playlistsJson: JSON.stringify(item.playback),
        expiresAtMs: Math.min(item.timeshiftEndAt, ...(free ? [item.timeshiftFreeEndAt] : [])) * 1000,
        timelinePrefix: timelineOf(item, 'slots', slotId) };
    });
    if (result.refusal) return refuse(result.refusal);
    if (result.kind === 'linear') {
      value.driven.push('linear');
      const mode = call('linear');
      if (mode === 'MODERN') return channel(await context(), channelId, true, false, true);
      if (mode !== 'LEGACY') return;
      return channel(await step('channels', urls.channels), channelId, true, false, false);
    }
    value.driven.push('slotSource');
    const chosen = call('slotSource', result.playlistsJson, result.kind === 'chase', result.expiresAtMs, result.timelinePrefix ?? null);
    if (chosen === null) return;
    if (!selectedCheck('slotSource', JSON.parse(chosen).uri, slotId)) return refuse([null, 'UNKNOWN']);
    return legacyLicense(slotId, 'slot');
  };
  const program = async (episodeId, configured) => {
    const handle = await step('program', urls.program(episodeId, configured));
    const text = handle && await read(handle, true);
    if (text === null || text === undefined) return;
    const result = core('program', () => {
      const item = parsed(text);
      if (item === undefined) return refusal(null, 'RESPONSE_VALIDATION_REFUSED');
      if (item?.id !== episodeId || item.label?.free !== true) return refusal('REPLAY_FREE');
      const ends = [item.freeEndAt, ...(configured ? [] : [item.endAt]), ...(item.terms ?? []).map(term => term.endAt)];
      if (ends.some(end => !(end * 1000 > now()))) return refusal('REPLAY_WINDOW');
      const arin = item.playback?.arin;
      if (typeof arin !== 'string' || !/^[A-Za-z0-9_:.~-]{1,256}$/.test(arin) || arin === '.' || arin === '..') return refusal(null);
      return { arin, expiresAtMs: Math.min(...ends) * 1000,
        timelinePrefix: timelineOf(item, 'programs', episodeId) };
    });
    if (result.refusal) return refuse(result.refusal);
    const chosenHandle = await step('programSource', handle, result.arin, result.expiresAtMs, result.timelinePrefix ?? null,
      configured ? urls.gateway(result.arin) : null);
    const chosen = chosenHandle && await read(chosenHandle);
    if (chosen === null || chosen === undefined) return;
    value.replaySelection = JSON.parse(chosen);
    if (configured && !selectedCheck('episodeSource', JSON.parse(chosen).uri, episodeId)) return refuse([null, 'UNKNOWN']);
    // The core's license binding (abema_license_allowed) in outline.
    return license(null, uri => {
      let url;
      try { url = new URL(uri); } catch { return false; }
      if (url.origin + url.pathname !== 'https://license.p-c3-e.abema-tv.com/abematv-dash' || url.hash) return false;
      const names = [...url.searchParams.keys()];
      return new Set(names).size === names.length && names.every(key => ['t', 'ct', 'cid', 'tt', 'tk', 'dt'].includes(key)) &&
        url.searchParams.has('t') && (!configured || url.searchParams.get('ct') === 'program' &&
          url.searchParams.get('cid') === episodeId && url.searchParams.get('t') === token);
    });
  };
  // The modern context: the page names the division and device type ID, and
  // the channel list is Kotlin's URL for them.
  const context = async () => {
    const handle = await step('context', regionObject);
    const text = handle && await read(handle);
    if (text === null || text === undefined) return null;
    const { division, dtid } = JSON.parse(text);
    if (division !== null && division !== 1) { refuse([null, 'UNKNOWN']); return null; }
    const list = call('modernChannels', urls.modernChannels(division === 1, dtid));
    return typeof list === 'number' ? list : null;
  };
  return (async () => {
    for (let attempt = 0; call('step') !== 'token'; attempt++) {
      if (attempt > 5000 || value.context[name] === undefined && attempt > 50) return;
      await tick();
    }
    const locale = call('locale');
    if (locale === null) return;
    const { language, timeZone } = JSON.parse(locale);
    const handle = await step('token', urls.mediaToken(language, timeZone));
    const text = handle && await read(handle);
    if (text === null || text === undefined) return;
    const result = core('token', () => {
      const root = parsed(text);
      if (root === undefined) return refusal(null, 'RESPONSE_VALIDATION_REFUSED');
      if (typeof root?.token !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(root.token)) return refusal(null);
      return { token: root.token };
    });
    if (result.refusal) return refuse(result.refusal);
    token = result.token;
    value.driven.push('mediaToken');
    if (call('mediaToken', token, appVersion) !== 'ACCEPTED') return;
    if (kind === 'slot') { const [channelId, slotId] = id.split('/'); return slot(channelId, slotId); }
    if (kind === 'channel') {
      const configured = id !== undefined;
      const { diagnostic, modern } = modes;
      if (modern) {
        if (!await region()) return;
        return channel(await context(), id, true, diagnostic, true);
      }
      return channel(await step('channels', urls.channels), id ?? 'abema-news', configured, diagnostic, false);
    }
    return program(id ?? '394-72_s10_p8529', id !== undefined);
  })().catch(error => { value.drivingError = error; });
}

function fixture(options = {}) {
  const requests = [];
  const events = new Map();
  const timers = new Map();
  let timer = 0;
  let release;
  const deferred = new Promise(resolve => { release = resolve; });
  let persistentStorageTouches = 0;
  const context = vm.createContext({
    URL, Request, Response, Headers, TextEncoder, TextDecoder, AbortController,
    Date: class extends Date { static now() { return options.nowMs ?? fixtureNow; } },
    crypto: { randomUUID: () => { if (options.forbidGuest) throw new Error('GUEST_IDENTITY_REFUSED');
      return '00000000-0000-0000-0000-000000000001'; } },
    navigator: { language: 'en-US' }, location: { origin: 'https://abema.tv' },
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    btoa: value => Buffer.from(value, 'binary').toString('base64'),
    setTimeout: callback => { timers.set(++timer, callback); return timer; },
    clearTimeout: id => timers.delete(id),
    register: (event, callback) => events.set(event, callback),
    fake: options,
    offlineDeviceEme: deferred,
    fetch: async (url, request) => {
      if (url instanceof Request) {
        const effective = new Request(url, request);
        url = effective.url;
        request = { method: effective.method, credentials: effective.credentials,
          headers: Object.fromEntries(effective.headers), redirect: effective.redirect, signal: effective.signal };
      }
      const uri = new URL(String(url));
      requests.push({ uri, request });
      if (Object.hasOwn(options.rejections || {}, uri.pathname)) throw options.rejections[uri.pathname];
      if (options.deferDevice && uri.pathname === '/v1/media/deviceTypeId') await deferred;
      if (options.reply && options.replyPath === uri.pathname) return options.reply;
      if (options.deferGuest && uri.pathname === '/api/auth/login/guest') await deferred;
      if (options.deferToken && uri.pathname === '/v1/media/token') await deferred;
      if (options.deferLicense && uri.pathname === '/abematv-dash') await deferred;
      if (options.deferRegion && uri.pathname === '/now-on-air/abema-news') await deferred;
      if (options.deferRegionCdn && uri.pathname === '/region') await deferred;
      if (options.deferSlot && uri.pathname.startsWith('/v1/media/slots/')) await deferred;
      let body;
      if (uri.pathname === '/api/auth/login/guest') body = options.guest || { user_id: 'TEST_USER', access_token: 'TEST_ACCESS' };
      else if (uri.pathname === '/v1/media/token') body = options.token || { token: 'TEST_MEDIA' };
      else if (uri.pathname === '/v1/media/deviceTypeId') {
        body = Object.hasOwn(options, 'deviceResponse') ? options.deviceResponse : { deviceTypeId: 'SYNTHETIC_DEVICE' };
      }
      else if (uri.pathname === '/v1/channels') {
        if (options.deferChannels) await deferred;
        body = options.channels || { channels: [liveChannel()] };
      }
      else if (uri.pathname.startsWith('/v1/video/programs/')) {
        if (options.deferProgram) await deferred;
        body = options.program || freeProgram(uri.pathname.split('/').at(-1));
      }
      else if (uri.pathname.startsWith('/v1/playbackResources/')) body = { synthetic: true };
      else if (uri.pathname.startsWith('/v1/media/slots/')) body = Object.hasOwn(options, 'slotResponse') ? options.slotResponse :
        { slot: Object.hasOwn(options, 'slot') ? options.slot : freeSlot() };
      else if (uri.pathname === '/now-on-air/abema-news') body = options.regionPage ?? slotRegion();
      else if (uri.pathname === '/region') body = '';
      else if (uri.pathname === '/abematv-dash') body = { syntheticEnvelope: true };
      else throw new Error('UNEXPECTED_FIXTURE_REQUEST');
      const status = options.statuses?.[uri.pathname] || options.httpStatus || 200;
      const text = options.responseBytes?.[uri.pathname] ?? options.responseTexts?.[uri.pathname] ??
        (uri.pathname === '/now-on-air/abema-news' || uri.pathname === '/region' ? body : JSON.stringify(body));
      return new Response(text, { status });
    },
  }, { codeGeneration: { strings: false, wasm: false } });
  for (const name of ['localStorage', 'sessionStorage']) Object.defineProperty(context, name, {
    configurable: true, get() { persistentStorageTouches++; throw new Error('PERSISTENT_STORAGE_MUST_NOT_RUN'); },
  });
  vm.runInContext('window = globalThis; window.addEventListener = register; observed = { operation: [], sources: [], flags: [], legacy: [], providerStreams: [], manifests: [], media: [], configurations: [], comparators: [], clients: [], deviceCalls: 0, deviceReplies: [], refresh: 0 };', context);
  vm.runInContext(source, context, { timeout: 1000 });
  vm.runInContext(`window.__LOADABLE_LOADED_CHUNKS__.push([[1], {
    27594(module, exports, require) { require.nmd(module); module.exports = {}; },
    14405(module, exports, require) {
      require.r(exports);
      require.d(exports, { default: () => utilities => (...args) => {
        observed.operation.push({ length: args.length,
          bytes: new TextDecoder().decode(new Uint8Array(args[0])), user: args[1] });
        const normalized = fake.normalized || { keys: [{ kid: '${kid}==', k: '${syntheticKey}==' }] };
        return new TextEncoder().encode(JSON.stringify(normalized)).buffer;
      } });
    },
    2833(module) { module.exports = { B9: () => 1, b2: async () => 'TEST_APPLICATION' }; },
    5304(module) { module.exports = {
      rM: { toJSON: value => value },
      V8: { fromJSON: value => ({ userId: value.user_id, accessToken: value.access_token }) },
    }; },
    50052(module, exports, require) { require.d(exports, {}, { bq: { DEVICE_TYPE_WEB: 'DEVICE_TYPE_WEB' } }); },
    24968(module, exports, require) { require.d(exports, {}, { T: { LOGIN_GUEST: '/api/auth/login/guest' } }); },
    74284(module) { module.exports = { kt: { api: fake.apiOrigin || 'https://api.p-c3-e.abema-tv.com' } }; },
    60506(module) {
      if (fake.browserModuleFailure) throw fake.browserModuleFailure;
      module.exports = { N: { browser: { name: 'Chrome', version: '1' }, os: { name: 'Android', version: '1' } } };
    },
    87328(module) { module.exports = { xl: () => false }; },
    29441(module) { module.exports = { Z: { ABEMA_ACCESS_TOKEN: 'SYNTHETIC_TOKEN_KEY' } }; },
    42561(module) { module.exports = { w: () => fake.divisionResult ??
      (window.__CLIENT_REGION__.divisionCode === 0 ? {} : { division: window.__CLIENT_REGION__.divisionCode }) }; },
    44680(module) {
      let pending;
      module.exports = { L: () => ({ getDeviceTypeId: () => pending ||= (async () => {
        observed.deviceCalls++;
        if (fake.deferEme) await window.offlineDeviceEme;
        const url = new URL(fake.deviceURL || 'https://api.p-c3-e.abema-tv.com/v1/media/deviceTypeId');
        if (!fake.deviceURL) {
          url.searchParams.set('os', fake.deviceOs || 'unknown');
          url.searchParams.set('osVersion', fake.deviceVersion ?? '16');
          url.searchParams.set('drm', fake.deviceDrm || 'unknown');
        }
        const request = new Request(url, { method: fake.deviceMethod || 'GET',
          credentials: fake.deviceCredentials || 'same-origin', headers: { Authorization:
            (fake.deviceScheme ?? 'bearer') + ' ' + (fake.deviceBearer || localStorage.getItem('SYNTHETIC_TOKEN_KEY')) } });
        const reply = await window.fetch(request);
        observed.deviceReplies.push(reply.status);
        if (reply.status === 401) { observed.refresh++; await window.fetch('https://auth.abema.tv/accessToken'); }
        if (reply.status === 200) return { ok: true, val: await reply.json() };
        if (reply.status === 400 || reply.status === 500) return { ok: false, err: 'SYNTHETIC_GENERIC_ERROR' };
        throw new Error('UNEXPECTED_DEVICE_STATUS');
      })() }) };
    },
    40579(module) { module.exports = { c: { fromObject: raw => ({
      id: fake.channelModelId || raw.id, name: raw.name, status: { drm: raw.status?.drm ?? false },
      viewingOpened: raw.viewingOpened, playlists: { hls: raw.playback?.hls ?? '', hlsPreview: raw.playback?.hlsPreview ?? '',
        dash: raw.playback?.dash ?? '', ...(raw.playback?.yospace !== undefined ? { yospace: {
          hlsFPS: raw.playback.yospace.hlsFPS ?? '', dash: raw.playback.yospace.dash ?? '' } } : {}) },
    }) } }; },
    44602() { throw new Error('UNRELATED_MANAGER_MUST_NOT_RUN'); },
    17453(module, exports, require) { require.d(exports, { sD: () => () => ({
      stringVariation(name, fallback) { observed.flags.push({ name, fallback }); return fallback; }
    }) }); },
    91060(module) { module.exports = { OW: { fromJSON: value => fake.convertedProgram || value } }; },
    18278(module) { module.exports = { WebStreamFilter: class {
      constructor(clientInfo, source, flags) {
        observed.clients.push(clientInfo);
        if (flags.getValue('SYNTHETIC_PROVIDER_FLAG', 'preserved-default') !== 'preserved-default') throw new Error();
      }
      async isAvailableStream(raw, useCase) {
        observed.providerStreams.push({ raw, useCase }); return raw.providerAccept !== false;
      }
      isAvailableManifest(...args) {
        observed.manifests.push(args); return args[0].providerAccept !== false;
      }
    } }; },
    29067(module) { module.exports = { WebManifestComparator: class {
      constructor() { observed.comparators.push(this); }
    } }; },
    43306(module) { module.exports = {
      STREAMING_TECHNOLOGY_MAPPING: { FIXTURE_DASH: 'dash', FIXTURE_HLS: 'hls' },
      DRM_SYSTEMID_MAPPING: { custom: 'FIXTURE_CUSTOM', widevine: 'FIXTURE_WIDEVINE' },
      isRawKeyStream: raw => raw.rawKey === true,
    }; },
    75284(module) { module.exports = { CUSTOM_KEY_SYSTEM_ID: 'FIXTURE_CUSTOM_KEY_SYSTEM' }; },
    87(module) { module.exports = { DOMAINS: { playbackResources: 'https://streaming-api-cf.p-c2-x.abema-tv.com' } }; },
    45808(module, exports, require) { require.d(exports, {}, { PlaybackResourceAdInsertionMode: {
      AD_INSERTION_MODE_NONE: 0, AD_INSERTION_MODE_ABEMA_DEFAULT: 1,
      AD_INSERTION_MODE_CSAI: 2, AD_INSERTION_MODE_MEDIATAILOR: 3
    } }); },
    32025(module) { module.exports = { getManifestQuery: config => {
      if (config.isAdEnabled !== true) throw new Error();
      return [['preserved', 'yes']];
    } }; },
    65364(module) { module.exports = { createMediaURL: config => {
      observed.media.push(config);
      if (fake.mediaURL !== undefined) return fake.mediaURL;
      const url = new URL(config.playbackURL);
      url.searchParams.append('t', config.query.t);
      return url.href;
    } }; },
    73418(module) { module.exports = { createConfiguration: (...args) => {
      observed.configurations.push(args);
      return { keySystemId: Object.hasOwn(fake, 'keySystemId') ? fake.keySystemId : 'FIXTURE_CUSTOM_KEY_SYSTEM',
        licenseUrl: fake.licenseURL || 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=TEST_MEDIA&ct=program&cid=' + args[4].source.programId };
    } }; },
    68863() { throw new Error('AD_ADAPTER_MUST_NOT_BE_A_PLAYBACK_PREREQUISITE'); },
    74766() { throw new Error('AD_DRIVER_MUST_NOT_BE_A_PLAYBACK_PREREQUISITE'); },
    90616() { throw new Error('AD_SDK_MUST_NOT_BE_A_PLAYBACK_PREREQUISITE'); },
    99999() { throw new Error('APP_ENTRY_MUST_NOT_RUN'); }
  }, () => { throw new Error('APP_RUNTIME_MUST_NOT_RUN'); }]);
  window.__LOADABLE_LOADED_CHUNKS__.push([[2], {
    17046(module) { module.exports = { PlaybackResourceGateway: class {
      constructor(content, filter, comparator, domains) {
        this.content = content; this.domains = domains; this.filter = filter;
        if (comparator !== observed.comparators.at(-1)) throw new Error();
      }
      async fetchAvailableStreams(useCase) {
        observed.sources.push({ content: this.content, useCase });
        const id = fake.gatewayArin || (this.content.source.type === 'channel' ? this.content.source.channelId : this.content.source.arin);
        await (await fetch(this.domains.playbackResources + '/v1/playbackResources/' + id)).json();
        const rawStreams = fake.rawStreams || (fake.streams || [{ streamingTechnology: 'dash', drm: 'custom', isRawKey: false,
          licenseTemplateURL: 'TEST_TEMPLATE', manifestChain: [{
            url: 'https://ds-vod-abematv.akamaized.net/program/' + this.content.source.programId + '/manifest.mpd',
            adInsertion: { mode: fake.adMode ?? 0 }
          }] }]).map(normalized => ({
            streamingTechnology: normalized.streamingTechnology === 'dash' ? 'FIXTURE_DASH' : 'FIXTURE_HLS',
            drm: { systemId: normalized.drm === 'custom' ? 'FIXTURE_CUSTOM' : 'FIXTURE_WIDEVINE' },
            rawKey: normalized.isRawKey, manifestChain: normalized.manifestChain, normalized,
          }));
        const streams = [];
        for (const raw of rawStreams) {
          if (!await this.filter.isAvailableStream(raw, useCase)) continue;
          const manifestChain = [];
          for (const manifest of raw.manifestChain || []) {
            const available = this.filter.isAvailableManifest(manifest, useCase);
            if (typeof available !== 'boolean') throw new Error('MANIFEST_DELEGATION_MUST_REMAIN_SYNC');
            if (available) manifestChain.push(manifest);
          }
          if (!manifestChain.length) continue;
          streams.push(raw.normalized || { streamingTechnology: 'dash', drm: 'custom',
            isRawKey: false, licenseTemplateURL: 'TEST_TEMPLATE', manifestChain });
        }
        return streams;
      }
    } }; }
  }, () => { throw new Error('SUPPORT_RUNTIME_MUST_NOT_RUN'); }]);
  window.__LOADABLE_LOADED_CHUNKS__.push([[3], {
    68610(module, exports, require) { require.d(exports, {}, { Y1: { Streaming: 'FIXTURE_STREAMING' } }); },
    21470(module, exports, require) { require.d(exports, { tw: () => config => {
      observed.legacy.push(config);
      if (fake.selectorFailure) throw fake.selectorFailure;
      if (fake.selectedURL !== undefined) return fake.selectedURL;
      const url = new URL(fake.selectYospace ? config.sourceParam.playlists.yospace.dash : config.sourceParam.playlists.dash);
      url.searchParams.set('t', config.sourceParam.mediaToken);
      if (config.sourceParam.isDrm) url.searchParams.set('enc', 'wv');
      if (fake.configuredLinear || fake.configuredSlot) {
        url.searchParams.set('enc', 'clear'); url.searchParams.set('dt', 'pc_chrome'); url.searchParams.set('ut', '1');
      }
      if (fake.configuredSlot && config.sourceParam.cffId != null) url.searchParams.set('ccf', config.sourceParam.cffId);
      if (config.sourceParam.dtid != null) url.searchParams.set('dtid', config.sourceParam.dtid);
      return url.href;
    } }); },
    78307(module, exports, require) { require.d(exports, {}, { rC: {
      CLEARKEY: fake.licenseURL || 'https://license.p-c3-e.abema-tv.com/abematv-dash'
    } }); }
  }, () => { throw new Error('LEGACY_RUNTIME_MUST_NOT_RUN'); }]);
  window.__LOADABLE_LOADED_CHUNKS__.push([[4], {}, () => { throw new Error('UTILITIES_RUNTIME_MUST_NOT_RUN'); }]);`, context, { timeout: 1000 });
  const evaluate = expression => vm.runInContext(expression, context, { timeout: 1000 });
  const value = {
    requests, events, release, context, evaluate, persistentStorageTouches: () => persistentStorageTouches,
    expireTimers: () => { for (const callback of [...timers.values()]) callback(); },
    start: (replay = false, id) => drive(replay ? 'replay' : 'channel', replay ? id : undefined, `window.__tachiaiStartNativeBootstrap('${nonce}', ${replay}, ${id === undefined ? 'undefined' : JSON.stringify(id)}, undefined, undefined, ${Object.hasOwn(options, 'account') ? JSON.stringify(pageAccount(options.account)) : 'undefined'}, ${options.channelDiagnostic === undefined ? 'undefined' : JSON.stringify(options.channelDiagnostic)}, ${options.modernChannelContext === undefined ? 'undefined' : JSON.stringify(options.modernChannelContext)}, ${options.continuousSlotPlayback === undefined ? 'undefined' : JSON.stringify(options.continuousSlotPlayback)}, ${options.isolateHelper === undefined ? 'undefined' : JSON.stringify(options.isolateHelper)}, ${options.accountDeferred === undefined ? 'undefined' : JSON.stringify(options.accountDeferred)})`),
    startChannel: id => drive('channel', id, `window.__tachiaiStartNativeBootstrap('${nonce}', false, undefined, ${JSON.stringify(id)}, undefined, ${Object.hasOwn(options, 'account') ? JSON.stringify(pageAccount(options.account)) : 'undefined'}, ${options.channelDiagnostic === undefined ? 'undefined' : JSON.stringify(options.channelDiagnostic)}, ${options.modernChannelContext === undefined ? 'undefined' : JSON.stringify(options.modernChannelContext)}, ${options.continuousSlotPlayback === undefined ? 'undefined' : JSON.stringify(options.continuousSlotPlayback)}, ${options.isolateHelper === undefined ? 'undefined' : JSON.stringify(options.isolateHelper)}, ${options.accountDeferred === undefined ? 'undefined' : JSON.stringify(options.accountDeferred)})`),
    startSlot: id => drive('slot', id, `window.__tachiaiStartNativeBootstrap('${nonce}', true, undefined, undefined, ${JSON.stringify(id)}, ${Object.hasOwn(options, 'account') ? JSON.stringify(pageAccount(options.account)) : 'undefined'}, ${options.channelDiagnostic === undefined ? 'undefined' : JSON.stringify(options.channelDiagnostic)}, ${options.modernChannelContext === undefined ? 'undefined' : JSON.stringify(options.modernChannelContext)}, ${options.continuousSlotPlayback === undefined ? 'undefined' : JSON.stringify(options.continuousSlotPlayback)}, ${options.isolateHelper === undefined ? 'undefined' : JSON.stringify(options.isolateHelper)}, ${options.accountDeferred === undefined ? 'undefined' : JSON.stringify(options.accountDeferred)})`),
    status: () => evaluate(`window['${name}']?.status()`),
    metadata: () => JSON.parse(evaluate(`window['${name}'].metadata()`)),
    stop: () => evaluate(`window['${name}'].stop()`),
    begin: encoded => evaluate(`window['${name}'].begin(${JSON.stringify(encoded)})`),
    take: () => evaluate(`window['${name}'].take()`),
    account: encoded => {
      const result = evaluate(`window['${name}'].account(${JSON.stringify(encoded)})`);
      if (result === 'ACCEPTED' && encoded !== 'GUEST') value.deliveredAccount = JSON.parse(Buffer.from(encoded, 'base64').toString());
      return result;
    },
    driven: [],
  };
  // Starts the page, then drives it as Kotlin does.
  function drive(kind, id, expression) {
    const result = evaluate(expression);
    if (!options.manual) standIn(value, options, kind, id);
    return result;
  }
  return value;
}

async function waitFor(value, expected) {
  for (let attempt = 0; attempt < 2000; attempt++) {
    if (value.status() === expected) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(value.status(), expected);
}

async function waitUntil(check) {
  for (let attempt = 0; !check() && attempt < 2000; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(check(), true);
}

async function waitForRequests(value, count) {
  for (let attempt = 0; value.requests.length < count && attempt < 2000; attempt++)
    await new Promise(resolve => setImmediate(resolve));
  assert.equal(value.requests.length, count);
}

test('owned timer latches before abort and ignored AbortSignal cannot publish late guest READY or another request', async () => {
  const value = fixture({ deferGuest: true }); value.start(); await waitForRequests(value, 1);
  value.expireTimers(); assert.equal(value.status(), 'FAILED');
  assert.equal(value.metadata().failure, 'TIMER_EXPIRED'); assert.equal(value.metadata().http, 0);
  assert.equal(value.requests[0].request.signal.aborted, true);
  value.stop(); value.release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(value.metadata().failure, 'TIMER_EXPIRED'); assert.equal(value.metadata().http, 0);
  assert.equal(value.requests.length, 1); assert.equal(value.begin(challenge), 'REFUSED');
});

test('explicit owner stop survives ignored abort and subsequent timer or unknown failure', async () => {
  const value = fixture({ deferGuest: true }); value.start(); await waitForRequests(value, 1);
  value.stop(); assert.equal(value.metadata().failure, 'OWNED_CANCELLED');
  value.expireTimers(); value.release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(value.metadata().failure, 'OWNED_CANCELLED'); assert.equal(value.metadata().http, 0);
  assert.equal(value.requests.length, 1); assert.equal(value.begin(challenge), 'REFUSED');
});

test('fetch rejection is proved before HTTP and request status resets without inspecting arbitrary exception properties', async () => {
  let reads = 0;
  const privateFailure = Object.fromEntries(['name', 'message', 'cause', 'stack', 'code'].map(name =>
    [name, { get() { reads++; throw new Error('private-secret'); } }]));
  const error = {};
  for (const [name, descriptor] of Object.entries(privateFailure)) Object.defineProperty(error, name, descriptor);
  for (const endpoint of ['/api/auth/login/guest', '/v1/media/token', '/abematv-dash']) {
    const value = fixture({ rejections: { [endpoint]: error } }); value.start();
    if (endpoint === '/abematv-dash') { await waitFor(value, 'READY'); value.begin(challenge); }
    await waitFor(value, 'FAILED');
    assert.equal(value.metadata().http, 0); assert.equal(value.metadata().failure, 'FETCH_REJECTED_BEFORE_HTTP');
    value.stop(); assert.equal(value.metadata().failure, 'FETCH_REJECTED_BEFORE_HTTP');
    assert.ok(!JSON.stringify(value.metadata()).includes('private-secret'));
  }
  assert.equal(reads, 0);
});

test('numeric returned HTTP refusal and strict bounded UTF8 JSON refusal remain distinct through cleanup', async () => {
  for (const status of [201, 401, 403, 429, 500]) {
    const value = fixture({ httpStatus: status }); value.start(); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().failure, 'HTTP_REFUSED'); assert.equal(value.metadata().http, status);
    value.stop(); assert.equal(value.metadata().failure, 'HTTP_REFUSED');
  }
  for (const text of ['{not-json', '{"id":1,"id":2}', 'x'.repeat(65537), new Uint8Array([0xc3, 0x28])]) {
    const value = fixture({ responseBytes: { '/api/auth/login/guest': text } }); value.start(); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED'); assert.equal(value.metadata().http, 200);
    value.stop(); assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED'); assert.equal(value.requests.length, 1);
  }
});

test('unproved response read failure and unknown preparation remain UNKNOWN without rejection metadata access', async () => {
  let reads = 0;
  const error = {};
  for (const name of ['name', 'message', 'cause', 'stack']) Object.defineProperty(error, name, { get() { reads++; throw new Error('private'); } });
  const reply = { status: 200, body: { getReader: () => ({ read: async () => { throw error; }, cancel: async () => {} }) } };
  const value = fixture({ replyPath: '/api/auth/login/guest', reply }); value.start(); await waitFor(value, 'FAILED');
  assert.equal(value.metadata().failure, 'UNKNOWN'); assert.equal(value.metadata().http, 200); assert.equal(reads, 0);
  const preparation = fixture({ guest: {} }); preparation.start(); await waitFor(preparation, 'FAILED');
  assert.equal(preparation.metadata().failure, 'UNKNOWN');
});

test('first validation refusal cannot be replaced by a timer or stop while body cleanup is pending', async () => {
  let finishCancel;
  const cancelled = new Promise(resolve => { finishCancel = resolve; });
  const reply = { status: 200, body: { getReader: () => ({
    read: async () => ({ done: false, value: new Uint8Array(65537) }), cancel: () => cancelled,
  }) } };
  const value = fixture({ replyPath: '/api/auth/login/guest', reply }); value.start(); await waitForRequests(value, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED');
  value.expireTimers(); value.stop(); finishCancel(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED'); assert.equal(value.requests.length, 1);
});

test('timer during successful body reader cleanup discards the late body and cannot begin token setup', async () => {
  let finishCancel; let read = false;
  const cancelled = new Promise(resolve => { finishCancel = resolve; });
  const bytes = new TextEncoder().encode('{"user_id":"TEST_USER","access_token":"TEST_ACCESS"}');
  const reply = { status: 200, body: { getReader: () => ({ read: async () => {
    if (read) return { done: true }; read = true; return { done: false, value: bytes };
  }, cancel: () => cancelled }) } };
  const value = fixture({ replyPath: '/api/auth/login/guest', reply }); value.start(); await waitForRequests(value, 1);
  await new Promise(resolve => setImmediate(resolve)); value.expireTimers(); finishCancel();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(value.status(), 'FAILED'); assert.equal(value.metadata().failure, 'TIMER_EXPIRED');
  assert.equal(value.metadata().http, 200); assert.equal(value.requests.length, 1);
});

test('terminal license failures retain current bounded evidence and never run or export the opaque helper', async () => {
  const refused = fixture({ statuses: { '/abematv-dash': 403 } }); refused.start(); await waitFor(refused, 'READY');
  refused.begin(challenge); await waitFor(refused, 'FAILED');
  assert.equal(refused.metadata().phase, 'LICENSE'); assert.equal(refused.metadata().failure, 'HTTP_REFUSED');
  assert.equal(refused.metadata().http, 403); assert.equal(refused.evaluate('observed.operation.length'), 0); assert.equal(refused.take(), null);
  const timed = fixture({ deferLicense: true }); timed.start(); await waitFor(timed, 'READY');
  timed.begin(challenge); await waitForRequests(timed, 4); timed.expireTimers();
  assert.equal(timed.metadata().http, 0); assert.equal(timed.metadata().failure, 'TIMER_EXPIRED');
  timed.release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(timed.status(), 'FAILED'); assert.equal(timed.evaluate('observed.operation.length'), 0); assert.equal(timed.take(), null);
});

test('successful opaque take and later cleanup stop do not manufacture owner cancellation', async () => {
  const value = fixture(); value.start(); await waitFor(value, 'READY');
  value.begin(challenge); await waitFor(value, 'RESPONSE'); assert.ok(value.take());
  assert.equal(value.metadata().failure, 'NONE'); value.stop(); assert.equal(value.metadata().failure, 'NONE');
});

const modernChannelOptions = extra => ({ account: savedAccount(), forbidGuest: true, configuredLinear: true,
  channelDiagnostic: true, modernChannelContext: true,
  channels: { channels: [configuredLinearChannel('fixture-one')] }, ...extra });

function regionRoleFixture(channel, extra) {
  const options = channel ? modernChannelOptions(extra) : continuousSlotOptions(extra);
  const value = fixture(options);
  if (channel) value.startChannel('fixture-one'); else value.startSlot('sumo/fixture-slot');
  return { value, options, prefix: channel ? 'CHANNEL' : 'SLOT' };
}

test('closed region roles distinguish pending page and required CDN without claiming HTTP or terminal failure', async () => {
  for (const channel of [false, true]) for (const cdn of [false, true]) {
    const { value, prefix } = regionRoleFixture(channel, cdn ?
      { regionPage: slotRegion({ status: true }), deferRegionCdn: true } : { deferRegion: true });
    await waitForRequests(value, cdn ? 3 : 2);
    assert.equal(value.metadata().phase, prefix + (cdn ? '_REGION_CDN' : '_REGION_PAGE'));
    assert.equal(value.metadata().http, 0); assert.equal(value.metadata().failure, 'NONE');
    const request = value.requests.at(-1);
    assert.equal(request.uri.pathname, cdn ? '/region' : '/now-on-air/abema-news');
    assert.equal(request.request.credentials, 'omit'); assert.equal(request.request.cache, 'no-store');
    assert.equal(value.evaluate('observed.deviceCalls'), 0); assert.equal(value.evaluate('observed.legacy.length'), 0);
    value.stop(); value.release(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(value.metadata().failure, 'OWNED_CANCELLED'); assert.equal(value.requests.length, cdn ? 3 : 2);
  }
});

test('actual owned JS region timers retain the precise page or CDN role before ignored-abort late completion', async () => {
  for (const channel of [false, true]) for (const cdn of [false, true]) {
    const { value, prefix } = regionRoleFixture(channel, cdn ?
      { regionPage: slotRegion({ status: true }), deferRegionCdn: true } : { deferRegion: true });
    await waitForRequests(value, cdn ? 3 : 2); value.expireTimers(); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, prefix + (cdn ? '_REGION_CDN' : '_REGION_PAGE'));
    assert.equal(value.metadata().failure, 'TIMER_EXPIRED'); assert.equal(value.metadata().http, 0);
    value.release(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(value.requests.length, cdn ? 3 : 2); assert.equal(value.evaluate('observed.legacy.length'), 0);
    assert.equal(value.metadata().failure, 'TIMER_EXPIRED'); assert.equal(value.begin(challenge), 'REFUSED');
  }
});

test('region network rejection and returned HTTP refusal keep their page or CDN role and exact cause', async () => {
  for (const channel of [false, true]) for (const cdn of [false, true]) for (const rejected of [false, true]) {
    const endpoint = cdn ? '/region' : '/now-on-air/abema-news';
    const { value, prefix } = regionRoleFixture(channel, { regionPage: slotRegion({ status: true }),
      ...(rejected ? { rejections: { [endpoint]: new Error('SYNTHETIC_UNEXPORTED') } } : { statuses: { [endpoint]: 403 } }) });
    await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, prefix + (cdn ? '_REGION_CDN' : '_REGION_PAGE'));
    assert.equal(value.metadata().failure, rejected ? 'FETCH_REJECTED_BEFORE_HTTP' : 'HTTP_REFUSED');
    assert.equal(value.metadata().http, rejected ? 0 : 403);
    assert.equal(value.requests.length, cdn ? 3 : 2); assert.equal(value.evaluate('observed.deviceCalls'), 0);
    assert.equal(JSON.stringify(value.metadata()).includes('SYNTHETIC_UNEXPORTED'), false);
    value.stop(); assert.equal(value.metadata().failure, rejected ? 'FETCH_REJECTED_BEFORE_HTTP' : 'HTTP_REFUSED');
  }
});

test('region response validation retains page structural refusal separately from CDN byte-limit refusal', async () => {
  for (const channel of [false, true]) for (const cdn of [false, true]) {
    const extra = cdn ? { regionPage: slotRegion({ status: true }), responseTexts: { '/region': 'x'.repeat(4097) } } :
      { regionPage: slotRegion() + slotRegion() };
    const { value, prefix } = regionRoleFixture(channel, extra); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, prefix + (cdn ? '_REGION_CDN' : '_REGION_PAGE'));
    assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED'); assert.equal(value.metadata().http, 200);
    assert.equal(value.requests.length, cdn ? 3 : 2); assert.equal(value.evaluate('observed.legacy.length'), 0);
  }
});

test('continuous slot reuses its fresh page and CDN region while direct modern channel uses its own caller role', async () => {
  for (const channel of [false, true]) {
    const { value } = regionRoleFixture(channel, { regionPage: slotRegion({ status: true }) });
    await waitFor(value, 'READY');
    assert.equal(value.requests.filter(({ uri }) => uri.pathname === '/now-on-air/abema-news').length, 1);
    assert.equal(value.requests.filter(({ uri }) => uri.pathname === '/region').length, 1);
    assert.equal(value.requests.filter(({ uri }) => uri.pathname === '/v1/media/deviceTypeId').length, 1);
    assert.equal(value.requests.filter(({ uri }) => uri.pathname === '/v1/channels').length, 1);
    assert.equal(value.requests.length, channel ? 5 : 6);
    assert.equal(value.metadata().phase, 'READY'); assert.equal(value.metadata().failure, 'NONE'); value.stop();
  }
});

test('a wall-clock advance alone cannot fabricate a native preparation deadline or JS region timer event', async () => {
  for (const channel of [false, true]) {
    const { value, options, prefix } = regionRoleFixture(channel, { deferRegion: true });
    await waitForRequests(value, 2); options.nowMs = fixtureNow + 45000;
    assert.equal(value.status(), 'WAITING_SOURCE'); assert.equal(value.metadata().failure, 'NONE');
    assert.equal(value.metadata().phase, prefix + '_REGION_PAGE');
    assert.equal(value.requests.length, 2); value.stop(); value.release(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(value.metadata().failure, 'OWNED_CANCELLED');
  }
});

test('modern source-only context binds fresh region device bearer anonymous channel and exact selected dtid', async () => {
  for (const viewingOpened of [true, false, undefined]) {
    const channel = configuredLinearChannel('fixture-one');
    if (viewingOpened === undefined) delete channel.viewingOpened; else channel.viewingOpened = viewingOpened;
    const value = fixture(modernChannelOptions({ channels: { channels: [channel] } }));
    value.startChannel('fixture-one'); await waitFor(value, 'READY');
    assert.deepEqual(value.requests.map(({ uri }) => uri.pathname), ['/v1/media/token', '/now-on-air/abema-news',
      '/v1/media/deviceTypeId', '/v1/channels']);
    const device = value.requests[2]; const channels = value.requests[3];
    assert.equal(new Headers(device.request.headers).get('Authorization'), 'bearer ' + savedAccount().bearer);
    assert.equal(device.request.credentials, 'same-origin'); assert.equal(device.request.redirect, 'error');
    assert.deepEqual([...device.uri.searchParams], [['os', 'unknown'], ['osVersion', '16'], ['drm', 'unknown']]);
    assert.equal(channels.uri.origin, 'https://api.p-c3-e.abema-tv.com');
    assert.deepEqual([...channels.uri.searchParams], [['dtid', 'SYNTHETIC_DEVICE']]);
    assert.equal(channels.request.credentials, 'omit'); assert.equal(new Headers(channels.request.headers).has('Authorization'), false);
    assert.equal(value.requests[1].request.credentials, 'omit');
    const binding = JSON.parse(value.evaluate(`window['${name}'].channelBinding()`));
    assert.equal(binding.channelId, 'fixture-one'); assert.equal(new URL(binding.uri).searchParams.get('dtid'), 'SYNTHETIC_DEVICE');
    assert.equal(value.evaluate('observed.legacy[0].sourceParam.playlists.dash'), channel.playback.dash);
    assert.equal(value.evaluate('observed.legacy[0].sourceParam.dtid'), 'SYNTHETIC_DEVICE');
    assert.equal(value.evaluate('observed.legacy[0].enforcePlainStream'), false);
    assert.equal(value.persistentStorageTouches(), 0); assert.equal(value.evaluate('observed.operation.length'), 0);
    assert.equal(value.begin(challenge), 'REFUSED'); assert.equal(value.take(), null); assert.equal(value.requests.length, 4);
    assert.equal(value.requests.some(({ uri }) => uri.pathname.includes('accessToken') || uri.pathname.includes('abematv-dash')), false);
    for (const secret of ['ACCOUNT_', 'fixture-one', 'SYNTHETIC_DEVICE', 'https://', 'divisionCode', 'deviceTypeId'])
      assert.equal(JSON.stringify(value.metadata()).includes(secret), false);
    value.stop();
    assert.equal(value.evaluate('localStorage.length + sessionStorage.length'), 0);
    assert.equal(value.evaluate("localStorage.getItem('SYNTHETIC_TOKEN_KEY')"), null);
    assert.equal(value.evaluate("Object.hasOwn(window, '__CLIENT_REGION__')"), false);
    assert.throws(() => value.evaluate("localStorage.setItem('late', 'value')"));
  }
});

test('modern device authorization accepts scheme casing while preserving the exact token', async () => {
  for (const deviceScheme of ['Bearer', 'bEaReR']) {
    const value = fixture(modernChannelOptions({ deviceScheme }));
    value.startChannel('fixture-one'); await waitFor(value, 'READY');
    assert.equal(new Headers(value.requests[2].request.headers).get('Authorization'), deviceScheme + ' ' + savedAccount().bearer);
    value.stop();
  }
});

test('modern device ID accepts bounded raw numeric or opaque string scalars without changing source identity', async () => {
  for (const deviceTypeId of [0, 123, Number.MAX_SAFE_INTEGER, 'opaque+id&value', 'x'.repeat(256)]) {
    const value = fixture(modernChannelOptions({ deviceResponse: { deviceTypeId } }));
    value.startChannel('fixture-one'); await waitFor(value, 'READY');
    assert.equal(value.requests[3].uri.searchParams.get('dtid'), String(deviceTypeId));
    const binding = JSON.parse(value.evaluate(`window['${name}'].channelBinding()`));
    assert.equal(new URL(binding.uri).searchParams.get('dtid'), String(deviceTypeId));
    assert.equal(value.requests.length, 4); value.stop();
  }
});

test('modern device undefined success and genuine400/500 omit dtid and never read error bodies', async () => {
  for (const status of [200, 400, 500]) {
    let reads = 0, cancels = 0;
    const extra = status === 200 ? { deviceResponse: {} } : { replyPath: '/v1/media/deviceTypeId',
      reply: { status, body: { getReader: () => ({ read() { reads++; throw new Error('NO_ERROR_BODY_READ'); },
        async cancel() { cancels++; } }) } } };
    const value = fixture(modernChannelOptions(extra));
    value.startChannel('fixture-one'); await waitFor(value, 'READY');
    assert.equal(reads, 0); assert.equal(cancels, status === 200 ? 0 : 1);
    assert.equal(value.requests[3].uri.search, '');
    assert.equal(new URL(JSON.parse(value.evaluate(`window['${name}'].channelBinding()`)).uri).searchParams.has('dtid'), false);
    assert.equal(value.requests.length, 4); assert.equal(value.evaluate('observed.deviceCalls'), 1);
    assert.equal(value.metadata().failure, 'NONE'); assert.equal(value.persistentStorageTouches(), 0); value.stop();
  }
});

test('modern device optional error status keeps metadata coherent during cancellation before channels', async () => {
  let releaseCancel;
  const cancelled = new Promise(resolve => { releaseCancel = resolve; });
  const value = fixture(modernChannelOptions({ replyPath: '/v1/media/deviceTypeId', reply: { status: 500,
    body: { getReader: () => ({ read() { throw new Error('NO_BODY_READ'); }, cancel: () => cancelled }) } } }));
  value.startChannel('fixture-one'); await waitForRequests(value, 3);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(value.metadata().phase, 'CHANNEL_DEVICE'); assert.equal(value.metadata().http, 0);
  assert.equal(value.metadata().failure, 'NONE'); value.stop(); releaseCancel(); await waitFor(value, 'FAILED');
  assert.equal(value.metadata().failure, 'OWNED_CANCELLED'); assert.equal(value.requests.length, 3);
});

test('modern malformed device responses and IDs refuse before channels with no source or persistent writes', async () => {
  for (const deviceResponse of [null, [], false, { deviceTypeId: null }, { deviceTypeId: true },
    { deviceTypeId: -1 }, { deviceTypeId: 1.5 }, { deviceTypeId: Number.MAX_SAFE_INTEGER + 1 },
    { deviceTypeId: '' }, { deviceTypeId: 'x'.repeat(257) }, { deviceTypeId: 'bad id' }, { deviceTypeId: {} }]) {
    const value = fixture(modernChannelOptions({ deviceResponse })); value.startChannel('fixture-one'); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'CHANNEL_CONTEXT_REFUSED'); assert.equal(value.requests.length, 3);
    assert.equal(value.evaluate('observed.legacy.length'), 0); assert.equal(value.persistentStorageTouches(), 0);
    assert.equal(value.evaluate('localStorage.length + sessionStorage.length'), 0);
  }
  for (const text of ['{bad', '{"deviceTypeId":1,"deviceTypeId":2}', ' '.repeat(65537)]) {
    const value = fixture(modernChannelOptions({ responseTexts: { '/v1/media/deviceTypeId': text } }));
    value.startChannel('fixture-one'); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED'); assert.equal(value.requests.length, 3);
  }
});

test('modern unexpected401 and other statuses cannot reach provider refresh or another request', async () => {
  for (const status of [401, 403, 404, 429, 503]) {
    const value = fixture(modernChannelOptions({ statuses: { '/v1/media/deviceTypeId': status } }));
    value.startChannel('fixture-one'); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'CHANNEL_CONTEXT_REFUSED'); assert.equal(value.metadata().failure, 'HTTP_REFUSED');
    assert.equal(value.metadata().http, status); assert.equal(value.evaluate('observed.refresh'), 0);
    assert.equal(value.requests.length, 3); assert.equal(value.evaluate('observed.legacy.length'), 0);
    assert.equal(value.evaluate('localStorage.length'), 0);
  }
});

test('modern strict device Request scope rejects changed bearer endpoints queries methods or credentials before HTTP', async () => {
  for (const extra of [{ deviceBearer: 'WRONG' }, { deviceBearer: savedAccount().bearer.toLowerCase() },
    { deviceScheme: 'Basic' }, { deviceScheme: 'bearer ' }, { deviceScheme: 'bearer\t' },
    { deviceMethod: 'POST' }, { deviceCredentials: 'include' },
    { deviceOs: 'Android' }, { deviceDrm: 'clear' }, { deviceVersion: 'x'.repeat(65) },
    { deviceURL: 'https://unapproved.invalid/v1/media/deviceTypeId?os=unknown&osVersion=16&drm=unknown' },
    { deviceURL: 'https://api.p-c3-e.abema-tv.com/v1/media/deviceTypeId?os=unknown&osVersion=16&drm=unknown&extra=1' },
    { deviceURL: 'https://api.p-c3-e.abema-tv.com/v1/media/deviceTypeId?os=unknown&os=unknown&osVersion=16&drm=unknown' }]) {
    const value = fixture(modernChannelOptions(extra)); value.startChannel('fixture-one'); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'CHANNEL_CONTEXT_REFUSED'); assert.equal(value.requests.length, 2);
    assert.equal(value.evaluate('observed.refresh'), 0); assert.equal(value.evaluate('observed.legacy.length'), 0);
  }
});

test('modern unexpected401 ignoring abort cancels unread body exactly once before helper can see a status', async () => {
  let reads = 0, cancels = 0, completed = false, releaseCancel;
  const pending = new Promise(resolve => { releaseCancel = () => { completed = true; resolve(); }; });
  const value = fixture(modernChannelOptions({ replyPath: '/v1/media/deviceTypeId', reply: { status: 401,
    body: { getReader: () => ({ read() { reads++; throw new Error('NO_ERROR_BODY_READ'); },
      cancel() { cancels++; return pending; } }) } } }));
  value.startChannel('fixture-one'); await waitForRequests(value, 3);
  for (let attempt = 0; cancels === 0 && attempt < 10; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancels, 1); assert.equal(reads, 0); assert.equal(completed, false);
  assert.equal(value.requests[2].request.signal.aborted, true);
  assert.equal(value.evaluate('observed.deviceReplies.length'), 0); assert.equal(value.evaluate('observed.refresh'), 0);
  releaseCancel(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, true); assert.equal(cancels, 1); assert.equal(reads, 0);
  assert.equal(value.metadata().failure, 'HTTP_REFUSED'); assert.equal(value.metadata().http, 401);
  assert.equal(value.evaluate('observed.deviceReplies.length'), 0); assert.equal(value.evaluate('observed.refresh'), 0);
  assert.equal(value.requests.length, 3); assert.equal(value.evaluate('observed.legacy.length'), 0);
});

test('modern late fetch after owned stop still closes unread response before completion without new work', async () => {
  let reads = 0, cancels = 0, completed = false;
  const value = fixture(modernChannelOptions({ deferDevice: true, replyPath: '/v1/media/deviceTypeId', reply: { status: 200,
    body: { getReader: () => ({ read() { reads++; throw new Error('NO_LATE_BODY_READ'); },
      async cancel() { cancels++; completed = true; } }) } } }));
  value.startChannel('fixture-one'); await waitForRequests(value, 3);
  value.stop(); assert.equal(value.requests[2].request.signal.aborted, true); value.release();
  for (let attempt = 0; !completed && attempt < 10; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancels, 1); assert.equal(reads, 0); assert.equal(completed, true);
  assert.equal(value.metadata().failure, 'OWNED_CANCELLED'); assert.equal(value.evaluate('observed.deviceReplies.length'), 0);
  assert.equal(value.evaluate('observed.refresh'), 0); assert.equal(value.requests.length, 3);
  assert.equal(value.evaluate('localStorage.length + sessionStorage.length'), 0);
});

test('modern uncertain device body cancellation cannot outlive original timer or become a late helper success', async () => {
  let cancels = 0, releaseCancel;
  const pending = new Promise(resolve => { releaseCancel = resolve; });
  const value = fixture(modernChannelOptions({ replyPath: '/v1/media/deviceTypeId', reply: { status: 500,
    body: { getReader: () => ({ read() { throw new Error('NO_ERROR_BODY_READ'); }, cancel() { cancels++; return pending; } }) } } }));
  value.startChannel('fixture-one'); await waitForRequests(value, 3);
  for (let attempt = 0; cancels === 0 && attempt < 10; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancels, 1); value.expireTimers();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(value.metadata().failure, 'TIMER_EXPIRED'); assert.equal(value.evaluate('observed.deviceReplies.length'), 0);
  assert.equal(value.requests.length, 3); releaseCancel(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(value.metadata().failure, 'TIMER_EXPIRED'); assert.equal(cancels, 1);
  assert.equal(value.evaluate('observed.deviceReplies.length'), 0); assert.equal(value.requests.length, 3);
});

test('modern context cannot manufacture region division or continue after fresh region refusal', async () => {
  for (const extra of [{ regionPage: slotRegion({ isAllowed: false }) }, { regionPage: slotRegion({ divisionCode: 1 }) },
    { regionPage: slotRegion({ isoCountryCode: 'US' }) }, { divisionResult: { division: 1 } }, { divisionResult: { extra: 1 } }]) {
    const value = fixture(modernChannelOptions(extra)); value.startChannel('fixture-one'); await waitFor(value, 'FAILED');
    assert.equal(value.requests.some(({ uri }) => uri.pathname === '/v1/channels'), false);
    assert.equal(value.evaluate('observed.legacy.length'), 0); assert.equal(value.persistentStorageTouches(), 0);
  }
});

test('modern delayed EME device or channel completions cannot revive cancelled expired or rolled-back ownership', async () => {
  for (const deferred of ['deferEme', 'deferDevice', 'deferChannels']) for (const ending of ['cancel', 'timer', 'expiry', 'rollback']) {
    const options = modernChannelOptions({ [deferred]: true }); const value = fixture(options);
    value.startChannel('fixture-one'); await waitForRequests(value, deferred === 'deferEme' ? 2 : deferred === 'deferDevice' ? 3 : 4);
    await waitUntil(() => value.evaluate('observed.deviceCalls') === 1);
    if (ending === 'cancel') value.stop(); else if (ending === 'timer') value.expireTimers();
    else options.nowMs = ending === 'expiry' ? fixtureNow + 600000 : fixtureNow - 1;
    value.release(); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().failure, ending === 'cancel' ? 'OWNED_CANCELLED' : 'TIMER_EXPIRED');
    assert.equal(value.requests.length, deferred === 'deferEme' ? 2 : deferred === 'deferDevice' ? 3 : 4);
    assert.equal(value.evaluate('observed.legacy.length'), 0); assert.equal(value.evaluate('observed.refresh'), 0);
    assert.equal(value.evaluate(`window['${name}'].channelBinding()`), null);
    assert.equal(value.evaluate('localStorage.length + sessionStorage.length'), 0);
  }
});

test('modern normalized member and selected source must retain exact raw identity and returned dtid', async () => {
  const ordinary = configuredLinearChannel('fixture-one').playback.dash + '?t=TEST_MEDIA&enc=clear&dt=pc_chrome&ut=1';
  for (const extra of [{ channelModelId: 'other' }, { selectedURL: ordinary },
    { selectedURL: ordinary + '&dtid=OTHER' }, { selectedURL: ordinary + '&dtid=SYNTHETIC_DEVICE&dtid=SYNTHETIC_DEVICE' }]) {
    const value = fixture(modernChannelOptions(extra)); value.startChannel('fixture-one'); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, 4); assert.equal(value.evaluate(`window['${name}'].channelBinding()`), null);
    assert.equal(value.evaluate('observed.operation.length'), 0);
  }
});

test('modern eighth flag scope malformed types and opt-out preserve all original paths', async () => {
  for (const modernChannelContext of [null, 'true', 1, {}, []]) {
    const value = fixture(modernChannelOptions({ modernChannelContext })); value.startChannel('fixture-one');
    assert.equal(value.status(), undefined); assert.equal(value.requests.length, 0);
  }
  for (const [extra, start] of [
    [{ channelDiagnostic: false }, v => v.startChannel('fixture-one')],
    [{ account: undefined }, v => v.startChannel('fixture-one')],
    [{}, v => v.start()], [{}, v => v.start(true, 'fixture-episode')], [{}, v => v.startSlot('sumo/fixture-slot')],
  ]) {
    const value = fixture(modernChannelOptions(extra)); start(value); assert.equal(value.status(), undefined); assert.equal(value.requests.length, 0);
  }
  const results = [];
  for (const modernChannelContext of [undefined, false]) {
    const value = fixture(modernChannelOptions({ modernChannelContext })); value.startChannel('fixture-one'); await waitFor(value, 'READY');
    assert.deepEqual(value.requests.map(({ uri }) => uri.pathname), ['/v1/media/token', '/v1/channels']);
    assert.equal(value.requests[1].uri.origin, 'https://api.abema.io'); assert.equal(value.persistentStorageTouches(), 0);
    results.push({ metadata: value.metadata(), binding: value.evaluate(`window['${name}'].channelBinding()`) });
  }
  assert.deepEqual(results[0], results[1]);
});

test('channel diagnostics distinguish pre-request runtime failure from the preceding token HTTP status', async () => {
  let inspected = 0;
  const rejection = Object.defineProperties({}, Object.fromEntries(['message', 'reason', 'stack', 'name'].map(key =>
    [key, { get() { inspected++; throw new Error('MUST_NOT_INSPECT'); } }])));
  const value = fixture({ account: savedAccount(), forbidGuest: true, channelDiagnostic: true,
    browserModuleFailure: rejection });
  value.startChannel('fixture-one'); await waitFor(value, 'FAILED');
  assert.equal(value.metadata().phase, 'CONTENT'); assert.equal(value.metadata().http, 200);
  assert.equal(value.metadata().failure, 'UNKNOWN'); assert.equal(inspected, 0);
  assert.deepEqual(value.requests.map(({ uri }) => uri.pathname), ['/v1/media/token']);
  assert.equal(value.evaluate('observed.legacy.length'), 0); assert.equal(value.begin(challenge), 'REFUSED');
});

test('channel diagnostics retain REQUEST for fetch HTTP decode duplicate and body-limit failures', async () => {
  for (const [extra, failure, http] of [
    [{ rejections: { '/v1/channels': {} } }, 'FETCH_REJECTED_BEFORE_HTTP', 0],
    [{ statuses: { '/v1/channels': 403 } }, 'HTTP_REFUSED', 403],
    [{ responseTexts: { '/v1/channels': '{bad' } }, 'RESPONSE_VALIDATION_REFUSED', 200],
    [{ core: { channels: refusal(null, 'RESPONSE_VALIDATION_REFUSED') } }, 'RESPONSE_VALIDATION_REFUSED', 200],
    [{ responseTexts: { '/v1/channels': ' '.repeat(512 * 1024 + 1) } }, 'RESPONSE_VALIDATION_REFUSED', 200],
    [{ responseBytes: { '/v1/channels': new Uint8Array([0xc3, 0x28]) } }, 'RESPONSE_VALIDATION_REFUSED', 200],
  ]) {
    const value = fixture({ account: savedAccount(), forbidGuest: true, channelDiagnostic: true, ...extra });
    value.startChannel('fixture-one'); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'CHANNEL_REQUEST'); assert.equal(value.metadata().failure, failure);
    assert.equal(value.metadata().http, http); assert.equal(value.requests.length, 2);
    assert.equal(value.evaluate('observed.legacy.length'), 0);
    assert.equal(value.evaluate(`window['${name}'].channelBinding()`), null);
  }
});

test('channel diagnostics retain RESPONSE when the channel Kotlin hands back cannot be used', async () => {
  for (const handed of ['{', '[]', JSON.stringify({ ...configuredLinearChannel('other') }), JSON.stringify({ id: 'fixture-one' })]) {
    const value = fixture({ account: savedAccount(), forbidGuest: true, channelDiagnostic: true,
      channels: { channels: [configuredLinearChannel('fixture-one')] }, core: { channels: { channelJson: handed } } });
    value.startChannel('fixture-one'); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'CHANNEL_RESPONSE'); assert.equal(value.metadata().http, 200);
    assert.equal(value.metadata().failure, 'UNKNOWN'); assert.equal(value.requests.length, 2);
    assert.equal(value.evaluate('observed.legacy.length'), 0);
  }
});
test('Kotlin refusals name only a closed phase and category, with a start only for a future slot', async () => {
  const id = 'fixture-one';
  for (const [phase, failure] of [['CHANNEL_ENVELOPE_REFUSED', 'UNKNOWN'], ['CHANNEL_SELECTION_REFUSED', 'UNKNOWN'],
    ['CHANNEL_UNAVAILABLE', 'UNKNOWN'], ['CHANNEL_PLAYLIST_REFUSED', 'UNKNOWN'], ['CHANNEL_DRM_REFUSED', 'UNKNOWN'],
    ['CHANNEL_ALTERNATE_REFUSED', 'UNKNOWN'], [null, 'UNKNOWN'], [null, 'RESPONSE_VALIDATION_REFUSED'], [null, 'TIMER_EXPIRED']]) {
    const value = fixture({ account: savedAccount(), forbidGuest: true, channelDiagnostic: true,
      channels: { channels: [configuredLinearChannel(id)] }, core: { channels: refusal(phase, failure) } });
    value.startChannel(id); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, phase ?? 'CHANNEL_REQUEST'); assert.equal(value.metadata().failure, failure);
    assert.equal(value.metadata().http, 200); assert.equal(value.requests.length, 2);
    assert.equal(value.evaluate('observed.legacy.length'), 0); assert.equal(value.begin(challenge), 'REFUSED');
    const metadata = JSON.stringify(value.metadata());
    assert.deepEqual(Object.keys(value.metadata()).sort(), ['failure', 'http', 'lastModule', 'modules', 'phase']);
    for (const secret of [id, 'ACCOUNT_', 'TEST_MEDIA', 'https://']) assert.equal(metadata.includes(secret), false);
  }
  // Another phase name, category or start ends the run as UNKNOWN in its current phase.
  for (const args of [['READY', 'UNKNOWN'], ['LICENSE', 'UNKNOWN'], ['https://x', 'UNKNOWN'], [null, 'NONE'],
    [null, 'HTTP_REFUSED'], [null, 'OWNED_CANCELLED'], ['SLOT_NOT_STARTED', 'UNKNOWN'], ['SLOT_FREE', 'UNKNOWN', 5],
    ['SLOT_NOT_STARTED', 'UNKNOWN', 1.5], ['SLOT_NOT_STARTED', 'UNKNOWN', 100000000000]]) {
    const value = fixture({ account: savedAccount(), forbidGuest: true, channelDiagnostic: true,
      channels: { channels: [configuredLinearChannel(id)] }, core: { channels: refusal(...args) } });
    value.startChannel(id); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'CHANNEL_REQUEST'); assert.equal(value.metadata().failure, 'UNKNOWN');
    assert.equal(Object.hasOwn(value.metadata(), 'startAt'), false);
  }
});

test('Kotlin steps run only in turn and a call out of turn ends the run', async () => {
  for (const call of [api => api.license(), api => api.channels(), api => api.mediaToken('TEST_MEDIA'),
    api => api.slotSource('{}', false, fixtureNow + 1000, null), api => api.programSource(1, 'TEST_ARIN', fixtureNow + 1000, null)]) {
    const value = fixture({ deferToken: true }); value.start(true); await waitForRequests(value, 2);
    assert.equal(call(value.context[name]), null);
    assert.equal(value.status(), 'FAILED'); assert.equal(value.metadata().failure, 'UNKNOWN');
    value.release(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(value.requests.length, 2); assert.equal(value.evaluate('observed.sources.length'), 0);
  }
  // The token step waits for the identity; before it no step is offered.
  const value = fixture({ deferGuest: true }); value.start(true); await waitForRequests(value, 1);
  assert.equal(value.context[name].step(), null); value.release(); await waitFor(value, 'READY');
  assert.equal(value.context[name].step(), null);
  assert.deepEqual(value.driven, ['token', 'mediaToken', 'program', 'programSource', 'license']);
});

test('held answers read back in chunks that never split a surrogate pair and end with release or stop', async () => {
  const id = 'fixture-one';
  // The pair's high half is the chunk's last unit: index 262143.
  const head = JSON.stringify({ channels: [configuredLinearChannel(id)], padding: '' }).slice(0, -2);
  const text = head + 'x'.repeat(262143 - head.length) + '\u{1F600}' + 'y'.repeat(10) + '"}';
  const value = fixture({ account: savedAccount(), forbidGuest: true, channelDiagnostic: true, manual: true,
    responseTexts: { '/v1/channels': text } });
  value.startChannel(id);
  const api = () => value.context[name];
  await waitUntil(() => api()?.step() === 'token');
  const done = async handle => { await waitUntil(() => JSON.parse(api().reply(handle)).state === 'DONE'); return JSON.parse(api().reply(handle)); };
  const token = api().token(urls.mediaToken('en-US', 'UTC')); await done(token);
  assert.equal(JSON.parse(api().body(token, 0)).token, 'TEST_MEDIA'); api().release(token);
  assert.equal(api().reply(token), null);
  assert.equal(api().mediaToken('TEST_MEDIA', appVersion), 'ACCEPTED'); assert.equal(api().step(), 'channels');
  const handle = api().channels(urls.channels); assert.equal(api().step(), null);
  const { length } = await done(handle); assert.equal(length, text.length);
  const first = api().body(handle, 0);
  // The chunk ends before the pair's high half rather than between its halves.
  assert.equal(first.length, 262143); assert.equal(text.charCodeAt(262143), 0xd83d);
  const second = api().body(handle, first.length);
  assert.equal(first + second, text); assert.equal(api().body(handle, text.length), '');
  for (const offset of [-1, text.length + 1, 0.5, '0']) assert.equal(api().body(handle, offset), null);
  assert.equal(api().step(), 'channelSource');
  value.stop(); assert.equal(api().reply(handle), null); assert.equal(api().body(handle, 0), null);
});
test('channel diagnostics preserve SOURCE for selector failure without another request or exception inspection', async () => {
  let inspected = 0;
  const failure = Object.defineProperty({}, 'message', { get() { inspected++; throw new Error('MUST_NOT_INSPECT'); } });
  const value = fixture({ account: savedAccount(), forbidGuest: true, configuredLinear: true,
    channelDiagnostic: true, channels: { channels: [configuredLinearChannel('fixture-one')] }, selectorFailure: failure });
  value.startChannel('fixture-one'); await waitFor(value, 'FAILED');
  assert.equal(value.metadata().phase, 'SOURCE'); assert.equal(value.metadata().failure, 'UNKNOWN');
  assert.equal(value.metadata().http, 200); assert.equal(value.requests.length, 2);
  assert.equal(value.evaluate('observed.legacy.length'), 1); assert.equal(inspected, 0);
  assert.equal(value.begin(challenge), 'REFUSED');
});

test('channel diagnostic opt-out preserves original CONTENT refusals and exact successful request selection', async () => {
  for (const channelDiagnostic of [undefined, false]) {
    const refused = fixture({ account: savedAccount(), forbidGuest: true, channelDiagnostic, channels: {} });
    refused.startChannel('fixture-one'); await waitFor(refused, 'FAILED');
    assert.equal(refused.metadata().phase, 'CONTENT'); assert.equal(refused.metadata().failure, 'UNKNOWN');
    assert.equal(refused.requests.length, 2);
  }
  const accepted = [];
  for (const channelDiagnostic of [undefined, false, true]) {
    const value = fixture({ account: savedAccount(), forbidGuest: true, channelDiagnostic, configuredLinear: true,
      channels: { channels: [configuredLinearChannel('fixture-one')] } });
    value.startChannel('fixture-one'); await waitFor(value, 'READY');
    accepted.push({ metadata: value.metadata(), binding: value.evaluate(`window['${name}'].channelBinding()`),
      requests: value.requests.map(({ uri, request }) => ({ url: uri.href, credentials: request.credentials })) });
    assert.equal(value.requests.length, 2); assert.equal(value.evaluate('observed.legacy.length'), 1);
    assert.equal(value.evaluate('observed.legacy[0].enforcePlainStream'), false);
    assert.equal(value.evaluate('observed.operation.length'), 0);
  }
  assert.deepEqual(accepted[1], accepted[0]); assert.deepEqual(accepted[2], accepted[0]);
});

test('channel diagnostic malformed flags and forbidden scope cannot initialize or issue HTTP', () => {
  for (const channelDiagnostic of [null, 'true', 1, {}, []]) {
    const value = fixture({ account: savedAccount(), channelDiagnostic }); value.startChannel('fixture-one');
    assert.equal(value.status(), undefined); assert.equal(value.requests.length, 0);
  }
  for (const [extra, start] of [
    [{}, value => value.startChannel('fixture-one')],
    [{ account: null }, value => value.startChannel('fixture-one')],
    [{ account: savedAccount() }, value => value.start()],
    [{ account: savedAccount() }, value => value.start(true, 'fixture-episode')],
    [{ account: savedAccount() }, value => value.startSlot('sumo/fixture-slot')],
  ]) {
    const value = fixture({ channelDiagnostic: true, ...extra }); start(value);
    assert.equal(value.status(), undefined); assert.equal(value.requests.length, 0);
  }
});

test('channel diagnostics cannot revive delayed metadata after cancellation timer expiry or account-clock refusal', async () => {
  for (const ending of ['cancel', 'timer', 'expiry', 'rollback']) {
    const options = { account: savedAccount(), forbidGuest: true, channelDiagnostic: true, deferChannels: true,
      channels: { channels: [configuredLinearChannel('fixture-one')] } };
    const value = fixture(options); value.startChannel('fixture-one'); await waitForRequests(value, 2);
    assert.equal(value.metadata().phase, 'CHANNEL_REQUEST');
    if (ending === 'cancel') value.stop();
    else if (ending === 'timer') value.expireTimers();
    else options.nowMs = ending === 'expiry' ? fixtureNow + 600000 : fixtureNow - 1;
    value.release(); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'CHANNEL_REQUEST');
    assert.equal(value.metadata().failure, ending === 'cancel' ? 'OWNED_CANCELLED' : 'TIMER_EXPIRED');
    assert.equal(value.requests.length, 2); assert.equal(value.evaluate('observed.legacy.length'), 0);
    assert.equal(value.evaluate(`window['${name}'].channelBinding()`), null); assert.equal(value.begin(challenge), 'REFUSED');
  }
});

test('configured linear IDs retain advertised selection and exact independent source and initial license identity', async () => {
  for (const id of ['fixture-one', 'fixture-two', 'abema-news']) {
    const value = fixture({ configuredLinear: true, channels: { channels: [configuredLinearChannel('other'), configuredLinearChannel(id)] } });
    value.startChannel(id); await waitFor(value, 'READY');
    assert.equal(value.requests.length, 3);
    assert.equal(value.requests[0].request.credentials, 'omit');
    const binding = JSON.parse(value.evaluate(`window['${name}'].channelBinding()`));
    assert.equal(binding.channelId, id);
    assert.equal(new URL(binding.uri).pathname, `/channel/${id}/manifest.mpd`);
    assert.equal(new URL(binding.uri).searchParams.get('t'), 'TEST_MEDIA');
    assert.equal(value.evaluate('observed.legacy[0].sourceParam.contentId'), id);
    assert.equal(value.evaluate('observed.legacy[0].enforcePlainStream'), false);
    assert.equal(value.evaluate('observed.sources.length'), 0);
    assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
    const license = value.requests.at(-1).uri;
    assert.equal(license.searchParams.get('ct'), 'channel'); assert.equal(license.searchParams.get('cid'), id);
    assert.equal(license.searchParams.get('t'), 'TEST_MEDIA'); assert.equal(value.evaluate('observed.operation.length'), 1);
    assert.ok(value.take()); assert.equal(value.evaluate(`window['${name}'].channelBinding()`), null);
  }
});

test('configured linear source refuses the selection Kotlin refuses and an unsafe license without another candidate', async () => {
  const id = 'fixture-one'; const uri = configuredLinearChannel(id).playback.dash;
  for (const selectedURL of [uri + '?t=WRONG&enc=clear&dt=pc_chrome&ut=1', uri + '?t=TEST_MEDIA&t=TEST_MEDIA&enc=clear&dt=pc_chrome&ut=1',
    uri.replace(id, 'other') + '?t=TEST_MEDIA&enc=clear&dt=pc_chrome&ut=1']) {
    const value = fixture({ configuredLinear: true, channels: { channels: [configuredLinearChannel(id)] }, selectedURL });
    value.startChannel(id); await waitFor(value, 'FAILED'); assert.equal(value.requests.length, 3);
    assert.equal(value.metadata().phase, 'SOURCE'); assert.equal(value.metadata().failure, 'UNKNOWN');
    assert.equal(value.evaluate('observed.legacy.length'), 1); assert.equal(value.evaluate('observed.sources.length'), 0);
  }
  // Kotlin refuses a license other than its own URL before ready (#1374).
  const refused = fixture({ configuredLinear: true, channels: { channels: [configuredLinearChannel(id)] },
    core: { license: () => false } });
  refused.startChannel(id); await waitFor(refused, 'FAILED'); assert.equal(refused.requests.length, 3);
  assert.equal(refused.metadata().phase, 'CONFIG');
});
test('configured linear keeps advertised yospace selection and cancellation refuses delayed snapshot publication', async () => {
  const id = 'fixture-one'; const channel = configuredLinearChannel(id);
  channel.playback.yospace = { dash: channel.playback.dash.replace('manifest', 'ad-session') };
  const value = fixture({ configuredLinear: true, selectYospace: true, channels: { channels: [channel] } });
  value.startChannel(id); await waitFor(value, 'READY');
  assert.equal(new URL(JSON.parse(value.evaluate(`window['${name}'].channelBinding()`)).uri).pathname, `/channel/${id}/ad-session.mpd`);
  assert.equal(value.evaluate('observed.legacy[0].enforcePlainStream'), false);
  const delayed = fixture({ configuredLinear: true, channels: { channels: [channel] }, deferChannels: true });
  delayed.startChannel(id); await waitFor(delayed, 'WAITING_SOURCE'); delayed.stop(); delayed.release();
  await new Promise(resolve => setImmediate(resolve)); assert.equal(delayed.status(), 'FAILED');
  assert.equal(delayed.evaluate(`window['${name}'].channelBinding()`), null); assert.equal(delayed.evaluate('observed.legacy.length'), 0);
  for (const bad of ['', 'x'.repeat(65), '../other', 'fixture/one']) {
    const invalid = fixture(); invalid.startChannel(bad); assert.equal(invalid.requests.length, 0);
  }
});

test('configured linear binds only the provider selection while retaining unused alternate bytes and refusing selected unbound alternates', async () => {
  const id = 'fixture-one';
  for (const alternate of ['', 'https://linear-abematv.akamaized.net/advertised-ad-session/manifest.mpd',
    'https://unapproved.invalid/advertised-ad-session/manifest.mpd']) {
    const channel = configuredLinearChannel(id); channel.playback.yospace = { dash: alternate };
    const options = { configuredLinear: true, channels: { channels: [channel] } };
    const primary = fixture(options); primary.startChannel(id); await waitFor(primary, 'READY');
    assert.equal(primary.evaluate('observed.legacy.length'), 1);
    assert.equal(primary.evaluate('observed.legacy[0].sourceParam.playlists.yospace.dash'), alternate);
    assert.equal(primary.evaluate('observed.legacy[0].enforcePlainStream'), false);
    assert.equal(new URL(JSON.parse(primary.evaluate(`window['${name}'].channelBinding()`)).uri).pathname,
      `/channel/${id}/manifest.mpd`);
    assert.equal(primary.requests.length, 3);
    const selectedAlternate = fixture({ ...options, selectYospace: true }); selectedAlternate.startChannel(id);
    await waitFor(selectedAlternate, 'FAILED');
    assert.equal(selectedAlternate.evaluate('observed.legacy.length'), 1);
    assert.equal(selectedAlternate.requests.length, 3);
    assert.equal(selectedAlternate.begin(challenge), 'REFUSED');
    assert.equal(selectedAlternate.evaluate(`window['${name}'].channelBinding()`), null);
  }
});

test('duplicate configured linear feeds own independent helper exchange and cancellation state', async () => {
  const id = 'fixture-one';
  const options = { configuredLinear: true, channels: { channels: [configuredLinearChannel(id)] } };
  const first = fixture(options); const second = fixture(options);
  first.startChannel(id); second.startChannel(id);
  await waitFor(first, 'READY'); await waitFor(second, 'READY');
  first.stop(); assert.equal(first.evaluate(`window['${name}'].channelBinding()`), null);
  assert.equal(second.status(), 'READY'); assert.equal(second.begin(challenge), 'WORKING'); await waitFor(second, 'RESPONSE');
  assert.equal(first.evaluate('observed.operation.length'), 0); assert.equal(second.evaluate('observed.operation.length'), 1);
  assert.equal(second.begin(challenge), 'REFUSED'); assert.ok(second.take());
  assert.equal(first.requests.length, 3); assert.equal(second.requests.length, 4);
});

test('live bootstrap skips app entries and supports getter/plain exports across four chunks', async () => {
  const value = fixture(); value.start(); await waitFor(value, 'READY');
  assert.equal(value.requests.length, 3);
  assert.equal(value.requests[0].request.method, 'POST');
  assert.equal(value.requests[0].request.credentials, 'include');
  assert.equal(JSON.parse(value.requests[0].request.body).deviceType, 'DEVICE_TYPE_WEB');
  const token = value.requests[1];
  assert.equal(token.request.headers.Authorization, 'Bearer TEST_ACCESS');
  assert.equal(token.request.credentials, 'omit');
  assert.deepEqual([...token.uri.searchParams.keys()].sort(), ['appVersion', 'osLang', 'osName', 'osTimezone', 'osVersion']);
  assert.ok(value.requests.every(entry => entry.request.redirect === 'error'));
  assert.equal(value.evaluate('observed.operation.length'), 0);
  assert.equal(value.requests[2].uri.pathname, '/v1/channels');
  assert.equal(value.requests[2].request.credentials, 'omit');
  assert.equal(value.evaluate('observed.legacy[0].sourceParam.type'), 'FIXTURE_STREAMING');
  assert.equal(value.evaluate('observed.legacy[0].sourceParam.contentId'), 'abema-news');
  assert.equal(value.evaluate('observed.legacy[0].sourceParam.mediaToken'), 'TEST_MEDIA');
  assert.equal(value.evaluate('observed.legacy[0].sourceParam.isDrm'), true);
  assert.equal(value.evaluate('observed.legacy[0].preferDashPlaylist'), true);
  assert.equal(value.evaluate('observed.legacy[0].enforcePlainStream'), false);
  const selected = new URL(value.evaluate(`window['${name}'].selectedSource()`));
  assert.equal(selected.searchParams.get('t'), 'TEST_MEDIA');
  assert.equal(selected.searchParams.get('enc'), 'wv');
  assert.equal(value.evaluate('observed.sources.length'), 0);
});

test('live provider-selected ad-bearing URI is preserved without forcing a plain-source fallback', async () => {
  const selectedURL = 'https://linear-abematv.akamaized.net/provider-ad-path/manifest.mpd?providerAdMode=preserved';
  const value = fixture({ selectedURL }); value.start(); await waitFor(value, 'READY');
  assert.equal(value.evaluate(`window['${name}'].selectedSource()`), selectedURL);
  assert.equal(value.evaluate('observed.legacy[0].enforcePlainStream'), false);
});

// A legacy license is the core's URL (license-url.json), handed in by
// Kotlin, which refuses any other the page reports (#1374).
test('live selection refuses absent/empty output and legacy license is Kotlin\'s exact URL', async () => {
  for (const options of [{ selectedURL: '' }, { selectedURL: null }, { core: { license: () => false } }]) {
    const value = fixture(options); value.start(); await waitFor(value, 'FAILED');
    assert.equal(value.begin(challenge), 'REFUSED');
    assert.equal(value.evaluate(`window['${name}'].selectedSource()`), null);
  }
  const value = fixture(); value.start(); await waitFor(value, 'READY');
  assert.deepEqual(value.driven.slice(-1), ['license']);
  assert.equal(value.evaluate('observed.legacy.length'), 1);
});

test('replay uses provider metadata arin and vod rather than guessing a source', async () => {
  const value = fixture(); value.start(true); await waitFor(value, 'READY');
  assert.equal(value.requests[2].uri.pathname, '/v1/video/programs/394-72_s10_p8529');
  assert.equal(value.requests[3].uri.pathname, '/v1/playbackResources/TEST_ARIN');
  assert.equal(value.evaluate('observed.sources[0].useCase'), 'vod');
  assert.equal(value.evaluate('observed.sources[0].content.source.type'), 'program');
  assert.equal(value.evaluate('observed.media[0].query.enc'), 'clear');
  assert.equal(value.evaluate('observed.configurations[0][0]'), 'custom');
  assert.equal(value.evaluate('observed.manifests[0].length'), 2);
  assert.equal(value.evaluate('observed.manifests[0][1]'), 'vod');
  // What Kotlin checks with the shared core (#1373): the stream and the
  // selection's binding to the advertised manifest and manifest-query pairs.
  const advertised = 'https://ds-vod-abematv.akamaized.net/program/394-72_s10_p8529/manifest.mpd';
  assert.deepEqual(value.replaySelection, { uri: advertised + '?preserved=yes&t=TEST_MEDIA', advertised,
    manifestQuery: [{ name: 'preserved', value: 'yes' }],
    stream: { technology: 'dash', systemId: 'FIXTURE_CUSTOM', rawKey: false, adMode: 'NONE' } });
});

test('replay capabilities filter unsupported raw streams before unchanged provider eligibility checks', async () => {
  const rawStreams = [
    replayStream({ id: 'widevine', drm: { systemId: 'FIXTURE_WIDEVINE' } }),
    replayStream({ id: 'hls', streamingTechnology: 'FIXTURE_HLS' }),
    replayStream({ id: 'raw-key', rawKey: true }),
    replayStream({ id: 'unknown-tech', streamingTechnology: 'UNKNOWN' }),
    replayStream({ id: 'no-drm', drm: undefined }),
    replayStream({ id: 'provider-refused', providerAccept: false }),
    replayStream({ id: 'supported' }),
  ];
  const value = fixture({ rawStreams }); value.start(true); await waitFor(value, 'READY');
  assert.deepEqual(JSON.parse(value.evaluate('JSON.stringify(observed.providerStreams.map(value => value.raw.id))')),
    ['provider-refused', 'supported']);
  assert.equal(value.evaluate('observed.providerStreams.every(value => value.useCase === "vod")'), true);
  assert.equal(value.evaluate('observed.manifests.length'), 1);
  assert.equal(value.evaluate('observed.manifests[0][0] === fake.rawStreams[6].manifestChain[0]'), true);
  assert.equal(value.evaluate('observed.media[0].query.enc'), 'clear');
});

test('replay preserves provider stream/manifest refusal and rejects normalized capability mismatches', async () => {
  const variants = [
    [replayStream({ providerAccept: false })],
    [replayStream({ manifestChain: [{ ...replayStream().manifestChain[0], providerAccept: false }] })],
    ...[
      { streamingTechnology: 'hls', drm: 'custom', isRawKey: false },
      { streamingTechnology: 'dash', drm: 'widevine', isRawKey: false },
      { streamingTechnology: 'dash', drm: 'custom', isRawKey: true },
    ].map(normalized => [replayStream({ normalized: { ...normalized,
      manifestChain: replayStream().manifestChain } })]),
  ];
  for (const rawStreams of variants) {
    const value = fixture({ rawStreams }); value.start(true); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'SOURCE');
    assert.equal(value.requests.length, 4);
    assert.equal(value.evaluate('observed.media.length'), 0);
    assert.equal(value.begin(challenge), 'REFUSED');
  }
});

test('replay requires the custom key-system configuration even for an eligible stream', async () => {
  for (const keySystemId of [undefined, null, false, '', 'FIXTURE_WIDEVINE_KEY_SYSTEM']) {
    const value = fixture({ keySystemId }); value.start(true); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'CONFIG');
    assert.equal(value.requests.length, 4);
    assert.equal(value.begin(challenge), 'REFUSED');
  }
});

test('free replay accepts explicit free metadata with bounded advertising terms and absent/null restrictions', async () => {
  const base = freeProgram();
  for (const program of [base, {
    ...base, mediaStatus: { drm: true },
    rentalInfo: null, precedenceTerm: null, deviceRestriction: null, trialWatching: null,
    partnerService: null, externalContent: null, externalProvider: null,
    terms: [{ onDemandType: 'VIDEO_ON_DEMAND_TYPE_ADVERTISING', endAt: futureSeconds }],
  }, { ...base, terms: undefined, partnerContentViewingAuthorities: undefined }]) {
    const value = fixture({ program }); value.start(true); await waitFor(value, 'READY');
    assert.equal(value.requests.length, 4);
  }
});

test('optional replay DRM hints may be absent/null/empty or either boolean without changing entitlement gates', async () => {
  for (const mediaStatus of [undefined, null, {}, { drm: false }, { drm: true }, { downloadOnlyDrm: false }]) {
    const value = fixture({ program: { ...freeProgram(), mediaStatus } });
    value.start(true); await waitFor(value, 'READY');
    assert.equal(value.requests.length, 4);
  }
});

test('replay accepts absent/null/empty trial metadata or an explicit disabled trial', async () => {
  for (const trialWatching of [undefined, null, {}, { enabled: false }]) {
    const value = fixture({ program: { ...freeProgram(), trialWatching } });
    value.start(true); await waitFor(value, 'READY');
    assert.equal(value.requests.length, 4);
  }
});

test('replay accepts inactive partner/provider defaults and empty promotional DTOs', async () => {
  const fields = {
    partnerService: ['id', 'name', 'logoUrl'],
    externalContent: ['link', 'linkText', 'buttonText'],
    externalProvider: ['originalId', 'originalSeriesId', 'originalSeasonId', 'originalProgramId'],
  };
  const variants = [
    { partnerService: {}, externalContent: {}, externalProvider: {} },
    { externalContent: { marks: {} } },
    { externalContent: { marks: { gambling: false } } },
    { externalProvider: { type: 0 } },
    { externalProvider: { type: 'EXTERNAL_PROVIDER_TYPE_UNKNOWN' } },
  ];
  for (const [field, keys] of Object.entries(fields)) {
    variants.push({ [field]: Object.fromEntries(keys.map(key => [key, ''])) });
    for (const key of keys) variants.push({ [field]: { [key]: '' } });
  }
  variants.push({
    partnerService: { id: '', name: '', logoUrl: '' },
    externalContent: { link: '', linkText: '', buttonText: '', marks: { gambling: false } },
    externalProvider: { type: 0, originalId: '', originalSeriesId: '', originalSeasonId: '', originalProgramId: '' },
  });
  for (const variant of variants) {
    const value = fixture({ program: { ...freeProgram(), ...variant } });
    value.start(true); await waitFor(value, 'READY');
    assert.equal(value.requests.length, 4);
    assert.equal(value.evaluate('observed.sources.length'), 1);
  }
});

test('replay accepts bounded promotional metadata without navigating, logging or forwarding it', async () => {
  const variants = [
    { link: 'https://promotion.invalid/ignored', linkText: 'Synthetic promotion', buttonText: 'Do not open' },
    { link: 'active' }, { link: ' ' }, { linkText: 'active' }, { linkText: ' ' },
    { buttonText: 'active' }, { buttonText: ' ' },
    { link: 'X'.repeat(2048), linkText: 'Y'.repeat(512), buttonText: 'Z'.repeat(512),
      marks: { gambling: false } },
  ];
  for (const externalContent of variants) {
    const value = fixture({ program: { ...freeProgram(), externalContent } });
    value.start(true); await waitFor(value, 'READY');
    assert.equal(value.requests.length, 4);
    assert.equal(value.evaluate('observed.sources.length'), 1);
    assert.equal(value.requests.some(entry => entry.uri.hostname === 'promotion.invalid'), false);
    const exposed = value.evaluate('JSON.stringify(observed.sources)') +
      value.evaluate('JSON.stringify(observed.configurations)') + JSON.stringify(value.metadata());
    assert.ok(!exposed.includes('Synthetic promotion'));
    assert.ok(!exposed.includes('promotion.invalid'));
    assert.ok(!exposed.includes('X'.repeat(2048)));
  }
});

test('diagnostics contain only fixed categories and bounded primitive counters', async () => {
  const value = fixture(); value.start(); await waitFor(value, 'READY');
  const metadata = value.metadata();
  assert.deepEqual(Object.keys(metadata).sort(), ['failure', 'http', 'lastModule', 'modules', 'phase']);
  assert.equal(metadata.phase, 'READY');
  assert.equal(metadata.http, 200);
  assert.equal(metadata.failure, 'NONE');
  assert.equal(typeof metadata.modules, 'number');
  assert.ok(!JSON.stringify(metadata).includes('TEST_'));
});

test('lazy feature delegation uses the SDK stringVariation export without loading the app manager', async () => {
  const value = fixture(); value.start(true); await waitFor(value, 'READY');
  assert.equal(value.evaluate('observed.flags.length'), 1);
  assert.equal(value.evaluate('observed.flags[0].name'), 'SYNTHETIC_PROVIDER_FLAG');
  assert.equal(value.evaluate('observed.flags[0].fallback'), 'preserved-default');
});

test('one opaque exchange uses both unchanged helper arguments and matching CDM kids', async () => {
  const value = fixture(); value.start(); await waitFor(value, 'READY');
  assert.equal(value.begin(challenge), 'WORKING');
  assert.equal(value.begin(challenge), 'REFUSED');
  await waitFor(value, 'RESPONSE');
  assert.equal(value.evaluate('observed.operation.length'), 1);
  assert.equal(value.evaluate('observed.operation[0].length'), 2);
  assert.equal(value.evaluate('observed.operation[0].bytes'), JSON.stringify({ syntheticEnvelope: true }));
  assert.equal(value.evaluate('observed.operation[0].user'), 'TEST_USER');
  assert.equal(value.requests.at(-1).request.credentials, 'omit');
  assert.equal(value.requests.at(-1).uri.searchParams.get('t'), 'TEST_MEDIA');
  assert.equal(value.requests.at(-1).uri.searchParams.get('cid'), 'abema-news');
  assert.equal(value.requests.at(-1).uri.searchParams.get('ct'), 'channel');
  const normalized = JSON.parse(Buffer.from(value.take(), 'base64').toString('utf8'));
  assert.deepEqual(normalized, { keys: [{ kty: 'oct', k: syntheticKey, kid }], type: 'temporary' });
  assert.equal(value.status(), 'STOPPED');
  assert.equal(value.take(), null);
  assert.equal(value.begin(challenge), 'REFUSED');
});

test('malformed challenges and mismatching/duplicate/incomplete key sets fail closed', async () => {
  for (const normalized of [
    { keys: [{ kid: 'CCCCCCCCCCCCCCCCCCCCCC', k: syntheticKey }] },
    { keys: [{ kid, k: syntheticKey }, { kid, k: syntheticKey }] },
    { keys: [] }, { keys: [{ kid, k: 'bad' }] },
  ]) {
    const value = fixture({ normalized }); value.start(); await waitFor(value, 'READY');
    value.begin(challenge); await waitFor(value, 'FAILED'); assert.equal(value.take(), null);
  }
  const value = fixture(); value.start(); await waitFor(value, 'READY');
  const malformed = Buffer.from(JSON.stringify({ kids: [kid], extra: true })).toString('base64');
  value.begin(malformed); await waitFor(value, 'FAILED');
  assert.equal(value.requests.length, 3);
});

test('CSAI selected content proceeds without an ad adapter or choosing an ad-free alternative', async () => {
  const rawStreams = [replayStream({ manifestChain: [{ ...replayStream().manifestChain[0],
    url: 'https://ds-vod-abematv.akamaized.net/program/394-72_s10_p8529/csai-fixture/manifest.mpd',
    adInsertion: { mode: 2 } }] }), replayStream()];
  const value = fixture({ rawStreams }); value.start(true); await waitFor(value, 'READY');
  assert.equal(value.metadata().phase, 'READY');
  assert.equal(value.requests.length, 4);
  assert.equal(value.evaluate('observed.providerStreams.length'), 2);
  assert.equal(value.evaluate('observed.media.length'), 1);
  assert.equal(value.evaluate('observed.configurations.length'), 1);
  assert.equal(value.evaluate('observed.media[0].playbackURL'),
    'https://ds-vod-abematv.akamaized.net/program/394-72_s10_p8529/csai-fixture/manifest.mpd?preserved=yes');
  value.begin(challenge); await waitFor(value, 'RESPONSE');
  assert.equal(value.requests.length, 5);
  assert.equal(value.requests.at(-1).uri.pathname, '/abematv-dash');
  assert.ok(value.take());
});

test('direct manifest modes proceed while session-resolved or unknown modes remain explicit', async () => {
  for (const adMode of [0, 1, 2]) {
    const value = fixture({ adMode }); value.start(true); await waitFor(value, 'READY');
    assert.equal(value.evaluate('observed.media.length'), 1);
    assert.equal(value.requests.length, 4);
  }
  for (const [adMode, phase] of [[3, 'SOURCE_SESSION_REQUIRED'], [4, 'SOURCE_MODE_UNSUPPORTED']]) {
    const value = fixture({ adMode }); value.start(true); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, phase);
    assert.equal(value.evaluate('observed.media.length'), 0);
    assert.equal(value.requests.length, 4);
  }
});

test('live and CSAI replay both prepare from four chunks without the ad support dependency', async () => {
  for (const replay of [false, true]) {
    const value = fixture({ adMode: 2 }); value.start(replay); await waitFor(value, 'READY');
    assert.equal(value.evaluate('window.__LOADABLE_LOADED_CHUNKS__.length'), 4);
  }
});

test('session-manifest resolution is not replaced by a later direct source', async () => {
  const rawStreams = [replayStream({ manifestChain: [{ ...replayStream().manifestChain[0],
    adInsertion: { mode: 3 } }] }), replayStream()];
  const value = fixture({ rawStreams }); value.start(true); await waitFor(value, 'FAILED');
  assert.equal(value.metadata().phase, 'SOURCE_SESSION_REQUIRED');
  assert.equal(value.evaluate('observed.providerStreams.length'), 2);
  assert.equal(value.evaluate('observed.media.length'), 0);
  assert.equal(value.begin(challenge), 'REFUSED');
});

test('missing or malformed selected mode is not mistaken for a known direct manifest', async () => {
  for (const adInsertion of [undefined, {}, { mode: null }, { mode: false }, { mode: {} }]) {
    const value = fixture({ rawStreams: [replayStream({ manifestChain: [{
      ...replayStream().manifestChain[0], adInsertion,
    }] })] });
    value.start(true); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'SOURCE_MODE_UNSUPPORTED');
    assert.equal(value.evaluate('observed.media.length'), 0);
    assert.equal(value.requests.length, 4);
  }
});

test('malformed guest, token, stream and license configuration fail without a page fallback', async () => {
  for (const options of [{ guest: {} }, { token: {} }, { streams: [] },
    { streams: [{ streamingTechnology: 'hls' }] },
    { licenseURL: 'https://unexpected.invalid/abematv-dash' },
    { licenseURL: 'https://license.p-c3-e.abema-tv.com:8443/abematv-dash' }]) {
    const value = fixture(options); value.start(true); await waitFor(value, 'FAILED');
    assert.ok(value.requests.every(entry => !entry.uri.pathname.includes('/now-on-air/')));
    assert.equal(value.begin(challenge), 'REFUSED');
  }
});

test('non-200 HTTP responses fail with only the numeric diagnostic status', async () => {
  for (const status of [401, 403, 429, 500]) {
    const value = fixture({ httpStatus: status }); value.start(); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, 1);
    assert.equal(value.metadata().http, status);
    assert.ok(!JSON.stringify(value.metadata()).includes('TEST_'));
  }
});

test('bounded JSON transport refuses oversized and malformed responses before further requests', async () => {
  for (const text of ['{not-json', ' '.repeat(65537), '\ufffd']) {
    const value = fixture({ responseTexts: { '/api/auth/login/guest': text } });
    value.start(); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, 1);
  }
  const value = fixture({ responseTexts: { '/v1/playbackResources/TEST_ARIN': ' '.repeat(1024 * 1024 + 1) } });
  value.start(true); await waitFor(value, 'FAILED');
  assert.equal(value.requests.length, 4);
  assert.equal(value.begin(challenge), 'REFUSED');
});

test('stop aborts active transport and late guest completion cannot revive the runtime', async () => {
  const value = fixture({ deferGuest: true }); value.start();
  for (let attempt = 0; !value.requests.length && attempt < 10; attempt++) await new Promise(resolve => setImmediate(resolve));
  value.stop();
  assert.equal(value.requests[0].request.signal.aborted, true);
  value.release();
  for (let attempt = 0; attempt < 10; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(['STOPPED', 'FAILED'].includes(value.status()));
  assert.equal(value.requests.length, 1);
  assert.equal(value.begin(challenge), 'REFUSED');
});

test('duplicate initialization refuses and does not start another guest request', async () => {
  const value = fixture(); value.start(); await waitFor(value, 'READY');
  value.start(); assert.equal(value.status(), 'FAILED');
  assert.equal(value.requests.length, 3);
});

test('duplicate initialization while guest setup is pending is refused immediately', async () => {
  const value = fixture({ deferGuest: true });
  value.start(); value.start();
  assert.equal(value.status(), 'FAILED');
  value.release();
  for (let attempt = 0; attempt < 10; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(value.requests.length, 0);
});

test('script failures and rejections suppress provider exception property inspection', async () => {
  for (const event of ['error', 'unhandledrejection']) {
    const value = fixture(); value.start(); await waitFor(value, 'READY');
    let prevented = false;
    value.events.get(event)({ preventDefault() { prevented = true; },
      get reason() { throw new Error('MUST_NOT_INSPECT'); }, get message() { throw new Error('MUST_NOT_INSPECT'); } });
    assert.equal(prevented, true); assert.equal(value.status(), 'FAILED');
  }
});

test('owned HTML loads control before support/application chunks and native initialization', () => {
  const html = fs.readFileSync(path.join(assets, 'native-bootstrap.html'), 'utf8');
  const order = ['control.js', 'support.js', 'utilities.js', 'bundle.js', 'legacy.js', 'initialize.js'].map(value => html.indexOf(value));
  assert.ok(order.every(value => value >= 0));
  assert.ok(order.every((value, index) => index === 0 || value > order[index - 1]));
  assert.ok(!html.includes('https://abema.tv/video/'));
});

test('two configured episodes bind modern raw metadata, gateway, source and license through the actual orchestrator', async () => {
  for (const id of ['394-72_s10_p8510', 'fixture-series_p2']) {
    const value = fixture(); value.start(true, id); await waitFor(value, 'READY');
    assert.equal(value.requests[0].request.credentials, 'omit');
    assert.equal(value.requests[2].uri.href, 'https://api.p-c3-e.abema-tv.com/v1/video/programs/' + id);
    assert.equal(value.requests[3].uri.pathname, '/v1/playbackResources/TEST_ARIN');
    assert.equal(value.evaluate('observed.sources[0].content.source.programId'), id);
    const binding = JSON.parse(value.evaluate(`window['${name}'].sourceBinding()`));
    assert.equal(binding.episodeId, id);
    assert.equal(new URL(binding.uri).pathname, '/program/' + id + '/manifest.mpd');
    assert.deepEqual(new URL(binding.uri).searchParams.getAll('t'), ['TEST_MEDIA']);
    assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
    const request = value.requests.at(-1);
    assert.equal(request.uri.searchParams.get('ct'), 'program');
    assert.equal(request.uri.searchParams.get('cid'), id);
    assert.equal(request.uri.searchParams.get('t'), 'TEST_MEDIA');
    assert.equal(value.evaluate('observed.operation.length'), 1);
    assert.ok(value.take()); assert.equal(value.take(), null);
  }
});

// Kotlin checks each configured identity's grammar with the shared core
// (identity-valid.json, #1374); the page refuses only another kind of value.
test('configured identity is validated before guest and coherent origin cannot fall back to the historical API', async () => {
  for (const id of [1, {}, ['episode'], false]) {
    const value = fixture(); value.start(true, id);
    assert.equal(value.requests.length, 0); assert.equal(value.status(), undefined);
  }
  const value = fixture({ apiOrigin: 'https://api.abema.io' });
  value.start(true, '394-72_s10_p8510'); await waitFor(value, 'FAILED');
  assert.equal(value.requests.length, 0);
});

test('configured raw and converted identity/ARIN must agree before unchanged gateway invocation', async () => {
  const id = '394-72_s10_p8510';
  for (const options of [
    { program: freeProgram() }, { convertedProgram: freeProgram() },
    { convertedProgram: { ...freeProgram(id), playback: { arin: 'OTHER_ARIN' } } },
    ...['', 'x'.repeat(257), 'fixture/arin', '.', '..', 1].map(arin => ({ program: { ...freeProgram(id), playback: { arin } } })),
  ]) {
    const value = fixture(options); value.start(true, id); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, 3); assert.equal(value.evaluate('observed.sources.length'), 0);
    assert.equal(value.begin(challenge), 'REFUSED');
  }
  const wrongGateway = fixture({ gatewayArin: 'OTHER_ARIN' }); wrongGateway.start(true, id);
  await waitFor(wrongGateway, 'FAILED'); assert.equal(wrongGateway.requests.length, 3);
});

test('selected source and license each require exact episode and single current media token', async () => {
  const id = '394-72_s10_p8510';
  const base = 'https://ds-vod-abematv.akamaized.net/program/' + id + '/manifest.mpd';
  for (const options of [
    ...[base, base + '?t=WRONG', base + '?t=TEST_MEDIA&t=TEST_MEDIA', base.replace(id, id + '-other') + '?t=TEST_MEDIA']
      .map(mediaURL => ({ mediaURL })),
    { rawStreams: [replayStream({ manifestChain: [{ url: base + '?t=OLD', adInsertion: { mode: 0 } }] })] },
    ...['?t=TEST_MEDIA', '?t=WRONG&ct=program&cid=' + id,
      '?t=TEST_MEDIA&ct=channel&cid=' + id, '?t=TEST_MEDIA&ct=program&cid=394-72_s10_p8529',
      '?t=TEST_MEDIA&ct=program&cid=' + id + '&t=TEST_MEDIA'].map(query =>
      ({ licenseURL: 'https://license.p-c3-e.abema-tv.com/abematv-dash' + query })),
  ]) {
    const value = fixture(options); value.start(true, id); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, options.licenseURL ? 'CONFIG' : 'SOURCE');
    assert.equal(value.begin(challenge), 'REFUSED');
    assert.equal(value.requests.some(request => request.uri.pathname === '/abematv-dash'), false);
  }
});
test('configured metadata refuses whole-response duplicate, UTF8, size, depth and trailing corruption', async () => {
  const id = '394-72_s10_p8510', endpoint = '/v1/video/programs/' + id;
  const valid = JSON.stringify(freeProgram(id));
  for (const text of [valid + ' trailing', valid.replace('"id":', '"id":"' + id + '","i\\u0064":'),
    valid.slice(0, -1) + ',"ignored":' + '['.repeat(17) + '0' + ']'.repeat(17) + '}',
    valid.slice(0, -1) + ',"ignored":"' + 'x'.repeat(512 * 1024) + '"}',
    valid.slice(0, -1) + ',"ignored":"\\ud800"}']) {
    const value = fixture({ responseTexts: { [endpoint]: text } });
    value.start(true, id); await waitFor(value, 'FAILED'); assert.equal(value.requests.length, 3);
  }
  const invalidUtf8 = fixture({ responseBytes: { [endpoint]: new Uint8Array([0xc3, 0x28]) } });
  invalidUtf8.start(true, id); await waitFor(invalidUtf8, 'FAILED'); assert.equal(invalidUtf8.requests.length, 3);
});

test('configured stop rejects delayed metadata and duplicate feeds use independent guest/helper/exchange state', async () => {
  const id = '394-72_s10_p8510';
  const delayed = fixture({ deferProgram: true }); delayed.start(true, id);
  for (let at = 0; at < 100 && delayed.requests.length < 3; at++) await new Promise(resolve => setImmediate(resolve));
  delayed.stop(); delayed.release(); await waitFor(delayed, 'STOPPED');
  for (let at = 0; at < 5; at++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(delayed.requests.length, 3); assert.equal(delayed.evaluate('observed.sources.length'), 0);
  const first = fixture(), second = fixture(); first.start(true, id); second.start(true, id);
  await Promise.all([waitFor(first, 'READY'), waitFor(second, 'READY')]);
  first.stop(); assert.equal(second.status(), 'READY');
  assert.equal(second.begin(challenge), 'WORKING'); await waitFor(second, 'RESPONSE');
  assert.equal(first.evaluate('observed.operation.length'), 0);
  assert.equal(second.evaluate('observed.operation.length'), 1);
});

test('exact free ended slot binds both IDs and preserves provider selector defaults and slot license', async () => {
  for (const freeEnd of [undefined, 0, futureSeconds]) {
    const slot = freeSlot(); if (freeEnd !== undefined) slot.timeshiftFreeEndAt = freeEnd;
    const value = fixture({ configuredSlot: true, slot }); value.startSlot('sumo/fixture-slot');
    await waitFor(value, 'READY');
    assert.deepEqual(value.requests.map(item => item.uri.pathname), [
      '/api/auth/login/guest', '/v1/media/token', '/now-on-air/abema-news', '/v1/media/slots/fixture-slot',
    ]);
    assert.ok(value.requests.every(item => item.request.credentials === 'omit'));
    assert.equal(value.requests.at(-1).uri.search, '?include=payperview');
    const binding = JSON.parse(value.evaluate(`window['${name}'].slotBinding()`));
    assert.equal(binding.channelId, 'sumo'); assert.equal(binding.slotId, 'fixture-slot');
    assert.equal(new URL(binding.uri).searchParams.get('t'), 'TEST_MEDIA');
    assert.equal(value.evaluate(`window['${name}'].sourceBinding()`), null);
    assert.equal(value.evaluate('observed.legacy.length'), 1);
    const selected = JSON.parse(value.evaluate('JSON.stringify(observed.legacy[0])'));
    assert.equal(selected.enforcePlainStream, false); assert.equal(selected.preferDashPlaylist, true);
    assert.equal(selected.ua.os.name, 'Android'); assert.equal(selected.sourceParam.contentId, 'fixture-slot');
    assert.equal(selected.sourceParam.cffId, 0); assert.equal(selected.sourceParam.dtid, null);
    assert.equal(value.evaluate('observed.sources.length'), 0);
    assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
    const license = value.requests.at(-1).uri;
    assert.equal(license.searchParams.get('ct'), 'slot'); assert.equal(license.searchParams.get('cid'), 'fixture-slot');
    assert.equal(license.searchParams.get('t'), 'TEST_MEDIA');
    assert.equal(value.take() !== null, true); assert.equal(value.status(), 'STOPPED');
    assert.equal(value.evaluate(`window['${name}'].slotBinding()`), null);
  }
});

test('exact ACCOUNT Premium admits ended ordinary slots through the general window with unchanged source and license binding', async () => {
  for (const freeFlag of [undefined, false, true]) {
    const slot = freeSlot(); slot.flags.timeshiftFree = freeFlag;
    slot.timeshiftFreeEndAt = fixtureNow / 1000 - 1;
    const value = fixture({ configuredSlot: true, account: slotPremiumAccount(), forbidGuest: true, slot });
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
    assert.deepEqual(value.requests.map(item => item.uri.pathname), [
      '/v1/media/token', '/now-on-air/abema-news', '/v1/media/slots/fixture-slot',
    ]);
    assert.ok(value.requests.every(item => item.request.credentials === 'omit'));
    assert.equal(value.requests.at(-1).request.headers.Authorization, 'Bearer ACCOUNT_BEARER');
    assert.equal(value.evaluate('observed.legacy.length'), 1);
    const selection = JSON.parse(value.evaluate('JSON.stringify(observed.legacy[0])'));
    assert.equal(selection.sourceParam.contentId, 'fixture-slot');
    assert.equal(selection.sourceParam.mediaToken, 'TEST_MEDIA');
    assert.equal(selection.sourceParam.cffId, 0); assert.equal(selection.sourceParam.dtid, null);
    assert.equal(selection.enforcePlainStream, false); assert.equal(selection.preferDashPlaylist, true);
    assert.equal(selection.ua.os.name, 'Android');
    const binding = JSON.parse(value.evaluate(`window['${name}'].slotBinding()`));
    assert.equal(binding.channelId, 'sumo'); assert.equal(binding.slotId, 'fixture-slot');
    assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
    const license = value.requests.at(-1).uri;
    assert.equal(license.searchParams.get('ct'), 'slot'); assert.equal(license.searchParams.get('cid'), 'fixture-slot');
    assert.equal(license.searchParams.get('t'), 'TEST_MEDIA'); assert.ok(value.take());
  }
});

test('account identity without explicit Premium never admits nonfree ordinary slots', async () => {
  for (const timeshiftFree of [undefined, false, 'true']) {
    const slot = freeSlot(); slot.flags.timeshiftFree = timeshiftFree;
    const value = fixture({ configuredSlot: true, account: savedAccount(), forbidGuest: true, slot });
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
    assert.equal(value.evaluate('observed.legacy.length'), 0);
    assert.equal(value.evaluate('observed.operation.length'), 0);
    assert.equal(value.begin(challenge), 'REFUSED');
    assert.equal(value.requests.some(item => item.uri.pathname === '/abematv-dash'), false);
  }
});

test('ACCOUNT without Premium preserves the existing free-window fallback and refusal', async () => {
  for (const freeEnd of [undefined, 0, futureSeconds, fixtureNow / 1000 - 1]) {
    const slot = freeSlot(); slot.timeshiftFreeEndAt = freeEnd;
    const value = fixture({ configuredSlot: true, account: savedAccount(), forbidGuest: true, slot });
    value.startSlot('sumo/fixture-slot');
    await waitFor(value, freeEnd === fixtureNow / 1000 - 1 ? 'FAILED' : 'READY');
    assert.equal(value.evaluate('observed.legacy.length'), freeEnd === fixtureNow / 1000 - 1 ? 0 : 1);
    assert.equal(value.requests.some(item => item.uri.pathname === '/api/auth/login/guest'), false);
    value.stop();
  }
});

test('Premium context requires exact keys typed future expiry and matching selected slot before any HTTP', async () => {
  const exact = slotPremiumAccount().slotPremium;
  for (const slotPremium of [null, false, true, [], {}, { ...exact, extra: true },
    { ...exact, channelId: 'other-channel' }, { ...exact, slotId: 'other-slot' },
    { ...exact, channelId: ['sumo'] }, { ...exact, slotId: null },
    { ...exact, expiresAtMs: fixtureNow }, { ...exact, expiresAtMs: fixtureNow - 1 },
    { ...exact, expiresAtMs: String(exact.expiresAtMs) }, { ...exact, expiresAtMs: exact.expiresAtMs + 0.5 },
    { ...exact, expiresAtMs: Number.MAX_SAFE_INTEGER + 1 }]) {
    const value = fixture({ configuredSlot: true, account: { ...savedAccount(), slotPremium }, forbidGuest: true });
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, 0); assert.equal(value.evaluate('observed.legacy.length'), 0);
    assert.equal(value.evaluate('observed.operation.length'), 0);
    assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED');
  }
  for (const launch of [value => value.start(true, 'fixture-episode'), value => value.startChannel('sumo'),
    value => value.start(false), value => value.start(true)]) {
    const value = fixture({ account: slotPremiumAccount(), forbidGuest: true });
    launch(value); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, 0); assert.equal(value.evaluate('observed.legacy.length'), 0);
    assert.equal(value.begin(challenge), 'REFUSED');
  }
});

test('Premium and original account expiry independently revoke READY before the license request', async () => {
  for (const [premiumExpiry, nowMs] of [[fixtureNow + 300000, fixtureNow + 300000],
    [fixtureNow + 900000, fixtureNow + 600000]]) {
    const options = { configuredSlot: true, account: slotPremiumAccount(premiumExpiry), forbidGuest: true };
    const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
    const count = value.requests.length; options.nowMs = nowMs;
    assert.equal(value.evaluate(`window['${name}'].slotBinding()`), null);
    assert.equal(value.begin(challenge), 'REFUSED'); assert.equal(value.requests.length, count);
    assert.equal(value.metadata().failure, 'TIMER_EXPIRED');
  }
});

test('Premium rollback is sticky against the latest admitted wall clock', async () => {
  const options = { configuredSlot: true, account: slotPremiumAccount(), forbidGuest: true };
  const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
  options.nowMs = fixtureNow + 1000; assert.equal(value.status(), 'READY');
  options.nowMs = fixtureNow + 500; assert.equal(value.status(), 'FAILED');
  options.nowMs = fixtureNow + 1500; assert.equal(value.begin(challenge), 'REFUSED');
  assert.equal(value.metadata().failure, 'TIMER_EXPIRED');
  assert.equal(value.requests.some(item => item.uri.pathname === '/abematv-dash'), false);
});

test('late region or slot metadata after Premium expiry cannot select a source or start another request', async () => {
  for (const [deferred, requestCount] of [['deferRegion', 2], ['deferSlot', 3]]) {
    const options = { configuredSlot: true, account: slotPremiumAccount(), forbidGuest: true, [deferred]: true };
    const value = fixture(options); value.startSlot('sumo/fixture-slot');
    await waitForRequests(value, requestCount);
    options.nowMs = fixtureNow + 300000; value.release(); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, requestCount);
    assert.equal(value.evaluate('observed.legacy.length'), 0); assert.equal(value.evaluate('observed.operation.length'), 0);
    assert.equal(value.begin(challenge), 'REFUSED'); assert.equal(value.metadata().failure, 'TIMER_EXPIRED');
  }
});

test('late license after Premium expiry cannot invoke the opaque helper or publish its response', async () => {
  const options = { configuredSlot: true, account: slotPremiumAccount(), forbidGuest: true, deferLicense: true };
  const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
  assert.equal(value.begin(challenge), 'WORKING'); await waitForRequests(value, 4);
  options.nowMs = fixtureNow + 300000; value.release(); await waitFor(value, 'FAILED');
  assert.equal(value.evaluate('observed.operation.length'), 0); assert.equal(value.take(), null);
  assert.equal(value.requests.length, 4); assert.equal(value.metadata().failure, 'TIMER_EXPIRED');
});

test('Premium expiry after response completion clears the unpublished response at take', async () => {
  const options = { configuredSlot: true, account: slotPremiumAccount(), forbidGuest: true };
  const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
  assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
  options.nowMs = fixtureNow + 300000;
  assert.equal(value.take(), null); assert.equal(value.status(), 'FAILED');
  assert.equal(value.metadata().failure, 'TIMER_EXPIRED');
});

test('ongoing exact Chase selects only returned chasePlayback and binds the same account token slot and license', async () => {
  for (const premium of [false, true]) {
    const slot = chaseSlot(); if (premium) delete slot.timeshiftFreeEndAt;
    const account = slotChaseAccount(); if (premium) account.slotPremium = slotPremiumAccount().slotPremium;
    const value = fixture({ configuredSlot: true, account, forbidGuest: true, slot });
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
    assert.deepEqual(value.requests.map(item => item.uri.pathname), [
      '/v1/media/token', '/now-on-air/abema-news', '/v1/media/slots/fixture-slot',
    ]);
    const binding = JSON.parse(value.evaluate(`window['${name}'].slotBinding()`));
    assert.deepEqual(Object.keys(binding), ['channelId', 'slotId', 'uri', 'chase']);
    assert.equal(binding.chase, true); assert.equal(binding.channelId, 'sumo'); assert.equal(binding.slotId, 'fixture-slot');
    assert.equal(new URL(binding.uri).pathname, '/growing/fixture-slot/manifest.mpd');
    assert.equal(value.evaluate('observed.legacy.length'), 1);
    const selection = JSON.parse(value.evaluate('JSON.stringify(observed.legacy[0])'));
    assert.equal(selection.sourceParam.playlists.dash, slot.chasePlayback.dash);
    assert.equal(selection.sourceParam.contentId, 'fixture-slot'); assert.equal(selection.sourceParam.mediaToken, 'TEST_MEDIA');
    assert.equal(selection.enforcePlainStream, false); assert.equal(selection.sourceParam.cffId, 0);
    assert.equal(selection.sourceParam.dtid, null); assert.equal(selection.ua.os.name, 'Android');
    assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE');
    const license = value.requests.at(-1).uri;
    assert.equal(license.searchParams.get('ct'), 'slot'); assert.equal(license.searchParams.get('cid'), 'fixture-slot');
    assert.equal(license.searchParams.get('t'), 'TEST_MEDIA'); assert.ok(value.take());
  }
});

// Kotlin claims a Chase candidate's authority IDs, which the shared core's
// subscription read bounds (#1374); the page gets only the candidate's window.
test('Chase context validates exact selected scope and positive integer candidate expiry before HTTP', async () => {
  const exact = pageAccount(slotChaseAccount()).slotChase;
  for (const slotChase of [null, false, true, [], {}, { ...exact, extra: true },
    { ...exact, channelId: 'other-channel' }, { ...exact, slotId: 'other-slot' },
    { ...exact, channelId: ['sumo'] }, { ...exact, expiresAtMs: 0 }, { ...exact, expiresAtMs: -1 }, { ...exact, expiresAtMs: String(exact.expiresAtMs) },
    { ...exact, expiresAtMs: exact.expiresAtMs + 0.5 }, { ...exact, expiresAtMs: Number.MAX_SAFE_INTEGER + 1 }]) {
    const value = fixture({ configuredSlot: true, account: { ...savedAccount(), slotChase }, forbidGuest: true });
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, 0); assert.equal(value.evaluate('observed.legacy.length'), 0);
    assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED');
  }
  for (const launch of [value => value.start(true, 'fixture-episode'), value => value.startChannel('sumo'),
    value => value.start(false), value => value.start(true)]) {
    const value = fixture({ account: slotChaseAccount(), forbidGuest: true });
    launch(value); await waitFor(value, 'FAILED'); assert.equal(value.requests.length, 0);
  }
});

test('Chase authority IDs preserve raw identity without trimming coercing or a guessed ID grammar', async () => {
  for (const id of ['opaque authority /:日本語', ' padded ', 'x'.repeat(256)]) {
    const slot = chaseSlot(); slot.chasePlayFeatureAuthorityIds = [id];
    const value = fixture({ configuredSlot: true, account: slotChaseAccount(undefined, [id]), forbidGuest: true, slot });
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY'); value.stop();
  }
  for (const ids of [['CHASE_AUTHORITY '], [String(123)], ['other'], [], [null], [123], [''], ['same', 'same']]) {
    const slot = chaseSlot(); slot.chasePlayFeatureAuthorityIds = ids;
    const value = fixture({ configuredSlot: true, account: slotChaseAccount(), forbidGuest: true, slot });
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
    assert.equal(value.evaluate('observed.legacy.length'), 0); assert.equal(value.evaluate('observed.operation.length'), 0);
  }
});

test('Chase admits the native thousand-ID bound without an invented smaller limit', async () => {
  const ids = Array.from({ length: 1000 }, (_, index) => 'authority-' + index);
  const slot = chaseSlot(); slot.chasePlayFeatureAuthorityIds = ids;
  const value = fixture({ configuredSlot: true, account: slotChaseAccount(undefined, ids), forbidGuest: true, slot });
  value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY'); value.stop();
});

test('no absent guest expired or unmatched account authority may start Chase or fall back to ordinary source', async () => {
  for (const account of [undefined, savedAccount(), slotChaseAccount(fixtureNow - 1), slotChaseAccount(fixtureNow),
    slotChaseAccount(undefined, ['UNRELATED'])]) {
    const options = { configuredSlot: true, slot: chaseSlot() };
    if (account !== undefined) { options.account = account; options.forbidGuest = true; }
    const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
    assert.equal(value.evaluate('observed.legacy.length'), 0); assert.equal(value.evaluate('observed.operation.length'), 0);
    assert.equal(value.requests.some(item => item.uri.pathname === '/abematv-dash' || item.uri.pathname === '/v1/channels'), false);
    assert.equal(value.begin(challenge), 'REFUSED');
  }
});

test('expired unused Chase candidates neither alter nor revoke ended ordinary binding and exchange', async () => {
  for (const expiry of [fixtureNow - 1, fixtureNow + 1000]) {
    const options = { configuredSlot: true, account: slotChaseAccount(expiry), forbidGuest: true, slot: freeSlot() };
    const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
    options.nowMs = fixtureNow + 2000;
    const binding = JSON.parse(value.evaluate(`window['${name}'].slotBinding()`));
    assert.deepEqual(Object.keys(binding), ['channelId', 'slotId', 'uri']);
    assert.equal(new URL(binding.uri).pathname, '/occurrence/fixture-slot/manifest.mpd');
    assert.equal(value.begin(challenge), 'WORKING'); await waitFor(value, 'RESPONSE'); assert.ok(value.take());
  }
});

test('Chase keeps the advertised alternate the selector chooses without ordinary or ARIN fallback', async () => {
  const slot = chaseSlot(); slot.chasePlayback.yospace = {
    dash: 'https://ds-vod-abematv.akamaized.net/selected-ad/fixture-slot/manifest.mpd' };
  const advertised = fixture({ configuredSlot: true, account: slotChaseAccount(), forbidGuest: true, slot, selectYospace: true });
  advertised.startSlot('sumo/fixture-slot'); await waitFor(advertised, 'READY');
  assert.equal(new URL(JSON.parse(advertised.evaluate(`window['${name}'].slotBinding()`)).uri).pathname,
    '/selected-ad/fixture-slot/manifest.mpd'); advertised.stop();
  // A refused Chase source stops before the selector.
  const refused = fixture({ configuredSlot: true, account: slotChaseAccount(), forbidGuest: true, slot: chaseSlot(),
    core: { slot: refusal('SOURCE') } });
  refused.startSlot('sumo/fixture-slot'); await waitFor(refused, 'FAILED');
  assert.equal(refused.evaluate('observed.legacy.length'), 0); assert.equal(refused.metadata().phase, 'SOURCE');
});
test('late metadata after Chase candidate expiry refuses before selection but leaves ended ordinary available', async () => {
  for (const ongoing of [false, true]) {
    const options = { configuredSlot: true, account: slotChaseAccount(fixtureNow + 1000), forbidGuest: true,
      slot: ongoing ? chaseSlot() : freeSlot(), deferSlot: true };
    const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitForRequests(value, 3);
    options.nowMs = fixtureNow + 2000; value.release(); await waitFor(value, ongoing ? 'FAILED' : 'READY');
    assert.equal(value.evaluate('observed.legacy.length'), ongoing ? 0 : 1);
    assert.equal(value.requests.length, 3); value.stop();
  }
});

test('selected Chase expiry revokes READY late license and take without a second source or exchange', async () => {
  for (const point of ['READY', 'LICENSE', 'TAKE']) {
    const options = { configuredSlot: true, account: slotChaseAccount(fixtureNow + 1000), forbidGuest: true,
      slot: chaseSlot(), deferLicense: point === 'LICENSE' };
    const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
    if (point !== 'READY') {
      assert.equal(value.begin(challenge), 'WORKING');
      if (point === 'LICENSE') await waitForRequests(value, 4); else await waitFor(value, 'RESPONSE');
    }
    options.nowMs = fixtureNow + 1000;
    if (point === 'LICENSE') { value.release(); await waitFor(value, 'FAILED'); assert.equal(value.evaluate('observed.operation.length'), 0); }
    assert.equal(value.take(), null); assert.equal(value.begin(challenge), 'REFUSED');
    assert.equal(value.evaluate(`window['${name}'].slotBinding()`), null);
    assert.equal(value.metadata().failure, 'TIMER_EXPIRED'); assert.equal(value.evaluate('observed.legacy.length'), 1);
  }
});

test('Chase retains one selected occurrence after its broadcast ends without automatic mode or channel transition', async () => {
  const slot = chaseSlot(); slot.endAt = fixtureNow / 1000 + 1;
  const options = { configuredSlot: true, account: slotChaseAccount(), forbidGuest: true, slot };
  const value = fixture(options); value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
  const count = value.requests.length; options.nowMs = fixtureNow + 2000;
  const binding = JSON.parse(value.evaluate(`window['${name}'].slotBinding()`));
  assert.equal(binding.chase, true); assert.equal(new URL(binding.uri).pathname, '/growing/fixture-slot/manifest.mpd');
  assert.equal(value.requests.length, count); value.stop();
});

test('slot response requires the object envelope and exact nested identities before source or helper activity', async () => {
  const invalid = [null, [], 1, 'slot', freeSlot(), {}, { slot: null }, { slot: [] }, { slot: 1 }, { slot: 'slot' },
    { slot: {} }, { slot: { ...freeSlot(), id: 'other-slot' } },
    { slot: { ...freeSlot(), channelId: 'other-channel' } },
    { id: 'fixture-slot', channelId: 'sumo', slot: { ...freeSlot(), id: 'other-slot' } },
    { id: 'fixture-slot', channelId: 'sumo', slot: { ...freeSlot(), channelId: 'other-channel' } }];
  for (const slotResponse of invalid) {
    const value = fixture({ configuredSlot: true, slotResponse }); value.startSlot('sumo/fixture-slot');
    await waitFor(value, 'FAILED'); assert.equal(value.metadata().phase, 'CONTENT');
    assert.equal(value.requests.length, 4); assert.equal(value.evaluate('observed.legacy.length'), 0);
    assert.equal(value.evaluate('observed.operation.length'), 0);
    assert.equal(value.evaluate(`window['${name}'].slotBinding()`), null); assert.equal(value.begin(challenge), 'REFUSED');
    assert.equal(value.requests.some(item => item.uri.pathname === '/abematv-dash'), false);
  }
});

test('slot region status true checks exact CDN and failure refuses before metadata without treating200asJapan', async () => {
  const valid = fixture({ configuredSlot: true, regionPage: slotRegion({ status: true }) });
  valid.startSlot('sumo/fixture-slot'); await waitFor(valid, 'READY');
  assert.equal(valid.requests[3].uri.href, 'https://ds-glb-linear-abematv.akamaized.net/region');
  for (const status of [403, 302]) {
    const value = fixture({ configuredSlot: true, regionPage: slotRegion({ status: true }), statuses: { '/region': status } });
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
    assert.equal(value.requests.length, 4); assert.equal(value.evaluate('observed.legacy.length'), 0);
  }
});

test('slot region accepts either reviewed provider-selected endpoint and only those for its CDN check', async () => {
  const cdnURL = 'https://ds-linear-abematv.akamaized.net/region';
  for (const status of [false, true]) {
    const value = fixture({ configuredSlot: true, regionPage: slotRegion({ cdnURL, status }) });
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'READY');
    assert.equal(value.requests.some(item => item.uri.href === cdnURL), status);
    assert.equal(value.requests.some(item => item.uri.pathname === '/v1/media/slots/fixture-slot'), true);
  }
  const value = fixture({ configuredSlot: true, regionPage: slotRegion({ cdnURL, status: true }), statuses: { '/region': 403 } });
  value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
  assert.equal(value.metadata().phase, 'SLOT_REGION_CDN'); assert.equal(value.metadata().failure, 'HTTP_REFUSED');
  assert.equal(value.requests.some(item => item.uri.pathname === '/v1/media/slots/fixture-slot'), false);
  // Only the core's region read names the CDN check (bootstrap-region.json, #1374).
  for (const other of [null, 7, '']) {
    const value = fixture({ configuredSlot: true, regionPage: slotRegion({ cdnURL, status: true }),
      core: { region: { status: true, cdnUrl: other, objectJson: '{}' } } });
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'SLOT_REGION_PAGE'); assert.equal(value.metadata().failure, 'UNKNOWN');
    assert.equal(value.requests.length, 3);
  }
});
test('slot selected manifest is checked by Kotlin and keeps the original ad selection', async () => {
  const selected = 'https://ds-vod-abematv.akamaized.net/occurrence/fixture-slot/manifest.mpd?t=TEST_MEDIA&enc=clear&dt=pc_chrome&ut=1&ccf=0';
  for (const selectedURL of [selected.replace('/fixture-slot/', '/other-slot/'), selected.replace('t=TEST_MEDIA', 't=OTHER_MEDIA'),
    selected + '&t=TEST_MEDIA']) {
    const value = fixture({ configuredSlot: true, selectedURL }); value.startSlot('sumo/fixture-slot');
    await waitFor(value, 'FAILED'); assert.equal(value.requests.length, 4); assert.equal(value.metadata().phase, 'SOURCE');
    assert.equal(value.evaluate('observed.legacy.length'), 1); assert.equal(value.begin(challenge), 'REFUSED');
  }
  const slot = freeSlot(); slot.playback.yospace = { dash: 'https://ds-vod-abematv.akamaized.net/other-slot/manifest.mpd' };
  const unused = fixture({ configuredSlot: true, slot }); unused.startSlot('sumo/fixture-slot'); await waitFor(unused, 'READY');
  assert.equal(unused.evaluate('observed.legacy[0].sourceParam.playlists.yospace.dash'), slot.playback.yospace.dash);
  assert.equal(unused.evaluate('observed.legacy[0].sourceParam.isDrm'), false);
  assert.equal(unused.evaluate('observed.legacy[0].sourceParam.cffId'), 0);
  const chosen = fixture({ configuredSlot: true, slot, selectYospace: true }); chosen.startSlot('sumo/fixture-slot');
  await waitFor(chosen, 'FAILED'); assert.equal(chosen.evaluate('observed.legacy.length'), 1);
});
test('slot stop and timer reject ignored-abort late region or metadata without source fallback', async () => {
  for (const [option, count] of [['deferRegion', 3], ['deferSlot', 4]]) {
    for (const timed of [false, true]) {
      const value = fixture({ configuredSlot: true, [option]: true }); value.startSlot('sumo/fixture-slot');
      await waitForRequests(value, count); if (timed) value.expireTimers(); else value.stop();
      value.release(); await waitFor(value, timed ? 'FAILED' : 'STOPPED');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(value.requests.length, count); assert.equal(value.evaluate('observed.legacy.length'), 0);
      assert.equal(value.evaluate(`window['${name}'].slotBinding()`), null); assert.equal(value.begin(challenge), 'REFUSED');
    }
  }
});

test('slot identity and mutually exclusive resource arguments reject before any provider operation', () => {
  // The slot grammar is the core's (identity-valid.json, #1374); the page
  // refuses only a value that is not one channel and one slot.
  for (const id of ['sumo', 'sumo/fixture-slot/extra', 42, null]) {
    const value = fixture({ configuredSlot: true }); value.startSlot(id);
    assert.equal(value.requests.length, 0); assert.equal(value.status(), undefined);
  }
  for (const args of ["true, 'fixture-episode', undefined, 'sumo/fixture-slot'",
    "true, undefined, 'sumo', 'sumo/fixture-slot'", "false, undefined, undefined, 'sumo/fixture-slot'"]) {
    const value = fixture({ configuredSlot: true });
    value.evaluate(`window.__tachiaiStartNativeBootstrap('${nonce}', ${args})`);
    assert.equal(value.requests.length, 0); assert.equal(value.status(), undefined);
  }
});

test('malformed replay deliveries reject before any provider operation', () => {
  // The host names the deliveries its player plays (#1563), as the core's
  // AbemaReplayDelivery does; anything else is refused before initializing.
  for (const deliveries of ['"hlsCustomRawKey"', '[]', '["fairPlay"]', '["hlsCustomRawKey","hlsCustomRawKey"]',
    '["dashCustomClearKey","hlsCustomRawKey","dashCustomClearKey"]', 'null', '[1]']) {
    const value = fixture();
    value.evaluate(`window.__tachiaiStartNativeBootstrap('${nonce}', true, 'fixture-episode', undefined, undefined, ` +
      `undefined, undefined, undefined, undefined, undefined, undefined, ${deliveries})`);
    assert.equal(value.requests.length, 0); assert.equal(value.status(), undefined);
  }
  for (const deliveries of ['["dashCustomClearKey"]', '["hlsCustomRawKey"]', '["hlsCustomRawKey","dashCustomClearKey"]']) {
    const value = fixture();
    value.evaluate(`window.__tachiaiStartNativeBootstrap('${nonce}', true, 'fixture-episode', undefined, undefined, ` +
      `undefined, undefined, undefined, undefined, undefined, undefined, ${deliveries})`);
    assert.notEqual(value.status(), undefined);
  }
});

test('a raw-key HLS host observes a slot\'s gateway stream classes and selects nothing', async () => {
  const stream = (technology, system, rawKey, manifests, providerAccept = true) => ({ streamingTechnology: technology,
    drm: system ? { systemId: system } : undefined, rawKey, manifests, providerAccept });
  const manifest = (path, mode) => ({ url: 'https://vod-abematv.akamaized.net/' + path, adInsertion: { mode } });
  const rawStreams = [
    stream('FIXTURE_HLS', 'FIXTURE_CUSTOM', true, [manifest('slot/fixture-slot/playlist.m3u8', 2)]),
    stream('FIXTURE_DASH', 'FIXTURE_CUSTOM', false, [manifest('slot/fixture-slot/manifest.mpd', 0)], false),
    stream('FIXTURE_HLS', 'FIXTURE_UNKNOWN', false, [manifest('slot/other/playlist.m3u8', 9)]),
  ];
  const observe = async deliveries => {
    const value = fixture({ configuredSlot: true, rawStreams });
    value.evaluate(`window.__tachiaiStartNativeBootstrap('${nonce}', true, undefined, undefined, 'sumo/fixture-slot', ` +
      `undefined, undefined, undefined, true, true, undefined, ${deliveries})`);
    const call = (fn, ...args) => value.evaluate(`window['${name}']?.${fn}(...${JSON.stringify(args)})`);
    const read = async handle => {
      assert.equal(typeof handle, 'number');
      await waitUntil(() => JSON.parse(call('reply', handle)).state === 'DONE');
      const { length } = JSON.parse(call('reply', handle));
      return length ? call('body', handle, 0) : '';
    };
    await waitUntil(() => call('step') === 'token');
    await read(call('token', urls.mediaToken('ja', 'Asia/Tokyo')));
    assert.equal(call('mediaToken', 'TEST_MEDIA', appVersion), 'ACCEPTED');
    await read(call('region', urls.region));
    await read(call('slot', urls.slot('fixture-slot')));
    return { value, call, read };
  };
  const { value, call, read } = await observe('["hlsCustomRawKey"]');
  assert.equal(call('step'), 'linear,slotSource,slotStreams');
  const text = await read(call('slotStreams', 'TEST_ARIN', urls.gateway('TEST_ARIN')));
  const rows = JSON.parse(text);
  assert.deepEqual(rows.filter(row => row.kind === 'vod'), [
    { kind: 'vod', technology: 'hls', system: 'custom', rawKey: true, provider: true, playable: true, manifests: 1, ads: ['CSAI'], named: 1 },
    { kind: 'vod', technology: 'dash', system: 'custom', rawKey: false, provider: false, playable: false, manifests: 1, ads: ['NONE'], named: 1 },
    { kind: 'vod', technology: 'hls', system: 'other', rawKey: false, provider: true, playable: false, manifests: 1, ads: ['other'], named: 0 },
  ]);
  assert.equal(/https?:|fixture-slot|TEST_ARIN|TEST_MEDIA/.test(text), false);
  assert.equal(value.evaluate('observed.media.length + observed.configurations.length + observed.legacy.length'), 0);
  assert.equal(value.requests.some(({ uri }) => uri.pathname === '/abematv-dash'), false);
  assert.equal(value.evaluate(`window['${name}'].selectedSource()`), null);
  // The gateway is asked only at the URL handed in; another is no empty offer.
  const other = await observe('["hlsCustomRawKey"]');
  other.call('slotStreams', 'TEST_ARIN', urls.gateway('OTHER_ARIN')); await waitFor(other.value, 'FAILED');
  assert.equal(other.value.requests.some(({ uri }) => uri.pathname.startsWith('/v1/playbackResources/')), false);
  // A host that plays DASH, as Android does, has no such step.
  for (const deliveries of ['undefined', '["dashCustomClearKey"]', '["hlsCustomRawKey","dashCustomClearKey"]']) {
    const dash = await observe(deliveries);
    assert.equal(dash.call('step'), 'linear,slotSource');
    assert.equal(dash.call('slotStreams', 'TEST_ARIN', urls.gateway('TEST_ARIN')) ?? null, null);
    assert.equal(dash.value.status(), 'FAILED');
    assert.equal(dash.value.requests.some(({ uri }) => uri.pathname.startsWith('/v1/playbackResources/')), false);
  }
});

test('slot answer encoding corruption and byte bound refuse in the page before Kotlin reads it', async () => {
  const endpoint = '/v1/media/slots/fixture-slot';
  const valid = JSON.stringify({ slot: freeSlot() });
  for (const options of [{ responseBytes: { [endpoint]: new Uint8Array([0xc3, 0x28]) } },
    { responseTexts: { [endpoint]: valid.slice(0, -1) + ',"extra":"' + 'x'.repeat(512 * 1024) + '"}' } }]) {
    const value = fixture({ configuredSlot: true, ...options });
    value.startSlot('sumo/fixture-slot'); await waitFor(value, 'FAILED');
    assert.equal(value.metadata().phase, 'CONTENT'); assert.equal(value.metadata().failure, 'RESPONSE_VALIDATION_REFUSED');
    assert.equal(value.requests.length, 4); assert.equal(value.evaluate('observed.legacy.length'), 0);
    assert.equal(value.driven.includes('slotSource'), false);
  }
});
test('replays publish only a timeline thumbnail prefix bound to the selected slot or program', async () => {
  const thumbnails = value => value.evaluate(`window['${name}'].timelineThumbnails()`);
  const slotPrefix = 'https://image.p-c2-x.abema-tv.com/media/slots/fixture-slot/FIXTURE_ID/timeline';
  for (const [component, expected] of [
    [{ urlPrefix: slotPrefix, extension: 'png' }, slotPrefix],
    [{ urlPrefix: slotPrefix, extension: 'jpg' }, null],
    [{ urlPrefix: 'https://image.p-c2-x.abema-tv.com/media/slots/other-slot/FIXTURE_ID/timeline', extension: 'png' }, null],
    [{ urlPrefix: 'https://example.test/media/slots/fixture-slot/FIXTURE_ID/timeline', extension: 'png' }, null],
    [{ urlPrefix: slotPrefix + '?x=1', extension: 'png' }, null],
    [undefined, null],
  ]) {
    const slot = { ...freeSlot(), ...(component ? { timelineThumbComponent: component } : {}) };
    const value = fixture({ configuredSlot: true, slot, account: savedAccount() });
    value.startSlot('sumo/fixture-slot');
    assert.equal(thumbnails(value), null);
    await waitFor(value, 'READY');
    assert.equal(thumbnails(value), expected);
    value.stop();
    assert.equal(thumbnails(value), null);
  }
  const id = 'fixture-episode';
  const programPrefix = `https://image.p-c2-x.abema-tv.com/media/programs/${id}/1/timeline`;
  const value = fixture({ program: { ...freeProgram(id), timelineThumbComponent: { urlPrefix: programPrefix, extension: 'png' } } });
  value.start(true, id); await waitFor(value, 'READY');
  assert.equal(thumbnails(value), programPrefix);
  const live = fixture(); live.start(); await waitFor(live, 'READY');
  assert.equal(thumbnails(live), null);
});
