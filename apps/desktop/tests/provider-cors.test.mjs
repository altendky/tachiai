import assert from 'node:assert/strict';
import test from 'node:test';
import { APP_ORIGIN, PROVIDER_CORS_RULES, admitCors, corsUrlPatterns } from '../dist/policy.js';
import { installProviderCors } from '../dist/provider-cors.js';

// A session stand-in that keeps the installer's listeners so a test can play
// one request through them: its headers, then its response headers.
function fakeSession() {
  const listeners = {};
  const webRequest = Object.fromEntries(['onBeforeSendHeaders', 'onHeadersReceived', 'onCompleted', 'onErrorOccurred']
    .map(name => [name, (...args) => { listeners[name] = args.at(-1); }]));
  let id = 0;
  const call = (name, details) => new Promise(resolve => listeners[name](details, resolve));
  return {
    session: { webRequest },
    async request(url, { method = 'GET', headers = { Origin: APP_ORIGIN, Authorization: 'Bearer owned' }, statusCode = 200,
      responseHeaders = { 'Content-Type': ['application/json'] } } = {}) {
      const details = { id: ++id, url, method, resourceType: 'xhr' };
      const sent = await call('onBeforeSendHeaders', { ...details, requestHeaders: headers });
      const received = await call('onHeadersReceived', { ...details, statusCode, responseHeaders });
      listeners.onCompleted(details);
      return { sent, received };
    },
  };
}

const install = () => {
  const fake = fakeSession();
  installProviderCors(fake.session, APP_ORIGIN, corsUrlPatterns(PROVIDER_CORS_RULES), request => admitCors(request));
  return fake;
};
const PROGRAM = 'https://api.p-c3-e.abema-tv.com/v1/video/programs/OWNED-1_s1_p1';
const CHANNELS = 'https://api.abema.io/v1/channels';

test('an admitted request\'s error status is granted to the app origin, as its success is (#1185)', async () => {
  const fake = install();
  for (const statusCode of [200, 403, 404, 429, 500, 503]) {
    const { sent, received } = await fake.request(PROGRAM, { statusCode,
      responseHeaders: { 'Content-Type': ['application/json'], 'Access-Control-Allow-Origin': ['https://abema.tv'] } });
    assert.deepEqual(sent, { requestHeaders: { Authorization: 'Bearer owned' } }, String(statusCode));
    // Only the exact app origin; the provider's own grant is replaced and no
    // header is exposed beyond the rule's.
    assert.deepEqual(received, { responseHeaders: { 'Content-Type': ['application/json'], 'Access-Control-Allow-Origin': [APP_ORIGIN] } },
      String(statusCode));
  }
});

test('an error status exposes only the rule\'s headers', async () => {
  const fake = install();
  const { received } = await fake.request(CHANNELS, { headers: { Origin: APP_ORIGIN }, statusCode: 429,
    responseHeaders: { 'Content-Encoding': ['gzip'], 'Retry-After': ['120'] } });
  assert.deepEqual(received, { responseHeaders: { 'Content-Encoding': ['gzip'], 'Retry-After': ['120'],
    'Access-Control-Allow-Origin': [APP_ORIGIN], 'Access-Control-Expose-Headers': ['content-encoding, retry-after'] } });
});

test('a request outside the rules gets no grant at any status', async () => {
  const fake = install();
  const cases = [
    ['https://api.p-c3-e.abema-tv.com/v1/video/programs/OWNED-1/extra', {}],
    [PROGRAM, { headers: { Origin: 'https://example.invalid', Authorization: 'Bearer owned' } }],
    [PROGRAM, { headers: { Authorization: 'Bearer owned' } }],
    [PROGRAM, { method: 'POST' }],
  ];
  for (const [url, options] of cases) for (const statusCode of [200, 404]) {
    const { sent, received } = await fake.request(url, { ...options, statusCode });
    assert.deepEqual(sent, {}, url);
    assert.deepEqual(received, {}, url);
  }
});

test('an admitted preflight is still answered as allowed whatever the server says', async () => {
  const fake = install();
  const headers = { Origin: APP_ORIGIN, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' };
  for (const statusCode of [204, 404]) {
    const { received } = await fake.request(PROGRAM, { method: 'OPTIONS', headers, statusCode, responseHeaders: {} });
    assert.deepEqual(received, { responseHeaders: { 'Access-Control-Allow-Origin': [APP_ORIGIN], 'Access-Control-Allow-Methods': ['GET'],
      'Access-Control-Allow-Headers': ['authorization'] }, ...(statusCode === 204 ? {} : { statusLine: 'HTTP/1.1 204 No Content' }) });
  }
});
