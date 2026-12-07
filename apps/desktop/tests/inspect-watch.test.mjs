// The inspection watcher's redaction (#1207): what it prints keeps method,
// host, path, status and error codes, never a secret-shaped value, header,
// cookie, query or body.
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeArgument, formatEvent, redactText, redactUrl } from '../scripts/inspect-watch.mjs';

// Built from parts, so secret scanners do not take the fixtures for real ones.
const JWT = [{ alg: 'HS256' }, { sub: 'inspection-test' }].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).concat('c2lnbmF0dXJl0123x').join('.');
const OPAQUE = ['q7Rk2Vx9Lm4P', 'z8Wn3Jt6Hb1Y', 'c5Fd0Gs7Ka2Q'].join('');
const SECRETS = [JWT, OPAQUE, 's3cr3t-sig', 'hunter2', 'abc123cookie', 'device-code-XYZ', 'user@example.com:pw'];
const clean = text => { for (const secret of SECRETS) assert.ok(!text.includes(secret), `${secret} in ${text}`); return text; };

test('a URL keeps its scheme, host and path only', () => {
  assert.equal(redactUrl('https://api.p-c3-e.abema-tv.com/v1/media/token?osName=pc&osVersion=1&appId=x&token=hunter2#f'),
    'https://api.p-c3-e.abema-tv.com/v1/media/token');
  assert.equal(redactUrl(`https://user%40example.com:pw@abema.tv/api/auth/login/guest?t=${JWT}`), 'https://abema.tv/api/auth/login/guest');
  assert.equal(redactUrl('tachiai://app/harness/assets/app-1a2b3c4d.js?x=1'), 'tachiai://app/harness/assets/app-1a2b3c4d.js');
  assert.equal(redactUrl('tachiai://app/harness/assets/abema-app-runtime-1a2b3c4d5e6f7a8b9c.js'),
    'tachiai://app/harness/assets/abema-app-runtime-1a2b3c4d5e6f7a8b9c.js');
  assert.equal(redactUrl(`https://video-weaver.tyo05.hls.ttvnw.net/v1/segment/${OPAQUE}.ts?x=1`),
    'https://video-weaver.tyo05.hls.ttvnw.net/v1/segment/[redacted].ts');
  assert.equal(redactUrl(`https://example.test/a/${JWT}/b`), 'https://example.test/a/[redacted]/b');
  assert.equal(redactUrl('https://usher.ttvnw.net/api/channel/hls/midnightsumo.m3u8?sig=s3cr3t-sig&token=abc123cookie'),
    'https://usher.ttvnw.net/api/channel/hls/midnightsumo.m3u8');
  assert.equal(redactUrl('https://api.p-c3-e.abema-tv.com/v1/video/programs/394-72_s10_p8529'),
    'https://api.p-c3-e.abema-tv.com/v1/video/programs/394-72_s10_p8529');
  assert.equal(redactUrl('data:application/octet-stream;base64,AAAA'), 'data:[redacted]');
  assert.equal(redactUrl('blob:tachiai://app/0b6b0d5e-1c43-4c7b-9a5a-6f7e1b5c2d3e'), 'blob:[redacted]');
  assert.equal(redactUrl('not a url'), '[url]');
});

test('console text loses queries, authorization, secret fields and token-shaped runs', () => {
  const text = clean(redactText([
    'GET https://abema.tv/api?token=hunter2 failed',
    `Authorization: Bearer ${JWT}`,
    'Cookie: session=abc123cookie; other=1',
    '{"access_token":"hunter2","refresh_token": "s3cr3t-sig","device_code":"device-code-XYZ","status":403}',
    `password=hunter2&grant=${OPAQUE}`,
    `bare ${OPAQUE} and ${JWT}`,
    'at load (tachiai://app/harness/assets/app-1a2b3c4d.js:1:20)',
  ].join('\n')));
  assert.match(text, /GET https:\/\/abema\.tv\/api failed/);
  assert.match(text, /Authorization: \[redacted\]/);
  assert.equal(redactText('sent Bearer abc.def-ghi'), 'sent Bearer [redacted]');
  assert.match(text, /"status":403/);
  assert.match(text, /tachiai:\/\/app\/harness\/assets\/app-1a2b3c4d\.js:1:20/);
  assert.ok(redactText('x'.repeat(5000)).length <= 601);
});

test('console arguments print values, never object previews', () => {
  assert.equal(describeArgument({ type: 'string', value: 'token=hunter2' }), 'token=[redacted]');
  assert.equal(describeArgument({ type: 'number', value: 3 }), '3');
  assert.equal(describeArgument({ type: 'object', className: 'Object', preview: { properties: [{ name: 'token', value: 'hunter2' }] } }), '[object Object]');
  clean(describeArgument({ type: 'object', subtype: 'error', description: `Error: refused ${JWT}\n    at f (https://abema.tv/a.js?k=hunter2:1:2)` }));
});

test('network events print method, URL, status and error codes only', () => {
  const requests = new Map();
  const request = {
    requestId: '1', type: 'Fetch',
    request: { method: 'POST', url: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=hunter2', headers: { Authorization: `Bearer ${JWT}`, Cookie: 'abc123cookie' },
      postData: 'CAESlicense-challenge', postDataEntries: [{ bytes: 'CAESlicense-challenge' }], hasPostData: true },
  };
  assert.equal(formatEvent('Network.requestWillBeSent', request, requests), undefined);
  const response = { requestId: '1', response: { url: request.request.url, status: 200, headers: { 'set-cookie': 'abc123cookie' }, mimeType: 'application/octet-stream' } };
  const line = clean(formatEvent('Network.responseReceived', response, requests));
  assert.equal(line, 'POST https://license.p-c3-e.abema-tv.com/abematv-dash -> 200');
  assert.ok(!line.includes('license-challenge'));
  assert.equal(formatEvent('Network.loadingFinished', { requestId: '1' }, requests), undefined);
  formatEvent('Network.requestWillBeSent', { requestId: '2', request: { method: 'GET', url: 'https://api.p-c3-e.abema-tv.com/v1/video/programs/x?k=hunter2' } }, requests);
  assert.equal(formatEvent('Network.loadingFailed', { requestId: '2', errorText: 'net::ERR_FAILED', corsErrorStatus: { corsError: 'MissingAllowOriginHeader' } }, requests),
    'GET https://api.p-c3-e.abema-tv.com/v1/video/programs/x -> failed net::ERR_FAILED MissingAllowOriginHeader');
  assert.equal(clean(formatEvent('Network.requestWillBeSent', { requestId: '3', request: { method: 'GET', url: 'https://b.test/next?x=hunter2' },
    redirectResponse: { url: 'https://a.test/start?x=s3cr3t-sig', status: 302, headers: { location: 'https://b.test/next?x=hunter2' } } }, requests)),
  'GET https://a.test/start -> 302');
  for (const method of ['Network.requestWillBeSentExtraInfo', 'Network.responseReceivedExtraInfo', 'Network.dataReceived', 'Network.webSocketFrameReceived'])
    assert.equal(formatEvent(method, { requestId: '1', headers: { cookie: 'abc123cookie' }, response: { payloadData: 'hunter2' } }, requests), undefined, method);
});

test('console and log events are redacted', () => {
  clean(formatEvent('Runtime.consoleAPICalled', { type: 'log', args: [{ type: 'string', value: `token ${JWT}` }, { type: 'string', value: 'https://a.test/?sig=s3cr3t-sig' }] }));
  clean(formatEvent('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', url: 'https://a.test/a.js?k=hunter2', lineNumber: 0,
    exception: { description: `Error: ${OPAQUE}` } } }));
  assert.equal(formatEvent('Log.entryAdded', { entry: { level: 'error', source: 'network', text: 'Failed to load resource: net::ERR_FAILED',
    url: 'https://abema.tv/x?token=hunter2' } }), 'log.error network: Failed to load resource: net::ERR_FAILED (https://abema.tv/x)');
});
