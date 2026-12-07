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
const manifestBytes = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../conformance/feed/dash-manifest-limits.json'), 'utf8'))
  .cases[0].expected.bytes;
const source = fs.readFileSync(path.join(assets, 'metadata-runtime.js'), 'utf8').replaceAll('__ABEMA_REQUEST_MS__', String(requestMs))
  .replaceAll('__DASH_MANIFEST_BYTES__', String(manifestBytes));
const nonce = '1234567890abcdef1234567890abcdef';
const apiName = '__tachiaiGuest_' + nonce;
let sequence = 0;

function fixture(options = {}) {
  const requests = [];
  const timers = new Map();
  let timer = 0;
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const device = `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
  const context = vm.createContext({ URL, Response, TextEncoder, TextDecoder, AbortController, Uint8Array,
    Date: class extends Date { static now() { return options.wallMs ?? Date.now(); } },
    performance: { now: () => options.elapsedMs ?? 0 },
    location: { origin: options.origin || 'https://abema.tv' },
    navigator: { language: 'ja-JP' },
    crypto: { randomUUID: () => device },
    setTimeout: callback => { timers.set(++timer, callback); return timer; },
    clearTimeout: id => timers.delete(id),
    fake: options,
    fetch: async (url, request) => {
      requests.push({ url, request });
      if (url.startsWith('https://api.p-c3-e.abema-tv.com/v1/media/token?')) {
        if (Object.hasOwn(options, 'mediaTokenStatus')) return {
          status: options.mediaTokenStatus, get body() { options.refusedBodyRead = true; throw new Error('PRIVATE_REFUSAL_BODY'); } };
        return new Response(options.mediaTokenText ?? JSON.stringify({ token: 'PRIVATE_MEDIA_TOKEN', expiry: 'PRIVATE' }), { status: 200 });
      }
      if (options.operation === 'FETCH_REPLAY_LENGTHS' && url.startsWith('https://api.p-c3-e.abema-tv.com/v1/media/slots/')) {
        const slotId = url.slice('https://api.p-c3-e.abema-tv.com/v1/media/slots/'.length).split('?')[0];
        const reply = (options.replaySlots || {})[slotId] ?? replaySlot(slotId);
        if (typeof reply === 'number') return { status: reply, get body() { options.refusedBodyRead = true; throw new Error(); } };
        return new Response(JSON.stringify(reply), { status: 200 });
      }
      if (url.startsWith('https://vod-abematv.akamaized.net/')) {
        const slotId = new URL(url).pathname.split('/')[2];
        const reply = (options.manifests || {})[slotId] ?? replayManifest();
        if (options.delayedManifest) await delayed;
        if (typeof reply === 'number') return { status: reply, get body() { options.refusedBodyRead = true; throw new Error(); } };
        return new Response(reply, { status: 200 });
      }
      if (url.startsWith('https://api.p-c3-e.abema-tv.com/v1/search/modules')) {
        if (options.delayedSearch) await delayed;
        if (options.searchNetworkFailure) throw new Error('PRIVATE_SEARCH_ERROR');
        if (Object.hasOwn(options, 'searchStatus') && options.searchStatus !== 200) return {
          status: options.searchStatus, get body() { options.refusedBodyRead = true; throw new Error('PRIVATE_REFUSAL_BODY'); },
        };
        if (options.searchRedirected) return { status: 200, redirected: true,
          get body() { options.refusedBodyRead = true; throw new Error(); } };
        const bytes = options.searchBytes || options.searchText || JSON.stringify(options.search || searchReply());
        if (options.delayedSearchRead) {
          let read = false;
          return { status: 200, body: { getReader: () => ({
            read: async () => { if (read) return { done: true }; read = true; await delayed;
              return { done: false, value: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes }; },
            cancel: async () => { options.searchReaderCancelled = true; },
          }) } };
        }
        return new Response(bytes, { status: 200 });
      }
      if (url === 'https://api.p-c3-e.abema-tv.com/v1/timetable/dataSet') {
        if (options.delayedSchedule) await delayed;
        if (options.scheduleNetworkFailure) throw new Error('PRIVATE_SCHEDULE_ERROR');
        if (Object.hasOwn(options, 'scheduleStatus') && options.scheduleStatus !== 200) return {
          status: options.scheduleStatus, get body() { options.refusedBodyRead = true; throw new Error('PRIVATE_REFUSAL_BODY'); },
        };
        if (options.scheduleRedirected) return { status: 200, redirected: true,
          get body() { options.refusedBodyRead = true; throw new Error(); } };
        const bytes = options.scheduleBytes || options.scheduleText || JSON.stringify(options.schedule || scheduleReply());
        if (options.delayedScheduleRead) {
          let read = false;
          return { status: 200, body: { getReader: () => ({
            read: async () => { if (read) return { done: true }; read = true; await delayed;
              return { done: false, value: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes }; },
            cancel: async () => { options.scheduleReaderCancelled = true; },
          }) } };
        }
        return new Response(bytes, { status: 200 });
      }
      if (url === 'https://abema.tv/api/auth/oauth/device/token') {
        if (options.delayedToken) await delayed;
        if (options.tokenNetworkFailure) throw new Error('PRIVATE_TOKEN_ERROR');
        const status = Object.hasOwn(options, 'tokenStatus') ? options.tokenStatus : 400;
        if (options.tokenRedirected) return { status, redirected: true,
          get body() { options.tokenBodyOpened = true; throw new Error('PRIVATE_TOKEN_BODY'); } };
        if (typeof status === 'number' && status < 400) return { status,
          get body() { options.tokenBodyOpened = true; throw new Error('TOKEN_BODY_MUST_NOT_OPEN'); } };
        if (options.tokenMissingBody) return { status, body: null };
        const bytes = options.tokenBytes || options.tokenText || JSON.stringify(options.tokenReply || {
          code: 16, message: 'PRIVATE_PROVIDER_MESSAGE', reason: 0,
        });
        if (options.delayedTokenRead) {
          let read = false;
          return { status, body: { getReader: () => ({
            read: async () => { if (read) return { done: true }; read = true; await delayed;
              return { done: false, value: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes }; },
            cancel: async () => { options.tokenReaderCancelled = true; },
          }) } };
        }
        return { status, body: new Response(bytes).body };
      }
      if (url === 'https://abema.tv/api/auth/oauth/device/authorization') {
        if (options.delayedChallenge) await delayed;
        if (options.challengeNetworkFailure) throw new Error('PRIVATE_CHALLENGE_ERROR');
        if (options.challengeRedirected) return { status: 200, get body() { options.refusedBodyRead = true; throw new Error(); }, redirected: true };
        if (options.challengeMissingBody) return { status: 200, body: null };
        if (Object.hasOwn(options, 'challengeStatus') && options.challengeStatus !== 200) return {
          status: options.challengeStatus,
          get body() { options.refusedBodyRead = true; throw new Error('PRIVATE_REFUSAL_BODY'); },
        };
        const bytes = options.challengeBytes || options.challengeText || JSON.stringify(options.challenge || challengeReply());
        if (options.delayedChallengeRead) {
          let read = false;
          return { status: 200, body: { getReader: () => ({
            read: async () => { if (read) return { done: true }; read = true; await delayed;
              return { done: false, value: new TextEncoder().encode(bytes) }; },
            cancel: async () => {},
          }) } };
        }
        if (Object.hasOwn(options, 'challengeCompletionMs')) options.elapsedMs = options.challengeCompletionMs;
        return new Response(bytes, { status: 200 });
      }
      if (url.startsWith('https://api.p-c3-e.abema-tv.com/v1/media/slots/')) {
        if (options.delayedSlot) await delayed;
        if (options.slotNetworkFailure) throw new Error('PRIVATE_SLOT_ERROR');
        if (Object.hasOwn(options, 'slotStatus') && options.slotStatus !== 200) return {
          status: options.slotStatus, get body() { options.refusedBodyRead = true; throw new Error('PRIVATE_REFUSAL_BODY'); },
        };
        if (options.slotRedirected) return { status: 200, redirected: true,
          get body() { options.refusedBodyRead = true; throw new Error(); } };
        const bytes = options.slotBytes || options.slotText || JSON.stringify(options.slot || {
          slot: { id: options.resourceId.slotId, channelId: options.resourceId.channelId, title: 'Future slot',
            startAt: 9999999999, endAt: 9999999999, source: { url: 'https://private.invalid/MUST_NOT_FETCH' } },
          payPerView: { title: 'PRIVATE_IGNORED' },
        });
        if (options.delayedSlotRead) {
          let read = false;
          return { status: 200, body: { getReader: () => ({
            read: async () => { if (read) return { done: true }; read = true; await delayed;
              return { done: false, value: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes }; },
            cancel: async () => {},
          }) } };
        }
        return new Response(bytes, { status: 200 });
      }
      if (url.startsWith('https://api.p-c3-e.abema-tv.com/v1/contentlist/')) {
        const step = url.includes('/v1/contentlist/series/') ? 'series' : url.includes('/sections?') ? 'sections' : 'contents';
        const failing = step === (options.failStep || 'series');
        if (failing && options.delayedSeries) await delayed;
        if (failing && options.seriesNetworkFailure) throw new Error('PRIVATE_SERIES_ERROR');
        if (failing && Object.hasOwn(options, 'seriesStatus') && options.seriesStatus !== 200) return {
          status: options.seriesStatus, get body() { options.refusedBodyRead = true; throw new Error('PRIVATE_REFUSAL_BODY'); },
        };
        if (failing && options.seriesRedirected) return { status: 200, redirected: true, get body() { options.refusedBodyRead = true; throw new Error(); } };
        const bytes = options[step + 'Bytes'] || options[step + 'Text'] || JSON.stringify(options[step] ||
          (step === 'series' ? seriesStructure(options.resourceId.seriesId) : step === 'sections' ? { sections: [{ viewingTypes: [1] }] } :
            { episodeGroupContents: [slotContent(), episodeContent(), { id: 'PRIVATE_EVENT', type: 2, episode: { title: 'Live event' } }] }));
        if (failing && options.delayedSeriesRead) {
          let read = false;
          return { status: 200, body: { getReader: () => ({
            read: async () => { if (read) return { done: true }; read = true; await delayed;
              return { done: false, value: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes }; }, cancel: async () => {},
          }) } };
        }
        return new Response(bytes, { status: 200 });
      }
      if (url.startsWith('https://api.p-c3-e.abema-tv.com/v1/video/programs/')) {
        if (options.delayedEpisode) await delayed;
        if (options.episodeNetworkFailure) throw new Error('PRIVATE_EPISODE_ERROR');
        if (options.episodeRedirected) return { status: 200, body: {}, redirected: true };
        if (options.episodeMissingBody) return { status: 200, body: null };
        if (Object.hasOwn(options, 'episodeStatus') && options.episodeStatus !== 200) return {
          status: options.episodeStatus,
          get body() { options.refusedBodyRead = true; throw new Error('PRIVATE_REFUSAL_BODY'); },
        };
        const bytes = options.episodeBytes || options.episodeText || JSON.stringify(options.episode || {
          id: options.resourceId || '394-72_s10_p8529', episode: { title: 'PRIVATE_EPISODE_TITLE' },
          source: { url: 'https://private.invalid/MUST_NOT_FETCH' }, status: 'ignored',
        });
        if (options.delayedEpisodeRead) {
          let read = false;
          return { status: 200, body: { getReader: () => ({
            read: async () => { if (read) return { done: true }; read = true; await delayed;
              return { done: false, value: new TextEncoder().encode(bytes) }; },
            cancel: async () => {},
          }) } };
        }
        return new Response(bytes, { status: options.episodeStatus || 200 });
      }
      if (url.startsWith('https://api.p-c3-e.abema-tv.com/')) {
        if (options.delayedProfile) await delayed;
        if (options.profileNetworkFailure) throw new Error('PRIVATE_PROFILE_ERROR');
        if (options.profileRedirected) return { status: 200, body: {}, redirected: true };
        const bytes = options.profileBytes || options.profileText || JSON.stringify(options.profile || {
          profile: { userId: options.guest?.user_id || 'FIXTURE_USER', name: 'PRIVATE_NAME' }, subscriptions: [],
        });
        if (options.delayedProfileRead) {
          let read = false;
          return { status: 200, body: { getReader: () => ({
            read: async () => { if (read) return { done: true }; read = true; await delayed;
              return { done: false, value: new TextEncoder().encode(bytes) }; },
            cancel: async () => {},
          }) } };
        }
        return new Response(bytes, { status: options.profileStatus || 200 });
      }
      if (options.delayed) await delayed;
      if (options.networkFailure) throw new Error('PRIVATE_FIXTURE_ERROR');
      const bytes = options.bytes || options.text || JSON.stringify(options.guest || {
        user_id: 'FIXTURE_USER', access_token: 'FIXTURE_ACCESS', refresh_token: 'FIXTURE_REFRESH',
      });
      if (options.redirected) return { status: 200, body: {}, redirected: true };
      return new Response(bytes, { status: options.status || 200 });
    },
  }, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext('window = globalThis; window.addEventListener = () => {}; loaded = []; selected = []; generated = []; serialized = []; challengeSerialized = []; tokenSerialized = [];', context);
  vm.runInContext(options.controlSource ?? source, context, { timeout: 1000 });
  vm.runInContext(`window.__LOADABLE_LOADED_CHUNKS__.push([[1], {
    2833(module, exports, require) { loaded.push(2833); require(32746); module.exports = {
      B9: () => 42, b2: async (device, time) => {
        generated.push({ device, time }); if (fake.delayedHelper) await fake.delayedHelper;
        return 'FIXTURE_APPLICATION';
      }
    }; },
    5304(module) { loaded.push(5304); module.exports = {
      rM: { toJSON: value => { serialized.push(value); return {
        device_type: value.deviceType, device_id: value.deviceId, application_key_secret: value.applicationKeySecret
      }; } },
      V8: { fromJSON: value => ({ userId: value.user_id, accessToken: fake.wrongModel ? 'OTHER' : value.access_token }) }
    }; },
    50052(module) { loaded.push(50052); module.exports = { bq: { DEVICE_TYPE_WEB: 'WEB' } }; },
    24968(module) { loaded.push(24968); module.exports = { T: { LOGIN_GUEST: fake.endpoint || '/api/auth/login/guest',
      OAUTH_DEVICE_AUTHORIZATION: fake.challengeEndpoint || '/api/auth/oauth/device/authorization',
      OAUTH_DEVICE_TOKEN: fake.tokenEndpoint || '/api/auth/oauth/device/token' } }; },
    2953(module) { loaded.push(2953); module.exports = { pG: { toJSON: value => {
      challengeSerialized.push(value);
      if (fake.inheritedChallengeModel) return Object.assign(Object.create({ client_id: value.clientId }), { extra: true });
      if (fake.wrongChallengeWire) return Object.defineProperty({ client_id: value.clientId }, 'toJSON', {
        value: () => ({ client_id: 'OTHER' }),
      });
      return fake.challengeModelExtra ? { client_id: value.clientId, extra: true } :
        { client_id: fake.wrongChallengeModel ? 'OTHER' : value.clientId };
    } }, dK: { toJSON: value => {
      tokenSerialized.push(value);
      const payload = { client_id: value.clientId, device_code: value.deviceCode,
        grant_type: value.grantType, device_type: 3 };
      if (fake.inheritedTokenModel) return Object.assign(Object.create({ client_id: value.clientId }), {
        device_code: value.deviceCode, grant_type: value.grantType, device_type: 3, extra: true });
      if (fake.wrongTokenField) payload[fake.wrongTokenField] = fake.wrongTokenValue;
      if (fake.tokenModelExtra) payload.extra = true;
      if (fake.wrongTokenWire) return Object.defineProperty(payload, 'toJSON', {
        value: () => ({ ...payload, client_id: 'OTHER' }),
      });
      return payload;
    } } }; },
    74284(module) { loaded.push(74284); module.exports = { FH: { apiOrigin: fake.apiOrigin || 'https://api.p-c3-e.abema-tv.com' } }; },
    14405() { throw new Error('LICENSE_HELPER_MUST_NOT_LOAD'); },
    27594() { throw new Error('LICENSE_UTILITY_MUST_NOT_LOAD'); },
    17046() { throw new Error('SOURCE_MUST_NOT_LOAD'); },
    99999() { throw new Error('APP_ENTRY_MUST_NOT_LOAD'); },
    92546() { throw new Error('REQUEST_DRIVER_MUST_NOT_LOAD'); },
    9355() { throw new Error('RECOVERY_DRIVER_MUST_NOT_LOAD'); }
  }, () => { throw new Error('APPLICATION_CALLBACK_MUST_NOT_RUN'); }]);
  window.__LOADABLE_LOADED_CHUNKS__.push([[2], {
    32746() { loaded.push(32746); }
  }, () => { throw new Error('FRAMEWORK_CALLBACK_MUST_NOT_RUN'); }]);
  window.__LOADABLE_LOADED_CHUNKS__.push([[3], {
    21470(module) {
      if (fake.operation !== 'FETCH_REPLAY_LENGTHS') throw new Error('LEGACY_SOURCE_MUST_NOT_LOAD');
      loaded.push(21470); module.exports = { tw: config => {
        selected.push(config);
        if (fake.selectedURL) return fake.selectedURL;
        const url = new URL(config.sourceParam.playlists.dash);
        url.searchParams.set('t', config.sourceParam.mediaToken);
        url.searchParams.set('enc', config.sourceParam.isDrm ? 'wv' : 'clear'); url.searchParams.set('dt', 'pc_chrome');
        url.searchParams.set('ut', '1'); url.searchParams.set('ccf', config.sourceParam.cffId);
        return url.href;
      } };
    },
    68610(module) { module.exports = { Y1: { Streaming: 'FIXTURE_STREAMING' } }; },
    60506(module) { module.exports = { N: { browser: { name: 'FIXTURE_BROWSER' } } }; }
  }]);
  window.__LOADABLE_LOADED_CHUNKS__.push([[4], {
    75284() { throw new Error('DRM_MUST_NOT_LOAD'); }
  }]);`, context);
  const call = script => vm.runInContext(script, context, { timeout: 1000 });
  return { context, requests, timers, device, release, call,
    start: () => call(`window.__tachiaiStartGuestBootstrap('${nonce}', fake.operation || 'GUEST_ONLY'${
      Object.hasOwn(options, 'resourceId') || Object.hasOwn(options, 'accountContext') ? ', fake.resourceId' : ''}${
      Object.hasOwn(options, 'accountContext') ? ', fake.accountContext' : ''})`),
    stop: () => call(`window['${apiName}'].stop()`),
    state: () => JSON.parse(call(`window['${apiName}'].status()`)),
  };
}
async function settle() { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); }
const searchRequest = (moduleId = null, offset = 0) => ({ query: 'Sumo 雪 + /', moduleId, offset });
function searchItem(contentType = 1, contentId = 'episode-A') {
  const arm = ['videoEpisode', 'videoSeason', 'videoSeries', 'slot', 'liveEvent'][contentType - 1];
  return { contentId, contentType, contentData: { [arm]: { title: 'Future item 雪 😀', seriesId: 'series-A', channelId: 'channel-A',
    source: 'PRIVATE_MUST_NOT_RETAIN', startAt: 9999999999, label: { free: false } } } };
}
function searchModule(items = [searchItem()], id = 'episode', total = items.length) {
  return { id, displayName: 'Provider results', moduleType: 1, totalItemCount: total, items: { content: { results: items } } };
}
function searchReply() { return { modules: [searchModule()] }; }
const sharedAccount = () => ({ userId: 'PRIVATE_ACCOUNT', bearer: 'PRIVATE_ACCOUNT_BEARER', expiresAtMs: 2000000 });
test('all five configured discovery operations use shared account bearer without creating another identity', async () => {
  for (const [operation, resourceId, state] of [
    ['FETCH_EPISODE', 'fixture-episode', 'EXACT_EPISODE_METADATA'],
    ['FETCH_SERIES', { seriesId: 'series-A', offset: 0 }, 'EXACT_SERIES_PAGE'],
    ['FETCH_SLOT', { channelId: 'channel-A', slotId: 'slot-A' }, 'EXACT_SLOT_METADATA'],
    ['FETCH_SCHEDULE', undefined, 'SCHEDULE_SNAPSHOT'],
    ['FETCH_SEARCH', searchRequest(), 'SEARCH_PAGE'],
  ]) {
    const f = fixture({ operation, resourceId, accountContext: sharedAccount(), wallMs: 1000 });
    f.start(); await settle(); await settle();
    assert.deepEqual(f.state(), { state, failure: 'NONE' });
    // A first series page is the contentlist series, sections and contents chain.
    assert.equal(f.requests.length, operation === 'FETCH_SERIES' ? 3 : 1);
    for (const { request } of f.requests) {
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.authorization, 'Bearer PRIVATE_ACCOUNT_BEARER');
      assert.equal(request.credentials, 'omit');
    }
    assert.equal(f.context.generated.length, 0); assert.equal(f.context.serialized.length, 0);
    assert.equal(f.context.loaded.includes(2833), false); assert.equal(f.context.loaded.includes(5304), false);
    assert.doesNotMatch(f.call(`window['${apiName}'].metadata()`), /PRIVATE_ACCOUNT|bearer|expiresAtMs/);
    f.stop(); assert.equal(f.call(`window['${apiName}'].metadata()`), null);
  }
});
test('malformed or expired supplied account and diagnostic misuse refuse before helper or network without guest fallback', async () => {
  for (const accountContext of [null, {}, sharedAccount().bearer, { ...sharedAccount(), extra: true },
    { ...sharedAccount(), userId: 'bad/id' }, { ...sharedAccount(), bearer: 'private\nsecret' },
    { ...sharedAccount(), expiresAtMs: 1000 }, { ...sharedAccount(), expiresAtMs: '2000000' }]) {
    const f = fixture({ operation: 'FETCH_EPISODE', resourceId: 'fixture-episode', accountContext, wallMs: 1000 });
    f.start(); await settle();
    assert.equal(f.call(`typeof window['${apiName}']`), 'undefined');
    assert.equal(f.requests.length, 0); assert.equal(f.context.generated.length, 0);
  }
  const diagnostic = fixture({ accountContext: sharedAccount(), wallMs: 1000 });
  diagnostic.start(); await settle(); assert.equal(diagnostic.requests.length, 0);
  assert.equal(diagnostic.call(`typeof window['${apiName}']`), 'undefined');
});
test('account metadata rejection and expiry during response or projection never retry anonymously', async () => {
  const refusal = fixture({ operation: 'FETCH_EPISODE', resourceId: 'fixture-episode', accountContext: sharedAccount(),
    wallMs: 1000, episodeStatus: 403 });
  refusal.start(); await settle(); assert.equal(refusal.requests.length, 1);
  assert.deepEqual(refusal.state(), { state: 'REFUSED', failure: 'EPISODE_HTTP_403' });
  for (const duringResponse of [true, false]) {
    const options = { operation: 'FETCH_EPISODE', resourceId: 'fixture-episode', accountContext: sharedAccount(),
      wallMs: 1000, delayedEpisode: duringResponse };
    const f = fixture(options); f.start(); await settle(); options.wallMs = 2000000;
    if (duringResponse) { f.release(); await settle(); }
    assert.equal(f.call(`window['${apiName}'].metadata()`), null);
    assert.deepEqual(f.state(), { state: 'REFUSED', failure: 'RUNTIME' });
    assert.equal(f.requests.length, 1);
  }
});
test('global search summary binds one exact encoded GET and preserves all five distinct resource kinds without account or playback data', async () => {
  const module = searchModule([searchItem(1), searchItem(2, 'season-A'), searchItem(3, 'series-A'),
    searchItem(4, 'slot-A'), searchItem(5, 'event-A')], 'package', 100);
  const f = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest(), search: { modules: [module,
    { id: 'genres', moduleType: 'MODULE_TYPE_SPOT', items: { spot: { results: [] } } }] } });
  f.start(); await settle();
  assert.deepEqual(f.state(), { state: 'SEARCH_PAGE', failure: 'NONE' });
  assert.deepEqual(f.requests.map(r => r.url), ['https://abema.tv/api/auth/login/guest',
    'https://api.p-c3-e.abema-tv.com/v1/search/modules?query=Sumo+%E9%9B%AA+%2B+%2F&device=WEB_MOBILE&itemLimit=8']);
  const rows = JSON.parse(f.call(`window['${apiName}'].metadata()`));
  assert.deepEqual(rows.modules[0].entries.map(e => [e.kind, e.id]), [['episode', 'episode-A'], ['season', 'series-A/season-A'],
    ['series', 'series-A'], ['slot', 'channel-A/slot-A'], ['live_event', 'event-A']]);
  assert.equal(rows.modules[0].total, 100); assert.equal(rows.modules.length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|startAt|label|source|seriesId|account|access/);
  assert.ok(f.requests.every(r => r.request.credentials === 'omit' && r.request.redirect === 'error' && r.request.cache === 'no-store'));
  assert.equal(f.requests[1].request.method, 'GET'); assert.equal(f.requests[1].request.headers.authorization, 'Bearer FIXTURE_ACCESS');
  assert.equal(f.call(`typeof window['${apiName}'].accountLink`), 'undefined');
  f.stop(); assert.equal(f.call(`window['${apiName}'].metadata()`), null);
});
test('search detail uses the canonical raw offset with symbolic enums and no summary request or automatic pagination', async () => {
  const item = searchItem(); item.contentType = 'CONTENT_TYPE_VIDEO_EPISODE';
  const module = searchModule([item], 'episode', 200); module.moduleType = 'MODULE_TYPE_CONTENT';
  const f = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest('episode', 20), search: { module } });
  f.start(); await settle(); assert.equal(f.state().state, 'SEARCH_PAGE');
  assert.match(f.requests[1].url, /\/modules\/episode\?query=.*&device=WEB_MOBILE&limit=20&offset=20$/);
  assert.equal(f.requests.length, 2); assert.equal(JSON.parse(f.call(`window['${apiName}'].metadata()`)).modules[0].entries.length, 1);
});
test('strict search roots module counts arm joins and exact parents refuse malformed replies instead of appearing empty', async () => {
  const mutations = [reply => { delete reply.modules; reply.other = true; }, reply => { reply.modules = null; }, reply => { reply.modules[0].id = 'unknown'; },
    reply => { reply.modules[0].totalItemCount = '1'; }, reply => { reply.modules[0].totalItemCount = 1000001; },
    reply => { reply.modules[0].displayName = 1; }, reply => { reply.modules[0].moduleType = 0; },
    reply => { reply.modules[0].items = {}; }, reply => { reply.modules[0].items.content.results = null; },
    reply => { reply.modules[0].items.content.results = Array.from({ length: 9 }, (_, i) => searchItem(1, 'item-' + i)); reply.modules[0].totalItemCount = 9; },
    reply => { reply.modules[0].items.content.results[0].contentType = 99; },
    reply => { reply.modules[0].items.content.results[0].contentId = 1; },
    reply => { reply.modules[0].items.content.results[0].contentData.videoSeries = { title: 'Other' }; },
    reply => { reply.modules[0].items.content.results[0].contentData.videoEpisode.title = '\ud800'; },
    reply => { reply.modules[0].items.content.results = [searchItem(2)]; delete reply.modules[0].items.content.results[0].contentData.videoSeason.seriesId; },
    reply => { reply.modules[0].items.content.results = [searchItem(4)]; delete reply.modules[0].items.content.results[0].contentData.slot.channelId; },
    reply => { reply.modules.push(reply.modules[0]); }, reply => { reply.modules[0].items.content.results.push(searchItem()); reply.modules[0].totalItemCount = 2; }];
  for (const mutate of mutations) {
    const reply = searchReply(); mutate(reply);
    const f = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest(), search: reply }); f.start(); await settle();
    assert.deepEqual(f.state(), { state: 'REFUSED', failure: 'SEARCH_RESPONSE' }); assert.equal(f.requests.length, 2);
    assert.equal(f.call(`window['${apiName}'].metadata()`), null);
  }
  for (const search of [{ modules: [] }, { modules: [searchModule([], 'episode', 0)] }]) {
    const f = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest(), search }); f.start(); await settle();
    assert.equal(f.state().state, 'SEARCH_PAGE');
  }
  const f = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest('episode'), search: { module: searchModule([], 'package', 0) } });
  f.start(); await settle(); assert.equal(f.state().failure, 'SEARCH_RESPONSE');
});
test('search normalizes omitted protobuf empty fields without masking malformed or nonempty replies', async () => {
  const empty = { id: 'timeshift', displayName: 'Empty results', moduleType: 1, items: { content: {} } };
  const spot = { id: 'genres', moduleType: 2, items: { spot: {} } };
  const f = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest(),
    search: { modules: [searchModule(), empty, spot] } });
  f.start(); await settle(); assert.deepEqual(f.state(), { state: 'SEARCH_PAGE', failure: 'NONE' });
  const modules = JSON.parse(f.call(`window['${apiName}'].metadata()`)).modules;
  assert.equal(modules[0].entries.length, 1);
  assert.deepEqual(modules[1], { id: 'timeshift', title: 'Empty results', total: 0, entries: [] });
  assert.equal(modules.length, 2);
  for (const search of [{}, { modules: [] }]) {
    const valid = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest(), search });
    valid.start(); await settle(); assert.equal(valid.state().state, 'SEARCH_PAGE');
    assert.deepEqual(JSON.parse(valid.call(`window['${apiName}'].metadata()`)), { modules: [] });
  }
  const detail = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest('timeshift'), search: { module: empty } });
  detail.start(); await settle(); assert.equal(detail.state().state, 'SEARCH_PAGE');
  const mutations = [
    module => { module.totalItemCount = null; }, module => { module.totalItemCount = '0'; },
    module => { module.totalItemCount = -1; }, module => { module.items.content.results = null; },
    module => { module.items.content.results = {}; }, module => { module.items.content.results = ''; },
    module => { module.items.content.results = [searchItem()]; }, module => { delete module.items.content; },
    module => { module.items.content = null; }
  ];
  for (const mutate of mutations) {
    const module = JSON.parse(JSON.stringify(empty)); mutate(module);
    const refused = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest(), search: { modules: [searchModule(), module] } });
    refused.start(); await settle(); assert.equal(refused.state().failure, 'SEARCH_RESPONSE');
    assert.equal(refused.call(`window['${apiName}'].metadata()`), null);
  }
  for (const results of [null, {}, '']) {
    const refused = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest(),
      search: { modules: [{ ...spot, items: { spot: { results } } }] } });
    refused.start(); await settle(); assert.equal(refused.state().failure, 'SEARCH_RESPONSE');
  }
  const missing = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest('episode'), search: {} });
  missing.start(); await settle(); assert.equal(missing.state().failure, 'SEARCH_RESPONSE');
});
test('search whole response bounds strict UTF8 duplicate keys and conflicting cross-module identities refuse', async () => {
  const nodes = JSON.stringify({ modules: [], ignored: Array.from({ length: 1000 }, () =>
    Object.fromEntries(Array.from({ length: 50 }, (_, index) => ['k' + index, 0]))) });
  assert.ok(Buffer.byteLength(nodes) < 512 * 1024);
  for (const searchText of ['{"modules":[],"\\u006dodules":[]}', JSON.stringify(searchReply()) + 'true',
    '{"modules":[],"ignored":"\\ud800"}', '['.repeat(26) + '0' + ']'.repeat(26), ' '.repeat(512 * 1024 + 1),
    JSON.stringify({ modules: [], ignored: Array(1001).fill(0) }), nodes]) {
    const f = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest(), searchText }); f.start(); await settle();
    assert.equal(f.state().failure, 'SEARCH_RESPONSE');
  }
  const f = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest(), searchBytes: Uint8Array.from([0xff]) });
  f.start(); await settle(); assert.equal(f.state().failure, 'SEARCH_RESPONSE');
  const other = searchItem(); other.contentData.videoEpisode.title = 'Conflicting';
  const conflict = fixture({ operation: 'FETCH_SEARCH', resourceId: searchRequest(), search: {
    modules: [searchModule(), searchModule([other], 'timeshift')] } });
  conflict.start(); await settle(); assert.equal(conflict.state().failure, 'SEARCH_RESPONSE');
});
test('search closed refusals leave bodies unread and never retry or touch account endpoints', async () => {
  for (const [options, failure] of [[{ searchStatus: 401 }, 'SEARCH_HTTP_401'], [{ searchStatus: 403 }, 'SEARCH_HTTP_403'],
    [{ searchStatus: 429 }, 'SEARCH_HTTP_429'], [{ searchNetworkFailure: true }, 'SEARCH_TRANSPORT'], [{ searchRedirected: true }, 'SEARCH_REDIRECT']]) {
    const input = { operation: 'FETCH_SEARCH', resourceId: searchRequest(), ...options };
    const f = fixture(input); f.start(); await settle(); assert.deepEqual(f.state(), { state: 'REFUSED', failure });
    assert.equal(input.refusedBodyRead, undefined); assert.equal(f.requests.length, 2); assert.doesNotMatch(JSON.stringify(f.state()), /PRIVATE/);
  }
});
test('search cancellation during held headers or body and original aggregate deadline discard late results', async () => {
  for (const delay of ['delayedSearch', 'delayedSearchRead']) for (const cancel of [true, false]) {
    const options = { operation: 'FETCH_SEARCH', resourceId: searchRequest(), elapsedMs: 0, [delay]: true };
    const f = fixture(options); f.start(); await settle(); assert.equal(f.state().state, 'SEARCH');
    if (cancel) f.stop(); else options.elapsedMs = 45000;
    f.release(); await settle(); assert.deepEqual(f.state(), cancel ? { state: 'STOPPED', failure: 'NONE' } : { state: 'REFUSED', failure: 'SEARCH_TIMEOUT' });
    assert.equal(f.requests.length, 2); assert.equal(f.call(`window['${apiName}'].metadata()`), null);
  }
});
test('search immutable request rejects arbitrary module offset URL fields and malformed query before dispatch', async () => {
  for (const resourceId of [{ ...searchRequest(), query: '' }, { ...searchRequest(), query: '\u202eprivate' },
    { ...searchRequest(), moduleId: 'unknown' }, { ...searchRequest(), offset: 20 }, searchRequest('episode', 1), searchRequest('episode', 10000),
    { ...searchRequest(), url: 'https://private.invalid/' }]) {
    const f = fixture({ operation: 'FETCH_SEARCH', resourceId }); f.start(); await settle();
    assert.equal(f.requests.length, 0); assert.equal(f.call(`typeof window['${apiName}']`), 'undefined');
  }
  const original = searchRequest(); const frozen = fixture({ operation: 'FETCH_SEARCH', resourceId: original });
  frozen.start(); original.query = 'Changed'; original.moduleId = 'timeshift'; original.offset = 40;
  await settle(); assert.equal(frozen.state().state, 'SEARCH_PAGE');
  assert.match(frozen.requests[1].url, /\?query=Sumo\+%E9%9B%AA\+%2B\+%2F&device=WEB_MOBILE&itemLimit=8$/);
});
test('schedule slots project their scheduled length only from valid start and end seconds (#608)', async () => {
  const schedule = scheduleReply();
  const base = schedule.slots[0];
  const slot = (id, startAt, endAt) => ({ ...base, id, startAt, endAt });
  schedule.slots = [slot('slot-0', 1000, 2800), slot('slot-1', 1000, 1000), slot('slot-2', 2800, 1000),
    slot('slot-3', 'PRIVATE_UNVERIFIED', 2800), slot('slot-4', 0, 604801), slot('slot-5', 1.5, 1801)];
  const value = fixture({ operation: 'FETCH_SCHEDULE', schedule }); value.start(); await settle();
  assert.equal(value.state().state, 'SCHEDULE_SNAPSHOT');
  const projection = JSON.parse(value.call(`window['${apiName}'].metadata()`));
  assert.deepEqual(projection.slots.map(s => s.durationSeconds), [1800, undefined, undefined, undefined, undefined, undefined]);
  assert.doesNotMatch(JSON.stringify(projection), /PRIVATE_|startAt|endAt/);
});
test('only channel programs project their valid start and end seconds, otherwise both null (#560)', async () => {
  const schedule = scheduleReply();
  const base = schedule.slots[0];
  const slot = (id, startAt, endAt, channelId = 'fixture-channel') => ({ ...base, id, channelId, startAt, endAt });
  schedule.slots = [slot('slot-0', 1000, 2800), slot('slot-1', 1000, 1000), slot('slot-2', 2800, 1000),
    slot('slot-3', 'PRIVATE_UNVERIFIED', 2800), slot('slot-4', 0, 1800), slot('slot-5', 1.5, 1801),
    slot('slot-6', 99999999000, 100000000000), slot('slot-7', 1000, 605801), slot('slot-8', 5000, 6800, 'unrelated')];
  const filtered = fixture({ operation: 'FETCH_SCHEDULE', resourceId: { channelId: 'fixture-channel' }, schedule });
  filtered.start(); await settle();
  assert.equal(filtered.state().state, 'SCHEDULE_SNAPSHOT');
  const programs = JSON.parse(filtered.call(`window['${apiName}'].metadata()`));
  assert.deepEqual(programs.slots.map(s => [s.id, s.startAt, s.endAt]), [['slot-0', 1000, 2800], ['slot-1', null, null],
    ['slot-2', null, null], ['slot-3', null, null], ['slot-4', null, null], ['slot-5', null, null],
    ['slot-6', null, null], ['slot-7', null, null]]);
  assert.ok(programs.slots.every(s => Object.hasOwn(s, 'startAt') && Object.hasOwn(s, 'endAt')));
  assert.deepEqual(programs.slots[0], { id: 'slot-0', channelId: 'fixture-channel', title: base.title, durationSeconds: 1800,
    startAt: 1000, endAt: 2800 });
  assert.doesNotMatch(JSON.stringify(programs), /PRIVATE_|timeshift|unrelated/);
  const browsable = fixture({ operation: 'FETCH_SCHEDULE', schedule }); browsable.start(); await settle();
  assert.equal(browsable.state().state, 'SCHEDULE_SNAPSHOT');
  assert.doesNotMatch(browsable.call(`window['${apiName}'].metadata()`), /startAt|endAt/);
});

const slotRequest = (channelId = 'channel-A', slotId = 'slot-A') => ({ channelId, slotId });
test('slot operation binds two exact channel and slot identities and discards timing sources and private metadata', async () => {
  for (const resourceId of [slotRequest(), slotRequest('channel-B', 'slot-B_2')]) {
    const f = fixture({ operation: 'FETCH_SLOT', resourceId }); f.start(); await settle();
    assert.deepEqual(f.state(), { state: 'EXACT_SLOT_METADATA', failure: 'NONE' });
    assert.deepEqual(f.requests.map(r => r.url), ['https://abema.tv/api/auth/login/guest',
      `https://api.p-c3-e.abema-tv.com/v1/media/slots/${resourceId.slotId}?include=payperview`]);
    assert.deepEqual(JSON.parse(f.call(`window['${apiName}'].metadata()`)), {
      id: resourceId.slotId, channelId: resourceId.channelId, title: 'Future slot',
    });
    assert.ok(f.requests.every(r => r.request.credentials === 'omit' && r.request.redirect === 'error' && r.request.cache === 'no-store'));
    assert.equal(f.requests[1].request.method, 'GET'); assert.equal(f.requests[1].request.headers.authorization, 'Bearer FIXTURE_ACCESS');
    assert.ok(!Array.from(f.context.loaded).includes(17046));
    assert.equal(f.call(`typeof window['${apiName}'].accountLink`), 'undefined');
    assert.equal(f.call(`typeof window['${apiName}'].accountValidation`), 'undefined');
    f.stop(); assert.equal(f.call(`window['${apiName}'].metadata()`), null);
  }
});
test('slot admission rejects mismatched missing malformed and oversized raw identities and titles', async () => {
  const good = { id: 'slot-A', channelId: 'channel-A', title: 'Slot 雪 😀' };
  for (const value of [null, [], {}, { ...good, id: 'other' }, { ...good, channelId: 'other' },
    { ...good, id: 1 }, { ...good, channelId: 2 }, { ...good, title: null }, { ...good, title: '' },
    { ...good, title: ' title ' }, { ...good, title: '\u202eprivate' }, { ...good, title: '\ud800' },
    { ...good, title: 'x'.repeat(161) }]) {
    const f = fixture({ operation: 'FETCH_SLOT', resourceId: slotRequest(), slotText: JSON.stringify({ slot: value }) });
    f.start(); await settle(); assert.deepEqual(f.state(), { state: 'REFUSED', failure: 'SLOT_RESPONSE' });
    assert.equal(f.call(`window['${apiName}'].metadata()`), null); assert.equal(f.requests.length, 2);
  }
});
test('slot whole JSON strict duplicates UTF8 bounds and nesting refuse before normalized publication', async () => {
  for (const extra of [
    { slotText: '{"slot":{"id":"slot-A","i\\u0064":"slot-A","channelId":"channel-A","title":"Slot"}}' },
    { slotText: '{"slot":{"id":"slot-A","channelId":"channel-A","title":"Slot"}} trailing' },
    { slotText: '{"slot":{"id":"slot-A","channelId":"channel-A","title":"Slot"},"x":' + '['.repeat(18) + '1' + ']'.repeat(18) + '}' },
    { slotBytes: new Uint8Array([0xff]) }, { slotText: ' '.repeat(512 * 1024 + 1) },
  ]) {
    const f = fixture({ operation: 'FETCH_SLOT', resourceId: slotRequest(), ...extra }); f.start(); await settle();
    assert.equal(f.state().failure, 'SLOT_RESPONSE'); assert.equal(f.call(`window['${apiName}'].metadata()`), null);
  }
});
test('slot non200 refusal and redirect leave bodies unread and never retry or switch identity', async () => {
  for (const status of [401, 403, 404, 410, 429, 503, 302, NaN]) {
    const options = { operation: 'FETCH_SLOT', resourceId: slotRequest(), slotStatus: status };
    const f = fixture(options); f.start(); await settle();
    assert.equal(f.state().failure, status === 503 ? 'SLOT_HTTP_5XX' : status === 302 ? 'SLOT_HTTP_3XX' :
      Number.isNaN(status) ? 'SLOT_RESPONSE' : `SLOT_HTTP_${status}`);
    assert.equal(options.refusedBodyRead, undefined); assert.equal(f.requests.length, 2);
  }
  for (const [extra, expected] of [[{ slotNetworkFailure: true }, 'SLOT_TRANSPORT'], [{ slotRedirected: true }, 'SLOT_REDIRECT']]) {
    const options = { operation: 'FETCH_SLOT', resourceId: slotRequest(), ...extra };
    const f = fixture(options); f.start(); await settle(); assert.equal(f.state().failure, expected);
    assert.equal(options.refusedBodyRead, undefined);
  }
});
test('slot cancellation and original deadline suppress delayed reads and metadata with no second attempt', async () => {
  for (const delay of ['delayedSlot', 'delayedSlotRead']) {
    const f = fixture({ operation: 'FETCH_SLOT', resourceId: slotRequest(), [delay]: true });
    f.start(); await settle(); f.stop(); f.release(); await settle();
    assert.equal(f.call(`window['${apiName}'].metadata()`), null); assert.equal(f.requests.length, 2);
  }
  const options = { operation: 'FETCH_SLOT', resourceId: slotRequest(), delayedSlot: true };
  const late = fixture(options); late.start(); await settle(); options.elapsedMs = 45000; late.release(); await settle();
  assert.equal(late.state().failure, 'SLOT_TIMEOUT'); assert.equal(late.call(`window['${apiName}'].metadata()`), null);
});
test('slot immutable request and coherent modern origin refuse unsupported controls before any provider dispatch', async () => {
  for (const resourceId of [undefined, slotRequest('../bad'), slotRequest('channel-A', 'x'.repeat(65)),
    { ...slotRequest(), url: 'https://private.invalid/' }, { seriesId: 'series-A', offset: 0, version: null }]) {
    const f = fixture({ operation: 'FETCH_SLOT', resourceId }); f.start(); await settle(); assert.equal(f.requests.length, 0);
  }
  const f = fixture({ operation: 'FETCH_SLOT', resourceId: slotRequest(), apiOrigin: 'https://api.abema.io' });
  f.start(); await settle(); assert.equal(f.state().failure, 'POLICY'); assert.equal(f.requests.length, 0);
});
const seriesRequest = (seriesId = 'series-A', extra = {}) => ({ seriesId, offset: 0, ...extra });
const contentlist = 'https://api.p-c3-e.abema-tv.com/v1/contentlist/';
const seriesUrls = (seriesId = 'series-A', group = seriesId + '_eg1', season = seriesId + '_s10', order = 'asc', offset = 0, types = '1') => [
  `${contentlist}series/${seriesId}?includes=liveEvent%2Cslot`,
  `${contentlist}episodeGroups/${group}/sections?seasonId=${season}&premiumUser=false`,
  `${contentlist}episodeGroups/${group}/contents?seasonId=${season}&orderType=${order}&limit=20&offset=${offset}&includes=liveEvent%2Cslot&viewingTypes=${types}`];
function seriesStructure(seriesId = 'series-A') {
  return { id: seriesId, title: 'PRIVATE_SERIES_TITLE', version: 'PRIVATE_VERSION', seasons: [
    { id: seriesId + '_s10', sequence: 1, name: 'Season 雪', order: 1, thumbnail: 'PRIVATE_IMAGE',
      episodeGroups: [{ id: seriesId + '_eg1', name: '生中継・見逃し' }, { id: seriesId + '_eg5', name: 'Highlights' }] },
    { id: seriesId + '_s11', sequence: 2, name: 'Other season', episodeGroups: [{ id: seriesId + '_eg9', name: 'Other' }] }] };
}
const slotContent = (id = 'slot-A', extra = {}) => ({ id, type: 3, episode: { title: 'Broadcast 雪 😀 ' + id },
  info: { duration: 17100 }, slot: { channelId: 'sumo', startAt: 1000, endAt: 18100, timeshiftEndAt: 2000, timeshiftFreeEndAt: 2000 },
  source: 'PRIVATE_SOURCE', ...extra });
const episodeContent = (id = 'series-A_s10_p1', extra = {}) => ({ id, type: 1, episode: { number: 4, title: 'Episode ' + id },
  info: { duration: 584 }, label: { free: true }, ...extra });
const seriesMetadata = f => JSON.parse(f.call(`window['${apiName}'].metadata()`));
test('a first series page follows only the series, sections and contents chain and projects groups with mixed rows', async () => {
  for (const parent of ['series-A', '394-72']) {
    const resourceId = seriesRequest(parent);
    const contents = { episodeGroupContents: [slotContent(), episodeContent(parent + '_s10_p1')] };
    const f = fixture({ operation: 'FETCH_SERIES', resourceId, contents }); f.start(); await settle(); await settle();
    assert.deepEqual(f.state(), { state: 'EXACT_SERIES_PAGE', failure: 'NONE' });
    assert.deepEqual(f.requests.map(r => r.url), ['https://abema.tv/api/auth/login/guest', ...seriesUrls(parent)]);
    assert.deepEqual(seriesMetadata(f), { seriesId: parent, seasonId: parent + '_s10', seasonName: 'Season 雪',
      groups: [{ id: parent + '_eg1', name: '生中継・見逃し' }, { id: parent + '_eg5', name: 'Highlights' }], groupId: parent + '_eg1',
      viewingTypes: [1], items: [
        { kind: 'slot', id: 'slot-A', channelId: 'sumo', title: 'Broadcast 雪 😀 slot-A', durationSeconds: 17100 },
        { kind: 'episode', id: parent + '_s10_p1', title: 'Episode ' + parent + '_s10_p1', durationSeconds: 584 }], more: false });
    for (const { request } of f.requests.slice(1)) {
      assert.equal(request.method, 'GET'); assert.equal(request.mode, 'cors'); assert.equal(request.headers.authorization, 'Bearer FIXTURE_ACCESS');
      assert.ok(request.credentials === 'omit' && request.redirect === 'error' && request.cache === 'no-store');
    }
    assert.doesNotMatch(f.call(`window['${apiName}'].metadata()`), /PRIVATE|FIXTURE|startAt|timeshift|label|number/);
    assert.ok(!Array.from(f.context.loaded).includes(17046));
    f.stop(); assert.equal(f.call(`window['${apiName}'].metadata()`), null);
  }
});
test('series tabs, seasons, order and continuations request only what they do not already know', async () => {
  const tab = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest('series-A', { groupId: 'series-A_eg5', order: 'desc' }) });
  tab.start(); await settle(); await settle();
  assert.deepEqual(tab.requests.slice(1).map(r => r.url), seriesUrls('series-A', 'series-A_eg5', 'series-A_s10', 'desc'));
  assert.equal(seriesMetadata(tab).groupId, 'series-A_eg5'); assert.equal(seriesMetadata(tab).groups.length, 2);
  const season = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest('series-A', { seasonId: 'series-A_s11' }) });
  season.start(); await settle(); await settle();
  assert.deepEqual(season.requests.slice(1).map(r => r.url), seriesUrls('series-A', 'series-A_eg9', 'series-A_s11'));
  assert.deepEqual(seriesMetadata(season).groups, [{ id: 'series-A_eg9', name: 'Other' }]);
  const sections = { sections: [{ viewingTypes: [1, 2] }, { viewingTypes: [2, 4], partnerContentViewingAuthorityIds: ['PRIVATE'] }] };
  const union = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), sections }); union.start(); await settle(); await settle();
  assert.equal(union.requests[3].url, seriesUrls('series-A', undefined, undefined, 'asc', 0, '1%2C2%2C4')[2]);
  assert.deepEqual(seriesMetadata(union).viewingTypes, [1, 2, 4]);
  const continuation = seriesRequest('series-A', { offset: 40, seasonId: 'series-A_s10', groupId: 'series-A_eg1', viewingTypes: [1, 2], order: 'desc' });
  const next = fixture({ operation: 'FETCH_SERIES', resourceId: continuation, failStep: 'contents' }); next.start(); await settle();
  assert.deepEqual(next.requests.map(r => r.url), ['https://abema.tv/api/auth/login/guest',
    seriesUrls('series-A', 'series-A_eg1', 'series-A_s10', 'desc', 40, '1%2C2')[2]]);
  const page = seriesMetadata(next);
  assert.equal(Object.hasOwn(page, 'groups'), false); assert.deepEqual(page.viewingTypes, [1, 2]); assert.equal(page.groupId, 'series-A_eg1');
});
test('series contents skip live events and unknown kinds, keep provider order and report a full page', async () => {
  const raw = [slotContent('slot-0'), { id: 'event-A', type: 2, episode: { title: 'Live event' } }, episodeContent('episode-A'),
    { id: 'unknown-A', type: 7, whatever: 'PRIVATE' }, { id: 'named-A', type: 'GROUP_CONTENT_SLOT', episode: { title: 'Named' } },
    { id: 'none-A', episode: { title: 'Untyped' } }];
  const f = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), contents: { episodeGroupContents: raw } });
  f.start(); await settle(); await settle();
  assert.deepEqual(seriesMetadata(f).items.map(item => [item.kind, item.id]), [['slot', 'slot-0'], ['episode', 'episode-A']]);
  assert.equal(seriesMetadata(f).more, false);
  const full = Array.from({ length: 20 }, (_, i) => i % 5 === 0 ? { id: 'event-' + i, type: 2 } : slotContent('slot-' + i));
  const twenty = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), contents: { episodeGroupContents: full } });
  twenty.start(); await settle(); await settle();
  assert.equal(seriesMetadata(twenty).items.length, 16); assert.equal(seriesMetadata(twenty).more, true);
  const empty = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), contents: {} }); empty.start(); await settle(); await settle();
  assert.deepEqual(seriesMetadata(empty).items, []); assert.equal(seriesMetadata(empty).more, false);
  const durations = [slotContent('slot-a', { info: {} }), slotContent('slot-b', { info: { duration: 0 } }),
    slotContent('slot-c', { info: { duration: '584' }, slot: { channelId: 'sumo', startAt: 1, endAt: 'x' } }),
    episodeContent('episode-b', { info: { duration: 604801 } }), episodeContent('episode-c', { info: null })];
  const length = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), contents: { episodeGroupContents: durations } });
  length.start(); await settle(); await settle();
  assert.deepEqual(seriesMetadata(length).items.map(item => item.durationSeconds), [18100 - 1000, 18100 - 1000, undefined, undefined, undefined]);
});
test('series without seasons or groups or viewing types publish an empty page without further requests', async () => {
  for (const [structure, requests, expected] of [
    [{ id: 'series-A' }, 2, { seriesId: 'series-A', groups: [], viewingTypes: [], items: [], more: false }],
    [{ id: 'series-A', seasons: [{ id: 'series-A_s1' }] }, 2,
      { seriesId: 'series-A', seasonId: 'series-A_s1', groups: [], viewingTypes: [], items: [], more: false }]]) {
    const f = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), series: structure }); f.start(); await settle(); await settle();
    assert.equal(f.requests.length, requests); assert.deepEqual(seriesMetadata(f), expected);
  }
  const f = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), sections: {} }); f.start(); await settle(); await settle();
  assert.equal(f.requests.length, 3); assert.deepEqual(seriesMetadata(f).viewingTypes, []); assert.equal(seriesMetadata(f).groupId, 'series-A_eg1');
});
test('series structure refuses foreign, duplicate or malformed seasons and groups and missing requested ones', async () => {
  const base = () => seriesStructure();
  const group = (id, name = 'Group') => ({ id, name });
  const bad = [null, [], { ...base(), id: 'series-B' }, { ...base(), seasons: null }, { ...base(), seasons: [null] },
    { ...base(), seasons: [{ id: 'other_s1' }] }, { ...base(), seasons: [{ id: 'series-A_' }] },
    { ...base(), seasons: [{ id: 'series-A_s1' }, { id: 'series-A_s1' }] },
    { ...base(), seasons: [{ id: 'series-A_s1', episodeGroups: [group('series-B_eg1')] }] },
    { ...base(), seasons: [{ id: 'series-A_s1', episodeGroups: [group('series-A_eg1'), group('series-A_eg1')] }] },
    { ...base(), seasons: [{ id: 'series-A_s1', episodeGroups: [group('series-A_eg1', ' ')] }] },
    { ...base(), seasons: [{ id: 'series-A_s1', episodeGroups: [group('series-A_eg1', 'x'.repeat(65))] }] },
    { ...base(), seasons: [{ id: 'series-A_s1', episodeGroups: [group('series-A_eg1', '‮private')] }] },
    { ...base(), seasons: [{ id: 'series-A_s1', name: 5, episodeGroups: [group('series-A_eg1')] }] },
    { ...base(), seasons: [{ id: 'series-A_s1', episodeGroups: Array.from({ length: 17 }, (_, i) => group('series-A_eg' + i)) }] }];
  for (const series of bad) {
    const f = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), seriesText: JSON.stringify(series) });
    f.start(); await settle(); await settle();
    assert.deepEqual(f.state(), { state: 'REFUSED', failure: 'SERIES_RESPONSE' }); assert.equal(f.requests.length, 2);
    assert.equal(f.call(`window['${apiName}'].metadata()`), null);
  }
  for (const extra of [{ seasonId: 'series-A_s99' }, { groupId: 'series-A_eg99' }, { seasonId: 'series-A_s11', groupId: 'series-A_eg1' }]) {
    const f = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest('series-A', extra) }); f.start(); await settle(); await settle();
    assert.equal(f.state().failure, 'SERIES_RESPONSE'); assert.equal(f.requests.length, 2);
  }
});
test('series sections and contents refuse malformed viewing types and rows', async () => {
  for (const sections of [null, { sections: null }, { sections: [null] }, { sections: [{ viewingTypes: ['1'] }] },
    { sections: [{ viewingTypes: [0] }] }, { sections: [{ viewingTypes: [100] }] }, { sections: [{ viewingTypes: [1.5] }] },
    { sections: [{ viewingTypes: [1, 2, 3] }, { viewingTypes: [4, 5] }] }]) {
    const f = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), sectionsText: JSON.stringify(sections) });
    f.start(); await settle(); await settle();
    assert.equal(f.state().failure, 'SERIES_RESPONSE'); assert.equal(f.requests.length, 3);
  }
  const rows = [[null], [slotContent('slot-A', { slot: null })], [slotContent('slot-A', { slot: { channelId: '../x' } })],
    [slotContent('x'.repeat(65))], [episodeContent('../bad')], [episodeContent('episode-A', { episode: null })],
    [episodeContent('episode-A', { episode: { title: '\ud800' } })], [episodeContent('episode-A', { episode: { title: 'x'.repeat(161) } })],
    [slotContent('slot-A'), slotContent('slot-A')], [episodeContent('episode-A'), episodeContent('episode-A')],
    Array.from({ length: 21 }, (_, i) => slotContent('slot-' + i))];
  for (const raw of [null, { episodeGroupContents: null }, ...rows.map(episodeGroupContents => ({ episodeGroupContents }))]) {
    const f = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), contentsText: JSON.stringify(raw) });
    f.start(); await settle(); await settle();
    assert.equal(f.state().failure, 'SERIES_RESPONSE'); assert.equal(f.requests.length, 4);
    assert.equal(f.call(`window['${apiName}'].metadata()`), null);
  }
  const twice = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), contents: { episodeGroupContents: [
    slotContent('same-A'), episodeContent('same-A')] } });
  twice.start(); await settle(); await settle(); assert.equal(seriesMetadata(twice).items.length, 2);
});
test('series raw JSON rejects escaped duplicates trailing data invalid UTF8 and body bounds at every step', async () => {
  for (const [step, extra] of [
    ['series', { seriesText: '{"id":"series-A","i\\u0064":"series-A"}' }], ['series', { seriesText: '{"id":"series-A"} trailing' }],
    ['series', { seriesBytes: new Uint8Array([0xff]) }], ['series', { seriesText: ' '.repeat(256 * 1024 + 1) }],
    ['sections', { sectionsText: ' '.repeat(64 * 1024 + 1) }], ['sections', { sectionsText: '{"sections":[],"s\\u0065ctions":[]}' }],
    ['contents', { contentsText: ' '.repeat(512 * 1024 + 1) }],
    ['contents', { contentsText: '{"x":' + '['.repeat(26) + '1' + ']'.repeat(26) + '}' }]]) {
    const f = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), ...extra }); f.start(); await settle(); await settle();
    assert.equal(f.state().failure, 'SERIES_RESPONSE', step); assert.equal(f.call(`window['${apiName}'].metadata()`), null);
    assert.equal(f.requests.length, { series: 2, sections: 3, contents: 4 }[step]);
  }
});
test('series HTTP refusals at any step stay body-unread, stop the chain and have closed categories', async () => {
  for (const [failStep, count] of [['series', 2], ['sections', 3], ['contents', 4]]) {
    for (const status of [401, 403, 404, 410, 429, 503]) {
      const options = { operation: 'FETCH_SERIES', resourceId: seriesRequest(), seriesStatus: status, failStep };
      const f = fixture(options); f.start(); await settle(); await settle();
      assert.equal(f.state().failure, status === 503 ? 'SERIES_HTTP_5XX' : `SERIES_HTTP_${status}`);
      assert.equal(options.refusedBodyRead, undefined); assert.equal(f.requests.length, count);
    }
    for (const [extra, expected] of [[{ seriesNetworkFailure: true }, 'SERIES_TRANSPORT'], [{ seriesRedirected: true }, 'SERIES_REDIRECT']]) {
      const options = { operation: 'FETCH_SERIES', resourceId: seriesRequest(), failStep, ...extra };
      const f = fixture(options); f.start(); await settle(); await settle(); assert.equal(f.state().failure, expected);
      assert.equal(options.refusedBodyRead, undefined); assert.equal(f.requests.length, count);
    }
  }
});
test('series cancellation and original deadline refuse delayed publication without another request', async () => {
  for (const [failStep, count] of [['series', 2], ['contents', 4]]) {
    const f = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), delayedSeriesRead: true, failStep });
    f.start(); await settle(); await settle(); f.stop(); f.release(); await settle(); await settle();
    assert.equal(f.call(`window['${apiName}'].metadata()`), null); assert.equal(f.requests.length, count);
    const options = { operation: 'FETCH_SERIES', resourceId: seriesRequest(), delayedSeries: true, failStep };
    const late = fixture(options); late.start(); await settle(); await settle(); options.elapsedMs = 45000; late.release(); await settle(); await settle();
    assert.equal(late.state().failure, 'SERIES_TIMEOUT'); assert.equal(late.call(`window['${apiName}'].metadata()`), null);
    assert.equal(late.requests.length, count);
  }
});
test('series invalid immutable request and incoherent origin refuse before provider dispatch', async () => {
  for (const resourceId of [undefined, seriesRequest('../bad'), seriesRequest('series-A', { offset: 1 }), seriesRequest('series-A', { offset: 20 }),
    seriesRequest('series-A', { version: null }), seriesRequest('series-A', { order: '-seq' }), seriesRequest('series-A', { order: 'asc' }),
    seriesRequest('series-A', { seasonId: 'other_s1' }), seriesRequest('series-A', { groupId: 'series-A_' }),
    seriesRequest('series-A', { groupId: 'series-B_eg1' }), seriesRequest('series-A', { viewingTypes: [1] }),
    seriesRequest('series-A', { seasonId: 'series-A_s1', groupId: 'series-A_eg1', viewingTypes: [] }),
    seriesRequest('series-A', { seasonId: 'series-A_s1', groupId: 'series-A_eg1', viewingTypes: [1, 1] }),
    seriesRequest('series-A', { seasonId: 'series-A_s1', groupId: 'series-A_eg1', viewingTypes: [1, 2, 3, 4, 5] }),
    seriesRequest('series-A', { seasonId: 'series-A_s1', groupId: 'series-A_eg1', viewingTypes: ['1'] }),
    seriesRequest('series-A', { offset: 10000, seasonId: 'series-A_s1', groupId: 'series-A_eg1', viewingTypes: [1] })]) {
    const f = fixture({ operation: 'FETCH_SERIES', resourceId }); f.start(); await settle(); assert.equal(f.requests.length, 0);
  }
  const f = fixture({ operation: 'FETCH_SERIES', resourceId: seriesRequest(), apiOrigin: 'https://api.abema.io' });
  f.start(); await settle(); assert.equal(f.state().failure, 'POLICY'); assert.equal(f.requests.length, 0);
  const original = seriesRequest('series-A', { offset: 20, seasonId: 'series-A_s10', groupId: 'series-A_eg1', viewingTypes: [1] });
  const frozen = fixture({ operation: 'FETCH_SERIES', resourceId: original, failStep: 'contents' });
  frozen.start(); original.viewingTypes.push(2); original.groupId = 'series-A_eg5'; await settle();
  assert.equal(frozen.requests[1].url, seriesUrls('series-A', 'series-A_eg1', 'series-A_s10', 'asc', 20, '1')[2]);
});
function challengeReply() {
  return { device_code: 'PRIVATE_DEVICE_CODE', user_code: 'PRIVATE_USER_CODE',
    verification_uri: 'https://abema.tv/account/transfer',
    verification_uri_complete: 'https://abema.tv/account/transfer?code=PRIVATE_USER_CODE', expires_in: 300 };
}

function scheduleReply(count = 1) {
  return { channels: [{ id: 'fixture-channel', name: 'Fixture channel', source: 'PRIVATE_IGNORED' }],
    availableDates: ['20261011', '20261012'], slots: Array.from({ length: count }, (_, index) => ({
      id: 'slot-' + index, channelId: 'fixture-channel', title: 'Future 雪 😀 ' + index,
      startAt: 9999999999, endAt: 9999999999, timeshift: { free: false },
      source: { url: 'https://private.invalid/MUST_NOT_FETCH' },
    })) };
}

test('public schedule fetches one canonical guest GET and projects only exact identities with no account or playback claims', async () => {
  const value = fixture({ operation: 'FETCH_SCHEDULE' }); value.start(); await settle();
  assert.deepEqual(value.state(), { state: 'SCHEDULE_SNAPSHOT', failure: 'NONE' });
  assert.deepEqual(value.requests.map(({ url }) => url), ['https://abema.tv/api/auth/login/guest',
    'https://api.p-c3-e.abema-tv.com/v1/timetable/dataSet']);
  const request = value.requests[1].request;
  assert.equal(request.method, 'GET'); assert.equal(request.credentials, 'omit'); assert.equal(request.cache, 'no-store');
  assert.equal(request.redirect, 'error'); assert.equal(request.headers.authorization, 'Bearer FIXTURE_ACCESS');
  const projection = JSON.parse(value.call(`window['${apiName}'].metadata()`));
  assert.deepEqual(projection, { slots: [{ id: 'slot-0', channelId: 'fixture-channel', title: 'Future 雪 😀 0' }], truncated: false });
  assert.doesNotMatch(JSON.stringify(projection), /PRIVATE_|startAt|endAt|timeshift|Bearer|https:|availableDates/);
  assert.equal(value.timers.size, 0);
  value.stop(); assert.equal(value.call(`window['${apiName}'].metadata()`), null);
});

test('schedule keeps exact slots when annotations are missing and does not coerce raw times into availability', async () => {
  const schedule = scheduleReply(); schedule.channels = []; schedule.availableDates = [];
  schedule.slots[0].title = '  Future slot  '; schedule.slots[0].startAt = 'PRIVATE_UNVERIFIED';
  const value = fixture({ operation: 'FETCH_SCHEDULE', schedule }); value.start(); await settle();
  assert.equal(value.state().state, 'SCHEDULE_SNAPSHOT');
  assert.deepEqual(JSON.parse(value.call(`window['${apiName}'].metadata()`)), {
    slots: [{ id: 'slot-0', channelId: 'fixture-channel', title: 'Future slot' }], truncated: false });
  for (const resourceId of ['slot-0', {}, { url: 'https://other.invalid' }]) {
    const refused = fixture({ operation: 'FETCH_SCHEDULE', resourceId }); refused.start(); await settle();
    assert.equal(refused.requests.length, 0); assert.equal(refused.context.loaded.length, 0);
  }
});

test('channel programs filter before the bounded prefix and retain the requested binding even when empty', async () => {
  const schedule = scheduleReply(1105);
  schedule.slots.slice(0, 602).forEach(slot => { slot.channelId = 'unrelated'; });
  const value = fixture({ operation: 'FETCH_SCHEDULE', resourceId: { channelId: 'fixture-channel' }, schedule });
  value.start(); await settle();
  const projection = JSON.parse(value.call(`window['${apiName}'].metadata()`));
  assert.equal(projection.channelId, 'fixture-channel');
  assert.equal(projection.slots.length, 501); assert.equal(projection.truncated, true);
  assert.equal(projection.slots[0].id, 'slot-602'); assert.equal(projection.slots[500].id, 'slot-1102');
  assert.ok(projection.slots.every(slot => slot.channelId === 'fixture-channel'));
  const empty = fixture({ operation: 'FETCH_SCHEDULE', resourceId: { channelId: 'not-present' }, schedule });
  empty.start(); await settle();
  assert.deepEqual(JSON.parse(empty.call(`window['${apiName}'].metadata()`)),
    { slots: [], truncated: false, channelId: 'not-present' });
  const short = fixture({ operation: 'FETCH_SCHEDULE', resourceId: { channelId: 'fixture-channel' }, schedule: scheduleReply(1) });
  short.start(); await settle();
  assert.equal(JSON.parse(short.call(`window['${apiName}'].metadata()`)).truncated, false);
});

test('channel filtering still validates unrelated and hidden raw slots and rejects malformed filter requests', async () => {
  const malformed = scheduleReply(1105); malformed.slots[1104].channelId = 'unrelated'; malformed.slots[1104].title = '\ud800';
  const duplicate = scheduleReply(1105); duplicate.slots[1104].channelId = 'unrelated'; duplicate.slots[1104].id = 'slot-0';
  for (const schedule of [malformed, duplicate]) {
    const value = fixture({ operation: 'FETCH_SCHEDULE', resourceId: { channelId: 'fixture-channel' }, schedule });
    value.start(); await settle(); assert.equal(value.state().failure, 'SCHEDULE_RESPONSE');
    assert.equal(value.call(`window['${apiName}'].metadata()`), null);
  }
  for (const resourceId of [null, {}, [], { channelId: '' }, { channelId: 'bad/id' },
    { channelId: 1 }, { channelId: 'fixture-channel', url: 'https://other.invalid' }]) {
    const value = fixture({ operation: 'FETCH_SCHEDULE', resourceId }); value.start(); await settle();
    assert.equal(value.call(`typeof window['${apiName}']`), 'undefined'); assert.equal(value.requests.length, 0);
  }
});

test('channel snapshot cancellation discards a delayed result without retry or changing channel', async () => {
  const value = fixture({ operation: 'FETCH_SCHEDULE', resourceId: { channelId: 'fixture-channel' }, delayedSchedule: true });
  value.start(); await settle(); value.stop(); value.release(); await settle();
  assert.equal(value.call(`window['${apiName}'].metadata()`), null);
  assert.equal(value.requests.filter(({ url }) => url.endsWith('/timetable/dataSet')).length, 1);
});

test('schedule validates the entire raw snapshot before returning its bounded501 distinct prefix', async () => {
  for (const count of [0, 500, 501, 1500]) {
    const value = fixture({ operation: 'FETCH_SCHEDULE', schedule: scheduleReply(count) }); value.start(); await settle();
    assert.equal(value.state().state, 'SCHEDULE_SNAPSHOT');
    const projection = JSON.parse(value.call(`window['${apiName}'].metadata()`));
    assert.equal(projection.slots.length, Math.min(count, 501)); assert.equal(projection.truncated, count > 501);
    assert.equal(value.requests.length, 2);
  }
  const duplicate = scheduleReply(502); duplicate.slots[501].id = 'slot-0'; duplicate.slots[501].channelId = 'other-channel';
  const invalid = scheduleReply(502); invalid.slots[501].title = '\ud800';
  for (const schedule of [duplicate, invalid]) {
    const value = fixture({ operation: 'FETCH_SCHEDULE', schedule }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'SCHEDULE_RESPONSE' });
    assert.equal(value.call(`window['${apiName}'].metadata()`), null);
  }
});

test('schedule refuses wrapper drift, identity conflicts, malformed dates, types and duplicate JSON keys', async () => {
  const mutations = [reply => ({ dataSet: reply }), reply => ({ ...reply, slots: {} }), reply => ({ ...reply, channels: null }),
    reply => ({ ...reply, availableDates: [20261011] }), reply => ({ ...reply, availableDates: ['2026-10-11'] }),
    reply => ({ ...reply, availableDates: ['20260229'] }), reply => ({ ...reply, availableDates: ['20261011', '20261011'] }),
    reply => ({ ...reply, channels: [reply.channels[0], { ...reply.channels[0], name: 'Conflict' }] }),
    reply => ({ ...reply, channels: [{ id: 1 }] }), reply => ({ ...reply, slots: [{ ...reply.slots[0], channelId: '../bad' }] }),
    reply => ({ ...reply, slots: [{ ...reply.slots[0], title: '' }] }),
    reply => ({ ...reply, slots: [{ ...reply.slots[0], id: 1 }] })];
  for (const mutate of mutations) {
    const value = fixture({ operation: 'FETCH_SCHEDULE', schedule: mutate(scheduleReply()) }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'SCHEDULE_RESPONSE' }); assert.equal(value.requests.length, 2);
  }
  for (const scheduleText of ['{"slots":[],"channels":[],"availableDates":[],"\\u0073lots":[]}',
    JSON.stringify(scheduleReply()) + ' true', '{"slots":[],"channels":[],"availableDates":[],"extra":1e999}',
    '{"slots":[],"channels":[],"availableDates":[],"extra":"\\ud800"}']) {
    const value = fixture({ operation: 'FETCH_SCHEDULE', scheduleText }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'SCHEDULE_RESPONSE' });
  }
  const leap = fixture({ operation: 'FETCH_SCHEDULE', schedule: { ...scheduleReply(), availableDates: ['20240229'] } });
  leap.start(); await settle(); assert.equal(leap.state().state, 'SCHEDULE_SNAPSHOT');
});

test('schedule enforces local raw byte tree array and strict UTF8 admission without changing older metadata bounds', async () => {
  const texts = [' '.repeat(8 * 1024 * 1024 + 1),
    JSON.stringify({ ...scheduleReply(), unrelated: Array.from({ length: 20001 }, () => 0) }),
    JSON.stringify({ ...scheduleReply(), unrelated: Array.from({ length: 24 }, () => 0).reduce(value => [value], 0) })];
  for (const scheduleText of texts) {
    const value = fixture({ operation: 'FETCH_SCHEDULE', scheduleText }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'SCHEDULE_RESPONSE' });
  }
  const invalid = fixture({ operation: 'FETCH_SCHEDULE', scheduleBytes: Uint8Array.from([123, 34, 0xff, 34, 125]) });
  invalid.start(); await settle(); assert.equal(invalid.state().failure, 'SCHEDULE_RESPONSE');
});

test('schedule aggregate300k node ceiling refuses a shallow sub8MiB document with individually admitted arrays', async () => {
  const unrelated = Object.fromEntries(Array.from({ length: 16 }, (_, index) =>
    ['array' + index, Array.from({ length: 20000 }, () => 0)]));
  const scheduleText = JSON.stringify({ ...scheduleReply(), unrelated });
  assert.ok(new TextEncoder().encode(scheduleText).byteLength < 8 * 1024 * 1024);
  const value = fixture({ operation: 'FETCH_SCHEDULE', scheduleText }); value.start(); await settle();
  assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'SCHEDULE_RESPONSE' });
  assert.equal(value.call(`window['${apiName}'].metadata()`), null); assert.equal(value.requests.length, 2);
  // Schedule-specific ceilings do not enlarge the old 1,000-item bound.
  const slotText = JSON.stringify({ slot: { id: 'slot-A', channelId: 'channel-A', title: 'Future slot' },
    unrelated: Array.from({ length: 1001 }, () => 0) });
  const older = fixture({ operation: 'FETCH_SLOT', resourceId: { channelId: 'channel-A', slotId: 'slot-A' }, slotText });
  older.start(); await settle(); assert.deepEqual(older.state(), { state: 'REFUSED', failure: 'SLOT_RESPONSE' });
  assert.equal(older.call(`window['${apiName}'].metadata()`), null);
});

test('schedule closed failures never open refusal bodies, retry, expose details or retain cancelled late results', async () => {
  for (const [scheduleStatus, suffix] of [[401, 'HTTP_401'], [403, 'HTTP_403'], [404, 'HTTP_404'], [410, 'HTTP_410'],
    [429, 'HTTP_429'], [500, 'HTTP_5XX'], [302, 'HTTP_3XX']]) {
    const options = { operation: 'FETCH_SCHEDULE', scheduleStatus }; const value = fixture(options); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'SCHEDULE_' + suffix });
    assert.equal(options.refusedBodyRead, undefined); assert.equal(value.requests.length, 2);
  }
  for (const [options, failure] of [[{ scheduleNetworkFailure: true }, 'SCHEDULE_TRANSPORT'], [{ scheduleRedirected: true }, 'SCHEDULE_REDIRECT']]) {
    const value = fixture({ operation: 'FETCH_SCHEDULE', ...options }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure }); assert.equal(value.requests.length, 2);
  }
  for (const delay of ['delayedSchedule', 'delayedScheduleRead']) for (const action of ['stop', 'timeout', 'budget']) {
    const options = { operation: 'FETCH_SCHEDULE', [delay]: true }; const value = fixture(options); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'SCHEDULE', failure: 'NONE' });
    if (action === 'stop') value.stop(); else if (action === 'timeout') for (const callback of value.timers.values()) callback();
    else options.elapsedMs = 45000;
    value.release(); await settle();
    assert.deepEqual(value.state(), action === 'stop' ? { state: 'STOPPED', failure: 'NONE' } : { state: 'REFUSED', failure: 'SCHEDULE_TIMEOUT' });
    assert.equal(value.call(`window['${apiName}'].metadata()`), null); assert.equal(value.requests.length, 2);
    if (action !== 'budget') assert.equal(value.requests[1].request.signal.aborted, true);
  }
});

// Execute the exact test-APK decorator so the device and Node observations cannot drift.
function scheduleShapeSource(clock = Date.parse('2026-10-12T00:00:00Z')) {
  const helper = fs.readFileSync(path.resolve(__dirname,
    '../../apps/android/app/src/androidTest/kotlin/net/fstab/tachiai/provider/abema/AbemaScheduleShapeObservation.kt'), 'utf8');
  const match = helper.match(/val TEST_SCHEDULE_PROJECTION = """([\s\S]*?)"""\.trimIndent\(\)/);
  assert.ok(match, 'test-only decorator must have one named literal');
  const anchor = 'return Object.freeze({ slots, truncated: reply.slots.length > slots.length });';
  assert.equal(source.split(anchor).length, 2, 'production anchor must occur exactly once');
  assert.equal(match[1].split('__TACHIAI_TEST_SCHEDULE_NOW_MS__').length, 2);
  return source.replace(anchor, match[1].replace('__TACHIAI_TEST_SCHEDULE_NOW_MS__', String(clock)));
}

async function scheduleShape(schedule, clock) {
  const value = fixture({ operation: 'FETCH_SCHEDULE', schedule, controlSource: scheduleShapeSource(clock) });
  value.start(); await settle();
  assert.deepEqual(value.state(), { state: 'SCHEDULE_SNAPSHOT', failure: 'NONE' });
  assert.deepEqual(value.requests.map(({ url }) => url), ['https://abema.tv/api/auth/login/guest',
    'https://api.p-c3-e.abema-tv.com/v1/timetable/dataSet']);
  assert.equal(value.timers.size, 0);
  return JSON.parse(value.call(`window['${apiName}'].metadata()`));
}

function catchupCandidateSource(clock = 1000000) {
  const helper = fs.readFileSync(path.resolve(__dirname,
    '../../apps/android/app/src/androidTest/kotlin/net/fstab/tachiai/provider/abema/AbemaScheduleCatchupCandidateObservation.kt'), 'utf8');
  const match = helper.match(/val TEST_SCHEDULE_PROJECTION = """([\s\S]*?)"""\.trimIndent\(\)/);
  assert.ok(match, 'test-only candidate decorator must have one named literal');
  const anchor = 'return Object.freeze({ slots, truncated: reply.slots.length > slots.length });';
  assert.equal(source.split(anchor).length, 2);
  assert.equal(match[1].split('__TACHIAI_TEST_CATCHUP_NOW_MS__').length, 2);
  return source.replace(anchor, match[1].replace('__TACHIAI_TEST_CATCHUP_NOW_MS__', String(clock)));
}
const candidateRow = (changes = {}) => ({ startAt: 1, endAt: 1000,
  timeshiftEndAt: 1800, flags: { timeshift: true, timeshiftFree: true }, ...changes });
async function catchupCandidate(schedule, options = {}) {
  const f = fixture({ operation: 'FETCH_SCHEDULE', schedule, controlSource: catchupCandidateSource(options.clock), ...options });
  f.start(); await settle();
  assert.deepEqual(f.state(), { state: 'SCHEDULE_SNAPSHOT', failure: 'NONE' });
  assert.equal(f.requests.length, options.accountContext ? 1 : 2);
  return { f, value: JSON.parse(f.call(`window['${apiName}'].metadata()`)) };
}
test('catchup lead selects the first displayed eligible identity and leaves the normal schedule projection unchanged', async () => {
  const schedule = scheduleReply(4);
  Object.assign(schedule.slots[1], candidateRow()); Object.assign(schedule.slots[3], candidateRow({ timeshiftFreeEndAt: 1800 }));
  const { f, value } = await catchupCandidate(schedule);
  assert.deepEqual(value.tachiaiTestCatchupCandidate, { version: 1, eligibleRows: 2,
    candidate: { channelId: 'fixture-channel', slotId: 'slot-1' } });
  assert.deepEqual(Object.keys(value.tachiaiTestCatchupCandidate).sort(), ['candidate', 'eligibleRows', 'version']);
  assert.doesNotMatch(JSON.stringify(value.tachiaiTestCatchupCandidate), /PRIVATE|startAt|endAt|timeshift|title|https:|Bearer/);
  delete value.tachiaiTestCatchupCandidate;
  const normal = fixture({ operation: 'FETCH_SCHEDULE', schedule }); normal.start(); await settle();
  assert.deepEqual(value, JSON.parse(normal.call(`window['${apiName}'].metadata()`)));
  assert.equal(f.requests.filter(({ url }) => url.includes('/media/slots/')).length, 0);
  f.stop(); assert.equal(f.call(`window['${apiName}'].metadata()`), null);
});
test('catchup lead honors displayed500 boundary and never selects retained501st or hidden later rows', async () => {
  for (const [rows, eligibleIndex, expected] of [[0, null, null], [500, 499, 'slot-499'],
    [501, 500, null], [502, 501, null]]) {
    const schedule = scheduleReply(rows);
    if (eligibleIndex !== null) Object.assign(schedule.slots[eligibleIndex], candidateRow());
    const { value } = await catchupCandidate(schedule);
    assert.equal(value.tachiaiTestCatchupCandidate.candidate?.slotId ?? null, expected);
    assert.equal(value.tachiaiTestCatchupCandidate.eligibleRows, expected ? 1 : 0);
    assert.equal(value.slots.length, Math.min(rows, 501)); assert.equal(value.truncated, rows > 501);
  }
  const schedule = scheduleReply(501); schedule.slots.forEach(row => Object.assign(row, candidateRow()));
  const { value } = await catchupCandidate(schedule);
  assert.equal(value.tachiaiTestCatchupCandidate.eligibleRows, 500);
  assert.equal(value.tachiaiTestCatchupCandidate.candidate.slotId, 'slot-0');
});
test('catchup lead requires explicit flags ended ordered seconds and strictly open ten-minute headroom', async () => {
  const shapes = [
    [{}, true], [{ timeshiftFreeEndAt: 0 }, true], [{ timeshiftFreeEndAt: 1601 }, true],
    [{ flags: {} }, false], [{ flags: { timeshiftFree: true } }, false],
    [{ flags: { timeshift: true, timeshiftFree: 'true' } }, false], [{ flags: [] }, false],
    [{ flags: null, timeshift: true, timeshiftFree: true }, false],
    [{ startAt: 1000 }, false], [{ startAt: 1001, endAt: 1002 }, false],
    [{ startAt: null }, false], [{ startAt: 0 }, false], [{ startAt: 1.5 }, false],
    [{ endAt: '1000' }, false], [{ endAt: 1001 }, false], [{ endAt: 100000000000 }, false],
    [{ timeshiftEndAt: 1301 }, false], [{ timeshiftEndAt: 1600 }, false], [{ timeshiftEndAt: 1601 }, true],
    [{ timeshiftEndAt: null }, false], [{ timeshiftEndAt: 0 }, false], [{ timeshiftEndAt: '1800' }, false],
    [{ timeshiftFreeEndAt: 1301 }, false], [{ timeshiftFreeEndAt: 1600 }, false], [{ timeshiftFreeEndAt: null }, false],
    [{ timeshiftFreeEndAt: -1 }, false], [{ timeshiftFreeEndAt: '0' }, false],
  ];
  for (const [changes, expected] of shapes) {
    const schedule = scheduleReply(); Object.assign(schedule.slots[0], candidateRow(changes));
    const { value } = await catchupCandidate(schedule);
    assert.equal(value.tachiaiTestCatchupCandidate.eligibleRows, expected ? 1 : 0);
    assert.deepEqual(value.tachiaiTestCatchupCandidate.candidate,
      expected ? { channelId: 'fixture-channel', slotId: 'slot-0' } : null);
  }
});
test('catchup lead skips first rows between five and ten minutes and chooses only a later row with both windows safe', async () => {
  for (const freeEnd of [undefined, 0, 1601]) {
    const schedule = scheduleReply(4);
    Object.assign(schedule.slots[0], candidateRow({ timeshiftEndAt: 1450 }));
    Object.assign(schedule.slots[1], candidateRow({ timeshiftEndAt: 1800, timeshiftFreeEndAt: 1450 }));
    Object.assign(schedule.slots[2], candidateRow({ timeshiftEndAt: 1600, timeshiftFreeEndAt: 1800 }));
    Object.assign(schedule.slots[3], candidateRow({ timeshiftEndAt: 1601 }));
    if (freeEnd !== undefined) schedule.slots[3].timeshiftFreeEndAt = freeEnd;
    const { value } = await catchupCandidate(schedule);
    assert.deepEqual(value.tachiaiTestCatchupCandidate, { version: 1, eligibleRows: 1,
      candidate: { channelId: 'fixture-channel', slotId: 'slot-3' } });
  }
});
test('catchup candidate rejects malformed schedule identity/duplicates and invalid clock without another endpoint', async () => {
  const schedule = scheduleReply(); Object.assign(schedule.slots[0], candidateRow());
  const invalid = [
    { schedule: { ...schedule, slots: [{ ...schedule.slots[0], id: 'bad/id' }] } },
    { schedule: { ...schedule, slots: [{ ...schedule.slots[0], channelId: 'bad/id' }] } },
    { scheduleText: JSON.stringify(schedule).replace('"flags":', '"flags":{},"flags":') },
    { scheduleText: JSON.stringify(schedule).replace('"slots":', '"slots":[],"slo\\u0074s":') },
    { scheduleText: JSON.stringify(schedule) + ' trailing' },
  ];
  for (const options of invalid) {
    const f = fixture({ operation: 'FETCH_SCHEDULE', controlSource: catchupCandidateSource(), ...options });
    f.start(); await settle(); assert.equal(f.state().failure, 'SCHEDULE_RESPONSE');
    assert.equal(f.call(`window['${apiName}'].metadata()`), null); assert.equal(f.requests.length, 2);
  }
  for (const clock of [-1, 8640000000000001, NaN]) {
    const f = fixture({ operation: 'FETCH_SCHEDULE', schedule, controlSource: catchupCandidateSource(clock) });
    f.start(); await settle(); assert.equal(f.state().failure, 'SCHEDULE_RESPONSE');
    assert.equal(f.call(`window['${apiName}'].metadata()`), null); assert.equal(f.requests.length, 2);
  }
});
test('catchup candidate follows shared account context and discards cancelled late schedule results', async () => {
  const schedule = scheduleReply(); Object.assign(schedule.slots[0], candidateRow());
  const { f, value } = await catchupCandidate(schedule, { accountContext: sharedAccount(), wallMs: 1000 });
  assert.equal(value.tachiaiTestCatchupCandidate.candidate.slotId, 'slot-0');
  assert.equal(f.requests[0].request.headers.authorization, 'Bearer PRIVATE_ACCOUNT_BEARER');
  f.stop(); assert.equal(f.call(`window['${apiName}'].metadata()`), null);
  const late = fixture({ operation: 'FETCH_SCHEDULE', schedule, delayedSchedule: true, controlSource: catchupCandidateSource() });
  late.start(); await settle(); late.stop(); late.release(); await settle();
  assert.equal(late.call(`window['${apiName}'].metadata()`), null); assert.equal(late.requests.length, 2);
  assert.deepEqual(late.state(), { state: 'STOPPED', failure: 'NONE' });
});

test('schedule test decorator retains exact normal projection and separates all,501 and500 rows', async () => {
  for (const count of [0, 500, 501, 502]) {
    const schedule = scheduleReply(count);
    if (count) Object.assign(schedule.slots[count - 1], { startAt: 1, endAt: 2, flags: { timeshiftFree: true } });
    const decorated = await scheduleShape(schedule);
    const marker = decorated.tachiaiTestScheduleShape; delete decorated.tachiaiTestScheduleShape;
    const normal = fixture({ operation: 'FETCH_SCHEDULE', schedule }); normal.start(); await settle();
    assert.deepEqual(decorated, JSON.parse(normal.call(`window['${apiName}'].metadata()`)));
    assert.deepEqual(Object.keys(marker).sort(), ['version', 'rawRows', 'projectedRows', 'displayedRows',
      'channelCount', 'dateCount', 'truncated', 'displayTruncated', 'all', 'projected', 'displayed', 'horizon'].sort());
    assert.equal(marker.version, 1); assert.equal(marker.rawRows, count);
    assert.equal(marker.projectedRows, Math.min(count, 501)); assert.equal(marker.displayedRows, Math.min(count, 500));
    assert.equal(marker.truncated, count > 501); assert.equal(marker.displayTruncated, count > 500);
    assert.equal(marker.all.endedExplicitFree, count ? 1 : 0);
    assert.equal(marker.projected.endedExplicitFree, count && count <= 501 ? 1 : 0);
    assert.equal(marker.displayed.endedExplicitFree, count && count <= 500 ? 1 : 0);
    for (const [scope, rows] of [['all', count], ['projected', Math.min(count, 501)], ['displayed', Math.min(count, 500)]]) {
      assert.equal(marker[scope].rows, rows);
      for (const field of ['startAt', 'endAt', 'timeshiftEndAt', 'timeshiftFreeEndAt', 'timeshift', 'timeshiftFree', 'interval'])
        assert.equal(Object.values(marker[scope][field]).reduce((a, b) => a + b, 0), rows);
    }
    assert.doesNotMatch(JSON.stringify(marker), /PRIVATE_|slot-|fixture-channel|Future|https:|Bearer|202610/);
  }
});

test('schedule test observation keeps absent,null,zero,seconds and invalid times distinct and reads only flags', async () => {
  const schedule = scheduleReply(7);
  const clock = 1_000_000;
  const shapes = [
    {}, { startAt: null, endAt: null, flags: {} },
    { startAt: 0, endAt: 0, flags: { timeshift: null, timeshiftFree: null } },
    { startAt: 100, endAt: 1000, flags: { timeshift: true, timeshiftFree: true } },
    { startAt: 1001, endAt: 1002, flags: { timeshift: false, timeshiftFree: false } },
    { startAt: 999, endAt: 1001, flags: { timeshift: 'true', timeshiftFree: 1 } },
    { startAt: 1_700_000_000_000, endAt: -1, flags: [] },
  ];
  schedule.slots.forEach((slot, index) => {
    delete slot.startAt; delete slot.endAt;
    Object.assign(slot, shapes[index], { timeshift: { free: true }, timeshiftFree: true });
    // This legacy-looking sibling must not substitute for the verified raw flags object.
  });
  const counts = (await scheduleShape(schedule, clock)).tachiaiTestScheduleShape.all;
  assert.deepEqual(counts.startAt, { ABSENT: 1, NULL: 1, ZERO: 1, POSITIVE_SECONDS: 3, INVALID: 1 });
  assert.deepEqual(counts.endAt, counts.startAt);
  assert.deepEqual(counts.timeshiftEndAt, { ABSENT: 7, NULL: 0, ZERO: 0, POSITIVE_SECONDS: 0, INVALID: 0 });
  assert.deepEqual(counts.timeshiftFreeEndAt, counts.timeshiftEndAt);
  assert.deepEqual(counts.timeshift, { PARENT_UNAVAILABLE: 2, ABSENT: 1, NULL: 1, TRUE: 1, FALSE: 1, INVALID: 1 });
  assert.deepEqual(counts.timeshiftFree, counts.timeshift);
  assert.deepEqual(counts.interval, { UNAVAILABLE: 4, INVALID_ORDER: 0, ENDED: 1, FUTURE: 1, CONTAINS_DEVICE_CLOCK: 1 });
  assert.equal(counts.endedExplicitFree, 1);
  const windows = scheduleReply(7);
  const endValues = [undefined, null, 0, 1, -1, '1', 1_700_000_000_000];
  windows.slots.forEach((slot, index) => {
    if (index) slot.timeshiftEndAt = endValues[index];
    slot.timeshiftFreeEndAt = [[], {}, false, 1.5, 253402300800, 253402300799, null][index];
  });
  const windowCounts = (await scheduleShape(windows, clock)).tachiaiTestScheduleShape.all;
  assert.deepEqual(windowCounts.timeshiftEndAt, { ABSENT: 1, NULL: 1, ZERO: 1, POSITIVE_SECONDS: 1, INVALID: 3 });
  assert.deepEqual(windowCounts.timeshiftFreeEndAt, { ABSENT: 0, NULL: 1, ZERO: 0, POSITIVE_SECONDS: 1, INVALID: 5 });
  const boundary = scheduleReply(3);
  boundary.slots.forEach((slot, index) => Object.assign(slot, { startAt: 1000, endAt: [999, 1000, 1001][index],
    flags: { timeshiftFree: true } }));
  const intervals = (await scheduleShape(boundary, clock)).tachiaiTestScheduleShape.all;
  assert.deepEqual(intervals.interval, { UNAVAILABLE: 0, INVALID_ORDER: 2, ENDED: 0, FUTURE: 0, CONTAINS_DEVICE_CLOCK: 1 });
  assert.equal(intervals.endedExplicitFree, 0);
});

test('schedule test horizon uses one captured Tokyo day including midnight and Gregorian years below100', async () => {
  const schedule = scheduleReply(0); schedule.availableDates = ['20261011', '20261012', '20261013'];
  const before = Date.parse('2026-10-12T14:59:59.999Z');
  assert.deepEqual((await scheduleShape(schedule, before)).tachiaiTestScheduleShape.horizon,
    { past: 1, today: 1, future: 1, minOffset: -1, maxOffset: 1 });
  assert.deepEqual((await scheduleShape(schedule, before + 1)).tachiaiTestScheduleShape.horizon,
    { past: 2, today: 1, future: 0, minOffset: -2, maxOffset: 0 });
  schedule.availableDates = [];
  assert.deepEqual((await scheduleShape(schedule, 0)).tachiaiTestScheduleShape.horizon,
    { past: 0, today: 0, future: 0, minOffset: null, maxOffset: null });
  schedule.availableDates = ['00000101', '00000229', '00990101', '20000229', '99991231'];
  const horizon = (await scheduleShape(schedule, 0)).tachiaiTestScheduleShape.horizon;
  assert.deepEqual(horizon, { past: 3, today: 0, future: 2, minOffset: -719528, maxOffset: 2932896 });
});

test('schedule test marker follows whole-response refusal and delayed cancellation without further requests', async () => {
  const controlSource = scheduleShapeSource();
  const invalid = scheduleReply(502); invalid.slots[501].id = invalid.slots[0].id;
  for (const options of [{ schedule: invalid }, { scheduleText: '{"slots":[],"slots":[],"channels":[],"availableDates":[]}' },
    { scheduleStatus: 403 }, { scheduleRedirected: true }]) {
    const value = fixture({ operation: 'FETCH_SCHEDULE', controlSource, ...options }); value.start(); await settle();
    assert.equal(value.state().state, 'REFUSED'); assert.equal(value.call(`window['${apiName}'].metadata()`), null);
    assert.equal(value.requests.length, 2);
  }
  for (const delay of ['delayedSchedule', 'delayedScheduleRead']) for (const action of ['stop', 'timeout', 'budget']) {
    const options = { operation: 'FETCH_SCHEDULE', controlSource, [delay]: true };
    const value = fixture(options); value.start(); await settle();
    if (action === 'stop') value.stop(); else if (action === 'timeout') for (const callback of value.timers.values()) callback();
    else options.elapsedMs = 45000;
    value.release(); await settle();
    assert.deepEqual(value.state(), action === 'stop' ? { state: 'STOPPED', failure: 'NONE' } : { state: 'REFUSED', failure: 'SCHEDULE_TIMEOUT' });
    assert.equal(value.call(`window['${apiName}'].metadata()`), null); assert.equal(value.requests.length, 2);
    if (action !== 'budget') assert.equal(value.requests[1].request.signal.aborted, true);
  }
});

test('account validation creates only one fresh guest and matching profile with a separate private two-field context', async () => {
  const f = fixture({ operation: 'PREPARE_ACCOUNT_VALIDATION', challengeEndpoint: 'https://unsafe.invalid/',
    tokenEndpoint: 'https://unsafe.invalid/' }); f.start(); await settle();
  assert.deepEqual(f.state(), { state: 'ACCOUNT_VALIDATION_READY', failure: 'NONE' });
  assert.deepEqual(f.requests.map(r => r.url), ['https://abema.tv/api/auth/login/guest',
    'https://api.p-c3-e.abema-tv.com/v1/users/FIXTURE_USER']);
  assert.deepEqual(f.requests.map(r => r.request.method), ['POST', 'GET']);
  assert.ok(f.requests.every(r => r.request.credentials === 'omit' && r.request.redirect === 'error' && r.request.cache === 'no-store'));
  assert.equal(f.requests[1].request.headers.authorization, 'Bearer FIXTURE_ACCESS');
  assert.deepEqual(Array.from(f.call(`Object.keys(window['${apiName}'])`)), ['status', 'stop', 'accountValidation']);
  assert.deepEqual(JSON.parse(f.call(`window['${apiName}'].accountValidation()`)), { guestId: 'FIXTURE_USER', guestBearer: 'FIXTURE_ACCESS' });
  assert.deepEqual(Array.from(f.context.challengeSerialized), []); assert.deepEqual(Array.from(f.context.tokenSerialized), []);
  assert.ok(!Array.from(f.context.loaded).includes(2953));
  assert.doesNotMatch(JSON.stringify(f.state()), /FIXTURE|PRIVATE|https/);
  f.stop(); assert.equal(f.call(`window['${apiName}'].accountValidation()`), null);
  const second = fixture({ operation: 'PREPARE_ACCOUNT_VALIDATION' }); second.start(); await settle();
  assert.notEqual(f.device, second.device); assert.equal(second.requests.length, 2);
});

test('private validation context is absent from old operations and unavailable until the matching profile completes', async () => {
  for (const operation of ['GUEST_ONLY', 'VERIFY_PROFILE', 'VERIFY_DEVICE_AUTHORIZATION', 'OBSERVE_DEVICE_TOKEN',
    'PREPARE_ACCOUNT_LINK', 'VERIFY_EPISODE', 'FETCH_EPISODE']) {
    const f = fixture({ operation, ...(operation === 'FETCH_EPISODE' ? { resourceId: 'arbitrary-id' } : {}) });
    f.start(); await settle(); assert.equal(f.call(`window['${apiName}'].accountValidation`), undefined);
  }
  const f = fixture({ operation: 'PREPARE_ACCOUNT_VALIDATION', delayedProfile: true }); f.start(); await settle();
  assert.equal(f.state().state, 'PROFILE'); assert.equal(f.call(`window['${apiName}'].accountValidation()`), null);
  assert.equal(f.call(`window['${apiName}'].accountLink`), undefined); assert.equal(f.call(`window['${apiName}'].metadata`), undefined);
  f.stop(); f.release(); await settle(); assert.equal(f.call(`window['${apiName}'].accountValidation()`), null);
  assert.deepEqual(f.state(), { state: 'STOPPED', failure: 'NONE' }); assert.equal(f.requests.length, 2);
});

test('validation refuses mismatched malformed or failed guest profile without challenge token or private context', async () => {
  for (const option of [{ profile: { profile: { userId: 'OTHER' } } }, { profileStatus: 401 },
    { profileText: '{"profile":{"userId":"FIXTURE_USER","userId":"OTHER"}}' },
    { profileBytes: new Uint8Array([0xff]) }, { profileNetworkFailure: true }, { profileRedirected: true },
    { guest: { user_id: 'invalid/id', access_token: 'PRIVATE_BEARER' } }]) {
    const f = fixture({ operation: 'PREPARE_ACCOUNT_VALIDATION', ...option }); f.start(); await settle();
    assert.equal(f.state().state, 'REFUSED'); assert.equal(f.call(`window['${apiName}'].accountValidation()`), null);
    assert.ok(f.requests.length <= 2); assert.ok(!f.requests.some(r => r.url.includes('/oauth/') || r.url.includes('/accessToken')));
    assert.doesNotMatch(JSON.stringify(f.state()), /OTHER|FIXTURE|PRIVATE|https/);
  }
});

test('validation original elapsed budget applies during module work profile response and private projection', async () => {
  let release; const delayedHelper = new Promise(resolve => { release = resolve; });
  const beforeGuest = { operation: 'PREPARE_ACCOUNT_VALIDATION', delayedHelper, elapsedMs: 0 };
  const early = fixture(beforeGuest); early.start(); await settle(); beforeGuest.elapsedMs = 45000; release(); await settle();
  assert.equal(early.requests.length, 0); assert.deepEqual(early.state(), { state: 'REFUSED', failure: 'PROFILE_TIMEOUT' });
  const lateProfile = { operation: 'PREPARE_ACCOUNT_VALIDATION', delayedProfileRead: true, elapsedMs: 0 };
  const response = fixture(lateProfile); response.start(); await settle(); lateProfile.elapsedMs = 45000; response.release(); await settle();
  assert.deepEqual(response.state(), { state: 'REFUSED', failure: 'PROFILE_TIMEOUT' });
  assert.equal(response.call(`window['${apiName}'].accountValidation()`), null); assert.equal(response.requests.length, 2);
  for (const elapsedMs of [45000, -1]) {
    const options = { operation: 'PREPARE_ACCOUNT_VALIDATION', elapsedMs: 0 };
    const completed = fixture(options); completed.start(); await settle(); options.elapsedMs = elapsedMs;
    assert.equal(completed.call(`window['${apiName}'].accountValidation()`), null);
    assert.deepEqual(completed.state(), { state: 'REFUSED', failure: 'PROFILE_TIMEOUT' });
  }
});

test('account preparation exports only its private bound projection after exact guest profile challenge without token polling', async () => {
  const f = fixture({ operation: 'PREPARE_ACCOUNT_LINK' }); f.start(); await settle();
  assert.deepEqual(f.state(), { state: 'ACCOUNT_LINK_READY', failure: 'NONE' });
  assert.deepEqual(f.requests.map(r => r.url), ['https://abema.tv/api/auth/login/guest',
    'https://api.p-c3-e.abema-tv.com/v1/users/FIXTURE_USER', 'https://abema.tv/api/auth/oauth/device/authorization']);
  assert.deepEqual(Array.from(f.call(`Object.keys(window['${apiName}'])`)), ['status', 'stop', 'accountLink']);
  const privateLink = JSON.parse(f.call(`window['${apiName}'].accountLink()`));
  assert.deepEqual(Object.keys(privateLink).sort(), ['clientId', 'deviceCode', 'expiresIn', 'guestBearer', 'guestId', 'tokenBody', 'verificationUri'].sort());
  assert.equal(privateLink.clientId, privateLink.guestId); assert.equal(privateLink.guestBearer, 'FIXTURE_ACCESS');
  assert.deepEqual(JSON.parse(privateLink.tokenBody), { client_id: 'FIXTURE_USER', device_code: 'PRIVATE_DEVICE_CODE',
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_type: 3 });
  assert.equal(privateLink.verificationUri, challengeReply().verification_uri_complete);
  assert.doesNotMatch(JSON.stringify(f.state()), /FIXTURE|PRIVATE|https/);
  f.stop(); assert.equal(f.call(`window['${apiName}'].accountLink()`), null);
});

test('account private projection is absent from every previous operation and unavailable before readiness', async () => {
  for (const operation of ['GUEST_ONLY', 'VERIFY_PROFILE', 'VERIFY_DEVICE_AUTHORIZATION', 'OBSERVE_DEVICE_TOKEN', 'FETCH_EPISODE']) {
    const f = fixture({ operation, ...(operation === 'FETCH_EPISODE' ? { resourceId: 'arbitrary-id' } : {}) });
    f.start(); await settle(); assert.equal(f.call(`window['${apiName}'].accountLink`), undefined);
  }
  const f = fixture({ operation: 'PREPARE_ACCOUNT_LINK', delayedChallenge: true }); f.start(); await settle();
  assert.equal(f.call(`window['${apiName}'].accountLink()`), null); f.stop(); f.release(); await settle();
  assert.equal(f.call(`window['${apiName}'].accountLink()`), null); assert.equal(f.requests.length, 3);
});

test('account preparation rejects mismatched profile or DTO wire and never invokes token recovery or polling', async () => {
  for (const option of [{ profile: { profile: { userId: 'OTHER' } } }, { wrongChallengeWire: true },
    { wrongTokenWire: true }, { inheritedTokenModel: true }, { wrongTokenField: 'device_type', wrongTokenValue: '3' }]) {
    const f = fixture({ operation: 'PREPARE_ACCOUNT_LINK', ...option }); f.start(); await settle();
    assert.equal(f.state().state, 'REFUSED'); assert.equal(f.call(`window['${apiName}'].accountLink()`), null);
    assert.ok(!f.requests.some(r => r.url.includes('/device/token') || r.url.includes('accessToken')));
    assert.doesNotMatch(JSON.stringify(f.state()), /OTHER|FIXTURE|PRIVATE|https/);
  }
});

test('account challenge retains strict destination and response bounds and original elapsed request budget', async () => {
  for (const option of [{ challenge: { ...challengeReply(), verification_uri_complete: 'https://evil.invalid/' } },
    { challengeText: JSON.stringify(challengeReply()) + '{}' }, { challengeBytes: new Uint8Array([0xff]) },
    { challengeCompletionMs: 45000 }, { challenge: { ...challengeReply(), expires_in: 0 } }]) {
    const f = fixture({ operation: 'PREPARE_ACCOUNT_LINK', ...option }); f.start(); await settle();
    assert.equal(f.state().state, 'REFUSED'); assert.equal(f.call(`window['${apiName}'].accountLink()`), null);
  }
});

test('account challenge expiration before projection refuses and stop during response read never publishes private data', async () => {
  const expired = fixture({ operation: 'PREPARE_ACCOUNT_LINK', challenge: { ...challengeReply(), expires_in: 1 }, challengeCompletionMs: 1001 });
  expired.start(); await settle(); assert.equal(expired.state().state, 'REFUSED');
  const late = fixture({ operation: 'PREPARE_ACCOUNT_LINK', delayedChallengeRead: true }); late.start(); await settle();
  late.stop(); late.release(); await settle(); assert.equal(late.call(`window['${apiName}'].accountLink()`), null);
  assert.equal(late.requests.length, 3);
});

test('only unchanged guest dependency factories run; one fresh cookie-free exact POST and status-only native boundary', async () => {
  const first = fixture(); first.start(); await settle();
  assert.deepEqual(first.state(), { state: 'PREPARED', failure: 'NONE' });
  assert.deepEqual(Array.from(first.context.loaded).sort((a, b) => a - b), [2833, 24968, 32746, 50052, 5304].sort((a, b) => a - b));
  assert.equal(first.requests.length, 1);
  const { url, request } = first.requests[0];
  assert.equal(url, 'https://abema.tv/api/auth/login/guest');
  assert.equal(request.method, 'POST'); assert.equal(request.credentials, 'omit');
  assert.equal(request.redirect, 'error'); assert.equal(request.cache, 'no-store');
  assert.deepEqual(JSON.parse(JSON.stringify(request.headers)), { accept: 'application/json', 'content-type': 'application/json' });
  assert.deepEqual(JSON.parse(request.body), {
    device_type: 'WEB', device_id: first.device, application_key_secret: 'FIXTURE_APPLICATION',
  });
  assert.deepEqual(Array.from(first.call(`Object.keys(window['${apiName}'])`)), ['status', 'stop']);
  assert.doesNotMatch(JSON.stringify(first.state()), /FIXTURE_|00000000/);
  const second = fixture(); second.start(); await settle();
  assert.equal(second.state().state, 'PREPARED'); assert.notEqual(first.device, second.device);
  first.stop(); assert.deepEqual(first.state(), { state: 'STOPPED', failure: 'NONE' });
  first.start(); await settle(); assert.equal(first.requests.length, 1); assert.notEqual(first.state().state, 'PREPARED');
});

test('stop aborts a pending request and a late successful response cannot publish', async () => {
  const value = fixture({ delayed: true }); value.start(); await settle();
  assert.equal(value.requests.length, 1); assert.equal(value.state().state, 'GUEST');
  value.stop(); assert.equal(value.requests[0].request.signal.aborted, true);
  value.release(); await settle(); assert.equal(value.state().state, 'STOPPED');
  assert.equal(value.timers.size, 0);
});

test('stop while the unchanged generator is pending prevents guest dispatch', async () => {
  let release; const delayedHelper = new Promise(resolve => { release = resolve; });
  const value = fixture({ delayedHelper }); value.start(); await settle();
  value.stop(); release(); await settle();
  assert.equal(value.requests.length, 0); assert.equal(value.state().state, 'STOPPED');
});

test('repeated start does not create a second guest; outstanding work is aborted', async () => {
  const value = fixture({ delayed: true }); value.start(); await settle(); value.start();
  assert.equal(value.state().state, 'REFUSED'); assert.equal(value.requests[0].request.signal.aborted, true);
  value.release(); await settle(); assert.equal(value.requests.length, 1);
});

test('flat auth response rejects duplicates, escaped duplicates, nesting, unknown fields and trailing data', async () => {
  for (const text of [
    '{"user_id":"A","user_id":"B","access_token":"T"}',
    '{"user_id":"A","\\u0075ser_id":"B","access_token":"T"}',
    '{"user_id":"A","access_token":"T","nested":{}}',
    '{"user_id":"A","access_token":"T","token_type":"Bearer"}',
    '{"user_id":"A","access_token":"T"}true',
    '[{"user_id":"A","access_token":"T"}]',
    '{"user_id":12,"access_token":"T"}',
    '{"user_id":"A","access_token":"T",}',
    '{"user_id":"A","access_token":"T',
  ]) {
    const value = fixture({ text }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'RESPONSE' });
    assert.equal(value.requests.length, 1);
  }
});

test('identity/token bounds and model agreement are required before preparing', async () => {
  for (const guest of [{}, { user_id: '', access_token: 'T' }, { user_id: 'A'.repeat(257), access_token: 'T' },
    { user_id: 'A', access_token: 'T'.repeat(8193) }, { user_id: 'A', access_token: 'with space' },
    { user_id: 'A', access_token: 'T', refresh_token: 'T'.repeat(8193) }, { user_id: 'A/B', access_token: 'T' }]) {
    const value = fixture({ guest }); value.start(); await settle(); assert.equal(value.state().state, 'REFUSED');
  }
  const value = fixture({ wrongModel: true }); value.start(); await settle();
  assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'RESPONSE' });
  const noRefresh = fixture({ guest: { user_id: 'A', access_token: 'T', refresh_token: '' } });
  noRefresh.start(); await settle(); assert.equal(noRefresh.state().state, 'PREPARED');
});

test('oversized streamed body and invalid UTF-8 refuse without adopting a grant', async () => {
  for (const bytes of ['x'.repeat(65537), Uint8Array.from([123, 34, 0xff, 34, 125])]) {
    const value = fixture({ bytes }); value.start(); await settle(); assert.equal(value.state().state, 'REFUSED');
  }
});

test('HTTP failures/redirects and request timeout never prepare and expose no exception details', async () => {
  for (const status of [301, 302, 401, 403, 404, 429, 500]) {
    const value = fixture({ status }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'HTTP' });
  }
  const redirect = fixture({ redirected: true }); redirect.start(); await settle();
  assert.equal(redirect.state().failure, 'HTTP');
  const network = fixture({ networkFailure: true }); network.start(); await settle();
  assert.doesNotMatch(JSON.stringify(network.state()), /PRIVATE_FIXTURE_ERROR/);
  const timeout = fixture({ delayed: true }); timeout.start(); await settle();
  for (const callback of timeout.timers.values()) callback();
  assert.equal(timeout.requests[0].request.signal.aborted, true);
  timeout.release(); await settle(); assert.deepEqual(timeout.state(), { state: 'REFUSED', failure: 'TIMEOUT' });
});

test('unexpected module endpoint or owned origin refuses before any network', async () => {
  for (const endpoint of ['/api/auth/accessToken', 'https://other.invalid/api/auth/login/guest', '/api/auth/login/guest?x=1']) {
    const value = fixture({ endpoint }); value.start(); await settle();
    assert.equal(value.requests.length, 0); assert.equal(value.state().failure, 'POLICY');
  }
  const value = fixture({ origin: 'https://other.invalid' }); value.start(); await settle();
  assert.equal(value.requests.length, 0);
});

test('four reviewed chunk closure is required, entries and unrelated factory requests are never admitted', async () => {
  const missing = fixture(); missing.call('window.__LOADABLE_LOADED_CHUNKS__.pop()'); missing.start(); await settle();
  assert.equal(missing.state().state, 'REFUSED'); assert.equal(missing.requests.length, 0);
  const duplicate = fixture(); duplicate.call('window.__LOADABLE_LOADED_CHUNKS__[1][1][2833] = () => {}');
  duplicate.start(); await settle(); assert.equal(duplicate.requests.length, 0);
  const request = fixture(); request.start(); await settle();
  await assert.rejects(request.call("window.fetch('https://api.p-c3-e.abema-tv.com/v1/media/token')"));
  assert.equal(request.requests.length, 1); assert.equal(request.state().failure, 'POLICY');
});

test('owned document has only the reviewed four external-code slots and no media/form/iframe', () => {
  const html = fs.readFileSync(path.join(assets, 'metadata-runtime.html'), 'utf8');
  assert.equal((html.match(/<script /g) || []).length, 6);
  assert.doesNotMatch(html, /<video|<audio|<iframe|<form|https:\/\//);
  const initialize = fs.readFileSync(path.join(assets, 'metadata-runtime-initialize.js'), 'utf8');
  assert.equal(initialize.trim(), "window.__tachiaiStartGuestBootstrap('__NONCE__', '__OPERATION__'__RESOURCE_ARGUMENT__);");
  assert.equal(initialize.replace('__RESOURCE_ARGUMENT__', '').trim(),
    "window.__tachiaiStartGuestBootstrap('__NONCE__', '__OPERATION__');");
});

test('explicit verification uses pinned config and one cookie-free matching profile GET, retaining only closed status', async () => {
  const value = fixture({ operation: 'VERIFY_PROFILE' }); value.start(); await settle();
  assert.deepEqual(value.state(), { state: 'GUEST_PROFILE_BOUND', failure: 'NONE' });
  assert.equal(value.requests.length, 2);
  assert.ok(value.context.loaded.includes(74284));
  const { url, request } = value.requests[1];
  assert.equal(url, 'https://api.p-c3-e.abema-tv.com/v1/users/FIXTURE_USER');
  assert.equal(request.method, 'GET'); assert.equal(request.mode, 'cors'); assert.equal(request.body, undefined);
  assert.equal(request.credentials, 'omit'); assert.equal(request.cache, 'no-store'); assert.equal(request.redirect, 'error');
  assert.deepEqual(JSON.parse(JSON.stringify(request.headers)), { accept: 'application/json', authorization: 'Bearer FIXTURE_ACCESS' });
  assert.deepEqual(Array.from(value.call(`Object.keys(window['${apiName}'])`)), ['status', 'stop']);
  assert.doesNotMatch(JSON.stringify(value.state()), /FIXTURE_|PRIVATE_NAME|subscriptions|userId|clientId/);
  value.stop(); assert.deepEqual(value.state(), { state: 'STOPPED', failure: 'NONE' });
  assert.equal(value.timers.size, 0);
});

test('profile projection rejects missing/mismatched identities, duplicated keys, malformed or excessive structures', async () => {
  for (const profileText of [
    '{}', '{"userId":"FIXTURE_USER"}', '{"profile":null}', '{"profile":[]}',
    '{"profile":{"userId":12}}', '{"profile":{"userId":"OTHER"}}',
    '{"profile":{"userId":""}}', '{"profile":{"userId":"FIXTURE/USER"}}',
    JSON.stringify({ profile: { userId: 'A'.repeat(257) } }),
    '{"profile":{"userId":"FIXTURE_USER","userId":"FIXTURE_USER"}}',
    '{"profile":{"userId":"FIXTURE_USER","\\u0075serId":"FIXTURE_USER"}}',
    '{"profile":{"userId":"FIXTURE_USER"},"profile":{"userId":"FIXTURE_USER"}}',
    '{"profile":{"userId":"FIXTURE_USER"},"other":{"key":1,"key":2}}',
    '{"profile":{"userId":"FIXTURE_USER"}}true', '{"profile":{"userId":"FIXTURE_USER"},}',
    '{"profile":{"userId":"FIXTURE_USER"},"other":01}',
    '{"profile":{"userId":"FIXTURE_USER"},"other":1e999}',
    JSON.stringify({ profile: { userId: 'FIXTURE_USER' }, other: Array(1001).fill(0) }),
    '{"profile":{"userId":"FIXTURE_USER"},"deep":' + '['.repeat(17) + '0' + ']'.repeat(17) + '}',
    JSON.stringify({ profile: { userId: 'FIXTURE_USER' }, other: Array(5).fill(Array(1000).fill(0)) }),
  ]) {
    const value = fixture({ operation: 'VERIFY_PROFILE', profileText }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'PROFILE_RESPONSE' });
    assert.equal(value.requests.length, 2);
  }
  const valid = fixture({ operation: 'VERIFY_PROFILE', profileText: '{"profile":{"userId":"FIXTURE_USER","name":null},"ignored":[true,false,null,1.25,-2e2,{"__proto__":1}]}' });
  valid.start(); await settle(); assert.equal(valid.state().state, 'GUEST_PROFILE_BOUND');
});

test('profile HTTP/network/redirect failures do not renew or substitute another API origin', async () => {
  for (const profileStatus of [301, 302, 401, 403, 404, 429, 500, 503]) {
    const value = fixture({ operation: 'VERIFY_PROFILE', profileStatus }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'PROFILE_HTTP' }); assert.equal(value.requests.length, 2);
  }
  for (const options of [{ profileRedirected: true }, { profileNetworkFailure: true }]) {
    const value = fixture({ operation: 'VERIFY_PROFILE', ...options }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'PROFILE_HTTP' });
    assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_PROFILE_ERROR|FIXTURE_/);
  }
  for (const apiOrigin of ['https://api.abema.io', 'https://other.invalid', 'https://api.p-c3-e.abema-tv.com/', 'http://api.p-c3-e.abema-tv.com']) {
    const value = fixture({ operation: 'VERIFY_PROFILE', apiOrigin }); value.start(); await settle();
    assert.equal(value.requests.length, 0); assert.equal(value.state().failure, 'POLICY');
  }
});

test('profile bytes are bounded strict UTF-8 and late response/body after stop cannot publish', async () => {
  for (const profileBytes of ['x'.repeat(65537), Uint8Array.from([123, 34, 0xff, 34, 125])]) {
    const value = fixture({ operation: 'VERIFY_PROFILE', profileBytes }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'PROFILE_RESPONSE' });
  }
  for (const delay of ['delayedProfile', 'delayedProfileRead']) {
    const value = fixture({ operation: 'VERIFY_PROFILE', [delay]: true }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'PROFILE', failure: 'NONE' });
    value.stop(); assert.equal(value.requests[1].request.signal.aborted, true);
    value.release(); await settle(); assert.deepEqual(value.state(), { state: 'STOPPED', failure: 'NONE' });
    assert.equal(value.timers.size, 0);
  }
});

test('profile timeout and repeated start abort pending work without granting a bound result', async () => {
  const timeout = fixture({ operation: 'VERIFY_PROFILE', delayedProfile: true }); timeout.start(); await settle();
  for (const callback of timeout.timers.values()) callback();
  assert.equal(timeout.requests[1].request.signal.aborted, true);
  timeout.release(); await settle(); assert.deepEqual(timeout.state(), { state: 'REFUSED', failure: 'PROFILE_TIMEOUT' });
  const again = fixture({ operation: 'VERIFY_PROFILE', delayedProfile: true }); again.start(); await settle(); again.start();
  assert.equal(again.requests[1].request.signal.aborted, true); again.release(); await settle();
  assert.equal(again.state().state, 'REFUSED'); assert.equal(again.requests.length, 2);
});

test('episode verification requests exactly one fixed program after a fresh guest and exports only status', async () => {
  const value = fixture({ operation: 'VERIFY_EPISODE' }); value.start(); await settle();
  assert.deepEqual(value.state(), { state: 'EXACT_EPISODE_METADATA', failure: 'NONE' });
  assert.equal(value.requests.length, 2); assert.ok(value.context.loaded.includes(74284));
  const { url, request } = value.requests[1];
  assert.equal(url, 'https://api.p-c3-e.abema-tv.com/v1/video/programs/394-72_s10_p8529');
  assert.equal(request.method, 'GET'); assert.equal(request.mode, 'cors');
  assert.equal(request.credentials, 'omit'); assert.equal(request.cache, 'no-store'); assert.equal(request.redirect, 'error');
  assert.deepEqual(JSON.parse(JSON.stringify(request.headers)), { accept: 'application/json', authorization: 'Bearer FIXTURE_ACCESS' });
  assert.deepEqual(Array.from(value.call(`Object.keys(window['${apiName}'])`)), ['status', 'stop']);
  assert.doesNotMatch(JSON.stringify(value.state()), /394-72|PRIVATE_|FIXTURE_|source|title|access/);
  value.stop(); assert.deepEqual(value.state(), { state: 'STOPPED', failure: 'NONE' });
});

test('episode identity and nested title are exact, bounded and safe Unicode, without interpreting unrelated fields', async () => {
  for (const episode of [null, [], {}, { id: 'OTHER', episode: { title: 'Title' } },
    { id: '394-72_s10_p8529', title: 'Title' }, { id: '394-72_s10_p8529', episode: [] },
    ...[null, 42, [], '', 'x'.repeat(161), ' leading', 'trailing ', 'line\nbreak', 'x\u200dy', '\ud800', '\udc00'].map(title =>
      ({ id: '394-72_s10_p8529', episode: { title } }))]) {
    const value = fixture({ operation: 'VERIFY_EPISODE', episodeText: JSON.stringify(episode) });
    value.start(); await settle(); assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'EPISODE_RESPONSE' });
    assert.equal(value.requests.length, 2);
  }
  const valid = fixture({ operation: 'VERIFY_EPISODE', episode: {
    id: '394-72_s10_p8529', episode: { title: 'Fixture \ud83d\ude00' },
    source: { url: 'https://private.invalid/MUST_NOT_FETCH' }, term: null, status: 'UNKNOWN',
  } });
  valid.start(); await settle(); assert.equal(valid.state().state, 'EXACT_EPISODE_METADATA');
  assert.equal(valid.requests.length, 2);
  const maximumTitle = fixture({ operation: 'VERIFY_EPISODE', episode: {
    id: '394-72_s10_p8529', episode: { title: 'x'.repeat(160) },
  } });
  maximumTitle.start(); await settle(); assert.equal(maximumTitle.state().state, 'EXACT_EPISODE_METADATA');
});

test('episode validates entire JSON for duplicate keys, structure limits, trailing data and malformed values', async () => {
  const prefix = '"id":"394-72_s10_p8529","episode":{"title":"Title"}';
  for (const episodeText of [
    '{' + prefix + ',"id":"394-72_s10_p8529"}',
    '{' + prefix + ',"\\u0069d":"394-72_s10_p8529"}',
    '{"id":"394-72_s10_p8529","episode":{"title":"Title","\\u0074itle":"Title"}}',
    '{' + prefix + ',"ignored":{"key":1,"key":2}}',
    '{' + prefix + '}true', '{' + prefix + ',}', '{' + prefix + ',"ignored":01}',
    '{' + prefix + ',"ignored":1e999}', '{' + prefix + ',"ignored":"\\ud800"}',
    '{' + prefix + ',"deep":' + '['.repeat(17) + '0' + ']'.repeat(17) + '}',
    JSON.stringify({ id: '394-72_s10_p8529', episode: { title: 'Title' }, other: Array(1001).fill(0) }),
    JSON.stringify({ id: '394-72_s10_p8529', episode: { title: 'Title' }, other: Array(5).fill(Array(1000).fill(0)) }),
  ]) {
    const value = fixture({ operation: 'VERIFY_EPISODE', episodeText }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'EPISODE_RESPONSE' }); assert.equal(value.requests.length, 2);
  }
});

test('episode has a separate 512KiB strict UTF-8 bound while original profile remains 64KiB', async () => {
  const document = { id: '394-72_s10_p8529', episode: { title: 'Title' }, ignored: 'x'.repeat(70000) };
  const accepted = fixture({ operation: 'VERIFY_EPISODE', episode: document }); accepted.start(); await settle();
  assert.equal(accepted.state().state, 'EXACT_EPISODE_METADATA');
  for (const episodeBytes of [JSON.stringify({ ...document, ignored: 'x'.repeat(512 * 1024) }),
    Uint8Array.from([123, 34, 0xff, 34, 125])]) {
    const value = fixture({ operation: 'VERIFY_EPISODE', episodeBytes }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'EPISODE_RESPONSE' });
  }
  const profile = fixture({ operation: 'VERIFY_PROFILE', profile: { profile: { userId: 'FIXTURE_USER' }, ignored: 'x'.repeat(70000) } });
  profile.start(); await settle(); assert.equal(profile.state().failure, 'PROFILE_RESPONSE');
});

test('episode refusal never retries, substitutes origin, fetches a profile or exposes exception text', async () => {
  for (const [options, expected] of [
    ...[401, 403, 404, 410, 429].map(episodeStatus => [{ episodeStatus }, 'EPISODE_HTTP_' + episodeStatus]),
    ...[300, 301, 302, 399].map(episodeStatus => [{ episodeStatus }, 'EPISODE_HTTP_3XX']),
    ...[400, 402, 409, 499].map(episodeStatus => [{ episodeStatus }, 'EPISODE_HTTP_4XX']),
    ...[500, 503, 599].map(episodeStatus => [{ episodeStatus }, 'EPISODE_HTTP_5XX']),
    ...[100, 199, 201, 204, 299].map(episodeStatus => [{ episodeStatus }, 'EPISODE_HTTP_OTHER']),
    [{ episodeNetworkFailure: true }, 'EPISODE_TRANSPORT'], [{ episodeRedirected: true }, 'EPISODE_REDIRECT'],
  ]) {
    const fixtureOptions = { operation: 'VERIFY_EPISODE', ...options };
    const value = fixture(fixtureOptions); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: expected }); assert.equal(value.requests.length, 2);
    assert.notEqual(fixtureOptions.refusedBodyRead, true);
    assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_|FIXTURE_|394-72/);
  }
  for (const apiOrigin of ['https://api.abema.io', 'https://other.invalid', 'https://api.p-c3-e.abema-tv.com/']) {
    const value = fixture({ operation: 'VERIFY_EPISODE', apiOrigin }); value.start(); await settle();
    assert.equal(value.requests.length, 0); assert.equal(value.state().failure, 'POLICY');
  }
});

test('episode malformed HTTP status and absent success body are response failures without opening refusal data', async () => {
  for (const options of [...[undefined, null, 0, 99, 600, 200.5, '401', NaN, Infinity].map(episodeStatus => ({ episodeStatus })),
    { episodeMissingBody: true }]) {
    const fixtureOptions = { operation: 'VERIFY_EPISODE', ...options };
    const value = fixture(fixtureOptions); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'EPISODE_RESPONSE' });
    assert.equal(value.requests.length, 2); assert.notEqual(fixtureOptions.refusedBodyRead, true);
  }
});

test('episode late response/body, timeout and repeated start cannot publish or dispatch more requests', async () => {
  for (const delay of ['delayedEpisode', 'delayedEpisodeRead']) {
    const value = fixture({ operation: 'VERIFY_EPISODE', [delay]: true }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'EPISODE', failure: 'NONE' });
    value.stop(); assert.equal(value.requests[1].request.signal.aborted, true);
    value.release(); await settle(); assert.deepEqual(value.state(), { state: 'STOPPED', failure: 'NONE' });
    assert.equal(value.requests.length, 2); assert.equal(value.timers.size, 0);
  }
  for (const delay of ['delayedEpisode', 'delayedEpisodeRead']) {
    const timeout = fixture({ operation: 'VERIFY_EPISODE', [delay]: true }); timeout.start(); await settle();
    for (const callback of timeout.timers.values()) callback();
    assert.equal(timeout.requests[1].request.signal.aborted, true); timeout.release(); await settle();
    assert.deepEqual(timeout.state(), { state: 'REFUSED', failure: 'EPISODE_TIMEOUT' });
  }
  const again = fixture({ operation: 'VERIFY_EPISODE', delayedEpisode: true }); again.start(); await settle(); again.start();
  assert.equal(again.requests[1].request.signal.aborted, true); again.release(); await settle();
  assert.equal(again.state().state, 'REFUSED'); assert.equal(again.requests.length, 2);
});

test('catalog fetch binds two arbitrary exact episodes and projects only validated public identity/title', async () => {
  for (const resourceId of ['fixture-A_123', '9'.repeat(128)]) {
    const value = fixture({ operation: 'FETCH_EPISODE', resourceId }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'EXACT_EPISODE_METADATA', failure: 'NONE' });
    assert.equal(value.requests.length, 2);
    assert.equal(value.requests[1].url, 'https://api.p-c3-e.abema-tv.com/v1/video/programs/' + resourceId);
    assert.equal(value.requests[1].request.credentials, 'omit'); assert.equal(value.requests[1].request.cache, 'no-store');
    assert.equal(value.requests[1].request.redirect, 'error');
    assert.deepEqual(Array.from(value.call(`Object.keys(window['${apiName}'])`)), ['status', 'stop', 'metadata']);
    const projection = JSON.parse(value.call(`window['${apiName}'].metadata()`));
    assert.deepEqual(projection, { id: resourceId, title: 'PRIVATE_EPISODE_TITLE' });
    assert.doesNotMatch(JSON.stringify(projection), /FIXTURE_ACCESS|FIXTURE_USER|source|status|device|application/);
    assert.doesNotMatch(JSON.stringify(value.state()), /fixture-A|PRIVATE_|FIXTURE_|source|title|access/);
    projection.title = 'Changed by caller';
    assert.equal(JSON.parse(value.call(`window['${apiName}'].metadata()`)).title, 'PRIVATE_EPISODE_TITLE');
    value.stop(); assert.equal(value.call(`window['${apiName}'].metadata()`), null);
  }
});

test('catalog fetch requires canonical bounded explicit identity while diagnostics cannot accept another resource', async () => {
  for (const resourceId of [undefined, null, 42, [], {}, '', '-first', '_first', 'x'.repeat(129),
    'leading ', ' trailing', 'has space', 'has\nline', '日本', 'a/b', 'a.b', 'a%2fb', 'a?query', 'a#fragment']) {
    const value = fixture({ operation: 'FETCH_EPISODE', resourceId }); value.start(); await settle();
    assert.equal(value.requests.length, 0); assert.equal(value.context.loaded.length, 0);
    assert.equal(value.call(`typeof window['${apiName}']`), 'undefined');
  }
  const missing = fixture({ operation: 'FETCH_EPISODE' }); missing.start(); await settle();
  assert.equal(missing.requests.length, 0);
  for (const operation of ['GUEST_ONLY', 'VERIFY_PROFILE', 'VERIFY_EPISODE']) {
    const value = fixture({ operation, resourceId: 'fixture-A' }); value.start(); await settle();
    assert.equal(value.requests.length, 0); assert.equal(value.context.loaded.length, 0);
    assert.equal(value.call(`typeof window['${apiName}']`), 'undefined');
  }
});

test('catalog fetch never substitutes the diagnostic episode or publishes invalid/refused metadata', async () => {
  const resourceId = 'fixture-B';
  for (const options of [
    { episode: { id: '394-72_s10_p8529', episode: { title: 'Sample' } } },
    { episodeText: '{"id":"fixture-B","episode":{"title":"A","title":"B"}}' },
    { episode: { id: resourceId, episode: { title: '\ud800' } } },
    { episodeStatus: 401 }, { episodeStatus: 404 }, { episodeStatus: 429 }, { episodeNetworkFailure: true },
  ]) {
    const value = fixture({ operation: 'FETCH_EPISODE', resourceId, ...options }); value.start(); await settle();
    assert.equal(value.state().state, 'REFUSED'); assert.equal(value.call(`window['${apiName}'].metadata()`), null);
    assert.equal(value.requests.length, 2);
    assert.equal(value.requests[1].url, 'https://api.p-c3-e.abema-tv.com/v1/video/programs/' + resourceId);
  }
});

test('catalog projection stays unavailable before completion and after cancellation or timeout including late replies', async () => {
  for (const [delay, timeout] of [['delayedEpisode', false], ['delayedEpisodeRead', false], ['delayedEpisode', true]]) {
    const value = fixture({ operation: 'FETCH_EPISODE', resourceId: 'fixture-C', [delay]: true }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'EPISODE', failure: 'NONE' });
    assert.equal(value.call(`window['${apiName}'].metadata()`), null);
    if (timeout) for (const callback of value.timers.values()) callback(); else value.stop();
    value.release(); await settle();
    assert.equal(value.call(`window['${apiName}'].metadata()`), null); assert.equal(value.requests.length, 2);
    assert.equal(value.state().state, timeout ? 'REFUSED' : 'STOPPED');
    assert.equal(value.timers.size, 0);
  }
});

test('challenge binds the matched server profile through the unchanged pure DTO and discards all private fields', async () => {
  const value = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION' }); value.start(); await settle();
  assert.deepEqual(value.state(), { state: 'CHALLENGE_VALIDATED_AND_DISCARDED', failure: 'NONE' });
  assert.deepEqual(value.requests.map(({ url }) => url), [
    'https://abema.tv/api/auth/login/guest', 'https://api.p-c3-e.abema-tv.com/v1/users/FIXTURE_USER',
    'https://abema.tv/api/auth/oauth/device/authorization',
  ]);
  const { request } = value.requests[2];
  assert.equal(request.method, 'POST'); assert.deepEqual(JSON.parse(request.body), { client_id: 'FIXTURE_USER' });
  assert.deepEqual(JSON.parse(JSON.stringify(request.headers)), {
    accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer FIXTURE_ACCESS',
  });
  assert.ok(value.requests.every(({ request }) => request.credentials === 'omit' && request.cache === 'no-store' && request.redirect === 'error'));
  assert.deepEqual(JSON.parse(JSON.stringify(value.context.challengeSerialized)), [{ clientId: 'FIXTURE_USER' }]);
  assert.ok(value.context.loaded.includes(2953));
  assert.deepEqual(Array.from(value.call(`Object.keys(window['${apiName}'])`)), ['status', 'stop']);
  assert.equal(value.call(`window['${apiName}'].metadata?.() || null`), null);
  assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_|FIXTURE_|client|code|https:|expires/);
  assert.equal(value.timers.size, 0);
  value.stop(); assert.deepEqual(value.state(), { state: 'STOPPED', failure: 'NONE' });
  assert.equal(value.requests.length, 3);
});

test('challenge requires matching profile and exact endpoint and DTO before dispatch, without fallback or recovery', async () => {
  for (const options of [{ profile: { profile: { userId: 'OTHER' } } }, { profileStatus: 401 },
    { wrongChallengeModel: true }, { challengeModelExtra: true }, { inheritedChallengeModel: true }, { wrongChallengeWire: true }]) {
    const value = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', ...options }); value.start(); await settle();
    assert.equal(value.state().state, 'REFUSED'); assert.equal(value.requests.length, 2);
  }
  for (const challengeEndpoint of ['/api/auth/oauth/device/token', '/api/auth/oauth/device/authorization?extra=1',
    'https://other.invalid/api/auth/oauth/device/authorization', 'https://abema.tv:443/api/auth/oauth/device/authorization',
    '/api/auth/oauth/device/%61uthorization']) {
    const value = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', challengeEndpoint }); value.start(); await settle();
    // URL serialization can normalize an explicit default port in a pinned
    // module; the final exact endpoint is still the only dispatched URI.
    if (challengeEndpoint.includes(':443')) assert.equal(value.state().state, 'CHALLENGE_VALIDATED_AND_DISCARDED');
    else { assert.equal(value.state().failure, 'CHALLENGE_POLICY'); assert.equal(value.requests.length, 0); }
  }
  const override = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', resourceId: 'fixture-episode' });
  override.start(); await settle(); assert.equal(override.call(`window['${apiName}']`), undefined); assert.equal(override.requests.length, 0);
});

test('challenge accepts only a flat exact five-field bounded DTO with strict types and no duplicate or trailing JSON', async () => {
  const valid = challengeReply();
  const cases = ['{}', '[]', JSON.stringify([valid]), JSON.stringify({ ...valid, extra: 'PRIVATE_EXTRA' }),
    JSON.stringify(valid) + 'true', JSON.stringify(valid).replace('"device_code":', '"device_code":"OTHER","device_code":'),
    JSON.stringify(valid).replace('"device_code":', '"device_code":"OTHER","\\u0064evice_code":'),
    JSON.stringify(valid).replace('300', '1e999'),
  ];
  for (const key of Object.keys(valid)) {
    const missing = { ...valid }; delete missing[key]; cases.push(JSON.stringify(missing));
    for (const bad of [null, {}, [], true]) cases.push(JSON.stringify({ ...valid, [key]: bad }));
  }
  for (const key of ['device_code', 'user_code']) for (const bad of ['', ' x', 'x ', 'x\n', 'x\u007f', 'あ', 12,
    'x'.repeat(key === 'device_code' ? 2049 : 65)]) cases.push(JSON.stringify({ ...valid, [key]: bad }));
  for (const expires_in of [0, -1, 1.5, 3601, '300', null]) cases.push(JSON.stringify({ ...valid, expires_in }));
  for (const challengeText of cases) {
    const value = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', challengeText }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'CHALLENGE_RESPONSE' });
    assert.equal(value.requests.length, 3);
    assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_|OTHER|https:|device_code|user_code/);
  }
  for (const expires_in of [1, 3600]) {
    const value = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', challenge: {
      ...valid, expires_in, device_code: 'x'.repeat(2048), user_code: 'y'.repeat(64),
    } }); value.start(); await settle(); assert.equal(value.state().state, 'CHALLENGE_VALIDATED_AND_DISCARDED');
  }
});

test('challenge destination restrictions refuse unsafe and noncanonical URLs without ever navigating or exporting them', async () => {
  const valid = challengeReply();
  const invalid = ['http://abema.tv/account', 'https://other.invalid/account', 'https://abema.tv.evil.invalid/account',
    'https://other.abema.tv/account', 'https://ABEMA.TV/account', 'https://abema.tv:443/account',
    'https://abema.tv:444/account', 'https://fixture@abema.tv/account', 'https://@abema.tv/account',
    'https://abema.tv/account#', 'https://abema.tv/account#fragment', 'https://abema.tv', '/account',
    'javascript:alert(1)', 'file:///account', 'https://abema.tv/./account', 'https://abema.tv/x/../account',
    'https://abema.tv/%2e/account', 'https://abema.tv/account?code=%', 'https://abema.tv/account?code=%GG',
    'https://abema.tv/account?code=%FF', 'https://abema.tv/account?code=%00', 'https://abema.tv/account?code=%0A',
    'https://abema.tv/account?code=%7F', 'https://abema.tv/account?code=%C2%85', 'https://abema.tv/account?code=%E2%80%AE',
    'https://abema.tv/account?code=%5C', 'https://abema.tv/\\account', 'https://abema.tv/account\n',
    'https://abema.tv/account?code=あ', 'https://abema.tv/account?code= x',
    'https://abema.tv/' + 'x'.repeat(2049 - 'https://abema.tv/'.length),
  ];
  for (const key of ['verification_uri', 'verification_uri_complete']) for (const uri of invalid) {
    const value = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', challenge: { ...valid, [key]: uri } });
    value.start(); await settle(); assert.equal(value.state().failure, 'CHALLENGE_RESPONSE'); assert.equal(value.requests.length, 3);
  }
  for (const uri of ['https://abema.tv/', 'https://abema.tv/account?code=%E3%81%82',
    'https://abema.tv/' + 'x'.repeat(2048 - 'https://abema.tv/'.length)]) {
    const value = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', challenge: {
      ...valid, verification_uri: uri, verification_uri_complete: uri,
    } }); value.start(); await settle(); assert.equal(value.state().state, 'CHALLENGE_VALIDATED_AND_DISCARDED');
  }
});

test('challenge response uses its own 64KiB strict UTF-8 bound and does not retain private malformed data', async () => {
  for (const challengeBytes of ['x'.repeat(65537), Uint8Array.from([123, 34, 0xff, 34, 125])]) {
    const value = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', challengeBytes }); value.start(); await settle();
    assert.equal(value.state().failure, 'CHALLENGE_RESPONSE'); assert.equal(value.requests.length, 3);
  }
  const value = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', challengeText: JSON.stringify(challengeReply()).padEnd(65536, ' ') });
  value.start(); await settle(); assert.equal(value.state().state, 'CHALLENGE_VALIDATED_AND_DISCARDED');
});

test('challenge HTTP categories and malformed status refuse without reading bodies, retrying, or recovering a token', async () => {
  for (const [challengeStatus, expected] of [[100, 'HTTP_OTHER'], [199, 'HTTP_OTHER'], [201, 'HTTP_OTHER'], [204, 'HTTP_OTHER'],
    [301, 'HTTP_3XX'], [399, 'HTTP_3XX'], [400, 'HTTP_4XX'], [401, 'HTTP_401'], [403, 'HTTP_403'], [404, 'HTTP_404'],
    [410, 'HTTP_410'], [429, 'HTTP_429'], [499, 'HTTP_4XX'], [500, 'HTTP_5XX'], [599, 'HTTP_5XX'],
    [99, 'RESPONSE'], [600, 'RESPONSE'], [null, 'RESPONSE'], [undefined, 'RESPONSE'], ['401', 'RESPONSE'], [200.5, 'RESPONSE']]) {
    const options = { operation: 'VERIFY_DEVICE_AUTHORIZATION', challengeStatus };
    const value = fixture(options); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'CHALLENGE_' + expected });
    assert.equal(options.refusedBodyRead, undefined); assert.equal(value.requests.length, 3);
  }
  for (const [options, failure] of [[{ challengeNetworkFailure: true }, 'TRANSPORT'],
    [{ challengeRedirected: true }, 'REDIRECT'], [{ challengeMissingBody: true }, 'RESPONSE']]) {
    const input = { operation: 'VERIFY_DEVICE_AUTHORIZATION', ...options };
    const value = fixture(input); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'CHALLENGE_' + failure });
    assert.equal(input.refusedBodyRead, undefined); assert.equal(value.requests.length, 3);
    assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_|FIXTURE_|Bearer/);
  }
});

test('challenge headers/body cancellation, timeout and repeated start abort pending work and suppress every late reply', async () => {
  for (const delay of ['delayedChallenge', 'delayedChallengeRead']) for (const action of ['stop', 'timeout', 'again']) {
    const value = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', [delay]: true }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'CHALLENGE', failure: 'NONE' });
    if (action === 'stop') value.stop();
    else if (action === 'timeout') for (const callback of value.timers.values()) callback();
    else value.start();
    assert.equal(value.requests[2].request.signal.aborted, true);
    value.release(); await settle();
    assert.deepEqual(value.state(), action === 'stop' ? { state: 'STOPPED', failure: 'NONE' } :
      { state: 'REFUSED', failure: action === 'timeout' ? 'CHALLENGE_TIMEOUT' : 'RUNTIME' });
    assert.equal(value.requests.length, 3); assert.equal(value.timers.size, 0);
    assert.equal(value.call(`window['${apiName}'].metadata?.() || null`), null);
  }
});

test('challenge original elapsed budget cannot restart across guest, profile and challenge phases', async () => {
  for (const [delay, count] of [['delayed', 1], ['delayedProfile', 2], ['delayedChallenge', 3], ['delayedChallengeRead', 3]]) {
    const options = { operation: 'VERIFY_DEVICE_AUTHORIZATION', elapsedMs: 0, [delay]: true };
    const value = fixture(options); value.start(); await settle();
    options.elapsedMs = 45000; value.release(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'CHALLENGE_TIMEOUT' });
    assert.equal(value.requests.length, count); assert.equal(value.timers.size, 0);
  }
  const options = { operation: 'VERIFY_DEVICE_AUTHORIZATION', elapsedMs: 0, delayedChallenge: true };
  const value = fixture(options); value.start(); await settle(); options.elapsedMs = 44999; value.release(); await settle();
  assert.equal(value.state().state, 'CHALLENGE_VALIDATED_AND_DISCARDED');
});

test('token observation binds one fresh matched challenge through the unchanged four-field DTO and current guest bearer', async () => {
  const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN' }); value.start(); await settle();
  assert.deepEqual(value.state(), { state: 'TOKEN_RESPONSE_OBSERVED_AND_DISCARDED', failure: 'NONE',
    http: 'HTTP_400', schema: 'FLAT_CODE_MESSAGE_REASON', code: 'AUTHORIZATION_PENDING', reason: 'ERROR_REASON_UNSPECIFIED' });
  assert.deepEqual(value.requests.map(({ url }) => url), ['https://abema.tv/api/auth/login/guest',
    'https://api.p-c3-e.abema-tv.com/v1/users/FIXTURE_USER', 'https://abema.tv/api/auth/oauth/device/authorization',
    'https://abema.tv/api/auth/oauth/device/token']);
  const { request } = value.requests[3];
  assert.equal(request.method, 'POST'); assert.deepEqual(JSON.parse(request.body), {
    client_id: 'FIXTURE_USER', device_code: 'PRIVATE_DEVICE_CODE',
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_type: 3,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(request.headers)), {
    accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer FIXTURE_ACCESS',
  });
  assert.ok(value.requests.every(({ request }) => request.credentials === 'omit' && request.cache === 'no-store' && request.redirect === 'error'));
  assert.deepEqual(JSON.parse(JSON.stringify(value.context.tokenSerialized)), [{ clientId: 'FIXTURE_USER',
    deviceCode: 'PRIVATE_DEVICE_CODE', deviceType: 'WEB', grantType: 'urn:ietf:params:oauth:grant-type:device_code' }]);
  assert.deepEqual(Array.from(value.call(`Object.keys(window['${apiName}'])`)), ['status', 'stop']);
  assert.equal(value.call(`window['${apiName}'].metadata?.() || null`), null);
  assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_|FIXTURE_|https:|Bearer|device_code|user_code/);
  assert.deepEqual(Array.from(value.context.loaded).sort((a, b) => a - b), [2833, 2953, 5304, 24968, 32746, 50052, 74284].sort((a, b) => a - b));
  assert.equal(request.signal.aborted, true); assert.equal(value.timers.size, 0);
  value.stop(); assert.deepEqual(value.state(), { state: 'STOPPED', failure: 'NONE' });
  value.start(); await settle(); assert.equal(value.requests.length, 4);
});

test('token request requires exact endpoint, own DTO fields and independently matching serialized body before dispatch', async () => {
  for (const options of [{ wrongTokenField: 'client_id', wrongTokenValue: 'OTHER' },
    { wrongTokenField: 'device_code', wrongTokenValue: 'OTHER' }, { wrongTokenField: 'grant_type', wrongTokenValue: 'OTHER' },
    { wrongTokenField: 'device_type', wrongTokenValue: '3' }, { wrongTokenField: 'device_type', wrongTokenValue: 2 },
    { tokenModelExtra: true }, { inheritedTokenModel: true }, { wrongTokenWire: true }]) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', ...options }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'TOKEN_POLICY' }); assert.equal(value.requests.length, 3);
  }
  for (const tokenEndpoint of ['/api/auth/accessToken', '/api/auth/oauth/device/token?extra=1',
    '/api/auth/oauth/device/%74oken', 'https://other.invalid/api/auth/oauth/device/token']) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenEndpoint }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'TOKEN_POLICY' }); assert.equal(value.requests.length, 0);
  }
  for (const options of [{ profile: { profile: { userId: 'OTHER' } } }, { wrongChallengeModel: true },
    { challenge: { ...challengeReply(), expires_in: 0 } }]) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', ...options }); value.start(); await settle();
    assert.equal(value.state().state, 'REFUSED'); assert.ok(value.requests.length <= 3);
  }
  const resource = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', resourceId: 'fixture-episode' }); resource.start(); await settle();
  assert.equal(resource.requests.length, 0); assert.equal(resource.context.loaded.length, 0);
  assert.equal(resource.call(`window['${apiName}']`), undefined);
});

test('token refusal reports numeric or exact symbolic observed vocabulary independently of HTTP status', async () => {
  const codes = ['UNSPECIFIED', 'NOT_FOUND', 'CONFLICT', 'INVALID_ARGUMENT', 'DATABASE', 'UNEXPECTED', 'EXPIRED',
    'ALREADY_EXIST', 'FORBIDDEN', 'ALREADY_HAS_AUTHORITY', 'UNAUTHORIZED', 'INTERNAL', 'DEVICE_AUTHORIZATION_EXPIRED',
    'SYNC_CODE_FLOW_EXPIRED', 'RESOURCE_EXHAUSTED', 'TOKEN_REVOKED', 'AUTHORIZATION_PENDING'];
  const reasons = ['ERROR_REASON_UNSPECIFIED', 'ERROR_REASON_ACCOUNT_DELETED', 'ERROR_REASON_LOGGED_OUT'];
  for (let index = 0; index < codes.length; index++) for (const code of [index, codes[index]]) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenStatus: 401,
      tokenReply: { code, message: 'PRIVATE_ANY_MESSAGE', reason: reasons[index % 3] } }); value.start(); await settle();
    assert.equal(value.state().http, 'HTTP_401'); assert.equal(value.state().code, codes[index]);
    assert.equal(value.state().reason, reasons[index % 3]); assert.equal(value.requests.length, 4);
    assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_|FIXTURE_/);
  }
  for (let reason = 0; reason < reasons.length; reason++) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenReply: { reason } }); value.start(); await settle();
    assert.equal(value.state().schema, 'FLAT_REASON'); assert.equal(value.state().code, 'ABSENT');
    assert.equal(value.state().reason, reasons[reason]);
  }
  const empty = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenReply: {} }); empty.start(); await settle();
  assert.deepEqual(empty.state(), { state: 'TOKEN_RESPONSE_OBSERVED_AND_DISCARDED', failure: 'NONE',
    http: 'HTTP_400', schema: 'EMPTY', code: 'ABSENT', reason: 'ABSENT' });
});

test('HTTP400 alone and unknown refusal values never establish pending or leak provider text', async () => {
  for (const tokenReply of [{ message: 'PRIVATE_AUTHORIZATION_PENDING' }, { code: '16' }, { code: 'authorization_pending' },
    { code: 17 }, { code: -1 }, { code: 'PRIVATE_UNKNOWN_CODE', reason: 'PRIVATE_UNKNOWN_REASON' },
    { code: 16, reason: '2' }]) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenReply }); value.start(); await settle();
    assert.equal(value.state().http, 'HTTP_400');
    assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_|FIXTURE_/);
    if (tokenReply.code !== 16) assert.notEqual(value.state().code, 'AUTHORIZATION_PENDING');
    if (Object.hasOwn(tokenReply, 'code') && tokenReply.code !== 16) assert.equal(value.state().code, 'UNRECOGNIZED');
    assert.equal(value.requests.length, 4);
  }
  for (const tokenReply of [{ code: 16, extra: 'PRIVATE' }, { error: 'authorization_pending' }, { code: true },
    { code: null }, { code: [] }, { code: {} }, { code: 1.5 }, { code: 16, reason: true },
    { code: 16, message: {} }, ['PRIVATE'], null]) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenText: JSON.stringify(tokenReply) }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'TOKEN_RESPONSE_OBSERVED_AND_DISCARDED', failure: 'NONE',
      http: 'HTTP_400', schema: 'UNVERIFIED', code: 'UNVERIFIED', reason: 'UNVERIFIED' });
  }
});

test('token refusal schema records only reviewed flat field sets while message content adds no semantics', async () => {
  for (const tokenReply of [{ code: 16 }, { message: '' }, { reason: 2 }, { code: 16, message: 'PRIVATE' },
    { code: 16, reason: 2 }, { message: 'PRIVATE', reason: 2 }, { code: 16, message: 'PRIVATE', reason: 2 }]) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenReply }); value.start(); await settle();
    assert.equal(value.state().schema, 'FLAT_' + ['code', 'message', 'reason'].filter(key => Object.hasOwn(tokenReply, key)).join('_').toUpperCase());
    assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE/); assert.equal(value.requests.length, 4);
  }
});

test('strict refusal JSON rejects duplicate escaped keys, trailing data, nesting and malformed Unicode without value projection', async () => {
  for (const tokenText of ['{"code":16,"code":12}', '{"code":16,"\\u0063ode":12}',
    '{"message":"PRIVATE","message":"PRIVATE_OTHER"}', '{"code":16}true', '{"code":16,}',
    '{"code":16', '{"code":1e999}', '{"message":"\\ud800"}',
    '['.repeat(18) + '0' + ']'.repeat(18), JSON.stringify(Array.from({ length: 1001 }, () => 1))]) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenText }); value.start(); await settle();
    assert.equal(value.state().http, 'HTTP_400'); assert.equal(value.state().schema, 'MALFORMED');
    assert.equal(value.state().code, 'UNVERIFIED'); assert.equal(value.state().reason, 'UNVERIFIED');
    assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_/);
  }
});

test('refusal bytes enforce64KiB strict UTF8 and discard oversized or invalid data using fixed categories', async () => {
  for (const [tokenBytes, schema] of [['x'.repeat(65537), 'OVERSIZED'],
    [Uint8Array.from([123, 34, 0xff, 34, 125]), 'INVALID_UTF8']]) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenBytes }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'TOKEN_RESPONSE_OBSERVED_AND_DISCARDED', failure: 'NONE',
      http: 'HTTP_400', schema, code: 'UNVERIFIED', reason: 'UNVERIFIED' });
    assert.equal(value.requests.length, 4); assert.equal(value.requests[3].request.signal.aborted, true);
  }
  const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenText: '{"code":16}'.padEnd(65536, ' ') });
  value.start(); await settle(); assert.equal(value.state().code, 'AUTHORIZATION_PENDING');
});

test('unexpected2xx and other nonrefusal statuses abort without opening token bodies or adopting grants', async () => {
  for (const [tokenStatus, http] of [[200, 'HTTP_2XX_UNEXPECTED'], [201, 'HTTP_2XX_UNEXPECTED'], [204, 'HTTP_2XX_UNEXPECTED'],
    [299, 'HTTP_2XX_UNEXPECTED'], [301, 'HTTP_3XX'], [399, 'HTTP_3XX'], [100, 'HTTP_OTHER'], [199, 'HTTP_OTHER']]) {
    const options = { operation: 'OBSERVE_DEVICE_TOKEN', tokenStatus };
    const value = fixture(options); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'TOKEN_RESPONSE_OBSERVED_AND_DISCARDED', failure: 'NONE',
      http, schema: 'NOT_READ', code: 'NOT_OBSERVED', reason: 'NOT_OBSERVED' });
    assert.equal(options.tokenBodyOpened, undefined); assert.equal(value.requests[3].request.signal.aborted, true);
    assert.equal(value.requests.length, 4);
  }
});

test('closed token HTTP transport and response categories expose no raw status or details and never retry', async () => {
  for (const [tokenStatus, http] of [[400, 'HTTP_400'], [401, 'HTTP_401'], [403, 'HTTP_403'], [404, 'HTTP_404'],
    [410, 'HTTP_410'], [429, 'HTTP_429'], [499, 'HTTP_4XX'], [500, 'HTTP_5XX'], [599, 'HTTP_5XX']]) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenStatus }); value.start(); await settle();
    assert.equal(value.state().http, http); assert.equal(value.requests.length, 4);
  }
  for (const tokenStatus of [99, 600, null, undefined, '400', 400.5]) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', tokenStatus }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'TOKEN_RESPONSE' }); assert.equal(value.requests.length, 4);
  }
  for (const [options, failure] of [[{ tokenNetworkFailure: true }, 'TOKEN_TRANSPORT'],
    [{ tokenRedirected: true }, 'TOKEN_REDIRECT'], [{ tokenMissingBody: true }, 'TOKEN_RESPONSE']]) {
    const input = { operation: 'OBSERVE_DEVICE_TOKEN', ...options }; const value = fixture(input); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure }); assert.equal(input.tokenBodyOpened, undefined);
    assert.equal(value.requests.length, 4);
  }
});

test('token cancellation during headers or body discards every late observation and keeps requests one-shot', async () => {
  for (const delay of ['delayedToken', 'delayedTokenRead']) for (const action of ['stop', 'timeout', 'again']) {
    const value = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', [delay]: true }); value.start(); await settle();
    assert.deepEqual(value.state(), { state: 'TOKEN', failure: 'NONE' });
    if (action === 'stop') value.stop();
    else if (action === 'timeout') for (const callback of value.timers.values()) callback(); else value.start();
    assert.equal(value.requests[3].request.signal.aborted, true); value.release(); await settle();
    assert.deepEqual(value.state(), action === 'stop' ? { state: 'STOPPED', failure: 'NONE' } :
      { state: 'REFUSED', failure: action === 'timeout' ? 'TOKEN_TIMEOUT' : 'RUNTIME' });
    assert.equal(value.requests.length, 4); assert.equal(value.timers.size, 0);
    assert.equal(value.call(`window['${apiName}'].metadata?.() || null`), null);
  }
});

test('private challenge expiry prevents token admission and rejects replies after lifetime without extending original45seconds', async () => {
  const expired = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', challengeCompletionMs: 1000,
    challenge: { ...challengeReply(), expires_in: 1 } }); expired.start(); await settle();
  assert.deepEqual(expired.state(), { state: 'REFUSED', failure: 'TOKEN_CHALLENGE_EXPIRED' }); assert.equal(expired.requests.length, 3);
  for (const delay of ['delayedToken', 'delayedTokenRead']) {
    const options = { operation: 'OBSERVE_DEVICE_TOKEN', elapsedMs: 0, [delay]: true, challenge: { ...challengeReply(), expires_in: 1 } };
    const value = fixture(options); value.start(); await settle(); options.elapsedMs = 1000; value.release(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'TOKEN_CHALLENGE_EXPIRED' }); assert.equal(value.requests.length, 4);
  }
  for (const [delay, count] of [['delayed', 1], ['delayedProfile', 2], ['delayedChallenge', 3], ['delayedToken', 4], ['delayedTokenRead', 4]]) {
    const options = { operation: 'OBSERVE_DEVICE_TOKEN', elapsedMs: 0, [delay]: true };
    const value = fixture(options); value.start(); await settle(); options.elapsedMs = 45000; value.release(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'TOKEN_TIMEOUT' }); assert.equal(value.requests.length, count);
  }
});
// Replay lengths (#672): a finished broadcast's real length from its catch-up manifest.
function replaySlot(slotId, extra = {}) {
  return { slot: { id: slotId, channelId: 'sumo', title: 'PRIVATE_TITLE', startAt: 1000, endAt: 2000, timeshiftEndAt: 9000,
    flags: { timeshift: true, timeshiftFree: true }, mark: { live: true }, playback: {
      dash: `https://vod-abematv.akamaized.net/slot/${slotId}/playlist.mpd`, hls: 'https://private.invalid/MUST_NOT_FETCH' }, ...extra } };
}
function replayManifest(root = 'type="static" mediaPresentationDuration="PT3H24M0.427S"', periods = ['PT18M37.116S']) {
  return '<?xml version="1.0" encoding="utf-8"?>\n<!-- generated -->\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' + root + ' profiles="urn:mpeg:dash:profile:isoff-live:2011">' +
    '<BaseURL>https://private.invalid/MUST_NOT_FETCH/</BaseURL>' +
    periods.map((duration, index) => `<Period id="${1763792100000 + index}"${duration ? ` duration="${duration}"` : ''}>` +
      '<AdaptationSet mimeType="video/mp4"><SegmentTemplate media="$Number$.m4s" initialization="init.mp4"/></AdaptationSet></Period>').join('') +
    '</MPD>';
}
const replayRequest = (...ids) => ({ slots: ids.map(slotId => ({ channelId: 'sumo', slotId })) });
const replayLengths = f => JSON.parse(f.call(`window['${apiName}'].metadata()`));
test('replay lengths read one media token, each slot and only its manifest, and project whole seconds', async () => {
  const f = fixture({ operation: 'FETCH_REPLAY_LENGTHS', resourceId: replayRequest('day15', 'day3'), wallMs: 3000000,
    manifests: { day3: replayManifest('mediaPresentationDuration="PT2H27M33.109S"') } });
  f.start(); await settle(); await settle();
  assert.deepEqual(f.state(), { state: 'REPLAY_LENGTHS', failure: 'NONE' });
  assert.deepEqual(replayLengths(f), { lengths: [{ channelId: 'sumo', slotId: 'day15', durationSeconds: 12240 },
    { channelId: 'sumo', slotId: 'day3', durationSeconds: 8853 }], unread: 0 });
  const urls = f.requests.map(r => r.url);
  assert.equal(urls[0], 'https://abema.tv/api/auth/login/guest');
  assert.match(urls[1], /^https:\/\/api\.p-c3-e\.abema-tv\.com\/v1\/media\/token\?osName=pc&osVersion=1\.0\.0&osLang=ja-JP&osTimezone=[^&]+&appVersion=v26\.1126\.0$/);
  assert.deepEqual(urls.slice(2).filter(url => url.includes('/v1/media/slots/')).sort(), [
    'https://api.p-c3-e.abema-tv.com/v1/media/slots/day15?include=payperview', 'https://api.p-c3-e.abema-tv.com/v1/media/slots/day3?include=payperview']);
  const manifests = f.requests.filter(r => r.url.includes('akamaized.net'));
  assert.deepEqual(manifests.map(r => r.url).sort(), ['day15', 'day3'].map(id =>
    `https://vod-abematv.akamaized.net/slot/${id}/playlist.mpd?t=PRIVATE_MEDIA_TOKEN&enc=clear&dt=pc_chrome&ut=1&ccf=0`));
  for (const { request } of manifests) {
    assert.equal(request.headers, undefined); assert.ok(request.credentials === 'omit' && request.redirect === 'error' && request.cache === 'no-store');
  }
  // Nothing but the token, the two slots and their manifests: no license, segment, base URL or HLS.
  assert.equal(f.requests.length, 6);
  for (const { request } of f.requests.slice(1, 4)) assert.equal(request.headers.authorization, 'Bearer FIXTURE_ACCESS');
  assert.equal(f.context.selected[0].sourceParam.mediaToken, 'PRIVATE_MEDIA_TOKEN');
  assert.doesNotMatch(f.call(`window['${apiName}'].metadata()`), /PRIVATE|FIXTURE|akamaized|token|startAt/);
  f.stop(); assert.equal(f.call(`window['${apiName}'].metadata()`), null);
});
test('replay lengths sum period durations when the manifest has no total and refuse unusable manifests', async () => {
  // 2026-11-22 幕内: seven contiguous periods totalling 12240.427 s.
  const periods = ['PT18M37.116S', 'PT10M56.656S', 'PT41M0.925S', 'PT14.981S', 'PT1H12M33.382S', 'PT1H0M28.191S', 'PT9.176S'];
  const bad = { doctype: '<!DOCTYPE MPD [<!ENTITY x "y">]>' + replayManifest(), dynamic: replayManifest('type="dynamic"'),
    missing: replayManifest('', ['PT1H', '']), none: replayManifest('', []), malformed: replayManifest('mediaPresentationDuration="3 hours"'),
    duplicate: replayManifest('type="static" type="static" mediaPresentationDuration="PT1H"'),
    namespace: replayManifest().replace('urn:mpeg:dash:schema:mpd:2011', 'urn:private'), long: replayManifest('mediaPresentationDuration="P8D"'),
    zero: replayManifest('mediaPresentationDuration="PT0.4S"'), two: replayManifest() + replayManifest(), text: 'PRIVATE not xml',
    status: 403, large: replayManifest().replace('<!-- generated -->', '<!--' + ' '.repeat(manifestBytes) + '-->') };
  // A long replay's manifest within the core's byte limit (#1276) is read.
  const long = replayManifest('type="static" mediaPresentationDuration="PT7H40M"').replace('<!-- generated -->', '<!--' + ' '.repeat(1024 * 1024) + '-->');
  const ids = ['sum', 'eight', ...Object.keys(bad)];
  const f = fixture({ operation: 'FETCH_REPLAY_LENGTHS', resourceId: replayRequest(...ids), wallMs: 3000000,
    manifests: { sum: replayManifest('type="static"', periods), eight: long, ...bad } });
  f.start(); await settle(); await settle(); await settle();
  assert.deepEqual(f.state(), { state: 'REPLAY_LENGTHS', failure: 'NONE' });
  assert.deepEqual(replayLengths(f), { lengths: [{ channelId: 'sumo', slotId: 'sum', durationSeconds: 12240 },
    { channelId: 'sumo', slotId: 'eight', durationSeconds: 27600 }], unread: 0 });
  assert.equal(f.requests.filter(r => r.url.includes('akamaized.net')).length, ids.length);
});
test('replay lengths exclude live, in-progress, upcoming and unavailable broadcasts before their manifest', async () => {
  const replaySlots = { live: replaySlot('live', { startAt: 1000, endAt: 4000 }), upcoming: replaySlot('upcoming', { startAt: 3500, endAt: 4000 }),
    closed: replaySlot('closed', { flags: { timeshift: false } }), drm: replaySlot('drm', { mark: { drm: true } }),
    foreign: replaySlot('foreign', { channelId: 'other' }), noplay: replaySlot('noplay', { playback: null }),
    host: replaySlot('host', { playback: { dash: 'https://private.example/slot/host/playlist.mpd' } }), missing: 404, done: replaySlot('done') };
  const f = fixture({ operation: 'FETCH_REPLAY_LENGTHS', resourceId: replayRequest(...Object.keys(replaySlots)), wallMs: 3000000, replaySlots });
  f.start(); await settle(); await settle(); await settle();
  assert.deepEqual(f.state(), { state: 'REPLAY_LENGTHS', failure: 'NONE' });
  assert.deepEqual(replayLengths(f).lengths.map(length => length.slotId), ['done']);
  assert.deepEqual(f.requests.filter(r => r.url.includes('akamaized.net')).map(r => new URL(r.url).pathname), ['/slot/done/playlist.mpd']);
  assert.ok(!f.requests.some(r => r.url.includes('private.example')));
  const none = fixture({ operation: 'FETCH_REPLAY_LENGTHS', resourceId: replayRequest('live'), wallMs: 3000000,
    replaySlots: { live: replaySlots.live } });
  none.start(); await settle(); await settle();
  assert.deepEqual(replayLengths(none), { lengths: [], unread: 0 });
});
test('replay lengths refuse a failed media token without slot requests and keep the selected manifest closed', async () => {
  const f = fixture({ operation: 'FETCH_REPLAY_LENGTHS', resourceId: replayRequest('day15'), wallMs: 3000000, mediaTokenStatus: 403 });
  f.start(); await settle(); await settle();
  assert.deepEqual(f.state(), { state: 'REFUSED', failure: 'REPLAY_HTTP_403' }); assert.equal(f.requests.length, 2);
  assert.equal(f.call(`window['${apiName}'].metadata()`), null);
  for (const selectedURL of ['https://vod-abematv.akamaized.net/slot/day15/playlist.mpd?t=OTHER&enc=clear&dt=pc_chrome&ut=1&ccf=0',
    'https://vod-abematv.akamaized.net/slot/day15/playlist.mpd?t=PRIVATE_MEDIA_TOKEN&enc=clear&dt=pc_chrome&ut=1&ccf=0&extra=1',
    'https://vod-abematv.akamaized.net/slot/other/playlist.mpd?t=PRIVATE_MEDIA_TOKEN&enc=clear&dt=pc_chrome&ut=1&ccf=0',
    'https://evil-abematv.akamaized.net.invalid/slot/day15/playlist.mpd?t=PRIVATE_MEDIA_TOKEN&enc=clear&dt=pc_chrome&ut=1&ccf=0']) {
    const g = fixture({ operation: 'FETCH_REPLAY_LENGTHS', resourceId: replayRequest('day15'), wallMs: 3000000, selectedURL });
    g.start(); await settle(); await settle();
    assert.deepEqual(replayLengths(g), { lengths: [], unread: 0 }); assert.equal(g.requests.length, 3);
  }
});
test('replay lengths accept only one listing page of distinct exact slots and use a shared account bearer', async () => {
  for (const resourceId of [undefined, { slots: [] }, replayRequest('a', 'a'), replayRequest(...Array.from({ length: 21 }, (_, i) => 's' + i)),
    replayRequest('../x'), { slots: [{ channelId: 'sumo', slotId: 'a', url: 'https://private.invalid/' }] }, { ...replayRequest('a'), extra: 1 }]) {
    const f = fixture({ operation: 'FETCH_REPLAY_LENGTHS', resourceId }); f.start(); await settle();
    assert.equal(f.requests.length, 0);
  }
  const account = { userId: 'PRIVATE_ACCOUNT', bearer: 'PRIVATE_ACCOUNT_BEARER', expiresAtMs: 9000000 };
  const f = fixture({ operation: 'FETCH_REPLAY_LENGTHS', resourceId: replayRequest('day15'), accountContext: account, wallMs: 3000000 });
  f.start(); await settle(); await settle();
  assert.deepEqual(replayLengths(f).lengths.map(length => length.durationSeconds), [12240]);
  assert.equal(f.requests.length, 3); assert.equal(f.context.generated.length, 0);
  for (const { request } of f.requests.slice(0, 2)) assert.equal(request.headers.authorization, 'Bearer PRIVATE_ACCOUNT_BEARER');
});
test('replay lengths start nothing after their time limit and report the unstarted suffix as unread', async () => {
  const options = { operation: 'FETCH_REPLAY_LENGTHS', resourceId: replayRequest('s0', 's1', 's2', 's3', 's4', 's5', 's6'),
    wallMs: 3000000, delayedManifest: true, elapsedMs: 0 };
  const f = fixture(options); f.start(); await settle(); await settle();
  // Five workers each hold one manifest; the clock passes the start limit before they finish.
  options.elapsedMs = 16000; f.release(); await settle(); await settle();
  assert.deepEqual(f.state(), { state: 'REPLAY_LENGTHS', failure: 'NONE' });
  assert.deepEqual(replayLengths(f), { lengths: ['s0', 's1', 's2', 's3', 's4'].map(slotId =>
    ({ channelId: 'sumo', slotId, durationSeconds: 12240 })), unread: 2 });
  assert.ok(!f.requests.some(r => r.url.includes('/s5') || r.url.includes('/s6')));
});
test('replay length cancellation suppresses delayed manifests and metadata', async () => {
  const f = fixture({ operation: 'FETCH_REPLAY_LENGTHS', resourceId: replayRequest('day15'), wallMs: 3000000, delayedManifest: true });
  f.start(); await settle(); f.stop(); f.release(); await settle();
  assert.equal(f.call(`window['${apiName}'].metadata()`), null);
});
