import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import {
  APP_ENTRY, APP_ORIGIN, admitTwitchMedia, contentType, externalOpenAllowed, isAppUrl, isTwitchMediaUrl,
  permissionAllowed, resolveAppAsset, withAllowedOrigin, withoutOrigin,
} from '../dist/policy.js';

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
    'https://ttvnw.net/x', 'https://static.twitchcdn.net/x', 'https://dgeft87wbj63p.cloudfront.net/x/index-dvr.m3u8'])
    assert.ok(isTwitchMediaUrl(url), url);
  for (const url of ['http://usher.ttvnw.net/x', 'https://usher.ttvnw.net:8443/x', 'https://evilttvnw.net/x',
    'https://ttvnw.net.evil.example/x', 'https://u:p@usher.ttvnw.net/x', 'https://usher.ttvnw.net/x#y',
    'https://other.cloudfront.net/x', 'https://gql.twitch.tv/gql', 'https://api.twitch.tv/helix/streams'])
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

test('header edits remove Origin and set one exact allow-origin', () => {
  assert.deepEqual(withoutOrigin({ Origin: APP_ORIGIN, Range: 'bytes=0-1', Accept: '*/*' }), { Range: 'bytes=0-1', Accept: '*/*' });
  assert.deepEqual(withAllowedOrigin({ 'access-control-allow-origin': ['*'], 'Content-Type': ['video/mp2t'] }),
    { 'Content-Type': ['video/mp2t'], 'Access-Control-Allow-Origin': [APP_ORIGIN] });
});

test('external opens are limited to https provider pages', () => {
  assert.ok(externalOpenAllowed('https://www.twitch.tv/activate?device-code=ABCD1234'));
  assert.ok(externalOpenAllowed('https://abema.tv/video/episode/x'));
  for (const url of ['http://www.twitch.tv/activate', 'https://www.twitch.tv.evil.example/', 'https://u@www.twitch.tv/',
    'https://www.twitch.tv:444/', 'file:///etc/passwd', 'javascript:alert(1)', 'https://example.com/'])
    assert.ok(!externalOpenAllowed(url), url);
});

test('only fullscreen and media keys are granted, and only to the app', () => {
  assert.ok(permissionAllowed('fullscreen', APP_ENTRY));
  assert.ok(permissionAllowed('mediaKeySystem', APP_ORIGIN));
  for (const [permission, url] of [['media', APP_ENTRY], ['notifications', APP_ENTRY], ['geolocation', APP_ENTRY],
    ['fullscreen', 'https://www.twitch.tv/'], ['mediaKeySystem', undefined]])
    assert.ok(!permissionAllowed(permission, url), `${permission} ${url}`);
});
