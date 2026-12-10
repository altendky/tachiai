import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('./');
  await page.evaluate(async () => {
    const { AbemaProtectedDashPolicy } = await import('/harness/src/abema-protected-dash-policy.ts');
    const shaka = (await import('/harness/tests/abema-sdk.ts')).default;
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const requestMs = core.abemaRequestLimits().requestMs;
    const kid = '00112233-4455-6677-8899-aabbccddeeff', other = 'ffeeddcc-bbaa-9988-7766-554433221100';
    const common = (id = kid) => '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" xmlns:cenc="urn:mpeg:cenc:2013" cenc:default_KID="' + id + '"/>';
    const xml = (protection = common(), extra = '') => '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet>' + protection + '<Representation id="v"/>' + extra + '</AdaptationSet></Period></MPD>';
    const response = (body = '{"synthetic":"opaque"}', status = 200, type = 'basic', headers = {}) => {
      const value = new Response(body, { status, headers: { 'Content-Type': 'application/json', ...headers } });
      Object.defineProperty(value, 'type', { value: type }); return value;
    };
    const make = (options: any = {}) => {
      const calls: any[] = [], gate = { binds: 0, requests: 0, responses: 0, kids: [] as string[], pssh: [] as number[] };
      const manifest = location.origin + '/owned/manifest.mpd', licenseUri = location.origin + '/owned/license';
      const binding = { uri: manifest, licenseUri, nonce: 'a'.repeat(32), episodeId: '394-72_s10_p8529',
        mediaToken: 'PUBLIC_SYNTHETIC_TOKEN', userId: 'PUBLIC_SYNTHETIC_USER', deadlineMs: performance.now() + 20000, expiresAtMs: Date.now() + 60000, ...options.binding };
      const nativeFetch = options.fetch ?? (async (uri: string, init: RequestInit) => {
        calls.push({ uri, method: init.method, mode: init.mode, credentials: init.credentials, redirect: init.redirect, cache: init.cache,
          body: init.body ? [...new Uint8Array(init.body as ArrayBuffer)] : [] });
        return response();
      });
      const cdm = options.cdm ?? { bindInitialization: (kids: string[], pssh: Uint8Array) => { gate.binds++; gate.kids = [...kids]; gate.pssh = [...pssh]; },
        admitInitialRequest: () => { gate.requests++; }, expectResponse: (data: ArrayBuffer) => { gate.responses++; return data; } };
      const policy = new AbemaProtectedDashPolicy(binding, { fetch: nativeFetch, scope: options.scope,
        requestMs: 'requestMs' in options ? options.requestMs : requestMs,
        media: 'media' in options ? options.media : core.mediaRequestLimits(),
        admission: 'admission' in options ? options.admission : { ...core.dashAdmissionLimits(), ...core.dashManifestLimits() },
        transform: options.transform ?? (() => new TextEncoder().encode('{"owned":"transformed"}').buffer), cdm,
        fixture: options.production ? undefined : { manifest, licenseUri, media: (uri: string) => uri.startsWith(location.origin + '/owned/') && !new URL(uri).search, clock: options.clock } });
      let file = 'one', indexing = async () => {};
      const media = (name: string) => location.origin + '/owned/' + name;
      const stream = { originalId: 'v', encrypted: true, drmInfos: [], keyIds: new Set([kid.replaceAll('-', '')]),
        createSegmentIndex: () => indexing(), segmentIndex: { getIteratorForTime: () => { let done = false; return { next: () => {
          if (done) return { done: true }; done = true;
          return { done: false, value: { getUris: () => [media(file)], getStartByte: () => options.segmentBytes ? 0 : 10, getEndByte: () => options.segmentBytes ? options.segmentBytes - 1 : 19,
            getStartTime: () => 0, getEndTime: () => 2, initSegmentReference: { getUris: () => [media('init')], getStartByte: () => 0, getEndByte: () => null } } };
        } }; } } };
      const model = { variants: [{ video: stream }], presentationTimeline: { getSegmentAvailabilityStart: () => 0, getSegmentAvailabilityEnd: () => 2 } };
      const request = () => ({ uris: [binding.licenseUri], method: 'POST', body: new TextEncoder().encode('{"kids":["PUBLIC_SYNTHETIC_KID"],"type":"temporary"}').buffer,
        headers: {}, allowCrossSiteCredentials: false, licenseRequestType: 'license-request', sessionId: 'PUBLIC_SYNTHETIC_SESSION', streamDataCallback: null });
      const audit = (text = xml()) => policy.audit(new TextEncoder().encode(text));
      const plugin = () => {
        const original = shaka.net.NetworkingEngine.registerScheme; let installed: any;
        try {
          shaka.net.NetworkingEngine.registerScheme = ((scheme: string, callback: any) => { if (scheme === 'https') installed = callback; }) as any;
          policy.install();
        } finally { shaka.net.NetworkingEngine.registerScheme = original; }
        return installed;
      };
      return { policy, binding, calls, gate, stream, model, media, request, audit, plugin, file: (name: string) => { file = name; }, index: (work: () => Promise<void>) => { indexing = work; } };
    };
    (window as any).protectedPolicyTest = { make, xml, common, kid, other, response, shaka, requestMs };
  });
});

test('standard CENC binding publishes explicit temporary ClearKey before SDK filtering without reading key fields', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { make } = (window as any).protectedPolicyTest, f = make(); f.audit(); let observed: any;
    await f.policy.publish(f.model, async () => {
      const info = f.stream.drmInfos[0];
      observed = { keySystem: info.keySystem, cipher: info.encryptionScheme, session: info.sessionType,
        licenseBound: info.licenseServerUri === f.binding.licenseUri, persistent: info.persistentStateRequired, distinctive: info.distinctiveIdentifierRequired };
      // Neither policy publication pass may inspect the SDK's private key cache.
      Object.defineProperty(info, 'clearKeys', { get: () => { throw Error('Key cache inspected'); } });
    });
    return { observed, boundary: f.policy.boundary, stage: f.policy.publicationStage, kids: f.gate.kids,
      psshSize: f.gate.pssh.length, psshVersion: f.gate.pssh[8], binds: f.gate.binds };
  });
  expect(result).toEqual({ observed: { keySystem: 'org.w3.clearkey', cipher: 'cenc', session: 'temporary', licenseBound: true, persistent: false, distinctive: false },
    boundary: 'NONE', stage: 'PUBLISH', kids: ['00112233-4455-6677-8899-aabbccddeeff'], psshSize: 52, psshVersion: 1, binds: 1 });
});

test('malformed, conflicting and foreign protection declarations refuse before CDM binding', async ({ page }) => {
  const results = await page.evaluate(() => {
    const { make, xml, common, kid, other } = (window as any).protectedPolicyTest;
    const cases = [xml(''), xml(common('00000000-0000-0000-0000-000000000000')), xml(common('not-a-uuid')),
      xml(common().replace('value="cenc"', 'value="cbcs"')), xml(common() + common(other)),
      xml(common().replace('xmlns:cenc="urn:mpeg:cenc:2013"', 'xmlns:cenc="urn:foreign"')),
      xml(common()).replace('<AdaptationSet>', '<AdaptationSet xmlns="urn:foreign">'),
      xml(common(Array.from({ length: 17 }, (_, i) => '00112233-4455-6677-8899-' + (i + 1).toString(16).padStart(12, '0')).join(' ')))];
    return cases.map(text => { const f = make(); try { f.audit(text); } catch {} return { boundary: f.policy.boundary, binds: f.gate.binds, calls: f.calls.length }; });
  });
  for (const result of results) expect(result).toEqual({ boundary: 'PROTECTION', binds: 0, calls: 0 });
  expect(JSON.stringify(results)).not.toContain('PRIVATE');
});

test('opaque provider PSSH is inert while rebinding the program KID set is refused on refresh', async ({ page }) => {
  const result = await page.evaluate(() => {
    const { make, xml, common, other } = (window as any).protectedPolicyTest, f = make();
    const text = xml(common() + '<ContentProtection schemeIdUri="urn:uuid:81376844-f976-481e-a84e-cc25d39b0b33"><cenc:pssh xmlns:cenc="urn:mpeg:cenc:2013">AAECAwQ=</cenc:pssh></ContentProtection>');
    f.audit(text); f.audit(text); const before = f.gate.binds;
    try { f.audit(xml(common(other))); } catch {}
    return { before, after: f.gate.binds, boundary: f.policy.boundary, calls: f.calls.length };
  });
  expect(result).toEqual({ before: 2, after: 2, boundary: 'PROTECTION', calls: 0 });
});

// Android's rules, through the core's (#1375): a replay checks only the
// declared key IDs; a live source's refreshes keep the first protected
// manifest's protection shapes and markers. Licence URLs and payloads in the
// manifest are never read: the licence goes only to the bound URL.
test('protection a replay ignores is bound only by its first manifest on live', async ({ page }) => {
  const results = await page.evaluate(async liveSource => {
    const { make, xml, common } = (window as any).protectedPolicyTest;
    const scope = { mode: 'live', sourceId: liveSource, channelId: 'abema-news' };
    const live = () => make({ scope, binding: { episodeId: 'abema-news', scope, live: { type: 'channel', id: 'abema-news' }, expiresAtMs: Infinity, deadlineMs: 2 ** 40 } });
    const extras = ['<ContentProtection schemeIdUri="urn:uuid:81376844-f976-481e-a84e-cc25d39b0b33"><Laurl>PRIVATE_URL</Laurl></ContentProtection>',
      '<ContentProtection schemeIdUri="urn:uuid:81376844-f976-481e-a84e-cc25d39b0b33"><Unknown href="PRIVATE_URL"/></ContentProtection>',
      '<pssh>PRIVATE_PAYLOAD</pssh>', '<ContentProtection schemeIdUri="urn:mpeg:dash:sea:2012" licenseUrl="PRIVATE_URL"/>'];
    const out = [];
    for (const extra of extras) {
      const replay = make(); replay.audit(xml(common() + extra)); await replay.policy.publish(replay.model);
      const info = replay.stream.drmInfos[0];
      const started = live(); started.audit(xml(common() + extra)); started.audit(xml(common() + extra)); started.audit(xml());
      const added = live(); added.audit(xml()); let refused = false;
      try { added.audit(xml(common() + extra)); } catch { refused = added.policy.boundary === 'PROTECTION'; }
      out.push({ replay: replay.policy.boundary, license: info.licenseServerUri === replay.binding.licenseUri && !info.serverCertificateUri,
        started: started.policy.boundary, binds: started.gate.binds, refused });
    }
    return out;
  }, liveSource);
  for (const result of results) expect(result).toEqual({ replay: 'NONE', license: true, started: 'NONE', binds: 3, refused: true });
});

test('a live clear period plays between protected periods, as on Android; a clear start does not', async ({ page }) => {
  const result = await page.evaluate(async liveSource => {
    const { make, xml, common, kid, other } = (window as any).protectedPolicyTest;
    const scope = { mode: 'live', sourceId: liveSource, channelId: 'abema-news' };
    const live = () => make({ scope, binding: { episodeId: 'abema-news', scope, live: { type: 'channel', id: 'abema-news' }, expiresAtMs: Infinity, deadlineMs: 2 ** 40 } });
    const clear = '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic"><Period id="ad"><AdaptationSet><Representation id="c"/></AdaptationSet></Period></MPD>';
    const f = live(); f.audit(); await f.policy.publish(f.model);
    const protectedInfo = f.stream.drmInfos[0];
    // The SDK keeps the protected period's combined stream and adds the
    // clear period's own stream, which carries no protection.
    f.audit(clear);
    const clearStream = { ...f.stream, originalId: 'c', encrypted: false, drmInfos: [], keyIds: new Set() };
    f.model.variants.push({ video: clearStream });
    await f.policy.publish(f.model);
    const during = { boundary: f.policy.boundary, clearInfos: clearStream.drmInfos.length, protectedKept: f.stream.drmInfos[0].initData[0].initData.length === protectedInfo.initData[0].initData.length };
    f.audit(); await f.policy.publish(f.model);
    const after = { boundary: f.policy.boundary, binds: f.gate.binds, kids: f.gate.kids };
    // A clear stream may not claim a protected scope, and a protected stream may not turn clear.
    const scoped = live(); scoped.audit(); scoped.stream.encrypted = false; scoped.stream.keyIds = new Set(); let scopedRefused = false;
    try { await scoped.policy.publish(scoped.model); } catch { scopedRefused = scoped.policy.boundary === 'PROTECTION'; }
    const start = live(); let startRefused = false; try { start.audit(clear); } catch { startRefused = start.policy.boundary === 'PROTECTION'; }
    const marked = live(); marked.audit(); let markedRefused = false;
    try { marked.audit(clear.replace('<Representation id="c"/>', '<Representation id="c"/><pssh>PRIVATE</pssh>')); } catch { markedRefused = marked.policy.boundary === 'PROTECTION'; }
    const changed = live(); changed.audit(); changed.audit(clear); let changedRefused = false;
    try { changed.audit(xml(common(other))); } catch { changedRefused = changed.policy.boundary === 'PROTECTION'; }
    return { during, after, scopedRefused, startRefused, markedRefused, changedRefused, kid };
  }, liveSource);
  expect(result.during).toEqual({ boundary: 'NONE', clearInfos: 0, protectedKept: true });
  expect(result.after).toEqual({ boundary: 'NONE', binds: 2, kids: [result.kid] });
  expect(result).toMatchObject({ scopedRefused: true, startRefused: true, markedRefused: true, changedRefused: true });
});

test('clear, empty, foreign and changed stream KIDs never become fabricated encrypted models', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { make, xml, common, other } = (window as any).protectedPolicyTest, out = [];
    for (const change of ['clear', 'empty', 'foreign', 'changed', 'scope']) {
      const f = make(); f.audit(['scope', 'changed'].includes(change) ? xml(common() + '<Representation id="other">' + common(other) + '</Representation>') : undefined);
      if (change === 'changed') { f.stream.originalId = null; await f.policy.publish(f.model); f.stream.keyIds = new Set([other.replaceAll('-', '')]); }
      if (change === 'clear') f.stream.encrypted = false;
      if (change === 'empty') f.stream.keyIds.clear();
      if (change === 'foreign' || change === 'scope') f.stream.keyIds = new Set([other.replaceAll('-', '')]);
      try { await f.policy.publish(f.model); } catch {}
      out.push(f.policy.boundary);
    }
    return out;
  });
  expect(results).toEqual(Array(5).fill('PROTECTION'));
});

test('missing or repeated public representation IDs retain global source binding without an artificial ID gate', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { make, xml, common } = (window as any).protectedPolicyTest, out = [];
    for (const text of [xml().replace(' id="v"', ''), xml(common(), '<Representation id="v"/>')]) {
      const f = make(); f.audit(text); f.stream.originalId = null; await f.policy.publish(f.model); out.push(f.policy.boundary);
    }
    return out;
  });
  expect(results).toEqual(['NONE', 'NONE']);
});

test('protected media retains exact reference/range/stream ownership and only current plus previous snapshots', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { make, shaka } = (window as any).protectedPolicyTest;
    const request = (f: any, name: string, range = 'bytes=10-19') => ({ uris: [f.media(name)], method: 'GET', body: null, headers: { Range: range } });
    const context = (f: any) => ({ stream: f.stream, type: shaka.net.NetworkingEngine.AdvancedRequestType.MEDIA_SEGMENT });
    const f = make(); f.audit(); await f.policy.publish(f.model); f.file('two'); await f.policy.publish(f.model);
    await f.policy.admitPlayback(1, request(f, 'one'), context(f)); f.file('three'); await f.policy.publish(f.model);
    try { await f.policy.admitPlayback(1, request(f, 'one'), context(f)); } catch {}
    const denied = [];
    for (const kind of ['range', 'stream', 'uri']) {
      const a = make(); a.audit(); await a.policy.publish(a.model);
      try { await a.policy.admitPlayback(1, request(a, kind === 'uri' ? 'undeclared' : 'one', kind === 'range' ? 'bytes=10-20' : undefined),
        kind === 'stream' ? { ...context(a), stream: {} } : context(a)); } catch {}
      denied.push(a.policy.boundary);
    }
    return { previousRetired: f.policy.boundary, denied };
  });
  expect(result).toEqual({ previousRetired: 'UNDECLARED', denied: ['UNDECLARED', 'UNDECLARED', 'UNDECLARED'] });
});

test('normal selected replay keeps bounded requests past 120 seconds, 64 segments and 64 MiB until provider expiry', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { make, shaka } = (window as any).protectedPolicyTest;
    const results = [];
    for (const [index, episodeId] of ['394-72_s10_p8529', '394-72_s10_p8530'].entries()) {
      let now = 100, wall = 100000, fetches = 0;
      const size = 1024 * 1024, scope = { mode: 'app', episodeId,
        sourceId: '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-00000000000' + (index + 1) };
      const f = make({ scope, clock: { now: () => now, wall: () => wall }, segmentBytes: size,
        binding: { episodeId, scope, deadlineMs: 600100, expiresAtMs: 700000 },
        fetch: async () => { fetches++; return new Response(new Uint8Array(size), { status: 206,
          headers: { 'Content-Range': 'bytes 0-' + (size - 1) + '/' + size, 'Content-Length': String(size) } }); } });
      f.audit(); await f.policy.publish(f.model); const plugin = f.plugin();
      for (let count = 0; count < 65; count++) {
        const request = { uris: [f.media('one')], method: 'GET', body: null, headers: { Range: 'bytes=0-' + (size - 1) } };
        await f.policy.admitPlayback(shaka.net.NetworkingEngine.RequestType.SEGMENT, request,
          { stream: f.stream, type: shaka.net.NetworkingEngine.AdvancedRequestType.MEDIA_SEGMENT });
        const response = await plugin(request.uris[0], request, shaka.net.NetworkingEngine.RequestType.SEGMENT, () => {}, () => {}).promise;
        if (response.data.byteLength !== size) throw Error('Owned size mismatch');
        now += 2000; wall += 2000;
      }
      f.policy.active(); const advanced = now > 120000 && f.policy.counts.segment === 65 && f.policy.boundary === 'NONE';
      now = 600099; wall = 699999; f.policy.active();
      now++; wall++; let expired = false; try { f.policy.active(); } catch { expired = true; }
      results.push({ advanced, fetches, expired, boundary: f.policy.boundary }); f.policy.close();
    }
    return results;
  });
  expect(result).toEqual(Array(2).fill({ advanced: true, fetches: 65, expired: true, boundary: 'EXPIRED' }));
});

test('normal lifetime requires an independent matching scope and retires on original clock rollback', async ({ page }) => {
  const result = await page.evaluate(() => {
    const { make } = (window as any).protectedPolicyTest;
    const scope = { mode: 'app', episodeId: '394-72_s10_p8530',
      sourceId: '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000002' };
    let now = 100, wall = 100000, mismatched = false, unscoped = false;
    const options = { scope, binding: { episodeId: scope.episodeId, scope, deadlineMs: 600100, expiresAtMs: 700000 }, clock: { now: () => now, wall: () => wall } };
    try { make({ ...options, scope: { ...scope, episodeId: 'foreign' } }); } catch { mismatched = true; }
    try { make({ ...options, scope: undefined }); } catch { unscoped = true; }
    const f = make(options); now++; wall++; f.policy.active(); now--;
    let rolledBack = false; try { f.policy.active(); } catch { rolledBack = true; }
    return { mismatched, unscoped, rolledBack, boundary: f.policy.boundary, fetches: f.calls.length };
  });
  expect(result).toEqual({ mismatched: true, unscoped: true, rolledBack: true, boundary: 'EXPIRED', fetches: 0 });
});

test('SDK filtering cannot replace protection metadata and index construction cannot dispatch media', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { make, shaka } = (window as any).protectedPolicyTest;
    const filtered = make(); filtered.audit();
    try { await filtered.policy.publish(filtered.model, async () => { filtered.stream.drmInfos[0].licenseServerUri = 'https://foreign.invalid/'; }); } catch {}
    const indexing = make(); indexing.audit(); indexing.index(async () => {
      await indexing.policy.admitPlayback(1, { uris: [indexing.media('one')], method: 'GET', body: null, headers: { Range: 'bytes=10-19' } },
        { stream: indexing.stream, type: shaka.net.NetworkingEngine.AdvancedRequestType.MEDIA_SEGMENT });
    });
    try { await indexing.policy.publish(indexing.model); } catch {}
    return [filtered.policy.boundary, indexing.policy.boundary];
  });
  expect(result).toEqual(['PROTECTION', 'EARLY_INDEX']);
});

test('one owned LICENSE receipt uses normal Fetch options and exact response identity before opaque transformation', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { make, shaka } = (window as any).protectedPolicyTest, f = make(); f.audit(); const request = f.request();
    await f.policy.admitPlayback(2, request); const plugin = f.plugin();
    const response = await plugin(f.binding.licenseUri, request, 2, () => {}, () => {}).promise;
    f.policy.filterResponse(shaka.net.NetworkingEngine.RequestType.LICENSE, response);
    const before = f.policy.licenseEvidence();
    try { f.policy.filterResponse(2, response); } catch {}
    return { before, after: f.policy.licenseEvidence(), boundary: f.policy.boundary,
      gate: { requests: f.gate.requests, responses: f.gate.responses }, calls: f.calls.map(({ uri, body, ...rest }: any) => rest),
      headers: request.headers, transformed: new TextDecoder().decode(response.data) };
  });
  expect(result.before).toEqual({ licenseRequests: 1, licenseResponses: 1, licenseStatus: 200, licenseTransformed: true });
  expect(result.after).toEqual(result.before); expect(result.boundary).toBe('PROTECTION');
  expect(result.gate).toEqual({ requests: 1, responses: 1 });
  expect(result.calls).toEqual([{ method: 'POST', mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store' }]);
  expect(result.headers).toEqual({ 'Content-Type': 'application/json' }); expect(result.transformed).toBe('{"owned":"transformed"}');
});

test('changed challenge/URI/headers and repeated admission or dispatch fail before a second Fetch', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { make } = (window as any).protectedPolicyTest, results = [];
    for (const kind of ['body', 'uri', 'headers', 'admit', 'dispatch']) {
      const f = make(); f.audit(); const request = f.request(); await f.policy.admitPlayback(2, request); const plugin = f.plugin();
      if (kind === 'body') new Uint8Array(request.body)[0] ^= 1;
      if (kind === 'uri') request.uris[0] += '?changed';
      if (kind === 'headers') request.headers.Authorization = 'PRIVATE_TOKEN';
      if (kind === 'admit') { try { await f.policy.admitPlayback(2, f.request()); } catch {} }
      try { await plugin(f.binding.licenseUri, request, 2, () => {}, () => {}).promise; } catch {}
      if (kind === 'dispatch') { try { await plugin(f.binding.licenseUri, request, 2, () => {}, () => {}).promise; } catch {} }
      results.push({ kind, boundary: f.policy.boundary, fetches: f.calls.length, transformed: f.policy.licenseEvidence().licenseTransformed });
    }
    return results;
  });
  expect(results.map(x => x.boundary)).toEqual(Array(5).fill('PROTECTION'));
  expect(results.map(x => x.fetches)).toEqual([0, 0, 0, 0, 1]);
  expect(results.every(x => !x.transformed)).toBe(true); expect(JSON.stringify(results)).not.toContain('PRIVATE');
});

test('renewal, certificate and mismatched native request bindings never dispatch', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { make } = (window as any).protectedPolicyTest, out = [];
    for (const type of ['license-renewal', 'individualization-request', 'license-release', 'certificate', 'gate']) {
      const f = make(type === 'gate' ? { cdm: { bindInitialization: () => {}, admitInitialRequest: () => { throw Error('Native mismatch'); }, expectResponse: (data: ArrayBuffer) => data } } : undefined);
      f.audit(); const request = f.request(); request.licenseRequestType = type;
      if (type === 'gate') request.licenseRequestType = 'license-request';
      try { await f.policy.admitPlayback(type === 'certificate' ? 5 : 2, request); } catch {}
      out.push({ boundary: f.policy.boundary, calls: f.calls.length });
    }
    return out;
  });
  for (const result of results) expect(result).toEqual({ boundary: 'PROTECTION', calls: 0 });
});

test('unreadable license failure omits status despite earlier MPD200 and preserves first refusal', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { make } = (window as any).protectedPolicyTest;
    const f = make({ fetch: async () => { throw new TypeError('PRIVATE_CORS_FAILURE'); } }); f.audit(); f.policy.http = 200;
    const request = f.request(); await f.policy.admitPlayback(2, request); const plugin = f.plugin();
    try { await plugin(f.binding.licenseUri, request, 2, () => {}, () => {}).promise; } catch {}
    const before = { boundary: f.policy.boundary, ...f.policy.licenseEvidence() };
    f.policy.close(); try { await f.policy.admitPlayback(2, f.request()); } catch {}
    return { before, after: { boundary: f.policy.boundary, ...f.policy.licenseEvidence() }, mediaHttp: f.policy.http };
  });
  expect(result.before).toEqual({ boundary: 'NETWORK', licenseRequests: 1, licenseResponses: 0, licenseTransformed: false });
  expect(result.after).toEqual(result.before); expect(result.mediaHttp).toBe(200);
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
});

test('license HTTP/MIME/size/transform refusals retain only bounded status and never call the CDM response gate', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { make, response } = (window as any).protectedPolicyTest, out = [];
    for (const kind of ['http', 'mime', 'length', 'body', 'json', 'transform']) {
      const f = make({ fetch: async () => response(kind === 'body' ? 'x'.repeat(65537) : kind === 'json' ? '{' : undefined,
        kind === 'http' ? 403 : 200, 'basic', kind === 'mime' ? { 'Content-Type': 'text/plain' } : kind === 'length' ? { 'Content-Length': '65537' } : {}),
        ...(kind === 'transform' ? { transform: () => { throw Error('PRIVATE_HELPER_FAILURE'); } } : {}) });
      f.audit(); const request = f.request(); await f.policy.admitPlayback(2, request); const plugin = f.plugin();
      try { const result = await plugin(f.binding.licenseUri, request, 2, () => {}, () => {}).promise; f.policy.filterResponse(2, result); } catch {}
      out.push({ boundary: f.policy.boundary, gate: f.gate.responses, ...f.policy.licenseEvidence() });
    }
    return out;
  });
  expect(results.map(x => x.boundary)).toEqual(['HTTP', 'PROTECTION', 'LIMIT', 'LIMIT', 'PROTECTION', 'PROTECTION']);
  expect(results.map(x => x.licenseStatus)).toEqual([403, 200, 200, 200, 200, 200]);
  expect(results.every(x => x.gate === 0 && x.licenseResponses === 0 && !x.licenseTransformed)).toBe(true);
});

// How the license request ended, as Android's helper reports its license step
// (#1258): no answer, a status other than 200, or a refused answer. A
// cancelled or never-sent request reports nothing.
test('the license outcome reports how the request ended, never its body', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { make, response } = (window as any).protectedPolicyTest, out: Record<string, unknown> = {};
    const run = async (name: string, options?: any, cancel = false) => {
      const f = make(options); f.audit(); const request = f.request();
      try { await f.policy.admitPlayback(2, request); } catch {}
      const operation = f.plugin()(f.binding.licenseUri, request, 2, () => {}, () => {});
      if (cancel) await operation.abort();
      try { const result = await operation.promise; f.policy.filterResponse(2, result); } catch {}
      out[name] = f.policy.licenseOutcome();
    };
    const pending = async (_uri: string, init: RequestInit) => new Promise<Response>((_resolve, reject) =>
      init.signal!.addEventListener('abort', () => reject(new DOMException('PRIVATE_ABORT', 'AbortError')), { once: true }));
    await run('accepted');
    await run('noAnswer', { fetch: async () => { throw new TypeError('PRIVATE_CORS_FAILURE'); } });
    await run('forbidden', { fetch: async () => response('PRIVATE_BODY', 403) });
    await run('missing', { fetch: async () => response(undefined, 404) });
    await run('noContent', { fetch: async () => response(null, 204) });
    await run('mime', { fetch: async () => response(undefined, 200, 'basic', { 'Content-Type': 'text/plain' }) });
    await run('json', { fetch: async () => response('{') });
    await run('transform', { transform: () => { throw Error('PRIVATE_HELPER_FAILURE'); } });
    await run('opaque', { fetch: async () => response(undefined, 200, 'opaque') });
    await run('cancelled', { fetch: pending }, true);
    await run('neverSent', { cdm: { bindInitialization: () => {}, admitInitialRequest: () => { throw Error('Native mismatch'); }, expectResponse: (data: ArrayBuffer) => data } });
    return out;
  });
  expect(results).toEqual({
    accepted: { failure: 'NONE', http: 0 },
    noAnswer: { failure: 'NO_ANSWER', http: 0 },
    forbidden: { failure: 'REFUSED', http: 403 },
    missing: { failure: 'REFUSED', http: 404 },
    noContent: { failure: 'REFUSED', http: 204 },
    mime: { failure: 'REFUSED', http: 200 },
    json: { failure: 'REFUSED', http: 200 },
    transform: { failure: 'REFUSED', http: 200 },
    opaque: { failure: 'REFUSED', http: 0 },
    cancelled: { failure: 'NONE', http: 0 },
    neverSent: { failure: 'NONE', http: 0 },
  });
  expect(JSON.stringify(results)).not.toContain('PRIVATE');
});

// Android's helper timer ends its license step as a preparation timeout,
// after the shared core's limit for one request (#1258).
test('a license request that outlives the core limit reports the timeout, not a missing answer', async ({ page }) => {
  test.setTimeout(60000);
  const result = await page.evaluate(async () => {
    const { make, requestMs } = (window as any).protectedPolicyTest;
    let sent = 0;
    const f = make({ fetch: async (_uri: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      sent = performance.now();
      init.signal!.addEventListener('abort', () => reject(new DOMException('PRIVATE_TIMEOUT', 'TimeoutError')), { once: true });
    }), binding: { deadlineMs: performance.now() + 40000 } });
    f.audit(); const request = f.request(); await f.policy.admitPlayback(2, request);
    try { await f.plugin()(f.binding.licenseUri, request, 2, () => {}, () => {}).promise; } catch {}
    return { requestMs, waited: performance.now() - sent, outcome: f.policy.licenseOutcome(), boundary: f.policy.boundary };
  });
  expect(result.requestMs).toBe(15000);
  expect(result.waited).toBeGreaterThanOrEqual(result.requestMs - 50);
  expect(result.waited).toBeLessThan(result.requestMs + 5000);
  expect({ outcome: result.outcome, boundary: result.boundary }).toEqual({ outcome: { failure: 'TIMEOUT', http: 0 }, boundary: 'NETWORK' });
});

test('the policy refuses a request limit that is not a bounded whole number of milliseconds', async ({ page }) => {
  const refused = await page.evaluate(async () => {
    const { make } = (window as any).protectedPolicyTest;
    return [undefined, 0, -1, 1.5, 120001, Number.NaN, '15000'].map(requestMs => {
      try { make({ requestMs }); return false; } catch { return true; }
    });
  });
  expect(refused).toEqual([true, true, true, true, true, true, true]);
});

test('the policy refuses missing or unbounded media request limits', async ({ page }) => {
  const refused = await page.evaluate(async () => {
    const { make } = (window as any).protectedPolicyTest;
    const responseBytes = 32 * 1024 * 1024, manifestBytes = 11322112;
    return [undefined, {}, { headersMs: 0, stallMs: 10000, responseBytes, manifestBytes }, { headersMs: 15000, stallMs: 120001, responseBytes, manifestBytes },
      { headersMs: 1.5, stallMs: 10, responseBytes, manifestBytes }, { headersMs: 15000, stallMs: 10000, manifestBytes },
      { headersMs: 15000, stallMs: 10000, responseBytes: 0, manifestBytes }, { headersMs: 15000, stallMs: 10000, responseBytes },
      { headersMs: 15000, stallMs: 10000, responseBytes, manifestBytes: 0 }]
      .map(media => { try { make({ media }); return false; } catch { return true; } });
  });
  expect(refused).toEqual([true, true, true, true, true, true, true, true, true]);
});

// The core's response limit (#1357), as Android's data source applies it: a
// declared range is not bounded when the manifest is admitted; a request for
// a range longer than a response may carry is refused once it is answered,
// before its body. A small limit stands in for the core's 32 MiB.
test('a declared range over the response limit is admitted and its request refused before the body', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { make, shaka } = (window as any).protectedPolicyTest;
    const results = [];
    for (const size of [64, 65]) {
      const scope = { mode: 'app', episodeId: '394-72_s10_p8529', sourceId: '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000001' };
      let fetches = 0, pulled = 0;
      const fetch = async () => {
        fetches++;
        const body = new ReadableStream<Uint8Array>({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(size)); controller.close(); } });
        return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-' + (size - 1) + '/' + size } });
      };
      const f = make({ scope, segmentBytes: size, binding: { scope, deadlineMs: performance.now() + 60000, expiresAtMs: Date.now() + 60000 },
        media: { headersMs: 400, stallMs: 300, responseBytes: 64, manifestBytes: 11322112 }, fetch });
      f.audit(); let published = true; try { await f.policy.publish(f.model); } catch { published = false; }
      let bytes = 0;
      if (published) {
        const plugin = f.plugin(), request = { uris: [f.media('one')], method: 'GET', body: null, headers: { Range: 'bytes=0-' + (size - 1) } };
        await f.policy.admitPlayback(shaka.net.NetworkingEngine.RequestType.SEGMENT, request,
          { stream: f.stream, type: shaka.net.NetworkingEngine.AdvancedRequestType.MEDIA_SEGMENT });
        try { bytes = (await plugin(request.uris[0], request, shaka.net.NetworkingEngine.RequestType.SEGMENT, () => {}, () => {}).promise).data.byteLength; } catch {}
      }
      results.push({ size, published, fetches, read: pulled > 0 && bytes > 0, bytes, boundary: f.policy.boundary });
      f.policy.close();
    }
    return results;
  });
  expect(results).toEqual([
    { size: 64, published: true, fetches: 1, read: true, bytes: 64, boundary: 'NONE' },
    { size: 65, published: true, fetches: 1, read: false, bytes: 0, boundary: 'LIMIT' },
  ]);
});

// The shared core's media limits (#1263): no headers in time, or a stalled
// body, is a request without a usable answer (Android's REQUEST_FAILED); a
// body that keeps arriving has no overall limit, and a cancelled request is
// no failure of the media. A refused status is Android's HTTP_REJECTED with it.
// Through a route an initialization segment's whole request ends at callMs, as
// Android's routed call timeout, while a media segment's body keeps arriving.
test('a media request without headers in time or with a stalled body ends without an answer; a slow steady body completes', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { make, shaka } = (window as any).protectedPolicyTest;
    const results = [], size = 48;
    for (const kind of ['silent', 'stall', 'steady', 'cancelled', 'refused', 'routed-segment', 'routed-init']) {
      const routed = kind.startsWith('routed-'), init = kind === 'routed-init';
      const scope = { mode: 'app', episodeId: '394-72_s10_p8529', sourceId: '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000001' };
      const fetch = async (_uri: string, init: RequestInit) => {
        const signal = init.signal!;
        if (kind === 'refused') return new Response('PUBLIC_SYNTHETIC_REFUSAL', { status: 403 });
        if (kind === 'silent' || kind === 'cancelled') return new Promise<Response>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new DOMException('Owned abort', 'AbortError')), { once: true }));
        let parts = 0, timer: ReturnType<typeof setInterval>;
        const body = new ReadableStream<Uint8Array>({ start(controller) {
          signal.addEventListener('abort', () => { clearInterval(timer); controller.error(new DOMException('Owned abort', 'AbortError')); }, { once: true });
          controller.enqueue(new Uint8Array(4)); parts++;
          if (kind === 'steady' || routed) timer = setInterval(() => {
            controller.enqueue(new Uint8Array(4)); if (++parts === size / 4) { clearInterval(timer); controller.close(); }
          }, 100);
        } });
        return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-' + (size - 1) + '/' + size, 'Content-Length': String(size) } });
      };
      const f = make({ scope, segmentBytes: size, binding: { scope, deadlineMs: performance.now() + 60000, expiresAtMs: Date.now() + 60000 },
        media: routed ? { headersMs: 400, stallMs: 300, responseBytes: 32 * 1024 * 1024, manifestBytes: 11322112, callMs: 500, setupMs: 400 } :
          { headersMs: 400, stallMs: 300, responseBytes: 32 * 1024 * 1024, manifestBytes: 11322112 }, fetch });
      f.audit(); await f.policy.publish(f.model); const plugin = f.plugin();
      const request = { uris: [f.media(init ? 'init' : 'one')], method: 'GET', body: null, headers: { Range: 'bytes=0-' + (init ? '' : size - 1) } };
      await f.policy.admitPlayback(shaka.net.NetworkingEngine.RequestType.SEGMENT, request,
        { stream: f.stream, type: init ? shaka.net.NetworkingEngine.AdvancedRequestType.INIT_SEGMENT : shaka.net.NetworkingEngine.AdvancedRequestType.MEDIA_SEGMENT });
      const started = performance.now();
      const operation = plugin(request.uris[0], request, shaka.net.NetworkingEngine.RequestType.SEGMENT, () => {}, () => {});
      if (kind === 'cancelled') setTimeout(() => operation.abort(), 100);
      let bytes = 0; try { bytes = (await operation.promise).data.byteLength; } catch {}
      results.push({ kind, bytes, waited: performance.now() - started, media: f.policy.mediaOutcome(), boundary: f.policy.boundary });
      f.policy.close();
    }
    return results;
  });
  const [silent, stall, steady, cancelled, refused, routedSegment, routedInit] = results;
  const none = { failure: 'NONE', http: 0 }, unanswered = { failure: 'NO_ANSWER', http: 0 };
  expect(silent).toMatchObject({ bytes: 0, media: unanswered, boundary: 'NETWORK' });
  expect(silent.waited).toBeGreaterThanOrEqual(390); expect(silent.waited).toBeLessThan(2000);
  expect(stall).toMatchObject({ bytes: 0, media: unanswered, boundary: 'NETWORK' });
  expect(stall.waited).toBeGreaterThanOrEqual(290); expect(stall.waited).toBeLessThan(2000);
  expect(steady).toMatchObject({ bytes: 48, media: none, boundary: 'NONE' }); expect(steady.waited).toBeGreaterThan(1000);
  expect(cancelled).toMatchObject({ bytes: 0, media: none });
  expect(refused).toMatchObject({ bytes: 0, media: { failure: 'REFUSED', http: 403 }, boundary: 'HTTP' });
  expect(routedSegment).toMatchObject({ bytes: 48, media: none, boundary: 'NONE' }); expect(routedSegment.waited).toBeGreaterThan(1000);
  expect(routedInit).toMatchObject({ bytes: 0, media: unanswered, boundary: 'NETWORK' });
  expect(routedInit.waited).toBeGreaterThanOrEqual(490); expect(routedInit.waited).toBeLessThan(900);
});

test('forged or replaced response data cannot reach the transform callback', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { make } = (window as any).protectedPolicyTest, out = [];
    for (const kind of ['object', 'request', 'data']) {
      let transformed = 0; const f = make({ transform: () => { transformed++; return new ArrayBuffer(1); } }); f.audit();
      const request = f.request(); await f.policy.admitPlayback(2, request); const plugin = f.plugin();
      let response = await plugin(f.binding.licenseUri, request, 2, () => {}, () => {}).promise;
      if (kind === 'object') response = { ...response };
      if (kind === 'request') response.originalRequest = { ...request };
      if (kind === 'data') response.data = new TextEncoder().encode('{"synthetic":"replaced"}').buffer;
      try { f.policy.filterResponse(2, response); } catch {}
      out.push({ boundary: f.policy.boundary, transformed });
    }
    return out;
  });
  expect(results).toEqual(Array(3).fill({ boundary: 'PROTECTION', transformed: 0 }));
});

test('cancellation and expiry retire pending license responses without adopting a late success', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { make, response } = (window as any).protectedPolicyTest;
    let release: any; const f = make({ fetch: () => new Promise(resolve => { release = resolve; }) }); f.audit();
    const request = f.request(); await f.policy.admitPlayback(2, request); const plugin = f.plugin();
    const operation = plugin(f.binding.licenseUri, request, 2, () => {}, () => {}).promise; f.policy.close(); release(response());
    try { await operation; } catch {}
    const expired = make(); expired.audit(); const now = Date.now; Date.now = () => now() + 120000;
    try { expired.policy.active(); } catch {} finally { Date.now = now; }
    return { cancelled: f.policy.boundary, late: f.policy.licenseEvidence(), gate: f.gate.responses, expired: expired.policy.boundary };
  });
  expect(result).toEqual({ cancelled: 'CANCELLED', late: { licenseRequests: 1, licenseResponses: 0, licenseTransformed: false }, gate: 0, expired: 'EXPIRED' });
});

test('production source/token/CID/license and bounded lifetime are independently validated without network', async ({ page }) => {
  const result = await page.evaluate(() => {
    const { make } = (window as any).protectedPolicyTest;
    const uri = 'https://vod-abematv.akamaized.net/program/394-72_s10_p8529/manifest.mpd?t=PUBLIC_SYNTHETIC_TOKEN&enc=clear';
    const licenseUri = 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=PUBLIC_SYNTHETIC_TOKEN&ct=program&cid=394-72_s10_p8529';
    let valid = false; try { const f = make({ production: true, binding: { uri, licenseUri } }); f.policy.close(); valid = true; } catch {}
    const denied = [{ uri: uri.replace('enc=clear', 'enc=wv') }, { uri: uri + '&t=duplicate' },
      { licenseUri: licenseUri.replace('PUBLIC_SYNTHETIC_TOKEN', 'another') }, { licenseUri: licenseUri.replace('cid=394-72_s10_p8529', 'cid=another') },
      { licenseUri: licenseUri.replace('license.p-c3-e.abema-tv.com', 'foreign.invalid') }, { userId: '' }, { episodeId: 'another' },
      { deadlineMs: performance.now() + 121000, expiresAtMs: Date.now() + 180000 }, { expiresAtMs: Date.now() - 1 }].map(change => {
      try { make({ production: true, binding: { uri, licenseUri, ...change } }); return false; } catch { return true; }
    });
    const rollback = make(); const now = Date.now; Date.now = () => now() - 1000;
    try { rollback.policy.active(); } catch {} finally { Date.now = now; }
    return { valid, denied, rollback: rollback.policy.boundary };
  });
  expect(result).toEqual({ valid: true, denied: Array(9).fill(true), rollback: 'EXPIRED' });
});

const liveSource = '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000003';
test('live channel and slot sources bind their own MPD path, legacy query and ct license; a channel has no provider window', async ({ page }) => {
  const result = await page.evaluate(liveSource => {
    const { make } = (window as any).protectedPolicyTest;
    const token = 'PUBLIC_SYNTHETIC_TOKEN', channel = { mode: 'live', sourceId: liveSource, channelId: 'abema-news' };
    const slot = { ...channel, slotId: 'SLOT_1' };
    const channelUri = 'https://ds-linear-abematv.akamaized.net/channel/abema-news/1080/playlist.mpd?t=' + token + '&enc=clear&dt=pc_chrome&ut=1';
    const channelLicense = 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=' + token + '&cid=abema-news&ct=channel';
    const slotUri = 'https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd?t=' + token + '&enc=clear&dt=pc_unknown&ut=1&ccf=0';
    const slotLicense = 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=' + token + '&cid=SLOT_1&ct=slot';
    const channelBinding = { uri: channelUri, licenseUri: channelLicense, episodeId: 'abema-news', scope: channel,
      live: { type: 'channel', id: 'abema-news' }, deadlineMs: performance.now() + 2 ** 40, expiresAtMs: Infinity };
    const slotBinding = { uri: slotUri, licenseUri: slotLicense, episodeId: 'SLOT_1', scope: slot,
      live: { type: 'slot', id: 'SLOT_1' }, expiresAtMs: Date.now() + 60000 };
    const accepted = (scope: unknown, binding: unknown) => { try { make({ production: true, scope, binding }).policy.close(); return true; } catch { return false; } };
    const valid = [accepted(channel, channelBinding), accepted(slot, slotBinding),
      // A slot airing now plays its channel.
      accepted(slot, { ...channelBinding, scope: slot })];
    const denied = [
      { uri: channelUri.replace('enc=clear', 'enc=wv') }, { uri: channelUri.replace('dt=pc_chrome', 'dt=android') },
      { uri: channelUri.replace('&ut=1', '') }, { uri: channelUri + '&extra=1' }, { uri: channelUri.replace('/channel/abema-news/', '/channel/abema-anime/') },
      { uri: channelUri.replace(token, 'another') }, { licenseUri: channelLicense.replace('ct=channel', 'ct=slot') },
      { licenseUri: channelLicense.replace('cid=abema-news', 'cid=abema-anime') }, { licenseUri: channelLicense + '&dt=x' },
      { expiresAtMs: Date.now() + 60000 }, { live: undefined }, { live: { type: 'slot', id: 'abema-news' } }, { episodeId: 'abema-anime' },
    ].map(change => !accepted(channel, { ...channelBinding, ...change }));
    const slotDenied = [{ uri: slotUri.replace('&ccf=0', '') }, { licenseUri: slotLicense.replace('ct=slot', 'ct=channel') },
      { expiresAtMs: Infinity }, { uri: slotUri.replace('/SLOT_1/', '/SLOT_2/') }].map(change => !accepted(slot, { ...slotBinding, ...change }));
    return { valid, denied, slotDenied, replayScopeRefused: !accepted({ mode: 'app', sourceId: liveSource, episodeId: 'abema-news' }, channelBinding) };
  }, liveSource);
  expect(result).toEqual({ valid: [true, true, true], denied: Array(13).fill(true), slotDenied: Array(4).fill(true), replayScopeRefused: true });
});

test('a live manifest keeps refreshing within its rate; every manifest drops its clock sources; a replay keeps both limits', async ({ page }) => {
  const result = await page.evaluate(async liveSource => {
    const { make, xml, shaka } = (window as any).protectedPolicyTest;
    const scope = { mode: 'live', sourceId: liveSource, channelId: 'abema-news' };
    const timed = (scheme: string) => xml().replace('<Period>', '<UTCTiming schemeIdUri="urn:mpeg:dash:utc:' + scheme + ':2014" value="https://time.invalid/"/><Period>');
    let body = timed('http-xsdate'), now = 100;
    const fetch = async () => new Response(body, { status: 200, headers: { 'Content-Type': 'application/dash+xml' } });
    const live = (options = {}) => make({ scope, fetch, clock: { now: () => now, wall: () => Date.now() }, ...options,
      binding: { episodeId: 'abema-news', scope, live: { type: 'channel', id: 'abema-news' }, expiresAtMs: Infinity, deadlineMs: 2 ** 40 } });
    const load = async (f: any) => {
      const request = { uris: [f.binding.uri], method: 'GET', body: null, headers: {} };
      await f.policy.admit(shaka.net.NetworkingEngine.RequestType.MANIFEST, request);
      return f.plugin()(request.uris[0], request, shaka.net.NetworkingEngine.RequestType.MANIFEST, () => {}, () => {}).promise;
    };
    const f = live(); let refreshes = 0;
    for (; refreshes < 6; refreshes++) await load(f);
    const response = await load(f), text = new TextDecoder().decode(response.data);
    const stripped = !text.includes('UTCTiming') && text.includes('cenc:default_KID') && f.policy.boundary === 'NONE';
    for (let count = 7; count < 60; count++) await load(f);
    let rated = false; try { await load(f); } catch { rated = f.policy.boundary === 'LIMIT'; }
    const later = live(); for (let count = 0; count < 60; count++) await load(later);
    now += 60001; let recovered = false; try { await load(later); recovered = later.policy.boundary === 'NONE'; } catch {}
    body = xml().replace('<Period>', '<Period><UTCTiming schemeIdUri="urn:mpeg:dash:utc:http-xsdate:2014" value="https://time.invalid/"/>');
    // Android ignores every UTCTiming, nested or in a replay (#1375).
    const loaded = async (f: any) => { try { return !new TextDecoder().decode((await load(f)).data).includes('UTCTiming') && f.policy.boundary === 'NONE'; }
      catch { return false; } };
    const nestedStripped = await loaded(live());
    body = timed('http-xsdate');
    const replayStripped = await loaded(make({ fetch }));
    // A replay's manifest loads: one and the core's six retries (#1279).
    body = xml(); const counted = make({ fetch }); let eighth = false;
    for (let count = 0; count < 7; count++) await load(counted);
    try { await load(counted); } catch { eighth = counted.policy.boundary === 'LIMIT'; }
    return { stripped, rated, recovered, nestedStripped, replayStripped, eighth };
  }, liveSource);
  expect(result).toEqual({ stripped: true, rated: true, recovered: true, nestedStripped: true, replayStripped: true, eighth: true });
});
