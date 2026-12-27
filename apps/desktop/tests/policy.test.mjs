import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
  abemaMediaRule, APP_ENTRY, APP_ORIGIN, admitCors as admitWith, contentType, corsUrlPatterns,
  externalOpenAllowed, frameNavigationAllowed, isAppUrl, permissionAllowed, providerFrameOf, providerFrameOrigin,
  resolveAppAsset, withAllowedOrigin, providerCorsRules, twitchMediaRule, withoutOrigin,
} from '../dist/policy.js';
import { loadCore } from '../dist/core.js';

// The provider rules, with the shared core's ABEMA request grammar (#1300).
const CORE = loadCore();
const PROVIDER_CORS_RULES = providerCorsRules(CORE);
const admitCors = value => admitWith(value, PROVIDER_CORS_RULES);
// The Twitch media rule alone, as admitCors applies it: an admitted fetch,
// and a URL a GET from the app may fetch.
const admitTwitchMedia = request => {
  const admission = admitWith(request, [twitchMediaRule(CORE)]);
  return admission !== undefined && !admission.preflight;
};
const isTwitchMediaUrl = url => admitTwitchMedia({ url, method: 'GET', resourceType: 'xhr', requestHeaders: { Origin: APP_ORIGIN } });
// Playback's media token, naming the pinned provider app version (#1373).
const { appVersion } = JSON.parse(await readFile(new URL('../../../providers/abema/bundles.json', import.meta.url), 'utf8'));
const mediaToken = 'https://api.p-c3-e.abema-tv.com/v1/media/token?osName=pc&osVersion=1.0.0&osLang=ja-JP&osTimezone=Asia%2FTokyo' +
  `&appVersion=${appVersion}`;

const root = join('/', 'srv', 'web');

test('app assets resolve only inside the web root', () => {
  assert.equal(resolveAppAsset(root, APP_ENTRY), join(root, 'app.html'));
  assert.equal(resolveAppAsset(root, `${APP_ORIGIN}/harness/assets/app-1.js?x=1#y`), join(root, 'assets', 'app-1.js'));
  assert.equal(resolveAppAsset(root, `${APP_ORIGIN}/harness/`), join(root, 'index.html'));
  assert.equal(resolveAppAsset(root, `${APP_ORIGIN}/harness/media/a/`), join(root, 'media', 'a', 'index.html'));
  for (const url of [
    `${APP_ORIGIN}/harness/../secret`, `${APP_ORIGIN}/harness/%2e%2e/secret`, `${APP_ORIGIN}/harness/a%2f..%2f..%2fsecret`,
    `${APP_ORIGIN}/harness/a%5c..%5csecret`, `${APP_ORIGIN}/harness/a//b`, `${APP_ORIGIN}/harness/%00`, `${APP_ORIGIN}/harness/%zz`,
    `${APP_ORIGIN}/other/app.html`, 'tachiai://elsewhere/harness/app.html', 'tachiai://app:1/harness/app.html',
    'https://app/harness/app.html', 'not a url',
  ]) assert.equal(resolveAppAsset(root, url), undefined, url);
});

test('a provider frame origin serves only its frame pages and their files', () => {
  const abema = providerFrameOrigin('abema');
  assert.equal(abema, 'tachiai://abema');
  assert.equal(resolveAppAsset(root, `${abema}/harness/abema-app-player.html?mediaOrigin=x`), join(root, 'abema-app-player.html'));
  assert.equal(resolveAppAsset(root, `${abema}/harness/abema-app-worker-host.html`), join(root, 'abema-app-worker-host.html'));
  assert.equal(resolveAppAsset(root, `${abema}/harness/assets/app-1.js`), join(root, 'assets', 'app-1.js'));
  assert.equal(resolveAppAsset(root, `${abema}/harness/abema-app-runtime/application.js`), join(root, 'abema-app-runtime', 'application.js'));
  // The live player's rewind buffer runs on the shared core (#974).
  assert.equal(resolveAppAsset(root, `${abema}/harness/core/core.wasm`), join(root, 'core', 'core.wasm'));
  for (const url of [`${abema}/harness/app.html`, `${abema}/harness/`, `${abema}/harness/index.html`, `${abema}/harness/media/a/manifest.mpd`,
    `${abema}/harness/abema-provider-frame.html`, `${abema}/harness/assets`, `${abema}/harness/%2e%2e/secret`, `${abema}/harness/assets/%2e%2e/app.html`,
    'tachiai://abema:1/harness/abema-app-player.html', 'tachiai://u@abema/harness/abema-app-player.html', 'tachiai://twitch/harness/assets/app-1.js'])
    assert.equal(resolveAppAsset(root, url), undefined, url);
  assert.equal(providerFrameOf(`${abema}/harness/abema-app-player.html`), 'abema');
  assert.equal(providerFrameOf(APP_ENTRY), undefined);
  assert.ok(!isAppUrl(`${abema}/harness/abema-app-player.html`));
});

test('subframes navigate only to provider frame origins', () => {
  for (const url of ['about:blank', 'tachiai://abema/harness/abema-app-player.html'])
    assert.ok(frameNavigationAllowed(url), url);
  for (const url of [APP_ENTRY, 'https://abema.tv/', 'tachiai://elsewhere/harness/app.html', 'about:srcdoc', 'data:text/html,x', 'not a url'])
    assert.ok(!frameNavigationAllowed(url), url);
});

test('content types cover the built app and fixture media', () => {
  assert.equal(contentType('x.wasm'), 'application/wasm');
  assert.equal(contentType('x.JS'), 'text/javascript; charset=utf-8');
  assert.equal(contentType('manifest.mpd'), 'application/dash+xml');
  assert.equal(contentType('unknown.bin'), 'application/octet-stream');
});

test('the app origin is exact', () => {
  assert.ok(isAppUrl(APP_ENTRY));
  assert.ok(!isAppUrl('tachiai://app.evil/harness/app.html'));
  assert.ok(!isAppUrl('https://app/harness/app.html'));
});

test('Twitch media hosts are exact suffix matches on default-port https', () => {
  for (const url of ['https://usher.ttvnw.net/api/x.m3u8', 'https://video-edge-1.abc.ttvnw.net/v1/segment/1.ts',
    'https://ttvnw.net/x', 'https://static.twitchcdn.net/x', 'https://dgeft87wbj63p.cloudfront.net/x/index-dvr.m3u8',
    'https://d2vi6trrdongqn.cloudfront.net/x/chunked/0.ts'])
    assert.ok(isTwitchMediaUrl(url), url);
  for (const url of ['http://usher.ttvnw.net/x', 'https://usher.ttvnw.net:8443/x', 'https://evilttvnw.net/x',
    'https://ttvnw.net.evil.example/x', 'https://u:p@usher.ttvnw.net/x', 'https://usher.ttvnw.net/x#y',
    'https://other.cloudfront.net/x', 'https://x.d2vi6trrdongqn.cloudfront.net/x', 'http://d2vi6trrdongqn.cloudfront.net/x',
    'https://d2vi6trrdongqn.cloudfront.net.evil.example/x', 'https://gql.twitch.tv/gql', 'https://api.twitch.tv/helix/streams'])
    assert.ok(!isTwitchMediaUrl(url), url);
});

test('only GET/HEAD fetches from the app with one exact Origin are admitted', () => {
  const base = { url: 'https://usher.ttvnw.net/api/x.m3u8', method: 'GET', resourceType: 'xhr', requestHeaders: { Origin: APP_ORIGIN } };
  assert.ok(admitTwitchMedia(base));
  assert.ok(admitTwitchMedia({ ...base, method: 'HEAD', requestHeaders: { origin: APP_ORIGIN } }));
  assert.ok(!admitTwitchMedia({ ...base, method: 'POST' }));
  assert.ok(!admitTwitchMedia({ ...base, resourceType: 'media' }));
  assert.ok(!admitTwitchMedia({ ...base, requestHeaders: {} }));
  assert.ok(!admitTwitchMedia({ ...base, requestHeaders: { Origin: 'https://evil.example' } }));
  assert.ok(!admitTwitchMedia({ ...base, requestHeaders: { Origin: APP_ORIGIN, origin: APP_ORIGIN } }));
  assert.ok(!admitTwitchMedia({ ...base, url: 'https://gql.twitch.tv/gql' }));
});

test('header edits remove Origin and replace every CORS response header with exact grants', () => {
  assert.deepEqual(withoutOrigin({ Origin: APP_ORIGIN, Range: 'bytes=0-1', Accept: '*/*' }), { Range: 'bytes=0-1', Accept: '*/*' });
  assert.deepEqual(withAllowedOrigin({ 'access-control-allow-origin': ['*'], 'Access-Control-Allow-Credentials': ['true'], 'Content-Type': ['video/mp2t'] }),
    { 'Content-Type': ['video/mp2t'], 'Access-Control-Allow-Origin': [APP_ORIGIN] });
  assert.deepEqual(withAllowedOrigin({}, APP_ORIGIN, { rule: 'x', preflight: true, method: 'GET', headers: ['authorization'] }),
    { 'Access-Control-Allow-Origin': [APP_ORIGIN], 'Access-Control-Allow-Methods': ['GET'], 'Access-Control-Allow-Headers': ['authorization'] });
  // ABEMA's channels answer gzip; the catalog must see that to skip its
  // Content-Length check (#1180), and a 429's Retry-After (#1185). No other
  // rule exposes a header.
  const channels = admitCors({ url: 'https://api.abema.io/v1/channels', method: 'GET', resourceType: 'xhr', requestHeaders: { Origin: APP_ORIGIN } });
  assert.deepEqual(channels, { rule: 'abema-channels', preflight: false, method: 'GET', headers: [], exposed: ['content-encoding', 'retry-after'] });
  assert.deepEqual(withAllowedOrigin({ 'Content-Encoding': ['gzip'], 'Access-Control-Expose-Headers': ['x-private'] }, APP_ORIGIN, channels),
    { 'Content-Encoding': ['gzip'], 'Access-Control-Allow-Origin': [APP_ORIGIN], 'Access-Control-Expose-Headers': ['content-encoding, retry-after'] });
  assert.deepEqual(PROVIDER_CORS_RULES.filter(rule => rule.exposed).map(rule => rule.name), ['abema-channels']);
});

const request = (url, method = 'GET', headers = {}) =>
  ({ url, method, resourceType: 'xhr', requestHeaders: { Origin: APP_ORIGIN, ...headers } });
const preflight = (url, method, headers) => request(url, 'OPTIONS',
  { 'Access-Control-Request-Method': method, ...(headers ? { 'Access-Control-Request-Headers': headers } : {}) });
const ruleOf = value => admitCors(value)?.rule;

test('ABEMA setup and metadata requests are admitted only in their exact shapes', () => {
  const api = 'https://api.p-c3-e.abema-tv.com';
  assert.equal(ruleOf(request('https://abema.tv/api/auth/login/guest', 'POST')), 'abema-guest');
  assert.equal(ruleOf(request(`${api}/v1/users/USER_1-a`)), 'abema-profile');
  assert.equal(ruleOf(request(mediaToken)), 'abema-media-token');
  assert.equal(ruleOf(request(`${api}/v1/video/programs/394-72_s10_p8529`)), 'abema-program');
  assert.equal(ruleOf(request('https://streaming-api-cf.p-c2-x.abema-tv.com/v1/playbackResources/a:b.c~d-1')), 'abema-playback-resources');
  assert.equal(ruleOf(request('https://api.abema.io/v1/channels')), 'abema-channels');
  assert.equal(ruleOf(request(`${api}/v1/media/slots/slot-1_A?include=payperview`)), 'abema-slot');
  assert.equal(ruleOf(request('https://abema.tv/now-on-air/abema-news')), 'abema-region-page');
  assert.equal(ruleOf(request('https://ds-glb-linear-abematv.akamaized.net/region')), 'abema-region-cdn');
  assert.equal(ruleOf(request('https://ds-linear-abematv.akamaized.net/region')), 'abema-region-cdn');
  for (const value of [
    request(`${api}/v1/media/slots/slot-1`), request(`${api}/v1/media/slots/slot-1?include=payperview&x=1`),
    request(`${api}/v1/media/slots/slot-1?include=other`), request(`${api}/v1/media/slots/-x?include=payperview`),
    request(`${api}/v1/media/slots/a/b?include=payperview`), request(`${api}/v1/media/slots/a?include=payperview`, 'POST'),
    request('https://abema.tv/now-on-air/abema-anime'), request('https://abema.tv/now-on-air/abema-news?x=1'),
    request('https://abema.tv/now-on-air/abema-news', 'POST'), request('https://ds-glb-linear-abematv.akamaized.net/region?x=1'),
    request('https://ds-glb-linear-abematv.akamaized.net/other'), request('https://vod-abematv.akamaized.net/region'),
    request('https://ds-linear-abematv.akamaized.net/region', 'POST'),
    // Android's profile and media-token shapes (#1373): no query, email or
    // other ID characters, and only the fixed client fields in their order.
    request(`${api}/v1/users/USER_1-a/email`), request(`${api}/v1/users/USER.1`), request(`${api}/v1/users/USER_1-a?x=1`),
    request(`${api}/v1/media/token?osName=pc&appVersion=v1`), request(`${api}/v1/media/token`),
    request(`${mediaToken}&x=1`),
    request(mediaToken.replace('ja-JP', 'ja_JP')),
  ]) assert.equal(admitCors(value), undefined, `${value.method} ${value.url}`);
  // A saved series' episodes (#550): exactly the content-list queries the app builds.
  const list = `${api}/v1/contentlist`, contents = 'seasonId=S_s1&orderType=desc&limit=20&offset=20&includes=liveEvent%2Cslot&viewingTypes=1%2C3';
  // Android's series requests may also read oldest first.
  assert.equal(ruleOf(request(`${list}/episodeGroups/S_eg1/contents?${contents.replace('desc', 'asc')}`)), 'abema-contentlist-contents');
  assert.equal(ruleOf(request(`${list}/series/S?includes=liveEvent%2Cslot`)), 'abema-contentlist-series');
  assert.equal(ruleOf(request(`${list}/episodeGroups/S_eg1/sections?seasonId=S_s1&premiumUser=false`)), 'abema-contentlist-sections');
  assert.equal(ruleOf(request(`${list}/episodeGroups/S_eg1/contents?${contents}`)), 'abema-contentlist-contents');
  assert.equal(admitCors(preflight(`${list}/series/S?includes=liveEvent%2Cslot`, 'GET', 'authorization'))?.rule, 'abema-contentlist-series');
  for (const value of [
    request(`${list}/series/S`), request(`${list}/series/S?includes=liveEvent%2Cslot&x=1`), request(`${list}/series/-S?includes=liveEvent%2Cslot`),
    request(`${list}/series/S/x?includes=liveEvent%2Cslot`), request(`${list}/series/S?includes=liveEvent%2Cslot`, 'POST'),
    request(`${list}/episodeGroups/S_eg1/sections?seasonId=S_s1&premiumUser=true`), request(`${list}/episodeGroups/S_eg1/sections`),
    request(`${list}/episodeGroups/S_eg1/contents?${contents.replace('desc', 'newest')}`), request(`${list}/episodeGroups/S_eg1/contents?${contents}&x=1`),
    request(`${list}/episodeGroups/S_eg1/contents?${contents.replace('offset=20', 'offset=30')}`),
    request(`${list}/episodeGroups/S_eg1/contents?${contents.replace('offset=20', 'offset=10000')}`),
    request(`${list}/episodeGroups/S_eg1/contents?${contents.replace('1%2C3', '1%2C1')}`),
    request(`${list}/episodeGroups/S_eg1/contents?${contents.replace('limit=20', 'limit=200')}`), request(`${list}/episodeGroups/S_eg1/other?${contents}`),
    request(`${list}/episodeGroups/S_eg1/contents?${contents.replace('1%2C3', '1%2C3%2C4%2C5%2C6')}`),
  ]) assert.equal(admitCors(value), undefined, `${value.method} ${value.url}`);
  // Find streams' Schedule and ABEMA search (#946): exactly the requests the app builds.
  const search = `${api}/v1/search/modules`;
  assert.equal(ruleOf(request(`${api}/v1/timetable/dataSet`)), 'abema-timetable');
  assert.equal(admitCors(preflight(`${api}/v1/timetable/dataSet`, 'GET', 'authorization'))?.rule, 'abema-timetable');
  assert.equal(ruleOf(request(`${search}?query=%E5%A4%A7%E7%9B%B8%E6%92%B2+a&device=WEB_MOBILE&itemLimit=8`)), 'abema-search');
  assert.equal(ruleOf(request(`${search}/episode?query=sumo&device=WEB_MOBILE&limit=20&offset=40`)), 'abema-search');
  assert.equal(admitCors(preflight(`${search}?query=sumo&device=WEB_MOBILE&itemLimit=8`, 'GET', 'authorization'))?.rule, 'abema-search');
  for (const value of [
    request(`${api}/v1/timetable/dataSet?x=1`), request(`${api}/v1/timetable/dataSet`, 'POST'), request(`${api}/v1/timetable/other`),
    request(`${search}?query=sumo&device=WEB_MOBILE&itemLimit=8&x=1`), request(`${search}?query=a%20b&device=WEB_MOBILE&itemLimit=8`),
    request(`${search}?query=&device=WEB_MOBILE&itemLimit=8`), request(`${search}?query=sumo&device=WEB&itemLimit=8`),
    request(`${search}/spot?query=sumo&device=WEB_MOBILE&limit=20&offset=0`), request(`${search}/episode?query=sumo&device=WEB_MOBILE&limit=20&offset=30`),
    request(`${search}/episode?query=sumo&device=WEB_MOBILE&limit=20&offset=10000`), request(`${search}?query=sumo&device=WEB_MOBILE&itemLimit=8`, 'POST'),
  ]) assert.equal(admitCors(value), undefined, `${value.method} ${value.url}`);
  for (const value of [
    request('https://abema.tv/api/auth/login/guest'), request('https://abema.tv/api/auth/login/guest?x=1', 'POST'),
    request('https://abema.tv/api/auth/login/other', 'POST'), request(`${api}/v1/users/a/b`), request(`${api}/v1/users/a?x=1`),
    request(`${api}/v1/users/a`, 'POST'), request(`${api}/v1/media/tokens`), request(`${api}/v1/video/programs/-x`),
    request('https://streaming-api-cf.p-c2-x.abema-tv.com/v1/playbackResources/..'), request('https://api.abema.io/v1/channels/x'),
    request('https://license.p-c3-e.abema-tv.com/abematv-dash', 'POST'), request('https://abema.tv:444/api/auth/login/guest', 'POST'),
    { ...request(`${api}/v1/users/a`), resourceType: 'mainFrame' }, request(`${api}/v1/users/a`, 'GET', { Origin: 'https://abema.tv' }),
  ]) assert.equal(admitCors(value), undefined, `${value.method} ${value.url}`);
});

test('preflights are admitted only for a rule method and its listed headers', () => {
  const api = 'https://api.p-c3-e.abema-tv.com';
  assert.deepEqual(admitCors(preflight('https://abema.tv/api/auth/login/guest', 'POST', 'content-type')),
    { rule: 'abema-guest', preflight: true, method: 'POST', headers: ['content-type'] });
  assert.deepEqual(admitCors(preflight(mediaToken, 'GET', 'Authorization')),
    { rule: 'abema-media-token', preflight: true, method: 'GET', headers: ['authorization'] });
  assert.deepEqual(admitCors(preflight(`${api}/v1/media/slots/s1?include=payperview`, 'GET', 'authorization')),
    { rule: 'abema-slot', preflight: true, method: 'GET', headers: ['authorization'] });
  for (const value of [
    preflight('https://abema.tv/api/auth/login/guest', 'PUT', 'content-type'),
    preflight(`${api}/v1/users/a`, 'GET', 'authorization, x-extra'),
    preflight('https://abema.tv/now-on-air/abema-news', 'GET', 'authorization'),
    preflight('https://usher.ttvnw.net/api/x.m3u8', 'GET', 'authorization'),
    request(`${api}/v1/users/a`, 'OPTIONS'),
  ]) assert.equal(admitCors(value), undefined, JSON.stringify(value.requestHeaders));
});

// ABEMA's license exchange runs in the player frame, whose origin the license
// server refuses (#1256). Only that frame's JSON POST and its preflight pass.
test('the ABEMA license POST is admitted only from the ABEMA frame origin, and grants only that origin', () => {
  const frame = providerFrameOrigin('abema');
  const from = (origin, value) => ({ ...value, requestHeaders: { ...value.requestHeaders, Origin: origin } });
  const license = 'https://license.p-c3-e.abema-tv.com/abematv-dash';
  // Live channel and slot (abema-app-live.ts), replay program, and a replay
  // template's optional keys (abema-app-replay.ts), by the shared core's
  // license rule (#1373).
  const live = `${license}?t=TOKEN&cid=abema-news&ct=channel`;
  for (const url of [live, `${license}?t=TOKEN&cid=slot-1_A&ct=slot`, `${license}?t=TOKEN&ct=program&cid=394-72_s10_p8529`,
    `${license}?t=TOKEN&ct=program&cid=394-72_s10_p8529&tt=a&tk=b&dt=web_android`]) {
    assert.deepEqual(admitCors(from(frame, request(url, 'POST', { 'Content-Type': 'application/json' }))),
      { rule: 'abema-license', preflight: false, method: 'POST', headers: [], origin: frame }, url);
    assert.deepEqual(admitCors(from(frame, preflight(url, 'POST', 'content-type'))),
      { rule: 'abema-license', preflight: true, method: 'POST', headers: ['content-type'], origin: frame }, url);
  }
  // The response grants the frame origin alone, never the app's, and exposes
  // nothing beyond the safelisted headers (Content-Type, Content-Length).
  assert.deepEqual(withAllowedOrigin({ 'Access-Control-Allow-Origin': ['https://abema.tv'] }, APP_ORIGIN,
    admitCors(from(frame, preflight(live, 'POST', 'content-type')))),
  { 'Access-Control-Allow-Origin': [frame], 'Access-Control-Allow-Methods': ['POST'], 'Access-Control-Allow-Headers': ['content-type'] });
  assert.deepEqual(withAllowedOrigin({ 'Content-Type': ['application/json'], 'Access-Control-Allow-Origin': ['*'],
    'Access-Control-Expose-Headers': ['x-private'] }, APP_ORIGIN, admitCors(from(frame, request(live, 'POST')))),
  { 'Content-Type': ['application/json'], 'Access-Control-Allow-Origin': [frame] });
  // The app origin and every other origin are refused, as are a missing or
  // repeated Origin.
  for (const origin of [APP_ORIGIN, 'https://abema.tv', 'tachiai://twitch', 'tachiai://abema:1', 'tachiai://Abema', 'null',
    'http://abema.localhost:4201', 'http://127.0.0.1:4201']) {
    assert.equal(admitCors(from(origin, request(live, 'POST'))), undefined, origin);
    assert.equal(admitCors(from(origin, preflight(live, 'POST', 'content-type'))), undefined, origin);
  }
  assert.equal(admitCors({ ...request(live, 'POST'), requestHeaders: {} }), undefined);
  assert.equal(admitCors({ ...request(live, 'POST'), requestHeaders: { Origin: frame, origin: frame } }), undefined);
  // Other paths, hosts, queries, methods, headers and resource types.
  for (const url of [license, `${license}/program/394-72_s10_p8529?t=TOKEN&ct=program&cid=x`,
    'https://license.p-c3-e.abema-tv.com/widevine?t=TOKEN&cid=abema-news&ct=channel',
    'https://license.p-c3-e.abema-tv.com/playready?t=TOKEN&cid=abema-news&ct=channel',
    'https://license.p-c3-e.abema-tv.com/abematv-dash/?t=TOKEN&cid=abema-news&ct=channel',
    'https://license.p-c3-e.abema-tv.com/abematv-hls?t=TOKEN&cid=abema-news&ct=channel',
    'http://license.p-c3-e.abema-tv.com/abematv-dash?t=TOKEN&cid=abema-news&ct=channel',
    'https://license.p-c3-e.abema-tv.com:444/abematv-dash?t=TOKEN&cid=abema-news&ct=channel',
    'https://license.p-c3-e.abema-tv.com.example/abematv-dash?t=TOKEN&cid=abema-news&ct=channel',
    'https://api.p-c3-e.abema-tv.com/abematv-dash?t=TOKEN&cid=abema-news&ct=channel',
    `${live}#x`, `${license}?cid=abema-news&ct=channel`, `${license}?t=&cid=abema-news&ct=channel`,
    `${license}?t=TOKEN&cid=abema-news`, `${license}?t=TOKEN&cid=abema-news&ct=other`, `${license}?t=TOKEN&ct=channel`,
    `${license}?t=TOKEN&cid=-x&ct=channel`, `${license}?t=TOKEN&cid=a%2Fb&ct=channel`, `${live}&t=OTHER`, `${live}&x=1`,
    // Android's rule (#1373): dt names only its runtime, a channel or slot
    // names nothing else, and no value carries a control character.
    `${license}?t=TOKEN&ct=program&cid=394-72_s10_p8529&dt=c`, `${live}&tt=a`, `${license}?t=TOKEN&cid=slot-1_A&ct=slot&dt=web_android`,
    `${license}?t=TO%0AKEN&ct=program&cid=394-72_s10_p8529`, `${license}?t=${'a'.repeat(4096)}&ct=program&cid=394-72_s10_p8529`]) {
    assert.equal(admitCors(from(frame, request(url, 'POST'))), undefined, url);
    assert.equal(admitCors(from(frame, preflight(url, 'POST', 'content-type'))), undefined, url);
  }
  for (const value of [request(live), request(live, 'PUT'), request(live, 'HEAD'), preflight(live, 'GET'), preflight(live, 'PUT', 'content-type'),
    preflight(live, 'POST', 'content-type, authorization'), preflight(live, 'POST', 'x-extra'), request(live, 'OPTIONS'),
    { ...request(live, 'POST'), resourceType: 'media' }]) assert.equal(admitCors(from(frame, value)), undefined, JSON.stringify(value));
  // The frame origin gets no other rule: ABEMA setup and Twitch media stay app-only.
  for (const url of ['https://api.p-c3-e.abema-tv.com/v1/video/programs/394-72_s10_p8529', 'https://api.abema.io/v1/channels',
    'https://usher.ttvnw.net/api/x.m3u8']) assert.equal(admitCors(from(frame, request(url))), undefined, url);
  assert.ok(corsUrlPatterns(PROVIDER_CORS_RULES).includes(`${license}*`));
});

test('filter patterns cover every rule', () => {
  const patterns = corsUrlPatterns(PROVIDER_CORS_RULES);
  assert.ok(patterns.includes('https://*.ttvnw.net/*'));
  assert.ok(patterns.includes('https://abema.tv/api/auth/login/guest'));
  for (const pattern of ['https://api.p-c3-e.abema-tv.com/v1/media/slots/*', 'https://abema.tv/now-on-air/abema-news',
    'https://ds-glb-linear-abematv.akamaized.net/region', 'https://ds-linear-abematv.akamaized.net/region']) assert.ok(patterns.includes(pattern), pattern);
  assert.equal(new Set(patterns).size, patterns.length);
});

// The rule is the shared core's (external_open_allowed); its vector holds
// the cases, and the web harness compares them with the browser's URL.
test('external opens are limited to https provider pages', () => {
  const core = loadCore();
  assert.ok(externalOpenAllowed(core, 'https://www.twitch.tv/activate?device-code=ABCD1234'));
  assert.ok(externalOpenAllowed(core, 'https://abema.tv/video/episode/x'));
  assert.ok(externalOpenAllowed(core, 'https://account.protonvpn.com/downloads'));
  assert.ok(externalOpenAllowed(core, 'https://windscribe.com/myaccount#configgenerator-wireguard'));
  for (const url of ['http://www.twitch.tv/activate', 'https://www.twitch.tv.evil.example/', 'https://u@www.twitch.tv/',
    'https://www.twitch.tv:444/', 'file:///etc/passwd', 'javascript:alert(1)', 'https://example.com/',
    'http://windscribe.com/myaccount', 'https://windscribe.com.evil.example/', 'https://evilwindscribe.com/',
    'https://protonvpn.com.evil.example/', 'https://u@account.protonvpn.com/'])
    assert.ok(!externalOpenAllowed(core, url), url);
});

// The route settings' setup links (the shared core's route_setup_url) open
// in a new window, which the desktop allows only for these hosts: an
// unlisted one would do nothing (#877).
test('every route setup link opens in the browser', () => {
  const core = loadCore();
  for (const service of ['proton', 'windscribe']) assert.ok(externalOpenAllowed(core, core.routeSetupUrl(service)), service);
});

test('the app gets fullscreen, media keys and clipboard writes; provider frames get media keys by the core\'s rule', () => {
  const core = loadCore();
  assert.ok(permissionAllowed(core, 'fullscreen', APP_ENTRY));
  assert.ok(permissionAllowed(core, 'mediaKeySystem', APP_ORIGIN));
  // The Status panel's Copy button (#908); reading the clipboard stays refused.
  assert.ok(permissionAllowed(core, 'clipboard-sanitized-write', APP_ENTRY));
  assert.ok(permissionAllowed(core, 'clipboard-sanitized-write', APP_ORIGIN));
  for (const [permission, url] of [['media', APP_ENTRY], ['notifications', APP_ENTRY], ['geolocation', APP_ENTRY],
    ['clipboard-read', APP_ENTRY], ['clipboard-sanitized-write', 'tachiai://abema/harness/abema-app-player.html'],
    ['clipboard-sanitized-write', 'https://www.twitch.tv/'], ['clipboard-sanitized-write', undefined],
    ['fullscreen', 'https://www.twitch.tv/'], ['mediaKeySystem', undefined], ['mediaKeySystem', 'https://abema.tv/'],
    ['fullscreen', 'tachiai://abema/harness/abema-app-player.html'], ['media', 'tachiai://abema/harness/abema-app-player.html'],
    ['mediaKeySystem', 'tachiai://elsewhere/harness/abema-app-player.html']])
    assert.ok(!permissionAllowed(core, permission, url), `${permission} ${url}`);
  // A provider frame may use media keys and nothing else (Android's rule).
  assert.ok(permissionAllowed(core, 'mediaKeySystem', 'tachiai://abema/harness/abema-app-player.html'));
  assert.ok(permissionAllowed(core, 'mediaKeySystem', providerFrameOrigin('abema')));
});

// #1279: ABEMA's player frame reads its media's error statuses, as Android's
// player does, so its media requests are admitted from that frame's origin
// only, on the CDN family the frame accepts, and granted to that origin.
test('ABEMA media is admitted only from ABEMA\'s frame origin and granted to it', () => {
  const frame = providerFrameOrigin('abema');
  const media = (url, method = 'GET', origin = frame) => ({ url, method, resourceType: 'xhr', requestHeaders: { Origin: origin } });
  const admitted = { rule: 'abema-media', preflight: false, method: 'GET', headers: [], origin: frame };
  for (const url of ['https://vod-abematv.akamaized.net/program/OWNED/manifest.mpd', 'https://linear-abematv.akamaized.net/channel/x/1080/0.m4s',
    'https://ds-vod-abematv.akamaized.net/program/OWNED/video/1080/00001.m4s?x=1'])
    assert.deepEqual(admitCors(media(url)), admitted, url);
  assert.equal(admitCors(media('https://vod-abematv.akamaized.net/a.m4s', 'HEAD'))?.rule, 'abema-media');
  for (const value of [
    media('https://vod-abematv.akamaized.net/a.m4s', 'POST'), media('https://vod-abematv.akamaized.net/a.m4s', 'GET', APP_ORIGIN),
    media('https://vod-abematv.akamaized.net/a.m4s', 'GET', 'https://abema.tv'), media('https://example.akamaized.net/a.m4s'),
    media('https://vod-abematv.akamaized.net.example/a.m4s'), media('http://vod-abematv.akamaized.net/a.m4s'),
    media('https://vod-abematv.akamaized.net:444/a.m4s'), media('https://license.p-c3-e.abema-tv.com/abematv-dash', 'POST'),
    media('https://ds-glb-linear-abematv.akamaized.net/region', 'GET', 'tachiai://twitch'),
    { ...media('https://vod-abematv.akamaized.net/a.m4s'), resourceType: 'media' },
  ]) assert.equal(admitCors(value), undefined, `${value.requestHeaders.Origin} ${value.method} ${value.url}`);
  // The region CDN's /region is still the app's own request.
  assert.equal(ruleOf(request('https://ds-glb-linear-abematv.akamaized.net/region')), 'abema-region-cdn');
  assert.deepEqual(admitCors({ ...preflight('https://vod-abematv.akamaized.net/a.m4s', 'GET'), requestHeaders: { Origin: frame,
    'Access-Control-Request-Method': 'GET' } }), { rule: 'abema-media', preflight: true, method: 'GET', headers: [], origin: frame });
  assert.deepEqual(corsUrlPatterns([abemaMediaRule(CORE)]), ['https://*.akamaized.net/*']);
});

test('an ABEMA timeline sprite is admitted for the scrub preview only in the core\'s sheet shape (#673)', () => {
  const sheet = 'https://image.p-c2-x.abema-tv.com/media/programs/000-00_s10_p0001/1/timeline/1200.png?width=1280&quality=50';
  assert.deepEqual(admitCors(request(sheet)), { rule: 'abema-timeline-sprite', preflight: false, method: 'GET', headers: [] });
  assert.equal(ruleOf(request('https://image.p-c2-x.abema-tv.com/media/slots/SLOT_1/rec-2/timeline/0.png?width=1280&quality=50')),
    'abema-timeline-sprite');
  for (const value of [
    request(sheet, 'POST'), request(sheet.replace('?width=1280&quality=50', '')), request(sheet.replace('1200.png', '10.png')),
    request('https://image.p-c2-x.abema-tv.com/image/programs/000-00_s10_p0001/thumb001.png?width=1280&quality=50'),
    request(sheet.replace('https://', 'http://')), request(sheet.replace('abema-tv.com', 'abema-tv.com:444')),
    { ...request(sheet), resourceType: 'image' },
  ]) assert.equal(admitCors(value), undefined, `${value.method} ${value.url}`);
  assert.equal(ruleOf(preflight(sheet, 'GET', 'authorization')), undefined);
});

// A Twitch video's seek-preview storyboard and sheets (#673) are on replay
// storage's hosts, which the media rule already relieves; the viewer reads
// only its own video's (twitch_storyboard_sprite_allowed).
test('a Twitch storyboard and its sheets are relieved by the media rule (#673)', () => {
  const directory = 'https://d1m7jfoe9zdc1j.cloudfront.net/0a1b2c3d4e_owned_123_456/storyboards/';
  for (const name of ['2080217716-info.json', '2080217716-high-0.jpg', '2080217716-low-12.jpg'])
    assert.equal(ruleOf(request(directory + name)), 'twitch-media', name);
  assert.equal(ruleOf(request(directory + '2080217716-info.json', 'POST')), undefined);
});

test('a listed broadcast\'s catch-up manifest is admitted for its replay length only in the core\'s slot shape (#672)', () => {
  const manifest = 'https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd', query = '?t=OWNED_TOKEN&enc=clear&dt=pc_unknown&ut=1&ccf=0';
  assert.deepEqual(admitCors(request(manifest + query)), { rule: 'abema-replay-length-manifest', preflight: false, method: 'GET', headers: [] });
  assert.equal(ruleOf(request(`${manifest}${query}&sw=0`)), 'abema-replay-length-manifest');
  for (const value of [
    request(manifest), request(manifest + query, 'POST'), request(`${manifest}${query}&x=1`), request(manifest + query.replace('enc=clear', 'enc=drm')),
    request(manifest + query.replace('ccf=0', 'ccf=1')), request('https://vod-abematv.akamaized.net/slot/SLOT_1/1080/00001.m4s' + query),
    request('https://example.akamaized.net/slot/SLOT_1/playlist.mpd' + query), request('http://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd' + query),
  ]) assert.equal(admitCors(value), undefined, `${value.method} ${value.url}`);
  // A preflight asks for no headers; the frame's media rule is unchanged.
  assert.equal(ruleOf(preflight(manifest + query, 'GET')), 'abema-replay-length-manifest');
  assert.equal(ruleOf(preflight(manifest + query, 'GET', 'authorization')), undefined);
});
