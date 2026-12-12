// Owned loopback HTTP fixtures invoke the production plugin factory directly.
// Production installation remains HTTPS-only. No interception or TLS override.
import { test, expect } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { TWITCH_PROOF_CLIENT, TWITCH_PROOF_SCOPE } from './twitch-policy';

async function listen(server: Server): Promise<string> {
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Fixture server unavailable');
  return 'http://127.0.0.1:' + address.port;
}
async function close(server: Server) { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { for (const name of ['log', 'warn', 'info', 'debug', 'error', 'assert']) (console as any)[name] = () => {}; });
  await page.goto('./');
});

test('actual Fetch refusal, readable HTTP and pre-fetch policy have distinct closed diagnostics', async ({ page, context }) => {
  const hits: Record<string, number> = {}; let cookies = false;
  const server = createServer((request, response) => {
    const path = request.url ?? 'unknown'; hits[path] = (hits[path] ?? 0) + 1;
    if (request.headers.cookie) cookies = true;
    if (path !== '/cors') response.setHeader('Access-Control-Allow-Origin', '*');
    if (path === '/redirect') { response.writeHead(302, { Location: '/forbidden' }); response.end(); }
    else if (path === '/status') { response.writeHead(403); response.end('synthetic private refusal'); }
    else { response.writeHead(200, { 'Set-Cookie': 'synthetic=ignored; Path=/' }); response.end('#EXTM3U\n# owned fixture'); }
  });
  const origin = await listen(server);
  const unused = createServer(); const closedOrigin = await listen(unused); await close(unused);
  try {
    await context.addCookies([{ url: origin, name: 'ambient', value: 'synthetic' }]);
    const observed = await page.evaluate(async ({ origin, closedOrigin }) => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const results = [];
      for (const path of ['/good', '/cors', '/redirect', '/status', '/policy', '/headers', '/method', '/tcp']) {
        const evidence = new TwitchMediaDiagnostics(); let http: number | undefined;
        const uri = (path === '/tcp' ? closedOrigin : origin) + path;
        const observe = ownedMediaObserver(() => true, evidence, value => { http = value; }, () => {});
        const plugin = createTwitchMediaPlugin(raw => raw !== origin + '/policy', () => observe, limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined });
        const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
        if (path === '/headers') request.headers = { Authorization: 'synthetic' };
        if (path === '/method') request.method = 'POST';
        try { await plugin(uri, request, 0, () => {}, () => {}).promise; }
        catch (error) { evidence.sdk(error); }
        results.push({ tag: path.slice(1), http, ...evidence.snapshot() });
      }
      return results;
    }, { origin, closedOrigin });
    expect(observed).toEqual([
      { tag: 'good', http: 200, checkpoint: 'complete', requestKind: 'manifest', method: 'GET' },
      ...['cors', 'redirect'].map(tag => ({ tag, http: undefined, checkpoint: 'fetch', refusal: 'fetch-rejected', requestKind: 'manifest', method: 'GET', sdkCategory: 1, sdkCode: 1002 })),
      { tag: 'status', http: 403, checkpoint: 'response', refusal: 'http-status', requestKind: 'manifest', method: 'GET', sdkCategory: 1, sdkCode: 1002 },
      ...['policy', 'headers'].map(tag => ({ tag, http: undefined, checkpoint: 'plugin-admission', refusal: 'policy', requestKind: 'manifest', method: 'GET', sdkCategory: 1, sdkCode: 1002 })),
      { tag: 'method', http: undefined, checkpoint: 'fetch-admission', refusal: 'policy', requestKind: 'manifest', method: 'OTHER', sdkCategory: 1, sdkCode: 1002 },
      { tag: 'tcp', http: undefined, checkpoint: 'fetch', refusal: 'fetch-rejected', requestKind: 'manifest', method: 'GET', sdkCategory: 1, sdkCode: 1002 },
    ]);
    expect(hits).toEqual({ '/good': 1, '/cors': 1, '/redirect': 1, '/status': 1 }); expect(cookies).toBe(false);
    expect((await context.cookies(origin)).some(value => value.name === 'synthetic')).toBe(false);
  } finally { await close(server); }
});

// The core's playlist admission (#1497), as Android's playlist parser: each
// playlist must start #EXTM3U and ask for no key but METHOD=NONE. A refused
// playlist names unsupported media, as on Android, and is not tried again.
test('a playlist that is not one, or is encrypted, is refused by the core', async ({ page }) => {
  const bodies: Record<string, string> = { '/plain': '#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:2,\nsegment.ts\n',
    '/text': 'owned fixture', '/bom': '\ufeff#EXTM3U\n#EXTINF:2,\nsegment.ts\n',
    '/aes': '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:2,\nsegment.ts\n',
    '/session': '#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="key"\n' };
  const hits: Record<string, number> = {};
  const server = createServer((request, response) => {
    const path = request.url ?? 'unknown'; hits[path] = (hits[path] ?? 0) + 1;
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*' }); response.end(bodies[path] ?? '');
  });
  const origin = await listen(server);
  try {
    const observed = await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const { twitchRequestReason } = await import('/harness/src/twitch-feed-failure.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const results = [];
      for (const [path, type] of [['/plain', 0], ['/text', 0], ['/bom', 0], ['/aes', 0], ['/session', 0], ['/text', 1]] as const) {
        const evidence = new TwitchMediaDiagnostics();
        const plugin = createTwitchMediaPlugin(() => true, () => ownedMediaObserver(() => true, evidence, () => {}, () => {}), limits,
          (await import('/harness/src/media-retry.ts')).mediaRules(core));
        const uri = origin + path;
        const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
        try { await plugin(uri, request, type, () => {}, () => {}).promise; } catch (error) { evidence.sdk(error); }
        const { checkpoint, refusal } = evidence.snapshot();
        results.push({ tag: path.slice(1) + (type ? ' segment' : ''), checkpoint, refusal, reason: twitchRequestReason(core, undefined, refusal) });
      }
      return results;
    }, origin);
    expect(observed).toEqual([
      { tag: 'plain', checkpoint: 'complete', refusal: undefined, reason: undefined },
      { tag: 'text', checkpoint: 'body', refusal: 'playlist-unsupported', reason: 'unsupported-media' },
      { tag: 'bom', checkpoint: 'body', refusal: 'playlist-unsupported', reason: 'unsupported-media' },
      { tag: 'aes', checkpoint: 'body', refusal: 'encryption-unsupported', reason: 'unsupported-media' },
      { tag: 'session', checkpoint: 'body', refusal: 'encryption-unsupported', reason: 'unsupported-media' },
      // A segment is no playlist.
      { tag: 'text segment', checkpoint: 'complete', refusal: undefined, reason: undefined },
    ]);
    // The core's retry rule does not try a refused playlist again.
    expect(hits).toEqual({ '/plain': 1, '/text': 2, '/bom': 1, '/aes': 1, '/session': 1 });
  } finally { await close(server); }
});

test('actual body-read failure is distinguishable from a pre-response Fetch failure', async ({ page }) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Length': '100' });
    response.write('short'); setTimeout(() => response.destroy(), 50);
  });
  const origin = await listen(server);
  try {
    const result = await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const evidence = new TwitchMediaDiagnostics(); let http: number | undefined;
      const plugin = createTwitchMediaPlugin(() => true, () => ownedMediaObserver(() => true, evidence, value => { http = value; }, () => {}), limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined });
      const uri = origin + '/body';
      const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
      try { await plugin(uri, request, 1, () => {}, () => {}).promise; } catch (error) { evidence.sdk(error); }
      return { http, ...evidence.snapshot() };
    }, origin);
    expect(result).toEqual({ http: 200, checkpoint: 'body', refusal: 'body-read', requestKind: 'segment', method: 'GET', sdkCategory: 1, sdkCode: 1002 });
  } finally { await close(server); }
});

// The core's response limits (#1357), as Android's data source applies them:
// a playlist has the manifest limit and a segment the response limit, each
// refused once the requested range, the declared length or the bytes
// received are more. Small limits stand in for the core's sizes.
test('a playlist has the manifest limit and a segment the response limit, by range, declared length or bytes', async ({ page }) => {
  const server = createServer((request, response) => {
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (request.url === '/declared') { response.writeHead(200, { ...headers, 'Content-Length': '32' }); response.end('x'.repeat(32)); }
    else if (request.url === '/range') { response.writeHead(206, { ...headers, 'Content-Range': 'bytes 0-99/100' }); response.end('x'.repeat(100)); }
    else { response.writeHead(200, headers); response.write('x'.repeat(16)); response.end('x'.repeat(16)); }
  });
  const origin = await listen(server);
  try {
    const results = await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
      const limits = { ...core.mediaRequestLimits(), responseBytes: 64, manifestBytes: 16 };
      const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const results = [];
      for (const [tag, path, type, range] of [['playlist', '/chunked', 0, ''], ['segment', '/chunked', 1, ''], ['declared playlist', '/declared', 0, ''],
        ['declared segment', '/declared', 1, ''], ['ranged segment', '/range', 1, 'bytes=0-99']] as const) {
        const evidence = new TwitchMediaDiagnostics();
        const plugin = createTwitchMediaPlugin(() => true, () => ownedMediaObserver(() => true, evidence, () => {}, () => {}), limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined });
        const uri = origin + path;
        const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
        if (range) request.headers = { Range: range };
        let bytes: number | undefined;
        try { bytes = (await plugin(uri, request, type, () => {}, () => {}).promise).data.byteLength; } catch (error) { evidence.sdk(error); }
        const { checkpoint, refusal } = evidence.snapshot();
        results.push({ tag, bytes, checkpoint, refusal });
      }
      return results;
    }, origin);
    expect(results).toEqual([
      { tag: 'playlist', bytes: undefined, checkpoint: 'body', refusal: 'body-limit' },
      { tag: 'segment', bytes: 32, checkpoint: 'complete', refusal: undefined },
      { tag: 'declared playlist', bytes: undefined, checkpoint: 'response', refusal: 'body-limit' },
      { tag: 'declared segment', bytes: 32, checkpoint: 'complete', refusal: undefined },
      { tag: 'ranged segment', bytes: undefined, checkpoint: 'response', refusal: 'body-limit' },
    ]);
  } finally { await close(server); }
});

// The core's response admission, as Android's data source applies it
// (#1381): a request from a later position must be answered with its range
// (206); one from the start may be answered whole. A range not honored names
// no media failure of its own, as on Android.
test('a range from a later position must be answered as a range', async ({ page }) => {
  const server = createServer((request, response) => {
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (request.url === '/partial') { response.writeHead(206, { ...headers, 'Content-Range': 'bytes 10-19/100' }); response.end('x'.repeat(10)); }
    else { response.writeHead(200, headers); response.end('x'.repeat(100)); }
  });
  const origin = await listen(server);
  try {
    const results = await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const { twitchRequestReason } = await import('/harness/src/twitch-feed-failure.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
      const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const results = [];
      for (const [tag, path, range] of [['whole from the start', '/whole', 'bytes=0-99'], ['whole from later', '/whole', 'bytes=10-19'],
        ['partial from later', '/partial', 'bytes=10-19'], ['whole unranged', '/whole', '']] as const) {
        const evidence = new TwitchMediaDiagnostics(); let http: number | undefined;
        const plugin = createTwitchMediaPlugin(() => true, () => ownedMediaObserver(() => true, evidence, value => { http = value; }, () => {}),
          core.mediaRequestLimits(), { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined });
        const uri = origin + path;
        const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
        if (range) request.headers = { Range: range };
        let bytes: number | undefined;
        try { bytes = (await plugin(uri, request, 1, () => {}, () => {}).promise).data.byteLength; } catch (error) { evidence.sdk(error); }
        const { checkpoint, refusal } = evidence.snapshot();
        results.push({ tag, bytes, checkpoint, refusal, reason: twitchRequestReason(core, http, refusal) });
      }
      return results;
    }, origin);
    expect(results).toEqual([
      { tag: 'whole from the start', bytes: 100, checkpoint: 'complete', refusal: undefined, reason: undefined },
      { tag: 'whole from later', bytes: undefined, checkpoint: 'response', refusal: 'processing', reason: undefined },
      { tag: 'partial from later', bytes: 10, checkpoint: 'complete', refusal: undefined, reason: undefined },
      { tag: 'whole unranged', bytes: 100, checkpoint: 'complete', refusal: undefined, reason: undefined },
    ]);
  } finally { await close(server); }
});

test('SDK body/progress callback exceptions are processing failures without private error text', async ({ page }) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*' }); response.end('owned bytes');
  });
  const origin = await listen(server);
  try {
    const results = await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const results = [], privateValue = 'PRIVATE_SYNTHETIC_CALLBACK_ERROR';
      for (const streamCallback of [false, true]) {
        const evidence = new TwitchMediaDiagnostics(); let http: number | undefined;
        const plugin = createTwitchMediaPlugin(() => true, () => ownedMediaObserver(() => true, evidence, value => { http = value; }, () => {}), limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined });
        const uri = origin + '/callbacks';
        const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters(),
          streamCallback ? async () => { throw new Error(privateValue); } : undefined);
        const progress = () => { if (!streamCallback) throw new Error(privateValue); };
        try { await plugin(uri, request, 1, progress, () => {}).promise; } catch (error) { evidence.sdk(error); }
        const snapshot = evidence.snapshot();
        results.push({ http, ...snapshot, leaked: JSON.stringify(snapshot).includes(privateValue) });
      }
      return results;
    }, origin);
    for (const result of results) expect(result).toEqual({ http: 200, checkpoint: 'body', refusal: 'processing',
      requestKind: 'segment', method: 'GET', sdkCategory: 1, sdkCode: 1002, leaked: false });
  } finally { await close(server); }
});

test('synthetic deferred response cancellation latches HTTP refusal before concurrent readable responses', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
    const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
    const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
    const original = globalThis.fetch, results = [], privateValue = 'PRIVATE_SYNTHETIC_CANCEL_ERROR';
    try {
      for (const rejectCancel of [false, true]) {
        let cancelStarted = false, release!: () => void;
        const gate = new Promise<void>((yes, no) => { release = () => rejectCancel ? no(new Error(privateValue)) : yes(); });
        globalThis.fetch = (async (input) => String(input).endsWith('/deferred') ? {
          status: 403, headers: new Headers(), body: { cancel: () => { cancelStarted = true; return gate; } },
        } : new Response('owned concurrent bytes')) as typeof fetch;
        const evidence = new TwitchMediaDiagnostics(); let http: number | undefined;
        const observe = ownedMediaObserver(() => true, evidence, value => { http = value; }, () => {});
        const plugin = createTwitchMediaPlugin(() => true, () => observe, limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined }), parameters = shaka.net.NetworkingEngine.defaultRetryParameters();
        const uri = new URL('/deferred', location.href).href;
        const first = plugin(uri, shaka.net.NetworkingEngine.makeRequest([uri], parameters), 0, () => {}, () => {}).promise.catch(error => { evidence.sdk(error); });
        for (let spin = 0; !cancelStarted && spin < 100; spin++) await Promise.resolve();
        const before = { http, ...evidence.snapshot() };
        const later = new URL('/concurrent', location.href).href;
        await plugin(later, shaka.net.NetworkingEngine.makeRequest([later], parameters), 1, () => {}, () => {}).promise;
        const concurrent = { http, ...evidence.snapshot() };
        release(); await first;
        const after = { http, ...evidence.snapshot() };
        results.push({ cancelStarted, before, concurrent, after, leaked: JSON.stringify(after).includes(privateValue) });
      }
    } finally { globalThis.fetch = original; }
    return results;
  });
  for (const result of results) {
    const refusal = { http: 403, checkpoint: 'response', refusal: 'http-status', requestKind: 'manifest', method: 'GET' };
    expect(result.cancelStarted).toBe(true); expect(result.before).toEqual(refusal); expect(result.concurrent).toEqual(refusal);
    expect(result.after).toEqual({ ...refusal, sdkCategory: 1, sdkCode: 1002 }); expect(result.leaked).toBe(false);
  }
});

test('synthetic reader refusal latches before deferred cleanup and another current-owner failure', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
    const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
    const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
    const originalFetch = globalThis.fetch;
    const results = [], privateValue = 'PRIVATE_SYNTHETIC_READER_ERROR';
    try {
      for (const cause of ['body-read', 'fetch-aborted', 'fetch-timeout']) {
        let reading = false, cancelling = false, rejectRead!: () => void, releaseCleanup!: () => void;
        const read = new Promise<never>((_yes, no) => { rejectRead = () => no(new Error(privateValue)); });
        const cleanup = new Promise<void>(yes => { releaseCleanup = yes; });
        globalThis.fetch = (async (input) => String(input).endsWith('/reader') ? {
          status: 200, headers: new Headers(), body: { getReader: () => ({
            read: () => { reading = true; return read; }, cancel: () => { cancelling = true; return cleanup; }, releaseLock: () => {},
          }) },
        } : { status: 403, body: { cancel: async () => {} } }) as typeof fetch;
        const evidence = new TwitchMediaDiagnostics(); let http: number | undefined;
        const observe = ownedMediaObserver(() => true, evidence, value => { http = value; }, () => {});
        // A short owned stall limit times the body out; the others use the core's.
        const plugin = createTwitchMediaPlugin(() => true, () => observe, cause === 'fetch-timeout' ? { ...limits, headersMs: 60000, stallMs: 50 } : limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined }),
          parameters = shaka.net.NetworkingEngine.defaultRetryParameters();
        const uri = new URL('/reader', location.href).href;
        const operation = plugin(uri, shaka.net.NetworkingEngine.makeRequest([uri], parameters), 1, () => {}, () => {});
        let firstCode: number | undefined;
        const first = operation.promise.catch(error => { firstCode = error.code; evidence.sdk(error); });
        for (let spin = 0; !reading && spin < 100; spin++) await Promise.resolve();
        if (cause === 'fetch-aborted') await operation.abort();
        if (cause === 'fetch-timeout') await new Promise(resolve => setTimeout(resolve, 200));
        rejectRead();
        for (let spin = 0; !cancelling && spin < 100; spin++) await Promise.resolve();
        const before = { http, ...evidence.snapshot() };
        const later = new URL('/another-refusal', location.href).href;
        await plugin(later, shaka.net.NetworkingEngine.makeRequest([later], parameters), 0, () => {}, () => {}).promise.catch(() => {});
        const concurrent = { http, ...evidence.snapshot() };
        releaseCleanup(); await first;
        results.push({ cause, reading, cancelling, before, concurrent, firstCode,
          leaked: JSON.stringify(evidence.snapshot()).includes(privateValue) });
      }
    } finally { globalThis.fetch = originalFetch; }
    return results;
  });
  for (const result of results) {
    const refusal = { http: 200, checkpoint: 'body', refusal: result.cause, requestKind: 'segment', method: 'GET' };
    expect(result.reading).toBe(true); expect(result.cancelling).toBe(true);
    expect(result.before).toEqual(refusal); expect(result.concurrent).toEqual(refusal);
    expect(result.firstCode).toBe(result.cause === 'fetch-aborted' ? 7001 : 1002); expect(result.leaked).toBe(false);
  }
});

test('actual existing ten-second transport timeout and owned abort remain distinct without HTTP', async ({ page }) => {
  const server = createServer(() => {}); const origin = await listen(server);
  try {
    const result = await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const results = [];
      for (const abort of [false, true]) {
        const evidence = new TwitchMediaDiagnostics(); let http: number | undefined;
        const plugin = createTwitchMediaPlugin(() => true, () => ownedMediaObserver(() => true, evidence, value => { http = value; }, () => {}), limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined });
        const uri = origin + '/hold';
        const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
        const operation = plugin(uri, request, 0, () => {}, () => {});
        if (abort) await operation.abort();
        try { await operation.promise; } catch (error) { evidence.sdk(error); }
        results.push({ http, ...evidence.snapshot() });
      }
      return results;
    }, origin);
    expect(result).toEqual([
      { http: undefined, checkpoint: 'fetch', refusal: 'fetch-timeout', requestKind: 'manifest', method: 'GET', sdkCategory: 1, sdkCode: 1002 },
      { http: undefined, checkpoint: 'fetch', refusal: 'fetch-aborted', requestKind: 'manifest', method: 'GET', sdkCategory: 1, sdkCode: 7001 },
    ]);
  } finally { await close(server); }
});

// A playlist without its #EXTM3U header is refused by the core's playlist
// admission (#1497) before Shaka parses it, as Android's parser refuses it.
test('a local readable bad manifest reports HTTP200 and the core playlist refusal', async ({ page }) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/vnd.apple.mpegurl' }); response.end('not a playlist');
  });
  const origin = await listen(server);
  try {
    const result = await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const { TwitchMediaDiagnostics, TwitchMediaObservers, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const evidence = new TwitchMediaDiagnostics(), bindings = new TwitchMediaObservers(); let http: number | undefined;
      const plugin = createTwitchMediaPlugin(raw => raw.startsWith(origin + '/'), request => bindings.take(request), limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined });
      // The controlled fixture alone registers HTTP; provider installation does not.
      shaka.net.NetworkingEngine.registerScheme('http', plugin, shaka.net.NetworkingEngine.PluginPriority.APPLICATION, true);
      const player = new shaka.Player(), video = document.createElement('video');
      video.muted = true; document.body.append(video);
      player.configure({ manifest: { retryParameters: { maxAttempts: 1 } }, streaming: { retryParameters: { maxAttempts: 1 } } });
      await player.attach(video);
      player.getNetworkingEngine()!.registerRequestFilter((_type: any, request: any) => {
        bindings.bind(request, ownedMediaObserver(() => true, evidence, value => { http = value; }, () => {}));
      });
      try { await player.load(origin + '/bad.m3u8'); } catch (error) { evidence.sdk(error); }
      const result = { http, ...evidence.snapshot() }; await player.destroy(); video.remove(); return result;
    }, origin);
    expect(result).toEqual({ http: 200, checkpoint: 'body', refusal: 'playlist-unsupported', requestKind: 'manifest', method: 'GET', sdkCategory: 1, sdkCode: 1002 });
  } finally { await close(server); }
});

test('an SDK rejection before transport has no invented HTTP status or request identity', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
    const { TwitchMediaDiagnostics } = await import('/harness/src/twitch-media-diagnostic.ts');
    const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
    let requests = 0;
    const evidence = new TwitchMediaDiagnostics();
    shaka.net.NetworkingEngine.registerScheme('http', createTwitchMediaPlugin(() => false, () => { requests++; return () => {}; }, limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined }),
      shaka.net.NetworkingEngine.PluginPriority.APPLICATION, true);
    const player = new shaka.Player(), video = document.createElement('video'); document.body.append(video);
    await player.attach(video);
    try { await player.load(new URL('/harness/unavailable.m3u8', location.href).href, undefined, 'application/x-unsupported-fixture'); }
    catch (error) { evidence.sdk(error); }
    const result = { requests, ...evidence.snapshot() }; await player.destroy(); video.remove(); return result;
  });
  expect(result).toEqual({ requests: 0, checkpoint: 'sdk', refusal: 'sdk', sdkCategory: 4, sdkCode: 4000 });
});

test('synthetic host load stall marks the existing thirty-second deadline and preserves cleanup', async ({ page }) => {
  let revoked = 0, unexpected = 0;
  await page.route('**/*', async route => {
    const uri = new URL(route.request().url());
    if (uri.hostname === '127.0.0.1') { await route.continue(); return; }
    if (uri.href === 'https://id.twitch.tv/oauth2/device') await route.fulfill({ json: { device_code: 'synthetic-device', user_code: 'TEST1234',
      verification_uri: 'https://www.twitch.tv/activate', expires_in: 600, interval: 1 } });
    else if (uri.href === 'https://id.twitch.tv/oauth2/token') await route.fulfill({ json: { access_token: 'synthetic-browser-grant', token_type: 'bearer', refresh_token: 'synthetic-unused-refresh', scope: [TWITCH_PROOF_SCOPE] } });
    else if (uri.href === 'https://id.twitch.tv/oauth2/validate') await route.fulfill({ json: { client_id: TWITCH_PROOF_CLIENT,
      scopes: [TWITCH_PROOF_SCOPE], user_id: '12345', expires_in: 0 } });
    else if (uri.href === 'https://gql.twitch.tv/gql') await route.fulfill({ json: { data: { videoPlaybackAccessToken: { signature: 'synthetic', value: '{}' } } } });
    else if (uri.href === 'https://id.twitch.tv/oauth2/revoke') { revoked++; await route.fulfill({ status: 200, body: '' }); }
    else { unexpected++; await route.abort(); }
  });
  await page.clock.install(); await page.goto('twitch-proof.html');
  await page.waitForFunction(() => Boolean((window as any).twitchProof));
  await page.evaluate(async () => {
    const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
    (window as any).stalledLoads = 0;
    shaka.Player.prototype.load = () => { (window as any).stalledLoads++; return new Promise(() => {}); };
    await (window as any).twitchProof.begin();
  });
  await page.clock.fastForward(1000);
  expect(await page.evaluate(() => (window as any).twitchProof.poll())).toBe('authorized');
  const preparing = page.evaluate(() => (window as any).twitchProof.prepare('replay:2080217716'));
  await expect.poll(() => page.evaluate(() => (window as any).stalledLoads)).toBe(1);
  await page.clock.fastForward(30000);
  expect(await preparing).toBe('refused');
  expect(await page.evaluate(() => (window as any).twitchProof.diagnostic())).toEqual({ stage: 'player-load',
    media: { checkpoint: 'load-timeout', refusal: 'load-timeout' } });
  expect(await page.evaluate(() => (window as any).twitchProof.close())).toEqual({ media: 'destroyed', grant: 'revoked' });
  expect(await page.evaluate(() => (window as any).twitchProof.diagnostic())).toEqual({ stage: 'player-load',
    media: { checkpoint: 'load-timeout', refusal: 'load-timeout' } });
  expect(revoked).toBe(1); expect(unexpected).toBe(0);
});

test('delayed plugin start and delayed response keep their original retired owner across replacement', async ({ page }) => {
  let hits = 0, finish!: () => void;
  const server = createServer((_request, response) => {
    hits++;
    finish = () => { response.writeHead(403, { 'Access-Control-Allow-Origin': '*' }); response.end('synthetic late response'); };
  });
  const origin = await listen(server);
  try {
    await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const { TwitchMediaDiagnostics, TwitchMediaObservers, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const bindings = new TwitchMediaObservers(), old = new TwitchMediaDiagnostics(), replacement = new TwitchMediaDiagnostics();
      let generation = 1, oldHttp = 0, newHttp = 0;
      const uri = origin + '/late', parameters = shaka.net.NetworkingEngine.defaultRetryParameters();
      const delayedStart = shaka.net.NetworkingEngine.makeRequest([uri], parameters);
      const delayedResponse = shaka.net.NetworkingEngine.makeRequest([uri], parameters);
      const oldObserver = ownedMediaObserver(() => generation === 1, old, () => { oldHttp++; }, () => {});
      // Same binding point as the per-owned request filter, before plugin start.
      bindings.bind(delayedStart, oldObserver); bindings.bind(delayedResponse, oldObserver);
      const plugin = createTwitchMediaPlugin(() => true, request => bindings.take(request), limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined });
      const pending = plugin(uri, delayedResponse, 0, () => {}, () => {}).promise.catch(() => {});
      (window as any).delayedMedia = { replace: () => { generation = 2; }, pending,
        startLate: () => plugin(uri, delayedStart, 0, () => {}, () => {}).promise.catch(() => {}),
        snapshot: () => ({ old: old.snapshot(), replacement: replacement.snapshot(), oldHttp, newHttp }) };
      // Bind a replacement callback without changing the old request bindings.
      const current = shaka.net.NetworkingEngine.makeRequest([uri], parameters);
      bindings.bind(current, ownedMediaObserver(() => generation === 2, replacement, () => { newHttp++; }, () => {}));
      (window as any).delayedMedia.current = () => bindings.take(current)({ checkpoint: 'response', requestKind: 'segment', method: 'GET', http: 200 });
    }, origin);
    await expect.poll(() => hits).toBe(1);
    await page.evaluate(() => { (window as any).delayedMedia.replace(); (window as any).delayedMedia.current(); });
    finish();
    await page.evaluate(() => (window as any).delayedMedia.pending);
    const first = await page.evaluate(() => (window as any).delayedMedia.snapshot());
    expect(first.old).toEqual({ checkpoint: 'fetch', requestKind: 'manifest', method: 'GET' }); expect(first.oldHttp).toBe(0); expect(first.newHttp).toBe(1);
    const late = page.evaluate(() => (window as any).delayedMedia.startLate());
    await expect.poll(() => hits).toBe(2); finish(); await late;
    expect(await page.evaluate(() => (window as any).delayedMedia.snapshot())).toEqual(first);
    expect(first.replacement).toEqual({ checkpoint: 'response', requestKind: 'segment', method: 'GET' });
  } finally { await close(server); }
});

// The shared core's media limits (#1263): no headers in time, or a body that
// stalls, is the plugin's own fetch-timeout, a request that failed by the
// core's rule, as Android's read timeout is; a body that keeps arriving has
// no overall limit.
test('a media request without headers in time or with a stalled body times out; a slow steady body does not', async ({ page }) => {
  const server = createServer((request, response) => {
    if (request.url === '/silent') return;
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*' });
    if (request.url === '/stall') { response.write('first'); return; }
    let parts = 0;
    const timer = setInterval(() => { response.write('part'); if (++parts === 8) { clearInterval(timer); response.end(); } }, 100);
  });
  const origin = await listen(server);
  try {
    const result = await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const { twitchRequestReason } = await import('/harness/src/twitch-feed-failure.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
      // Short owned limits keep the test quick; the app passes the core's.
      const { responseBytes, manifestBytes } = core.mediaRequestLimits();
      const limits = { headersMs: 400, stallMs: 300, responseBytes, manifestBytes }, results = [];
      for (const path of ['/silent', '/stall', '/steady']) {
        const evidence = new TwitchMediaDiagnostics(); let http: number | undefined;
        const plugin = createTwitchMediaPlugin(() => true, () => ownedMediaObserver(() => true, evidence, value => { http = value; }, () => {}), limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined });
        const uri = origin + path, started = performance.now();
        const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
        let bytes = 0;
        try { bytes = (await plugin(uri, request, 1, () => {}, () => {}).promise).data.byteLength; } catch (error) { evidence.sdk(error); }
        const snapshot = evidence.snapshot();
        results.push({ path, http, bytes, checkpoint: snapshot.checkpoint, refusal: snapshot.refusal, waited: performance.now() - started,
          reason: twitchRequestReason(core, http, snapshot.refusal) ?? null });
      }
      return { results, core: core.mediaRequestLimits() };
    }, origin);
    expect(result.core).toEqual({ connectMs: 5000, readMs: 10000, headersMs: 15000, stallMs: 10000, responseBytes: 32 * 1024 * 1024,
      manifestBytes: 11322112 });
    const [silent, stall, steady] = result.results;
    expect(silent).toMatchObject({ http: undefined, checkpoint: 'fetch', refusal: 'fetch-timeout', reason: 'network-failed' });
    expect(silent.waited).toBeGreaterThanOrEqual(390); expect(silent.waited).toBeLessThan(2000);
    expect(stall).toMatchObject({ http: 200, checkpoint: 'body', refusal: 'fetch-timeout', reason: 'network-failed' });
    expect(stall.waited).toBeGreaterThanOrEqual(290); expect(stall.waited).toBeLessThan(2000);
    expect(steady).toMatchObject({ http: 200, bytes: 32, checkpoint: 'complete', reason: null });
    expect(steady.refusal).toBeUndefined(); expect(steady.waited).toBeGreaterThan(700);
  } finally { await close(server); }
});

// Through a configured route a request has the core's routed limits, as
// Android's routed connection (#1263): a manifest's whole request ends at
// callMs, while a media segment's body may keep arriving. Without a route
// neither has an overall limit.
test('through a route a steady manifest ends at the call limit and a steady segment completes', async ({ page }) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*' });
    // A playlist's first line, so the manifest passes the core's playlist
    // admission (#1497): 32 bytes in eight parts.
    let parts = 0;
    const timer = setInterval(() => { response.write(['#EXT', 'M3U\n'][parts] ?? 'part'); if (++parts === 8) { clearInterval(timer); response.end(); } }, 100);
  });
  const origin = await listen(server);
  try {
    const result = await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const { coreMediaTiming } = await import('/harness/src/media-request-timer.ts');
      const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const { twitchRequestReason } = await import('/harness/src/twitch-feed-failure.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
      const types = shaka.net.NetworkingEngine.RequestType, results = [];
      // Short owned limits keep the test quick; the app passes the core's.
      const { responseBytes, manifestBytes } = core.mediaRequestLimits();
      const plain = { headersMs: 400, stallMs: 300, responseBytes, manifestBytes }, routed = { ...plain, callMs: 500, setupMs: 400 };
      for (const [name, limits, type] of [['routed manifest', routed, types.MANIFEST], ['routed segment', routed, types.SEGMENT],
        ['manifest', plain, types.MANIFEST]] as const) {
        const evidence = new TwitchMediaDiagnostics(); let http: number | undefined;
        const plugin = createTwitchMediaPlugin(() => true, () => ownedMediaObserver(() => true, evidence, value => { http = value; }, () => {}), limits, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined });
        const uri = origin + '/steady', started = performance.now();
        const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
        let bytes = 0;
        try { bytes = (await plugin(uri, request, type, () => {}, () => {}).promise).data.byteLength; } catch (error) { evidence.sdk(error); }
        const snapshot = evidence.snapshot();
        results.push({ name, http, bytes, checkpoint: snapshot.checkpoint, refusal: snapshot.refusal, waited: performance.now() - started,
          reason: twitchRequestReason(core, http, snapshot.refusal) ?? null });
      }
      return { results, core: core.routedRequestLimits(), timing: [coreMediaTiming(core, false), coreMediaTiming(core, true)] };
    }, origin);
    expect(result.core).toEqual({ callMs: 30000, mediaSetupMs: 30000 });
    const responseBytes = 32 * 1024 * 1024, manifestBytes = 11322112;
    expect(result.timing).toEqual([{ headersMs: 15000, stallMs: 10000, responseBytes, manifestBytes },
      { headersMs: 15000, stallMs: 10000, responseBytes, manifestBytes, callMs: 30000, setupMs: 30000 }]);
    const [manifest, segment, plain] = result.results;
    expect(manifest).toMatchObject({ http: 200, bytes: 0, checkpoint: 'body', refusal: 'fetch-timeout', reason: 'network-failed' });
    expect(manifest.waited).toBeGreaterThanOrEqual(490); expect(manifest.waited).toBeLessThan(750);
    for (const steady of [segment, plain]) {
      expect(steady).toMatchObject({ http: 200, bytes: 32, checkpoint: 'complete', reason: null });
      expect(steady.refusal).toBeUndefined(); expect(steady.waited).toBeGreaterThan(700);
    }
  } finally { await close(server); }
});

// Shaka gives the scheme plugin only the basic SEGMENT type, but its request
// filter the advanced one. Through a route an initialization segment then
// has the whole-call limit, as Android's MEDIA_INITIALIZATION, while a media
// segment's answer may take until its setup limit (#1263).
test('through a route an initialization segment has the call limit and a media segment does not', async ({ page }) => {
  await page.route('https://video-edge-owned.ttvnw.net/**', async route => {
    await new Promise(resolve => setTimeout(resolve, 1000));
    await route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, body: 'owned segment' }).catch(() => {});
  });
  const results = await page.evaluate(async () => {
    const { TwitchMediaRoute, installTwitchMediaRouter } = await import('/harness/src/twitch-media-router.ts');
    const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
    const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
    installTwitchMediaRouter();
    // Short owned limits keep the test quick: the answer takes 1 s, past the
    // call limit but within the headers and setup limits.
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const route = new TwitchMediaRoute(() => true, { headersMs: 5000, stallMs: 5000, responseBytes: 32 * 1024 * 1024, manifestBytes: 11322112, callMs: 300, setupMs: 5000 },
      core, { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined });
    // The player's own configured networking engine, as the provider player's.
    const player = new shaka.Player(), engine = player.getNetworkingEngine()!, seen: unknown[] = [];
    let evidence = new TwitchMediaDiagnostics();
    engine.registerRequestFilter((_type, request, context) => {
      seen.push(context?.type); route.bind(request, ownedMediaObserver(() => true, evidence, () => {}, () => {}), context?.type);
    });
    const advanced = shaka.net.NetworkingEngine.AdvancedRequestType, results = [];
    for (const kind of ['INIT_SEGMENT', 'MEDIA_SEGMENT'] as const) {
      evidence = new TwitchMediaDiagnostics();
      const request = shaka.net.NetworkingEngine.makeRequest(['https://video-edge-owned.ttvnw.net/v1/segment/' + kind + '.mp4'],
        { ...shaka.net.NetworkingEngine.defaultRetryParameters(), maxAttempts: 1, connectionTimeout: 0, stallTimeout: 0, timeout: 0 });
      const started = performance.now();
      let outcome = 'completed';
      try { await engine.request(shaka.net.NetworkingEngine.RequestType.SEGMENT, request, { type: advanced[kind] }).promise; } catch { outcome = 'failed'; }
      results.push({ kind, outcome, refusal: evidence.snapshot().refusal ?? null, waited: performance.now() - started });
    }
    await player.destroy(); route.retire();
    return { results, seen: seen.map(type => type === advanced.INIT_SEGMENT ? 'INIT_SEGMENT' : type === advanced.MEDIA_SEGMENT ? 'MEDIA_SEGMENT' : String(type)) };
  });
  expect(results.seen).toEqual(['INIT_SEGMENT', 'MEDIA_SEGMENT']);
  const [init, media] = results.results;
  expect(init).toMatchObject({ outcome: 'failed', refusal: 'fetch-timeout' });
  expect(init.waited).toBeGreaterThanOrEqual(290); expect(init.waited).toBeLessThan(900);
  expect(media).toMatchObject({ outcome: 'completed', refusal: null }); expect(media.waited).toBeGreaterThanOrEqual(900);
});

// #1279: the plugin applies the shared core's retry rule. The rule's table is
// the core's (checked against its vectors); the waits are scaled down here so
// six retries fit in a test.
test('failed attempts are retried as the core rule says and only the last refusal is observed', async ({ page }) => {
  const hits: Record<string, number> = {};
  const server = createServer((request, response) => {
    const path = request.url ?? 'unknown', hit = hits[path] = (hits[path] ?? 0) + 1;
    response.setHeader('Access-Control-Allow-Origin', '*');
    if (path === '/flaky' && hit <= 2) { response.writeHead(503); response.end(); }
    else if (path === '/drop' && hit <= 1) request.socket.destroy();
    else if (path === '/down') { response.writeHead(500); response.end(); }
    else if (path === '/gone') { response.writeHead(404); response.end(); }
    else { response.writeHead(200); response.end('owned fixture'); }
  });
  const origin = await listen(server);
  try {
    const result = await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const { mediaRetryTable, mediaRetryDelay, mediaRules } = await import('/harness/src/media-retry.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const table = mediaRetryTable(core), rules = mediaRules(core);
      // The core's rules with each wait a hundredth as long.
      const scaled: typeof rules = { ...rules, retryDelayMs: (...args) => { const ms = rules.retryDelayMs(...args); return ms === undefined ? undefined : ms / 100; } };
      const outcomes = [];
      for (const path of ['/flaky', '/drop', '/down', '/gone']) {
        const evidence = new TwitchMediaDiagnostics(); const refusals: (number | undefined)[] = [];
        const observe = ownedMediaObserver(() => true, evidence, () => {}, http => { refusals.push(http); });
        const plugin = createTwitchMediaPlugin(() => true, () => observe, limits, scaled);
        const request = shaka.net.NetworkingEngine.makeRequest([origin + path], shaka.net.NetworkingEngine.defaultRetryParameters());
        let ok = false;
        try { await plugin(origin + path, request, 1, () => {}, () => {}).promise; ok = true; } catch { /* given up */ }
        outcomes.push({ path, ok, refusals, refusal: evidence.snapshot().refusal });
      }
      const delays = [1, 2, 3, 4, 5, 6, 7].map(failed => mediaRetryDelay(table, 'media', { kind: 'noAnswer' }, failed));
      return { outcomes, table, delays };
    }, origin);
    expect(result.outcomes).toEqual([
      { path: '/flaky', ok: true, refusals: [], refusal: undefined },
      { path: '/drop', ok: true, refusals: [], refusal: undefined },
      { path: '/down', ok: false, refusals: [500], refusal: 'http-status' },
      { path: '/gone', ok: false, refusals: [404], refusal: 'http-status' },
    ]);
    // Two refused attempts then one served; one dropped then one served; the
    // first attempt and six retries; one attempt at a permanent refusal.
    expect(hits).toEqual({ '/flaky': 3, '/drop': 2, '/down': 7, '/gone': 1 });
    expect(result.delays).toEqual([0, 1000, 2000, 3000, 4000, 5000, undefined]);
    expect(result.table.license).toEqual({ outcomes: [], statuses: [], delaysMs: [] });
    expect(result.table.manifest.outcomes).toEqual(['noAnswer', 'stale']);
    expect(result.table.media.statuses).toEqual([[408, 408], [429, 429], [500, 599]]);
  } finally { await close(server); }
});

// A request the core's rule gave up on is observed with how its last attempt
// failed (#1346), so the feed reports the core's reason for it: a playlist or
// segment without an answer after every retry, or a body cut part way.
test('a request the rule gave up on is observed with how its last attempt failed', async ({ page }) => {
  const hits: Record<string, number> = {};
  const server = createServer((request, response) => {
    const path = request.url ?? 'unknown';
    hits[path] = (hits[path] ?? 0) + 1;
    response.setHeader('Access-Control-Allow-Origin', '*');
    if (path === '/cut') { response.writeHead(200, { 'Content-Length': '64' }); response.write('owned'); setTimeout(() => request.socket.destroy(), 50); }
    else if (path === '/gone') { response.writeHead(404); response.end(); }
    else if (path === '/busy') { response.writeHead(503); response.end(); }
    else request.socket.destroy();
  });
  const origin = await listen(server);
  try {
    const result = await page.evaluate(async origin => {
      const { createTwitchMediaPlugin } = await import('/harness/src/twitch-shaka-transport.ts');
      const { mediaRetryTable, mediaRules } = await import('/harness/src/media-retry.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
      const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
      const table = mediaRetryTable(core), rules = mediaRules(core);
      // The core's rules with each wait a hundredth as long.
      const scaled: typeof rules = { ...rules, retryDelayMs: (...args) => { const ms = rules.retryDelayMs(...args); return ms === undefined ? undefined : ms / 100; } };
      const types = shaka.net.NetworkingEngine.RequestType, outcomes = [];
      for (const [path, type] of [['/drop-playlist', types.MANIFEST], ['/drop-segment', types.SEGMENT], ['/cut', types.SEGMENT], ['/gone', types.SEGMENT], ['/busy', types.SEGMENT]] as const) {
        const evidence = new TwitchMediaDiagnostics(); const refusals: unknown[] = [];
        const observe = ownedMediaObserver(() => true, evidence, () => {}, (http, gaveUp) => { refusals.push({ http, gaveUp }); });
        const plugin = createTwitchMediaPlugin(() => true, () => observe, limits, scaled);
        const request = shaka.net.NetworkingEngine.makeRequest([origin + path], shaka.net.NetworkingEngine.defaultRetryParameters());
        try { await plugin(origin + path, request, type, () => {}, () => {}).promise; } catch { /* given up */ }
        outcomes.push({ path, refusals, refusal: evidence.snapshot().refusal,
          reasons: refusals.map(value => core.mediaRetryGaveUpReason((value as { gaveUp: never }).gaveUp) ?? null) });
      }
      return outcomes;
    }, origin);
    expect(result).toEqual([
      { path: '/drop-playlist', refusals: [{ http: undefined, gaveUp: { kind: 'noAnswer' } }], refusal: 'fetch-rejected', reasons: ['networkFailed'] },
      { path: '/drop-segment', refusals: [{ http: undefined, gaveUp: { kind: 'noAnswer' } }], refusal: 'fetch-rejected', reasons: ['networkFailed'] },
      { path: '/cut', refusals: [{ http: 200, gaveUp: { kind: 'partialBody' } }], refusal: 'body-read', reasons: ['networkFailed'] },
      { path: '/gone', refusals: [{ http: 404, gaveUp: { kind: 'answered', httpStatus: 404 } }], refusal: 'http-status', reasons: [null] },
      // #1348: a status the rule retries, given up on, is the provider's refusal.
      { path: '/busy', refusals: [{ http: 503, gaveUp: { kind: 'answered', httpStatus: 503 } }], refusal: 'http-status', reasons: ['httpRejected'] },
    ]);
    // The first attempt and six retries without an answer or with a 503; one
    // cut body; one 404.
    expect(hits).toEqual({ '/drop-playlist': 7, '/drop-segment': 7, '/cut': 1, '/gone': 1, '/busy': 7 });
  } finally { await close(server); }
});

// The table any page uses answers every vector case as the core does.
test('the retry table answers the core retry vectors', async ({ page }) => {
  const vector = JSON.parse((await import('node:fs')).readFileSync(new URL('../../../conformance/feed/media-retry-delay.json', import.meta.url), 'utf8'));
  const answers = await page.evaluate(async cases => {
    const { mediaRetryTable, mediaRetryDelay, mediaRetry } = await import('/harness/src/media-retry.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const table = mediaRetry(JSON.parse(JSON.stringify(mediaRetryTable(core))));
    return cases.map((item: { input: { request: any; outcome: any; failedAttempts: number } }) => ({
      table: mediaRetryDelay(table, item.input.request, item.input.outcome, item.input.failedAttempts) ?? null,
      core: core.mediaRetryDelayMs(item.input.request, item.input.outcome, item.input.failedAttempts) ?? null }));
  }, vector.cases);
  expect(answers.map(answer => answer.table)).toEqual(vector.cases.map((item: { expected: number | null }) => item.expected));
  expect(answers.map(answer => answer.core)).toEqual(vector.cases.map((item: { expected: number | null }) => item.expected));
});
