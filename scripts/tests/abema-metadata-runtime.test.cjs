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
    60506(module) { if (fake.brokenBrowser) throw new Error('BROKEN');
      module.exports = { N: { browser: { name: 'FIXTURE_BROWSER' } } }; }
  }]);
  window.__LOADABLE_LOADED_CHUNKS__.push([[4], {
    75284() { throw new Error('DRM_MUST_NOT_LOAD'); }
  }]);`, context);
  const call = script => vm.runInContext(script, context, { timeout: 1000 });
  return { context, requests, timers, device, release, call,
    start: () => call(`window.__tachiaiStartGuestBootstrap('${nonce}', fake.operation || 'GUEST_ONLY'${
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
// Discovery operations are a fetch wrapper (#1300): Kotlin builds each URL
// with the shared core, the page fetches it and Kotlin reads the body back in
// chunks for the core to parse. The parsing itself is tested by the core's
// conformance vectors and Kotlin's unit tests.
const api = (f, call) => f.call(`window['${apiName}'].${call}`);
const programUrl = id => 'https://api.p-c3-e.abema-tv.com/v1/video/programs/' + id;
const scheduleUrl = 'https://api.p-c3-e.abema-tv.com/v1/timetable/dataSet';
function startFetch(f, url, { maximum = 512 * 1024, timeout = requestMs, item = false, bearer = true } = {}) {
  return api(f, `fetch(${JSON.stringify(url)}, ${maximum}, ${timeout}, ${item}, ${bearer})`);
}
// What Kotlin does: wait for the reply, then read every chunk and release it.
async function read(f, url, options) {
  const handle = startFetch(f, url, options); await settle();
  const raw = api(f, `reply(${handle})`);
  const reply = raw === null ? null : JSON.parse(raw);
  if (reply?.state !== 'DONE') return { handle, reply, text: null };
  let text = '';
  while (text.length < reply.length) text += api(f, `body(${handle}, ${text.length})`);
  api(f, `release(${handle})`);
  return { handle, reply, text };
}
async function ready(options) {
  const f = fixture(options); f.start(); await settle(); await settle();
  assert.deepEqual(f.state(), { state: 'READY', failure: 'NONE' });
  return f;
}

test('every discovery operation waits for Kotlin, fetches its exact URL and completes only when asked', async () => {
  const operations = [
    ['VERIFY_EPISODE', programUrl('394-72_s10_p8529'), 'EXACT_EPISODE_METADATA'],
    ['FETCH_EPISODE', programUrl('fixture-episode'), 'EXACT_EPISODE_METADATA'],
    ['FETCH_SERIES', contentlist + 'series/series-A?includes=liveEvent%2Cslot', 'EXACT_SERIES_PAGE'],
    ['FETCH_SLOT', 'https://api.p-c3-e.abema-tv.com/v1/media/slots/slot-A?include=payperview', 'EXACT_SLOT_METADATA'],
    ['FETCH_SCHEDULE', scheduleUrl, 'SCHEDULE_SNAPSHOT'],
    ['FETCH_SEARCH', 'https://api.p-c3-e.abema-tv.com/v1/search/modules?query=x', 'SEARCH_PAGE'],
  ];
  for (const [operation, url, state] of operations) {
    const f = await ready({ operation, resourceId: operation === 'FETCH_EPISODE' ? 'fixture-episode' :
      { seriesId: 'series-A', channelId: 'channel-A', slotId: 'slot-A' } });
    // The guest login only: the page asks for nothing until Kotlin does.
    assert.equal(f.requests.length, 1);
    assert.deepEqual(Object.keys(f.call(`window['${apiName}']`)), ['status', 'stop', 'fetch', 'reply', 'body', 'release', 'complete']);
    const { reply, text } = await read(f, url);
    assert.ok(text?.length > 0, operation + ' ' + JSON.stringify(reply) + ' ' + JSON.stringify(f.state()));
    assert.equal(f.requests.length, 2); assert.equal(f.requests[1].url, url);
    const request = f.requests[1].request;
    assert.equal(request.method, 'GET'); assert.equal(request.mode, 'cors'); assert.equal(request.credentials, 'omit');
    assert.equal(request.cache, 'no-store'); assert.equal(request.redirect, 'error');
    assert.equal(request.headers.authorization, 'Bearer FIXTURE_ACCESS'); assert.equal(request.headers.accept, 'application/json');
    assert.doesNotMatch(f.call(`window['${apiName}'].status()`), /FIXTURE|PRIVATE|https:/);
    assert.equal(api(f, 'complete()'), true);
    assert.deepEqual(f.state(), { state, failure: 'NONE' });
    // Completed: nothing further is fetched or completed.
    assert.equal(startFetch(f, url), null); assert.equal(api(f, 'complete()'), false);
    assert.equal(f.requests.length, 2);
  }
});
test('all configured discovery operations use the shared account bearer without creating another identity', async () => {
  for (const operation of ['FETCH_EPISODE', 'FETCH_SERIES', 'FETCH_SLOT', 'FETCH_SCHEDULE', 'FETCH_SEARCH', 'FETCH_REPLAY_LENGTHS']) {
    const f = await ready({ operation, accountContext: sharedAccount(), wallMs: 1000 });
    assert.equal(f.requests.length, 0);
    const { text } = await read(f, scheduleUrl, { maximum: 8 * 1024 * 1024 });
    assert.ok(text.length > 0);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].request.headers.authorization, 'Bearer PRIVATE_ACCOUNT_BEARER');
    assert.equal(f.requests[0].request.credentials, 'omit');
    assert.equal(f.context.generated.length, 0); assert.equal(f.context.serialized.length, 0);
    assert.equal(f.context.loaded.includes(2833), false); assert.equal(f.context.loaded.includes(5304), false);
    assert.doesNotMatch(f.call(`window['${apiName}'].status()`), /PRIVATE_ACCOUNT|bearer|expiresAtMs/);
    f.stop(); assert.equal(startFetch(f, scheduleUrl), null); assert.equal(f.requests.length, 1);
  }
});
test('account expiry during a request or before completion ends the operation without an anonymous retry', async () => {
  const refusal = await ready({ operation: 'FETCH_EPISODE', accountContext: sharedAccount(), wallMs: 1000, episodeStatus: 403 });
  const { reply } = await read(refusal, programUrl('fixture-episode'));
  assert.equal(reply, null); assert.equal(refusal.requests.length, 1);
  assert.deepEqual(refusal.state(), { state: 'REFUSED', failure: 'EPISODE_HTTP_403' });
  for (const duringResponse of [true, false]) {
    const options = { operation: 'FETCH_EPISODE', accountContext: sharedAccount(), wallMs: 1000, delayedEpisode: duringResponse };
    const f = await ready(options);
    const handle = startFetch(f, programUrl('fixture-episode')); await settle(); options.wallMs = 2000000;
    if (duringResponse) { f.release(); await settle(); }
    else assert.equal(api(f, 'complete()'), false);
    assert.equal(api(f, `reply(${handle})`), null);
    assert.deepEqual(f.state(), { state: 'REFUSED', failure: 'RUNTIME' });
    assert.equal(f.requests.length, 1);
  }
});
test('a fetch outside its operation, limits or arguments is refused before any request', async () => {
  const f = await ready({ operation: 'FETCH_SCHEDULE', accountContext: sharedAccount(), wallMs: 1000 });
  for (const call of [`fetch(1, 1, ${requestMs}, false, true)`, `fetch('', 1, ${requestMs}, false, true)`,
    `fetch(${JSON.stringify('https://x.invalid/' + 'a'.repeat(4096))}, 1, ${requestMs}, false, true)`,
    `fetch('${scheduleUrl}', 0, ${requestMs}, false, true)`, `fetch('${scheduleUrl}', ${manifestBytes + 1}, ${requestMs}, false, true)`,
    `fetch('${scheduleUrl}', 1.5, ${requestMs}, false, true)`, `fetch('${scheduleUrl}', 1, 0, false, true)`,
    `fetch('${scheduleUrl}', 1, ${requestMs + 1}, false, true)`, `fetch('${scheduleUrl}', 1, ${requestMs}, 'false', true)`,
    `fetch('${scheduleUrl}', 1, ${requestMs}, false, 1)`, `fetch('not a URL', 1, ${requestMs}, false, false)`,
    // The bearer goes to the API origin only, and every API request carries it.
    `fetch('${scheduleUrl}', 1, ${requestMs}, false, false)`,
    `fetch('https://vod-abematv.akamaized.net/slot/slot-A/playlist.mpd', 1, ${requestMs}, false, true)`,
    // Only a replay-length run has optional items.
    `fetch('${scheduleUrl}', 1, ${requestMs}, true, true)`]) assert.equal(api(f, call), null);
  assert.equal(f.requests.length, 0); assert.deepEqual(f.state(), { state: 'READY', failure: 'NONE' });
  // The page's own fetch stays closed to provider modules.
  f.call('window.fetch("https://abema.tv/").catch(() => {})'); await settle();
  assert.deepEqual(f.state(), { state: 'REFUSED', failure: 'POLICY' });
  assert.equal(startFetch(f, scheduleUrl), null); assert.equal(f.requests.length, 0);
  // Nothing is fetched before the guest is ready.
  const early = fixture({ operation: 'FETCH_SCHEDULE', delayed: true }); early.start(); await settle();
  assert.equal(startFetch(early, scheduleUrl), null); assert.equal(early.requests.length, 1);
});
test('operation request refusals end the operation with closed categories and never open refusal bodies', async () => {
  for (const [options, failure] of [
    [{ scheduleStatus: 401 }, 'SCHEDULE_HTTP_401'], [{ scheduleStatus: 429 }, 'SCHEDULE_HTTP_429'],
    [{ scheduleStatus: 302 }, 'SCHEDULE_HTTP_3XX'], [{ scheduleStatus: 418 }, 'SCHEDULE_HTTP_4XX'],
    [{ scheduleStatus: 503 }, 'SCHEDULE_HTTP_5XX'], [{ scheduleStatus: 1000 }, 'SCHEDULE_RESPONSE'],
    [{ scheduleRedirected: true }, 'SCHEDULE_REDIRECT'], [{ scheduleNetworkFailure: true }, 'SCHEDULE_TRANSPORT'],
    [{ scheduleBytes: new Uint8Array([0xff]) }, 'SCHEDULE_RESPONSE'],
    [{ scheduleText: 'x'.repeat(65) }, 'SCHEDULE_RESPONSE'],
  ]) {
    const f = await ready({ operation: 'FETCH_SCHEDULE', ...options });
    const { reply } = await read(f, scheduleUrl, { maximum: 64 });
    assert.equal(reply, null); assert.deepEqual(f.state(), { state: 'REFUSED', failure });
    assert.equal(f.context.fake.refusedBodyRead, undefined); assert.equal(f.requests.length, 2);
    assert.equal(api(f, 'complete()'), false); assert.equal(startFetch(f, scheduleUrl), null);
  }
  const series = await ready({ operation: 'FETCH_SERIES', resourceId: { seriesId: 'series-A' }, seriesStatus: 404 });
  await read(series, contentlist + 'series/series-A?includes=liveEvent%2Cslot');
  assert.deepEqual(series.state(), { state: 'REFUSED', failure: 'SERIES_HTTP_404' });
  const timeout = await ready({ operation: 'FETCH_SCHEDULE', delayedSchedule: true });
  startFetch(timeout, scheduleUrl, { timeout: 5 }); await settle();
  for (const action of timeout.timers.values()) action();
  timeout.release(); await settle();
  assert.deepEqual(timeout.state(), { state: 'REFUSED', failure: 'SCHEDULE_TIMEOUT' });
});
test('the operation budget covers every request Kotlin asks for', async () => {
  const options = { operation: 'FETCH_SEARCH' };
  const f = await ready(options);
  await read(f, 'https://api.p-c3-e.abema-tv.com/v1/search/modules?query=x');
  options.elapsedMs = 45000;
  assert.equal(startFetch(f, 'https://api.p-c3-e.abema-tv.com/v1/search/modules?query=x'), null);
  assert.deepEqual(f.state(), { state: 'REFUSED', failure: 'SEARCH_TIMEOUT' }); assert.equal(f.requests.length, 2);
  const late = { operation: 'FETCH_SCHEDULE', delayedSchedule: true };
  const g = await ready(late); const handle = startFetch(g, scheduleUrl); await settle();
  late.elapsedMs = 45000; g.release(); await settle();
  assert.equal(api(g, `reply(${handle})`), null);
  assert.deepEqual(g.state(), { state: 'REFUSED', failure: 'SCHEDULE_TIMEOUT' });
});
test('bodies return in chunks that never split a surrogate pair and only while held', async () => {
  // The first chunk would end inside the first emoji.
  const text = JSON.stringify({ slots: [], pad: 'a'.repeat(262124) + '😀'.repeat(4) });
  const f = await ready({ operation: 'FETCH_SCHEDULE', scheduleText: text });
  const handle = startFetch(f, scheduleUrl, { maximum: 8 * 1024 * 1024 });
  assert.deepEqual(JSON.parse(api(f, `reply(${handle})`)), { state: 'PENDING' });
  assert.equal(api(f, `body(${handle}, 0)`), null);
  await settle();
  assert.deepEqual(JSON.parse(api(f, `reply(${handle})`)), { state: 'DONE', length: text.length });
  const chunks = [];
  while (chunks.join('').length < text.length) chunks.push(api(f, `body(${handle}, ${chunks.join('').length})`));
  assert.equal(chunks.join(''), text); assert.equal(chunks.length, 2);
  for (const chunk of chunks) assert.ok(chunk.length <= 262144 && !/[\ud800-\udbff]$/.test(chunk));
  for (const offset of [-1, 1.5, text.length + 1, '"0"']) assert.equal(api(f, `body(${handle}, ${offset})`), null);
  assert.equal(api(f, `body(${handle}, ${text.length})`), '');
  assert.equal(api(f, `reply(${handle + 1})`), null);
  api(f, `release(${handle})`);
  assert.equal(api(f, `reply(${handle})`), null); assert.equal(api(f, `body(${handle}, 0)`), null);
  assert.equal(api(f, 'complete()'), true);
});
test('stop discards held and late replies and refuses further requests', async () => {
  const f = await ready({ operation: 'FETCH_SCHEDULE', delayedSchedule: true });
  const done = startFetch(f, scheduleUrl);
  const handle = startFetch(f, scheduleUrl); await settle();
  f.stop(); f.release(); await settle();
  assert.equal(api(f, `reply(${handle})`), null); assert.equal(api(f, `reply(${done})`), null);
  assert.equal(api(f, `body(${handle}, 0)`), null); assert.equal(api(f, 'complete()'), false);
  assert.equal(startFetch(f, scheduleUrl), null);
  assert.deepEqual(f.state(), { state: 'STOPPED', failure: 'NONE' }); assert.equal(f.timers.size, 0);
});

const mediaTokenUrl = 'https://api.p-c3-e.abema-tv.com/v1/media/token?osName=pc&osVersion=1.0.0&osLang=ja-JP&osTimezone=';
test('a replay-length run reads the media token, slot items and the provider selector\'s manifest choice', async () => {
  const f = await ready({ operation: 'FETCH_REPLAY_LENGTHS', accountContext: sharedAccount(), wallMs: 1000,
    replaySlots: { missing: 404 } });
  assert.deepEqual(Object.keys(f.call(`window['${apiName}']`)),
    ['status', 'stop', 'fetch', 'token', 'reply', 'body', 'release', 'select', 'complete']);
  const tokenHandle = api(f, 'token()'); await settle();
  assert.ok(f.requests[0].url.startsWith(mediaTokenUrl)); assert.match(f.requests[0].url, /&appVersion=v26\.1126\.0$/);
  assert.equal(f.requests[0].request.headers.authorization, 'Bearer PRIVATE_ACCOUNT_BEARER');
  assert.equal(JSON.parse(api(f, `reply(${tokenHandle})`)).state, 'DONE');
  const slot = await read(f, 'https://api.p-c3-e.abema-tv.com/v1/media/slots/slot-A?include=payperview', { item: true, timeout: 7000 });
  const playback = JSON.stringify(JSON.parse(slot.text).slot.playback);
  const chosen = JSON.parse(api(f, `select(${JSON.stringify(playback)}, false, 'slot-A', 'PRIVATE_MEDIA_TOKEN')`));
  assert.match(chosen.uri, /^https:\/\/vod-abematv\.akamaized\.net\/slot\/slot-A\/playlist\.mpd\?t=PRIVATE_MEDIA_TOKEN&enc=clear/);
  const config = f.context.selected[0];
  assert.deepEqual({ ...config.sourceParam, playlists: undefined }, { type: 'FIXTURE_STREAMING', playlists: undefined, isDrm: false,
    contentId: 'slot-A', mediaToken: 'PRIVATE_MEDIA_TOKEN', cffId: 0, dtid: null });
  assert.equal(config.preferDashPlaylist, true); assert.equal(config.enforcePlainStream, false);
  // The manifest goes without the account bearer.
  const manifest = await read(f, chosen.uri, { item: true, bearer: false, timeout: 7000, maximum: manifestBytes });
  assert.match(manifest.text, /mediaPresentationDuration/);
  assert.equal(f.requests.at(-1).request.headers, undefined);
  // A refused item is Kotlin's to skip; the run continues.
  const refused = await read(f, 'https://api.p-c3-e.abema-tv.com/v1/media/slots/missing?include=payperview', { item: true });
  assert.deepEqual(refused.reply, { state: 'FAILED' }); assert.deepEqual(f.state(), { state: 'READY', failure: 'NONE' });
  assert.equal(api(f, 'complete()'), true); assert.deepEqual(f.state(), { state: 'REPLAY_LENGTHS', failure: 'NONE' });
});
test('a selector refusal keeps the slot unread while a malformed playback call is refused', async () => {
  const f = await ready({ operation: 'FETCH_REPLAY_LENGTHS', accountContext: sharedAccount(), wallMs: 1000 });
  assert.deepEqual(JSON.parse(api(f, `select('{}', false, 'slot-A', 'token')`)), { uri: null });
  assert.deepEqual(JSON.parse(api(f, `select('[]', false, 'slot-A', 'token')`)), { uri: null });
  assert.deepEqual(JSON.parse(api(f, `select('not json', false, 'slot-A', 'token')`)), { uri: null });
  for (const call of [`select(1, false, 'slot-A', 'token')`, `select('{}', 'false', 'slot-A', 'token')`,
    `select('{}', false, 1, 'token')`, `select('{}', false, 'slot-A', null)`]) assert.equal(api(f, call), null);
  assert.deepEqual(f.state(), { state: 'READY', failure: 'NONE' });
  f.stop(); assert.equal(api(f, `select('{}', false, 'slot-A', 'token')`), null);
  // A selector module that cannot load ends the run instead of skipping every slot.
  const broken = await ready({ operation: 'FETCH_REPLAY_LENGTHS', accountContext: sharedAccount(), wallMs: 1000,
    brokenBrowser: true });
  assert.equal(api(broken, `select('{}', false, 'slot-A', 'token')`), null);
  assert.deepEqual(broken.state(), { state: 'REFUSED', failure: 'RUNTIME' });
  // Other operations have no token, selector or optional items.
  const schedule = await ready({ operation: 'FETCH_SCHEDULE' });
  assert.equal(schedule.call(`window['${apiName}'].token`), undefined);
  assert.equal(schedule.call(`window['${apiName}'].select`), undefined);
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

const contentlist = 'https://api.p-c3-e.abema-tv.com/v1/contentlist/';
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











// Execute the exact test-APK decorator so the device and Node observations cannot drift.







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
  assert.equal(initialize.trim(), "window.__tachiaiStartGuestBootstrap('__NONCE__', '__OPERATION__'__ACCOUNT_ARGUMENT__);");
  assert.equal(initialize.replace('__ACCOUNT_ARGUMENT__', '').trim(),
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
  const override = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', accountContext: sharedAccount(), wallMs: 1000 });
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
  const resource = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', accountContext: sharedAccount(), wallMs: 1000 });
  resource.start(); await settle();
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
