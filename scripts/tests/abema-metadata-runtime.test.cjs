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
// The longest body the runtime reads: a timetable, or a manifest (#1981).
const fetchMaximum = Math.max(manifestBytes, JSON.parse(fs.readFileSync(path.resolve(__dirname,
  '../../conformance/provider/abema/response-bytes.json'), 'utf8')).cases.find(({ name }) => name === 'timetable').expected);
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
    40557() { throw new Error('LICENSE_HELPER_MUST_NOT_LOAD'); },
    27594() { throw new Error('LICENSE_UTILITY_MUST_NOT_LOAD'); },
    55902() { throw new Error('SOURCE_MUST_NOT_LOAD'); },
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
    18876() { throw new Error('DRM_MUST_NOT_LOAD'); }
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
async function answer(f, start) {
  const handle = api(f, start);
  if (handle === null) return { handle, reply: null, text: null };
  await settle();
  const raw = api(f, `reply(${handle})`);
  const reply = raw === null ? null : JSON.parse(raw);
  if (reply?.state !== 'DONE') return { handle, reply, text: null };
  let text = '';
  while (text.length < reply.length) text += api(f, `body(${handle}, ${text.length})`);
  api(f, `release(${handle})`);
  return { handle, reply, text };
}
async function read(f, url, options = {}) {
  const { maximum = 512 * 1024, timeout = requestMs, item = false, bearer = true } = options;
  return answer(f, `fetch(${JSON.stringify(url)}, ${maximum}, ${timeout}, ${item}, ${bearer})`);
}
// Kotlin signs a guest in first (#1300): the page sends the login and the
// core reads its answer, which these tests stand in for with JSON.parse; the
// core's conformance vectors test that reading itself.
async function signIn(f) {
  const { text } = await answer(f, 'guest()');
  if (text === null) return null;
  const guest = JSON.parse(text);
  return api(f, `bind(${JSON.stringify(guest.user_id)}, ${JSON.stringify(guest.access_token)})`) ? guest : null;
}
async function ready(options = {}) {
  const f = fixture(options); f.start(); await settle(); await settle();
  assert.deepEqual(f.state(), { state: 'READY', failure: 'NONE' });
  if (!Object.hasOwn(options, 'accountContext') && !options.signedOut) {
    assert.ok(await signIn(f)); assert.deepEqual(f.state(), { state: 'READY', failure: 'NONE' });
  }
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
    assert.deepEqual(Object.keys(f.call(`window['${apiName}']`)),
      ['status', 'stop', 'guest', 'bind', 'fetch', 'reply', 'body', 'release', 'complete']);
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
    `fetch('${scheduleUrl}', 0, ${requestMs}, false, true)`, `fetch('${scheduleUrl}', ${fetchMaximum + 1}, ${requestMs}, false, true)`,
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
  // Nothing is fetched before the guest is bound.
  const early = await ready({ operation: 'FETCH_SCHEDULE', delayed: true, signedOut: true });
  assert.equal(startFetch(early, scheduleUrl), null); assert.equal(early.requests.length, 0);
  const handle = api(early, 'guest()'); await settle();
  assert.equal(early.requests.length, 1); assert.deepEqual(JSON.parse(api(early, `reply(${handle})`)), { state: 'PENDING' });
  assert.equal(api(early, `bind('FIXTURE_USER', 'FIXTURE_ACCESS')`), false);
  assert.equal(startFetch(early, scheduleUrl), null); assert.equal(early.requests.length, 1);
  assert.deepEqual(early.state(), { state: 'READY', failure: 'NONE' });
  // A configured operation holds the saved account and signs in no guest.
  const account = await ready({ operation: 'FETCH_SCHEDULE', accountContext: sharedAccount(), wallMs: 1000 });
  assert.equal(account.call(`window['${apiName}'].guest`), undefined);
  assert.equal(account.call(`window['${apiName}'].bind`), undefined);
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
    ['status', 'stop', 'fetch', 'client', 'reply', 'body', 'release', 'select', 'complete']);
  // Kotlin builds the media token's URL with the shared core from the
  // WebView's language and time zone (#1374), then fetches it like any other.
  const client = JSON.parse(api(f, 'client()'));
  assert.deepEqual(client, { language: 'ja-JP', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  const tokenHandle = startFetch(f, `${mediaTokenUrl}${encodeURIComponent(client.timeZone)}&appVersion=v0.0.0`,
    { maximum: 65536, timeout: 7000 }); await settle();
  assert.ok(f.requests[0].url.startsWith(mediaTokenUrl));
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
  assert.equal(schedule.call(`window['${apiName}'].client`), undefined);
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







// The guest chain (#1300): Kotlin asks for each request, the page sends it
// with the provider's own models and returns the answer, and the shared core
// reads it. The core's readers (the guest login, profile, challenge and token
// refusal answers, the request bodies and the verification page) are tested
// by its conformance vectors; these tests stand in for them with JSON.parse.
const profileUrl = id => 'https://api.p-c3-e.abema-tv.com/v1/users/' + id;
const tokenGrant = 'urn:ietf:params:oauth:grant-type:device_code';
// Drives an account operation as Kotlin does, through `until` (a step name),
// and reports the last step that answered.
async function chain(f, operation, until = 'complete') {
  const steps = {};
  const guest = await signIn(f);
  if (!guest) return { step: 'guest', steps };
  steps.guest = guest;
  if (until === 'guest') return { step: 'guest', steps };
  if (operation !== 'GUEST_ONLY') {
    const profile = await read(f, profileUrl(guest.user_id), { maximum: 65536 });
    if (profile.text === null) return { step: 'profile', steps };
    steps.profile = JSON.parse(profile.text);
    if (until === 'profile') return { step: 'profile', steps };
  }
  if (['VERIFY_DEVICE_AUTHORIZATION', 'OBSERVE_DEVICE_TOKEN', 'PREPARE_ACCOUNT_LINK'].includes(operation)) {
    steps.challengeBody = api(f, `challengeBody(${JSON.stringify(guest.user_id)})`);
    if (steps.challengeBody === null) return { step: 'challengeBody', steps };
    if (until === 'challengeBody') return { step: 'challengeBody', steps };
    const challenge = await answer(f, 'challenge()');
    if (challenge.text === null) return { step: 'challenge', steps };
    steps.challenge = JSON.parse(challenge.text);
    if (until === 'challenge') return { step: 'challenge', steps };
    if (operation !== 'VERIFY_DEVICE_AUTHORIZATION') {
      steps.tokenBody = api(f, `tokenBody(${JSON.stringify(steps.challenge.device_code)}, ${steps.challenge.expires_in})`);
      if (steps.tokenBody === null) return { step: 'tokenBody', steps };
      if (until === 'tokenBody') return { step: 'tokenBody', steps };
    }
    if (operation === 'OBSERVE_DEVICE_TOKEN') {
      const token = await answer(f, 'deviceToken()');
      if (token.text === null) return { step: 'token', steps };
      steps.token = { reply: token.reply, text: token.text };
      if (until === 'token') return { step: 'token', steps };
    }
  }
  steps.complete = api(f, 'complete()');
  return { step: 'complete', steps };
}
// Drives the chain up to the step a fixture delays, and starts that step.
async function pendingStep(f, operation, delay) {
  if (delay === 'delayed') return api(f, 'guest()');
  if (delay.startsWith('delayedProfile')) {
    await chain(f, operation, 'guest'); return startFetch(f, profileUrl('FIXTURE_USER'), { maximum: 65536 });
  }
  if (delay.startsWith('delayedChallenge')) { await chain(f, operation, 'challengeBody'); return api(f, 'challenge()'); }
  await chain(f, operation, 'tokenBody'); return api(f, 'deviceToken()');
}
async function started(options) {
  const f = fixture(options); f.start(); await settle(); await settle();
  return f;
}
const pageNames = operation => ['status', 'stop', 'guest', 'bind',
  ...(operation === 'GUEST_ONLY' ? [] : ['fetch']),
  ...(['VERIFY_DEVICE_AUTHORIZATION', 'OBSERVE_DEVICE_TOKEN', 'PREPARE_ACCOUNT_LINK'].includes(operation) ? ['challengeBody', 'challenge'] : []),
  ...(['OBSERVE_DEVICE_TOKEN', 'PREPARE_ACCOUNT_LINK'].includes(operation) ? ['tokenBody'] : []),
  ...(operation === 'OBSERVE_DEVICE_TOKEN' ? ['deviceToken'] : []),
  'reply', 'body', 'release', 'complete'];

test('account validation creates only one fresh guest and matching profile and completes without a private projection', async () => {
  const f = await started({ operation: 'PREPARE_ACCOUNT_VALIDATION', challengeEndpoint: 'https://unsafe.invalid/',
    tokenEndpoint: 'https://unsafe.invalid/' });
  assert.deepEqual(f.state(), { state: 'READY', failure: 'NONE' });
  assert.deepEqual(Array.from(f.call(`Object.keys(window['${apiName}'])`)), pageNames('PREPARE_ACCOUNT_VALIDATION'));
  const { steps } = await chain(f, 'PREPARE_ACCOUNT_VALIDATION');
  assert.equal(steps.complete, true);
  assert.deepEqual(f.state(), { state: 'ACCOUNT_VALIDATION_READY', failure: 'NONE' });
  assert.deepEqual(steps.guest, { user_id: 'FIXTURE_USER', access_token: 'FIXTURE_ACCESS', refresh_token: 'FIXTURE_REFRESH' });
  assert.deepEqual(f.requests.map(r => r.url), ['https://abema.tv/api/auth/login/guest', profileUrl('FIXTURE_USER')]);
  assert.deepEqual(f.requests.map(r => r.request.method), ['POST', 'GET']);
  assert.ok(f.requests.every(r => r.request.credentials === 'omit' && r.request.redirect === 'error' && r.request.cache === 'no-store'));
  assert.equal(f.requests[1].request.headers.authorization, 'Bearer FIXTURE_ACCESS');
  assert.equal(f.call(`window['${apiName}'].accountValidation`), undefined);
  assert.deepEqual(Array.from(f.context.challengeSerialized), []); assert.deepEqual(Array.from(f.context.tokenSerialized), []);
  assert.ok(!Array.from(f.context.loaded).includes(2953));
  assert.doesNotMatch(JSON.stringify(f.state()), /FIXTURE|PRIVATE|https/);
  // Completed: nothing further is requested or completed.
  assert.equal(startFetch(f, profileUrl('FIXTURE_USER')), null); assert.equal(api(f, 'guest()'), null);
  assert.equal(api(f, 'complete()'), false); assert.equal(f.requests.length, 2);
  const second = await started({ operation: 'PREPARE_ACCOUNT_VALIDATION' }); await chain(second, 'PREPARE_ACCOUNT_VALIDATION');
  assert.notEqual(f.device, second.device); assert.equal(second.requests.length, 2);
});

test('no operation exposes a private projection and each exposes only its own steps', async () => {
  for (const operation of ['GUEST_ONLY', 'VERIFY_PROFILE', 'VERIFY_DEVICE_AUTHORIZATION', 'OBSERVE_DEVICE_TOKEN',
    'PREPARE_ACCOUNT_LINK', 'PREPARE_ACCOUNT_VALIDATION', 'VERIFY_EPISODE']) {
    const f = await started({ operation });
    assert.deepEqual(Array.from(f.call(`Object.keys(window['${apiName}'])`)), pageNames(operation), operation);
    for (const name of ['accountValidation', 'accountLink', 'metadata', 'token', 'select'])
      assert.equal(f.call(`window['${apiName}'].${name}`), undefined);
  }
});

test('each step waits for the one before it and runs once', async () => {
  const f = await started({ operation: 'OBSERVE_DEVICE_TOKEN' });
  // Nothing before the guest.
  for (const call of [`bind('FIXTURE_USER', 'FIXTURE_ACCESS')`, `challengeBody('FIXTURE_USER')`, 'challenge()',
    `tokenBody('PRIVATE_DEVICE_CODE', 300)`, 'deviceToken()', 'complete()']) assert.ok([null, false].includes(api(f, call)), call);
  assert.equal(startFetch(f, profileUrl('FIXTURE_USER'), { maximum: 65536 }), null);
  assert.deepEqual(await chain(f, 'OBSERVE_DEVICE_TOKEN', 'guest').then(({ step }) => step), 'guest');
  assert.equal(api(f, 'guest()'), null);
  assert.equal(api(f, `bind('FIXTURE_USER', 'FIXTURE_ACCESS')`), false);
  // The profile is the guest's own, once.
  assert.equal(startFetch(f, profileUrl('OTHER'), { maximum: 65536 }), null);
  assert.equal(api(f, `challengeBody('FIXTURE_USER')`), null);
  assert.equal(f.requests.length, 1); assert.deepEqual(f.state(), { state: 'READY', failure: 'NONE' });
  await read(f, profileUrl('FIXTURE_USER'), { maximum: 65536 });
  assert.equal(startFetch(f, profileUrl('FIXTURE_USER'), { maximum: 65536 }), null);
  assert.equal(api(f, 'challenge()'), null); assert.equal(api(f, `tokenBody('PRIVATE_DEVICE_CODE', 300)`), null);
  assert.equal(api(f, 'complete()'), false);
  assert.equal(api(f, `challengeBody('FIXTURE_USER')`), JSON.stringify({ client_id: 'FIXTURE_USER' }));
  assert.equal(api(f, `challengeBody('FIXTURE_USER')`), null);
  await answer(f, 'challenge()'); assert.equal(api(f, 'challenge()'), null);
  assert.equal(api(f, 'deviceToken()'), null);
  assert.ok(api(f, `tokenBody('PRIVATE_DEVICE_CODE', 300)`)); assert.equal(api(f, `tokenBody('PRIVATE_DEVICE_CODE', 300)`), null);
  assert.equal(api(f, 'complete()'), false);
  await answer(f, 'deviceToken()'); assert.equal(api(f, 'deviceToken()'), null);
  assert.equal(f.requests.length, 4); assert.equal(api(f, 'complete()'), true);
  assert.deepEqual(f.state(), { state: 'TOKEN_RESPONSE_OBSERVED_AND_DISCARDED', failure: 'NONE' });
});

test('validation profile failures refuse with closed categories without challenge or token', async () => {
  for (const [option, failure] of [[{ profileStatus: 401 }, 'PROFILE_HTTP'], [{ profileBytes: new Uint8Array([0xff]) }, 'PROFILE_RESPONSE'],
    [{ profileNetworkFailure: true }, 'PROFILE_HTTP'], [{ profileRedirected: true }, 'PROFILE_HTTP']]) {
    const f = await started({ operation: 'PREPARE_ACCOUNT_VALIDATION', ...option });
    const { step } = await chain(f, 'PREPARE_ACCOUNT_VALIDATION');
    assert.equal(step, 'profile'); assert.deepEqual(f.state(), { state: 'REFUSED', failure });
    assert.equal(f.requests.length, 2); assert.ok(!f.requests.some(r => r.url.includes('/oauth/') || r.url.includes('/accessToken')));
    assert.doesNotMatch(JSON.stringify(f.state()), /OTHER|FIXTURE|PRIVATE|https/);
  }
  // A guest the provider's model cannot bind never requests a profile.
  const invalid = await started({ operation: 'PREPARE_ACCOUNT_VALIDATION', guest: { user_id: 'invalid/id', access_token: 'PRIVATE_BEARER' } });
  assert.equal((await chain(invalid, 'PREPARE_ACCOUNT_VALIDATION')).step, 'guest');
  assert.deepEqual(invalid.state(), { state: 'REFUSED', failure: 'RESPONSE' }); assert.equal(invalid.requests.length, 1);
});

test('validation original elapsed budget applies during module work profile response and completion', async () => {
  let release; const delayedHelper = new Promise(resolve => { release = resolve; });
  const beforeGuest = { operation: 'PREPARE_ACCOUNT_VALIDATION', delayedHelper, elapsedMs: 0 };
  const early = await started(beforeGuest); api(early, 'guest()'); await settle();
  beforeGuest.elapsedMs = 45000; release(); await settle();
  assert.equal(early.requests.length, 0); assert.deepEqual(early.state(), { state: 'REFUSED', failure: 'PROFILE_TIMEOUT' });
  const lateProfile = { operation: 'PREPARE_ACCOUNT_VALIDATION', delayedProfileRead: true, elapsedMs: 0 };
  const response = await started(lateProfile); await signIn(response);
  const handle = startFetch(response, profileUrl('FIXTURE_USER'), { maximum: 65536 }); await settle();
  lateProfile.elapsedMs = 45000; response.release(); await settle();
  assert.equal(api(response, `reply(${handle})`), null);
  assert.deepEqual(response.state(), { state: 'REFUSED', failure: 'PROFILE_TIMEOUT' }); assert.equal(response.requests.length, 2);
  for (const elapsedMs of [45000, -1]) {
    const options = { operation: 'PREPARE_ACCOUNT_VALIDATION', elapsedMs: 0 };
    const completed = await started(options); await chain(completed, 'PREPARE_ACCOUNT_VALIDATION', 'profile');
    options.elapsedMs = elapsedMs;
    assert.equal(api(completed, 'complete()'), false);
    assert.deepEqual(completed.state(), { state: 'REFUSED', failure: 'PROFILE_TIMEOUT' });
  }
});

test('account preparation builds its token request body from the provider model after exact guest profile challenge without sending it', async () => {
  const f = await started({ operation: 'PREPARE_ACCOUNT_LINK' });
  const { steps } = await chain(f, 'PREPARE_ACCOUNT_LINK');
  assert.equal(steps.complete, true); assert.deepEqual(f.state(), { state: 'ACCOUNT_LINK_READY', failure: 'NONE' });
  assert.deepEqual(f.requests.map(r => r.url), ['https://abema.tv/api/auth/login/guest',
    profileUrl('FIXTURE_USER'), 'https://abema.tv/api/auth/oauth/device/authorization']);
  assert.deepEqual(steps.challenge, challengeReply());
  assert.equal(steps.tokenBody, JSON.stringify({ client_id: 'FIXTURE_USER', device_code: 'PRIVATE_DEVICE_CODE',
    grant_type: tokenGrant, device_type: 3 }));
  assert.deepEqual(JSON.parse(JSON.stringify(f.context.tokenSerialized)), [{ deviceCode: 'PRIVATE_DEVICE_CODE',
    clientId: 'FIXTURE_USER', deviceType: 'WEB', grantType: tokenGrant }]);
  assert.doesNotMatch(JSON.stringify(f.state()), /FIXTURE|PRIVATE|https/);
  assert.equal(f.call(`window['${apiName}'].deviceToken`), undefined);
  f.stop(); assert.equal(api(f, 'complete()'), false);
});

test('request bodies the provider models build wrongly are refused or returned for the core to refuse, and never sent', async () => {
  // The page refuses a model whose own fields disagree.
  for (const [operation, option, step, failure] of [
    ['PREPARE_ACCOUNT_LINK', { wrongChallengeModel: true }, 'challengeBody', 'CHALLENGE_POLICY'],
    ['VERIFY_DEVICE_AUTHORIZATION', { challengeModelExtra: true }, 'challengeBody', 'CHALLENGE_POLICY'],
    ['VERIFY_DEVICE_AUTHORIZATION', { inheritedChallengeModel: true }, 'challengeBody', 'CHALLENGE_POLICY'],
    ['PREPARE_ACCOUNT_LINK', { inheritedTokenModel: true }, 'tokenBody', 'CHALLENGE_POLICY'],
    ['PREPARE_ACCOUNT_LINK', { wrongTokenField: 'device_type', wrongTokenValue: '3' }, 'tokenBody', 'CHALLENGE_POLICY'],
    ['OBSERVE_DEVICE_TOKEN', { wrongTokenField: 'client_id', wrongTokenValue: 'OTHER' }, 'tokenBody', 'TOKEN_POLICY'],
    ['OBSERVE_DEVICE_TOKEN', { wrongTokenField: 'device_code', wrongTokenValue: 'OTHER' }, 'tokenBody', 'TOKEN_POLICY'],
    ['OBSERVE_DEVICE_TOKEN', { wrongTokenField: 'grant_type', wrongTokenValue: 'OTHER' }, 'tokenBody', 'TOKEN_POLICY'],
    ['OBSERVE_DEVICE_TOKEN', { wrongTokenField: 'device_type', wrongTokenValue: 2 }, 'tokenBody', 'TOKEN_POLICY'],
    ['OBSERVE_DEVICE_TOKEN', { tokenModelExtra: true }, 'tokenBody', 'TOKEN_POLICY'],
    ['OBSERVE_DEVICE_TOKEN', { inheritedTokenModel: true }, 'tokenBody', 'TOKEN_POLICY']]) {
    const f = await started({ operation, ...option });
    assert.equal((await chain(f, operation)).step, step);
    assert.deepEqual(f.state(), { state: 'REFUSED', failure });
    assert.equal(f.requests.length, step === 'challengeBody' ? 2 : 3);
    assert.doesNotMatch(JSON.stringify(f.state()), /OTHER|FIXTURE|PRIVATE|https/);
  }
  // A body that serializes differently from its model reaches the core, which refuses it.
  for (const [operation, option, until] of [['VERIFY_DEVICE_AUTHORIZATION', { wrongChallengeWire: true }, 'challengeBody'],
    ['OBSERVE_DEVICE_TOKEN', { wrongTokenWire: true }, 'tokenBody']]) {
    const f = await started({ operation, ...option });
    const { steps } = await chain(f, operation, until);
    assert.equal(JSON.parse(steps[until]).client_id, 'OTHER');
    assert.deepEqual(f.state(), { state: 'READY', failure: 'NONE' });
    assert.ok(!f.requests.some(r => r.url.includes('/device/token')));
  }
  // The device-authorization body is only for the guest whose profile Kotlin matched.
  const other = await started({ operation: 'VERIFY_DEVICE_AUTHORIZATION' });
  await chain(other, 'VERIFY_DEVICE_AUTHORIZATION', 'profile');
  assert.equal(api(other, `challengeBody('OTHER')`), null);
  assert.deepEqual(other.state(), { state: 'REFUSED', failure: 'CHALLENGE_POLICY' }); assert.equal(other.requests.length, 2);
  // A token request needs a device code and a lifetime within the provider's bounds.
  for (const call of [`tokenBody('', 300)`, `tokenBody('PRIVATE DEVICE', 300)`, `tokenBody(${JSON.stringify('x'.repeat(2049))}, 300)`,
    `tokenBody('PRIVATE_DEVICE_CODE', 0)`, `tokenBody('PRIVATE_DEVICE_CODE', 3601)`, `tokenBody('PRIVATE_DEVICE_CODE', 1.5)`,
    `tokenBody('PRIVATE_DEVICE_CODE', '300')`, `tokenBody(1, 300)`]) {
    const f = await started({ operation: 'OBSERVE_DEVICE_TOKEN' }); await chain(f, 'OBSERVE_DEVICE_TOKEN', 'challenge');
    assert.equal(api(f, call), null, call); assert.deepEqual(f.state(), { state: 'REFUSED', failure: 'TOKEN_POLICY' });
    assert.equal(f.requests.length, 3);
  }
});

test('account challenge keeps its response bound and the original elapsed request budget', async () => {
  for (const [option, failure] of [[{ challengeBytes: new Uint8Array([0xff]) }, 'CHALLENGE_RESPONSE'],
    [{ challengeCompletionMs: 45000 }, 'CHALLENGE_TIMEOUT']]) {
    const f = await started({ operation: 'PREPARE_ACCOUNT_LINK', ...option });
    assert.equal((await chain(f, 'PREPARE_ACCOUNT_LINK')).step, 'challenge');
    assert.deepEqual(f.state(), { state: 'REFUSED', failure });
  }
});

test('account challenge expiration before completion refuses and stop during response read never answers', async () => {
  const expired = await started({ operation: 'PREPARE_ACCOUNT_LINK', challenge: { ...challengeReply(), expires_in: 1 },
    challengeCompletionMs: 1001 });
  const { steps } = await chain(expired, 'PREPARE_ACCOUNT_LINK');
  assert.equal(steps.complete, false); assert.deepEqual(expired.state(), { state: 'REFUSED', failure: 'CHALLENGE_TIMEOUT' });
  const late = await started({ operation: 'PREPARE_ACCOUNT_LINK', delayedChallengeRead: true });
  await chain(late, 'PREPARE_ACCOUNT_LINK', 'challengeBody');
  const handle = api(late, 'challenge()'); await settle();
  late.stop(); late.release(); await settle();
  assert.equal(api(late, `reply(${handle})`), null); assert.equal(api(late, 'complete()'), false);
  assert.equal(late.requests.length, 3);
});

test('only unchanged guest dependency factories run; one fresh cookie-free exact POST and status-only native boundary', async () => {
  const first = await started();
  assert.deepEqual(first.state(), { state: 'READY', failure: 'NONE' }); assert.equal(first.requests.length, 0);
  const { steps } = await chain(first, 'GUEST_ONLY');
  assert.equal(steps.complete, true); assert.deepEqual(first.state(), { state: 'PREPARED', failure: 'NONE' });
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
  assert.deepEqual(Array.from(first.call(`Object.keys(window['${apiName}'])`)), pageNames('GUEST_ONLY'));
  assert.doesNotMatch(JSON.stringify(first.state()), /FIXTURE_|00000000/);
  const second = await started(); await chain(second, 'GUEST_ONLY');
  assert.equal(second.state().state, 'PREPARED'); assert.notEqual(first.device, second.device);
  first.stop(); assert.deepEqual(first.state(), { state: 'STOPPED', failure: 'NONE' });
  first.start(); await settle(); assert.equal(first.requests.length, 1); assert.notEqual(first.state().state, 'PREPARED');
});

test('stop aborts a pending request and a late successful response cannot answer', async () => {
  const value = await started({ delayed: true });
  const handle = api(value, 'guest()'); await settle();
  assert.equal(value.requests.length, 1); assert.deepEqual(JSON.parse(api(value, `reply(${handle})`)), { state: 'PENDING' });
  value.stop(); assert.equal(value.requests[0].request.signal.aborted, true);
  value.release(); await settle(); assert.equal(value.state().state, 'STOPPED');
  assert.equal(api(value, `reply(${handle})`), null); assert.equal(value.timers.size, 0);
});

test('stop while the unchanged generator is pending prevents guest dispatch', async () => {
  let release; const delayedHelper = new Promise(resolve => { release = resolve; });
  const value = await started({ delayedHelper }); api(value, 'guest()'); await settle();
  value.stop(); release(); await settle();
  assert.equal(value.requests.length, 0); assert.equal(value.state().state, 'STOPPED');
});

test('repeated start does not create a second guest; outstanding work is aborted', async () => {
  const value = await started({ delayed: true }); api(value, 'guest()'); await settle(); value.start();
  assert.equal(value.state().state, 'REFUSED'); assert.equal(value.requests[0].request.signal.aborted, true);
  value.release(); await settle(); assert.equal(value.requests.length, 1);
});

test('the guest login answer returns unread for the core, and only a bound guest can send requests', async () => {
  // The page does not read the answer: the core does (#1300).
  const text = '{"user_id":"A","user_id":"B","access_token":"T"}';
  const raw = await started({ text, operation: 'VERIFY_PROFILE' });
  assert.equal((await answer(raw, 'guest()')).text, text);
  assert.deepEqual(raw.state(), { state: 'READY', failure: 'NONE' });
  assert.equal(startFetch(raw, profileUrl('A'), { maximum: 65536 }), null); assert.equal(raw.requests.length, 1);
});

test('binding needs identity and token bounds and the provider model to agree', async () => {
  for (const [userId, token] of [['', 'T'], ['A'.repeat(257), 'T'], ['A', ''], ['A', 'T'.repeat(8193)], ['A', 'with space'],
    ['A/B', 'T'], ['A', 'T\n'], [1, 'T'], ['A', null]]) {
    const value = await started(); await answer(value, 'guest()');
    assert.equal(api(value, `bind(${JSON.stringify(userId)}, ${JSON.stringify(token)})`), false);
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'RESPONSE' });
  }
  const value = await started({ wrongModel: true }); await answer(value, 'guest()');
  assert.equal(api(value, `bind('FIXTURE_USER', 'FIXTURE_ACCESS')`), false);
  assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'RESPONSE' });
  for (const [userId, token] of [['A'.repeat(256), 'T'.repeat(8192)], ['a-Z_9', '!~']]) {
    const bound = await started({ guest: { user_id: userId, access_token: token } });
    assert.ok(await signIn(bound)); assert.equal(api(bound, 'complete()'), true);
    assert.equal(bound.state().state, 'PREPARED');
  }
});

test('oversized streamed body and invalid UTF-8 refuse without adopting a grant', async () => {
  for (const bytes of ['x'.repeat(65537), Uint8Array.from([123, 34, 0xff, 34, 125])]) {
    const value = await started({ bytes }); assert.equal(await signIn(value), null);
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'RESPONSE' });
  }
  const largest = await started({ text: JSON.stringify({ user_id: 'FIXTURE_USER', access_token: 'FIXTURE_ACCESS' }).padEnd(65536, ' ') });
  assert.ok(await signIn(largest));
});

test('HTTP failures/redirects and request timeout never prepare and expose no exception details', async () => {
  for (const status of [301, 302, 401, 403, 404, 429, 500]) {
    const value = await started({ status }); await signIn(value);
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'HTTP' });
  }
  const redirect = await started({ redirected: true }); await signIn(redirect);
  assert.equal(redirect.state().failure, 'HTTP');
  const network = await started({ networkFailure: true }); await signIn(network);
  assert.deepEqual(network.state(), { state: 'REFUSED', failure: 'HTTP' });
  assert.doesNotMatch(JSON.stringify(network.state()), /PRIVATE_FIXTURE_ERROR/);
  const timeout = await started({ delayed: true }); api(timeout, 'guest()'); await settle();
  for (const callback of timeout.timers.values()) callback();
  assert.equal(timeout.requests[0].request.signal.aborted, true);
  timeout.release(); await settle(); assert.deepEqual(timeout.state(), { state: 'REFUSED', failure: 'TIMEOUT' });
});

test('unexpected module endpoint or owned origin refuses before any network', async () => {
  for (const endpoint of ['/api/auth/accessToken', 'https://other.invalid/api/auth/login/guest', '/api/auth/login/guest?x=1']) {
    const value = await started({ endpoint }); await signIn(value);
    assert.equal(value.requests.length, 0); assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'POLICY' });
  }
  const value = await started({ origin: 'https://other.invalid' }); await signIn(value);
  assert.equal(value.requests.length, 0); assert.equal(value.state().failure, 'POLICY');
});

test('four reviewed chunk closure is required, entries and unrelated factory requests are never admitted', async () => {
  const missing = fixture(); missing.call('window.__LOADABLE_LOADED_CHUNKS__.pop()'); missing.start(); await settle();
  assert.equal(missing.state().state, 'REFUSED'); assert.equal(api(missing, 'guest()'), null); assert.equal(missing.requests.length, 0);
  const duplicate = fixture(); duplicate.call('window.__LOADABLE_LOADED_CHUNKS__[1][1][2833] = () => {}');
  duplicate.start(); await settle(); assert.equal(api(duplicate, 'guest()'), null); assert.equal(duplicate.requests.length, 0);
  const request = await started(); await signIn(request);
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
  const value = await started({ operation: 'VERIFY_PROFILE' });
  const { steps } = await chain(value, 'VERIFY_PROFILE');
  assert.equal(steps.complete, true); assert.deepEqual(value.state(), { state: 'GUEST_PROFILE_BOUND', failure: 'NONE' });
  assert.equal(value.requests.length, 2);
  assert.ok(value.context.loaded.includes(74284));
  const { url, request } = value.requests[1];
  assert.equal(url, profileUrl('FIXTURE_USER'));
  assert.equal(request.method, 'GET'); assert.equal(request.mode, 'cors'); assert.equal(request.body, undefined);
  assert.equal(request.credentials, 'omit'); assert.equal(request.cache, 'no-store'); assert.equal(request.redirect, 'error');
  assert.deepEqual(JSON.parse(JSON.stringify(request.headers)), { accept: 'application/json', authorization: 'Bearer FIXTURE_ACCESS' });
  assert.deepEqual(steps.profile.profile.userId, 'FIXTURE_USER');
  assert.doesNotMatch(JSON.stringify(value.state()), /FIXTURE_|PRIVATE_NAME|subscriptions|userId|clientId/);
  value.stop(); assert.deepEqual(value.state(), { state: 'STOPPED', failure: 'NONE' });
  assert.equal(value.timers.size, 0);
});

test('the profile answer returns unread for the core within its bound', async () => {
  const profileText = '{"profile":{"userId":"FIXTURE_USER","userId":"OTHER"}}';
  const value = await started({ operation: 'VERIFY_PROFILE', profileText });
  await signIn(value);
  assert.equal((await read(value, profileUrl('FIXTURE_USER'), { maximum: 65536 })).text, profileText);
  assert.deepEqual(value.state(), { state: 'READY', failure: 'NONE' });
  const largest = await started({ operation: 'VERIFY_PROFILE', profileText: '{"profile":{"userId":"FIXTURE_USER"}}'.padEnd(65536, ' ') });
  assert.equal((await chain(largest, 'VERIFY_PROFILE')).steps.complete, true);
});

test('profile HTTP/network/redirect failures do not renew or substitute another API origin', async () => {
  for (const profileStatus of [301, 302, 401, 403, 404, 429, 500, 503]) {
    const value = await started({ operation: 'VERIFY_PROFILE', profileStatus }); await chain(value, 'VERIFY_PROFILE');
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'PROFILE_HTTP' }); assert.equal(value.requests.length, 2);
  }
  for (const options of [{ profileRedirected: true }, { profileNetworkFailure: true }]) {
    const value = await started({ operation: 'VERIFY_PROFILE', ...options }); await chain(value, 'VERIFY_PROFILE');
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'PROFILE_HTTP' });
    assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_PROFILE_ERROR|FIXTURE_/);
  }
  for (const apiOrigin of ['https://api.abema.io', 'https://other.invalid', 'https://api.p-c3-e.abema-tv.com/', 'http://api.p-c3-e.abema-tv.com']) {
    const value = await started({ operation: 'VERIFY_PROFILE', apiOrigin }); await signIn(value);
    assert.equal(value.requests.length, 0); assert.equal(value.state().failure, 'POLICY');
  }
});

test('profile bytes are bounded strict UTF-8 and late response/body after stop cannot answer', async () => {
  for (const profileBytes of ['x'.repeat(65537), Uint8Array.from([123, 34, 0xff, 34, 125])]) {
    const value = await started({ operation: 'VERIFY_PROFILE', profileBytes }); await chain(value, 'VERIFY_PROFILE');
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'PROFILE_RESPONSE' });
  }
  for (const delay of ['delayedProfile', 'delayedProfileRead']) {
    const value = await started({ operation: 'VERIFY_PROFILE', [delay]: true }); await signIn(value);
    const handle = startFetch(value, profileUrl('FIXTURE_USER'), { maximum: 65536 }); await settle();
    assert.deepEqual(value.state(), { state: 'READY', failure: 'NONE' });
    value.stop(); assert.equal(value.requests[1].request.signal.aborted, true);
    value.release(); await settle(); assert.deepEqual(value.state(), { state: 'STOPPED', failure: 'NONE' });
    assert.equal(api(value, `reply(${handle})`), null); assert.equal(value.timers.size, 0);
  }
});

test('profile timeout and repeated start abort pending work without granting a bound result', async () => {
  const timeout = await started({ operation: 'VERIFY_PROFILE', delayedProfile: true }); await signIn(timeout);
  startFetch(timeout, profileUrl('FIXTURE_USER'), { maximum: 65536 }); await settle();
  for (const callback of timeout.timers.values()) callback();
  assert.equal(timeout.requests[1].request.signal.aborted, true);
  timeout.release(); await settle(); assert.deepEqual(timeout.state(), { state: 'REFUSED', failure: 'PROFILE_TIMEOUT' });
  const again = await started({ operation: 'VERIFY_PROFILE', delayedProfile: true }); await signIn(again);
  startFetch(again, profileUrl('FIXTURE_USER'), { maximum: 65536 }); await settle(); again.start();
  assert.equal(again.requests[1].request.signal.aborted, true); again.release(); await settle();
  assert.equal(again.state().state, 'REFUSED'); assert.equal(again.requests.length, 2);
});

test('challenge binds the matched server profile through the unchanged pure DTO and keeps nothing in its status', async () => {
  const value = await started({ operation: 'VERIFY_DEVICE_AUTHORIZATION' });
  const { steps } = await chain(value, 'VERIFY_DEVICE_AUTHORIZATION');
  assert.equal(steps.complete, true);
  assert.deepEqual(value.state(), { state: 'CHALLENGE_VALIDATED_AND_DISCARDED', failure: 'NONE' });
  assert.deepEqual(value.requests.map(({ url }) => url), [
    'https://abema.tv/api/auth/login/guest', profileUrl('FIXTURE_USER'), 'https://abema.tv/api/auth/oauth/device/authorization',
  ]);
  const { request } = value.requests[2];
  assert.equal(request.method, 'POST'); assert.equal(request.body, steps.challengeBody);
  assert.deepEqual(JSON.parse(request.body), { client_id: 'FIXTURE_USER' });
  assert.deepEqual(JSON.parse(JSON.stringify(request.headers)), {
    accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer FIXTURE_ACCESS',
  });
  assert.ok(value.requests.every(({ request }) => request.credentials === 'omit' && request.cache === 'no-store' && request.redirect === 'error'));
  assert.deepEqual(JSON.parse(JSON.stringify(value.context.challengeSerialized)), [{ clientId: 'FIXTURE_USER' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(value.context.tokenSerialized)), []);
  assert.ok(value.context.loaded.includes(2953));
  assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_|FIXTURE_|client|code|https:|expires/);
  assert.equal(value.timers.size, 0);
  value.stop(); assert.deepEqual(value.state(), { state: 'STOPPED', failure: 'NONE' });
  assert.equal(value.requests.length, 3);
});

test('challenge requires the exact endpoint before dispatch, without fallback or recovery', async () => {
  for (const challengeEndpoint of ['/api/auth/oauth/device/token', '/api/auth/oauth/device/authorization?extra=1',
    'https://other.invalid/api/auth/oauth/device/authorization', 'https://abema.tv:443/api/auth/oauth/device/authorization',
    '/api/auth/oauth/device/%61uthorization']) {
    const value = await started({ operation: 'VERIFY_DEVICE_AUTHORIZATION', challengeEndpoint });
    // URL serialization can normalize an explicit default port in a pinned
    // module; the final exact endpoint is still the only dispatched URI.
    if (challengeEndpoint.includes(':443')) {
      await chain(value, 'VERIFY_DEVICE_AUTHORIZATION');
      assert.equal(value.state().state, 'CHALLENGE_VALIDATED_AND_DISCARDED');
      assert.equal(value.requests[2].url, 'https://abema.tv/api/auth/oauth/device/authorization');
    } else {
      assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'CHALLENGE_POLICY' });
      assert.equal(api(value, 'guest()'), null); assert.equal(value.requests.length, 0);
    }
  }
  const override = fixture({ operation: 'VERIFY_DEVICE_AUTHORIZATION', accountContext: sharedAccount(), wallMs: 1000 });
  override.start(); await settle(); assert.equal(override.call(`window['${apiName}']`), undefined); assert.equal(override.requests.length, 0);
});

test('the challenge answer returns unread for the core within its own 64KiB strict UTF-8 bound', async () => {
  const challengeText = JSON.stringify(challengeReply()) + 'true';
  const value = await started({ operation: 'VERIFY_DEVICE_AUTHORIZATION', challengeText });
  const { steps } = await chain(value, 'VERIFY_DEVICE_AUTHORIZATION', 'challengeBody');
  assert.ok(steps.challengeBody); assert.equal((await answer(value, 'challenge()')).text, challengeText);
  for (const challengeBytes of ['x'.repeat(65537), Uint8Array.from([123, 34, 0xff, 34, 125])]) {
    const f = await started({ operation: 'VERIFY_DEVICE_AUTHORIZATION', challengeBytes });
    assert.equal((await chain(f, 'VERIFY_DEVICE_AUTHORIZATION')).step, 'challenge');
    assert.deepEqual(f.state(), { state: 'REFUSED', failure: 'CHALLENGE_RESPONSE' }); assert.equal(f.requests.length, 3);
  }
  const largest = await started({ operation: 'VERIFY_DEVICE_AUTHORIZATION', challengeText: JSON.stringify(challengeReply()).padEnd(65536, ' ') });
  assert.equal((await chain(largest, 'VERIFY_DEVICE_AUTHORIZATION')).steps.complete, true);
});

test('challenge HTTP categories and malformed status refuse without reading bodies, retrying, or recovering a token', async () => {
  for (const [challengeStatus, expected] of [[100, 'HTTP_OTHER'], [199, 'HTTP_OTHER'], [201, 'HTTP_OTHER'], [204, 'HTTP_OTHER'],
    [301, 'HTTP_3XX'], [399, 'HTTP_3XX'], [400, 'HTTP_4XX'], [401, 'HTTP_401'], [403, 'HTTP_403'], [404, 'HTTP_404'],
    [410, 'HTTP_410'], [429, 'HTTP_429'], [499, 'HTTP_4XX'], [500, 'HTTP_5XX'], [599, 'HTTP_5XX'],
    [99, 'RESPONSE'], [600, 'RESPONSE'], [null, 'RESPONSE'], [undefined, 'RESPONSE'], ['401', 'RESPONSE'], [200.5, 'RESPONSE']]) {
    const options = { operation: 'VERIFY_DEVICE_AUTHORIZATION', challengeStatus };
    const value = await started(options); await chain(value, 'VERIFY_DEVICE_AUTHORIZATION');
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'CHALLENGE_' + expected });
    assert.equal(options.refusedBodyRead, undefined); assert.equal(value.requests.length, 3);
  }
  for (const [options, failure] of [[{ challengeNetworkFailure: true }, 'TRANSPORT'],
    [{ challengeRedirected: true }, 'REDIRECT'], [{ challengeMissingBody: true }, 'RESPONSE']]) {
    const input = { operation: 'VERIFY_DEVICE_AUTHORIZATION', ...options };
    const value = await started(input); await chain(value, 'VERIFY_DEVICE_AUTHORIZATION');
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'CHALLENGE_' + failure });
    assert.equal(input.refusedBodyRead, undefined); assert.equal(value.requests.length, 3);
    assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_|FIXTURE_|Bearer/);
  }
});

test('challenge headers/body cancellation, timeout and repeated start abort pending work and suppress every late reply', async () => {
  for (const delay of ['delayedChallenge', 'delayedChallengeRead']) for (const action of ['stop', 'timeout', 'again']) {
    const value = await started({ operation: 'VERIFY_DEVICE_AUTHORIZATION', [delay]: true });
    await chain(value, 'VERIFY_DEVICE_AUTHORIZATION', 'challengeBody');
    const handle = api(value, 'challenge()'); await settle();
    assert.deepEqual(JSON.parse(api(value, `reply(${handle})`)), { state: 'PENDING' });
    if (action === 'stop') value.stop();
    else if (action === 'timeout') for (const callback of value.timers.values()) callback();
    else value.start();
    assert.equal(value.requests[2].request.signal.aborted, true);
    value.release(); await settle();
    assert.deepEqual(value.state(), action === 'stop' ? { state: 'STOPPED', failure: 'NONE' } :
      { state: 'REFUSED', failure: action === 'timeout' ? 'CHALLENGE_TIMEOUT' : 'RUNTIME' });
    assert.equal(value.requests.length, 3); assert.equal(value.timers.size, 0);
    assert.equal(api(value, `reply(${handle})`), null);
  }
});

test('challenge original elapsed budget cannot restart across guest, profile and challenge phases', async () => {
  for (const [delay, count] of [['delayed', 1], ['delayedProfile', 2], ['delayedChallenge', 3], ['delayedChallengeRead', 3]]) {
    const options = { operation: 'VERIFY_DEVICE_AUTHORIZATION', elapsedMs: 0, [delay]: true };
    const value = await started(options);
    await pendingStep(value, 'VERIFY_DEVICE_AUTHORIZATION', delay); await settle();
    options.elapsedMs = 45000; value.release(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'CHALLENGE_TIMEOUT' });
    assert.equal(value.requests.length, count); assert.equal(value.timers.size, 0);
  }
  const options = { operation: 'VERIFY_DEVICE_AUTHORIZATION', elapsedMs: 0, delayedChallenge: true };
  const value = await started(options); await chain(value, 'VERIFY_DEVICE_AUTHORIZATION', 'challengeBody');
  const handle = api(value, 'challenge()'); await settle();
  options.elapsedMs = 44999; value.release(); await settle();
  assert.equal(JSON.parse(api(value, `reply(${handle})`)).state, 'DONE');
  assert.equal(api(value, 'complete()'), true); assert.equal(value.state().state, 'CHALLENGE_VALIDATED_AND_DISCARDED');
});

test('token observation binds one fresh matched challenge through the unchanged four-field DTO and current guest bearer', async () => {
  const value = await started({ operation: 'OBSERVE_DEVICE_TOKEN' });
  const { steps } = await chain(value, 'OBSERVE_DEVICE_TOKEN');
  assert.equal(steps.complete, true);
  assert.deepEqual(value.state(), { state: 'TOKEN_RESPONSE_OBSERVED_AND_DISCARDED', failure: 'NONE' });
  // Only the closed HTTP category and the refusal body, for the core.
  const text = JSON.stringify({ code: 16, message: 'PRIVATE_PROVIDER_MESSAGE', reason: 0 });
  assert.deepEqual(steps.token, { reply: { state: 'DONE', length: text.length, http: 'HTTP_400' }, text });
  assert.deepEqual(value.requests.map(({ url }) => url), ['https://abema.tv/api/auth/login/guest',
    profileUrl('FIXTURE_USER'), 'https://abema.tv/api/auth/oauth/device/authorization',
    'https://abema.tv/api/auth/oauth/device/token']);
  const { request } = value.requests[3];
  assert.equal(request.method, 'POST'); assert.equal(request.body, steps.tokenBody);
  assert.deepEqual(JSON.parse(request.body), {
    client_id: 'FIXTURE_USER', device_code: 'PRIVATE_DEVICE_CODE', grant_type: tokenGrant, device_type: 3,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(request.headers)), {
    accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer FIXTURE_ACCESS',
  });
  assert.ok(value.requests.every(({ request }) => request.credentials === 'omit' && request.cache === 'no-store' && request.redirect === 'error'));
  assert.deepEqual(JSON.parse(JSON.stringify(value.context.tokenSerialized)), [{ clientId: 'FIXTURE_USER',
    deviceCode: 'PRIVATE_DEVICE_CODE', deviceType: 'WEB', grantType: tokenGrant }]);
  assert.doesNotMatch(JSON.stringify(value.state()), /PRIVATE_|FIXTURE_|https:|Bearer|device_code|user_code/);
  assert.deepEqual(Array.from(value.context.loaded).sort((a, b) => a - b), [2833, 2953, 5304, 24968, 32746, 50052, 74284].sort((a, b) => a - b));
  assert.equal(request.signal.aborted, true); assert.equal(value.timers.size, 0);
  value.stop(); assert.deepEqual(value.state(), { state: 'STOPPED', failure: 'NONE' });
  value.start(); await settle(); assert.equal(value.requests.length, 4);
});

test('token request requires the exact endpoint before any network', async () => {
  for (const tokenEndpoint of ['/api/auth/accessToken', '/api/auth/oauth/device/token?extra=1',
    '/api/auth/oauth/device/%74oken', 'https://other.invalid/api/auth/oauth/device/token']) {
    const value = await started({ operation: 'OBSERVE_DEVICE_TOKEN', tokenEndpoint });
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'TOKEN_POLICY' });
    assert.equal(api(value, 'guest()'), null); assert.equal(value.requests.length, 0);
  }
  const resource = fixture({ operation: 'OBSERVE_DEVICE_TOKEN', accountContext: sharedAccount(), wallMs: 1000 });
  resource.start(); await settle();
  assert.equal(resource.requests.length, 0); assert.equal(resource.context.loaded.length, 0);
  assert.equal(resource.call(`window['${apiName}']`), undefined);
});

test('a token refusal body returns unread for the core with its closed HTTP category', async () => {
  for (const [tokenStatus, http] of [[400, 'HTTP_400'], [401, 'HTTP_401'], [403, 'HTTP_403'], [404, 'HTTP_404'],
    [410, 'HTTP_410'], [429, 'HTTP_429'], [499, 'HTTP_4XX'], [500, 'HTTP_5XX'], [599, 'HTTP_5XX']]) {
    for (const tokenText of ['{"code":16,"code":12}', '{"message":"PRIVATE"}true', '']) {
      const value = await started({ operation: 'OBSERVE_DEVICE_TOKEN', tokenStatus, tokenText: tokenText || undefined,
        tokenBytes: tokenText === '' ? new Uint8Array() : undefined });
      const { steps } = await chain(value, 'OBSERVE_DEVICE_TOKEN', 'token');
      const body = tokenText === '' ? '' : tokenText;
      assert.deepEqual(steps.token, { reply: { state: 'DONE', length: body.length, http }, text: body });
      assert.equal(value.requests.length, 4); assert.deepEqual(value.state(), { state: 'READY', failure: 'NONE' });
    }
  }
});

test('refusal bytes enforce 64KiB strict UTF-8 and discard oversized or invalid data using fixed reasons', async () => {
  for (const [tokenBytes, schema] of [['x'.repeat(65537), 'OVERSIZED'],
    [Uint8Array.from([123, 34, 0xff, 34, 125]), 'INVALID_UTF8']]) {
    const value = await started({ operation: 'OBSERVE_DEVICE_TOKEN', tokenBytes });
    const { steps } = await chain(value, 'OBSERVE_DEVICE_TOKEN');
    assert.deepEqual(steps.token, { reply: { state: 'DONE', length: 0, http: 'HTTP_400', schema }, text: '' });
    assert.equal(steps.complete, true);
    assert.equal(value.requests.length, 4); assert.equal(value.requests[3].request.signal.aborted, true);
  }
  const text = '{"code":16}'.padEnd(65536, ' ');
  const value = await started({ operation: 'OBSERVE_DEVICE_TOKEN', tokenText: text });
  assert.equal((await chain(value, 'OBSERVE_DEVICE_TOKEN')).steps.token.text, text);
});

test('unexpected 2xx and other nonrefusal statuses abort without opening token bodies or adopting grants', async () => {
  for (const [tokenStatus, http] of [[200, 'HTTP_2XX_UNEXPECTED'], [201, 'HTTP_2XX_UNEXPECTED'], [204, 'HTTP_2XX_UNEXPECTED'],
    [299, 'HTTP_2XX_UNEXPECTED'], [301, 'HTTP_3XX'], [399, 'HTTP_3XX'], [100, 'HTTP_OTHER'], [199, 'HTTP_OTHER']]) {
    const options = { operation: 'OBSERVE_DEVICE_TOKEN', tokenStatus };
    const value = await started(options); const { steps } = await chain(value, 'OBSERVE_DEVICE_TOKEN');
    assert.deepEqual(steps.token, { reply: { state: 'DONE', length: 0, http, schema: 'NOT_READ' }, text: '' });
    assert.equal(steps.complete, true);
    assert.equal(options.tokenBodyOpened, undefined); assert.equal(value.requests[3].request.signal.aborted, true);
    assert.equal(value.requests.length, 4);
  }
});

test('closed token transport and response categories expose no raw status or details and never retry', async () => {
  for (const tokenStatus of [99, 600, null, undefined, '400', 400.5]) {
    const value = await started({ operation: 'OBSERVE_DEVICE_TOKEN', tokenStatus }); await chain(value, 'OBSERVE_DEVICE_TOKEN');
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'TOKEN_RESPONSE' }); assert.equal(value.requests.length, 4);
  }
  for (const [options, failure] of [[{ tokenNetworkFailure: true }, 'TOKEN_TRANSPORT'],
    [{ tokenRedirected: true }, 'TOKEN_REDIRECT'], [{ tokenMissingBody: true }, 'TOKEN_RESPONSE']]) {
    const input = { operation: 'OBSERVE_DEVICE_TOKEN', ...options };
    const value = await started(input); await chain(value, 'OBSERVE_DEVICE_TOKEN');
    assert.deepEqual(value.state(), { state: 'REFUSED', failure }); assert.equal(input.tokenBodyOpened, undefined);
    assert.equal(value.requests.length, 4);
  }
});

test('token cancellation during headers or body discards every late observation and keeps requests one-shot', async () => {
  for (const delay of ['delayedToken', 'delayedTokenRead']) for (const action of ['stop', 'timeout', 'again']) {
    const value = await started({ operation: 'OBSERVE_DEVICE_TOKEN', [delay]: true });
    await chain(value, 'OBSERVE_DEVICE_TOKEN', 'tokenBody');
    const handle = api(value, 'deviceToken()'); await settle();
    assert.deepEqual(JSON.parse(api(value, `reply(${handle})`)), { state: 'PENDING' });
    if (action === 'stop') value.stop();
    else if (action === 'timeout') for (const callback of value.timers.values()) callback(); else value.start();
    assert.equal(value.requests[3].request.signal.aborted, true); value.release(); await settle();
    assert.deepEqual(value.state(), action === 'stop' ? { state: 'STOPPED', failure: 'NONE' } :
      { state: 'REFUSED', failure: action === 'timeout' ? 'TOKEN_TIMEOUT' : 'RUNTIME' });
    assert.equal(value.requests.length, 4); assert.equal(value.timers.size, 0);
    assert.equal(api(value, `reply(${handle})`), null); assert.equal(api(value, 'deviceToken()'), null);
  }
});

test('private challenge expiry prevents token admission and rejects replies after lifetime without extending original 45 seconds', async () => {
  const expired = await started({ operation: 'OBSERVE_DEVICE_TOKEN', challengeCompletionMs: 1000,
    challenge: { ...challengeReply(), expires_in: 1 } });
  assert.equal((await chain(expired, 'OBSERVE_DEVICE_TOKEN')).step, 'token');
  assert.deepEqual(expired.state(), { state: 'REFUSED', failure: 'TOKEN_CHALLENGE_EXPIRED' }); assert.equal(expired.requests.length, 3);
  for (const delay of ['delayedToken', 'delayedTokenRead']) {
    const options = { operation: 'OBSERVE_DEVICE_TOKEN', elapsedMs: 0, [delay]: true, challenge: { ...challengeReply(), expires_in: 1 } };
    const value = await started(options); await chain(value, 'OBSERVE_DEVICE_TOKEN', 'tokenBody');
    api(value, 'deviceToken()'); await settle(); options.elapsedMs = 1000; value.release(); await settle();
    assert.deepEqual(value.state(), { state: 'REFUSED', failure: 'TOKEN_CHALLENGE_EXPIRED' }); assert.equal(value.requests.length, 4);
  }
  // Read in time, the challenge may still lapse before completion.
  const options = { operation: 'OBSERVE_DEVICE_TOKEN', elapsedMs: 0, challenge: { ...challengeReply(), expires_in: 1 } };
  const lapsed = await started(options); await chain(lapsed, 'OBSERVE_DEVICE_TOKEN', 'token');
  options.elapsedMs = 1000; assert.equal(api(lapsed, 'complete()'), false);
  assert.deepEqual(lapsed.state(), { state: 'REFUSED', failure: 'TOKEN_CHALLENGE_EXPIRED' });
  for (const [delay, count] of [['delayed', 1], ['delayedProfile', 2], ['delayedChallenge', 3], ['delayedToken', 4], ['delayedTokenRead', 4]]) {
    const options = { operation: 'OBSERVE_DEVICE_TOKEN', elapsedMs: 0, [delay]: true };
    const value = await started(options);
    await pendingStep(value, 'OBSERVE_DEVICE_TOKEN', delay); await settle();
    options.elapsedMs = 45000; value.release(); await settle();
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
