import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => { await page.goto('./'); });

test('missing, retired and consumed request bindings refuse before Fetch', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { TwitchMediaRoute, twitchMediaDispatcher } = await import('/harness/src/twitch-media-router.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits(), rules = { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined };
    const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
    const original = globalThis.fetch; let fetches = 0;
    globalThis.fetch = (async () => { fetches++; return new Response('#EXTM3U\n# owned'); }) as typeof fetch;
    try {
      const uri = 'https://a.ttvnw.net/owned', request = () => shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
      const dispatch = (r: any) => twitchMediaDispatcher(uri, r, 0, () => {}, () => {}, {}).promise.then(() => 'completed', () => 'refused');
      const missing = await dispatch(request());
      const retired = new TwitchMediaRoute(() => true, limits, core, rules), old = request(); retired.bind(old, () => {}); retired.retire();
      const late = await dispatch(old);
      const live = new TwitchMediaRoute(() => true, limits, core, rules), current = request(); live.bind(current, () => {});
      const first = await dispatch(current), repeated = await dispatch(current);
      let rebinding = 'accepted';
      try { new TwitchMediaRoute(() => true, limits, core, rules).bind(current, () => {}); } catch { rebinding = 'refused'; }
      live.retire();
      return { missing, late, first, repeated, rebinding, fetches };
    } finally { globalThis.fetch = original; }
  });
  expect(result).toEqual({ missing: 'refused', late: 'refused', first: 'completed', repeated: 'refused', rebinding: 'refused', fetches: 1 });
});

test('identical URIs retain the exact original per-feed observer and status', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { TwitchMediaRoute, twitchMediaDispatcher } = await import('/harness/src/twitch-media-router.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits(), rules = { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined };
    const { TwitchMediaDiagnostics, ownedMediaObserver } = await import('/harness/src/twitch-media-diagnostic.ts');
    const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
    const original = globalThis.fetch; let fetches = 0, aHttp = 0, bHttp = 0;
    globalThis.fetch = (async () => new Response('#EXTM3U\n# owned', { status: ++fetches === 1 ? 200 : 403 })) as typeof fetch;
    try {
      const uri = 'https://a.ttvnw.net/same', parameters = shaka.net.NetworkingEngine.defaultRetryParameters();
      const A = new TwitchMediaRoute(() => true, limits, core, rules), B = new TwitchMediaRoute(() => true, limits, core, rules), a = new TwitchMediaDiagnostics(), b = new TwitchMediaDiagnostics();
      const ar = shaka.net.NetworkingEngine.makeRequest([uri], parameters), br = shaka.net.NetworkingEngine.makeRequest([uri], parameters);
      A.bind(ar, ownedMediaObserver(() => true, a, value => { aHttp = value; }, () => {}));
      B.bind(br, ownedMediaObserver(() => true, b, value => { bHttp = value; }, () => {}));
      await twitchMediaDispatcher(uri, br, 0, () => {}, () => {}, {}).promise;
      await twitchMediaDispatcher(uri, ar, 0, () => {}, () => {}, {}).promise.catch(() => {});
      A.retire(); B.retire(); return { aHttp, bHttp, a: a.snapshot(), b: b.snapshot(), fetches };
    } finally { globalThis.fetch = original; }
  });
  expect(result.aHttp).toBe(403); expect(result.bHttp).toBe(200); expect(result.a.refusal).toBe('http-status');
  expect(result.b.checkpoint).toBe('complete'); expect(result.b.refusal).toBeUndefined(); expect(result.fetches).toBe(2);
});

test('replay storage permission comes from its own playlists and stays with its route', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { TwitchMediaRoute, twitchMediaDispatcher } = await import('/harness/src/twitch-media-router.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits(), rules = { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined };
    const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
    const original = globalThis.fetch; let fetches = 0;
    const master = 'https://usher.ttvnw.net/vod/v2/1.m3u8', video = 'https://d2vi6trrdongqn.cloudfront.net/owned/';
    globalThis.fetch = (async () => { fetches++; return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n' + video + 'index-dvr.m3u8\n'); }) as typeof fetch;
    const live = new TwitchMediaRoute(() => true, limits, core, rules), another = new TwitchMediaRoute(() => true, limits, core, rules, true), replay = new TwitchMediaRoute(() => true, limits, core, rules, true);
    try {
      const dispatch = (route: InstanceType<typeof TwitchMediaRoute>, uri: string, type = 1) => {
        const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
        route.bind(request, () => {});
        return twitchMediaDispatcher(uri, request, type, () => {}, () => {}, {}).promise.then(() => 'completed', () => 'refused');
      };
      // Each names the storage only once its own master was read; never a live feed's.
      const before = await dispatch(replay, video + '0.ts');
      const masters = [await dispatch(live, master, 0), await dispatch(replay, master, 0)];
      return { before, masters, live: await dispatch(live, video + '0.ts'), another: await dispatch(another, video + '0.ts'),
        replay: await dispatch(replay, video + '0.ts'),
        directory: await dispatch(replay, 'https://d2vi6trrdongqn.cloudfront.net/other/0.ts'),
        other: await dispatch(replay, 'https://d1m7jfoe9zdc1j.cloudfront.net/owned/0.ts'), fetches };
    } finally { live.retire(); another.retire(); replay.retire(); globalThis.fetch = original; }
  });
  expect(result).toEqual({ before: 'refused', masters: ['completed', 'completed'], live: 'refused', another: 'refused',
    replay: 'completed', directory: 'refused', other: 'refused', fetches: 3 });
});

test('retirement blocks late streamed bytes and final response without rebinding a replacement', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { TwitchMediaRoute, twitchMediaDispatcher } = await import('/harness/src/twitch-media-router.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits(), rules = { ...(await import('/harness/src/media-retry.ts')).mediaRules(core), retryDelayMs: () => undefined };
    const shaka = (await import('/harness/tests/twitch-media-sdk.ts')).default;
    const original = globalThis.fetch; let release!: (r: Response) => void, streamed = 0, observed = 0;
    globalThis.fetch = (() => new Promise<Response>(resolve => { release = resolve; })) as typeof fetch;
    try {
      const route = new TwitchMediaRoute(() => true, limits, core, rules), uri = 'https://a.ttvnw.net/late';
      const request = shaka.net.NetworkingEngine.makeRequest([uri], shaka.net.NetworkingEngine.defaultRetryParameters());
      request.streamDataCallback = async () => { streamed++; };
      route.bind(request, () => { observed++; });
      const pending = twitchMediaDispatcher(uri, request, 0, () => {}, () => {}, {}).promise.then(() => 'completed', () => 'refused');
      route.retire(); const before = observed; release(new Response('late owned bytes'));
      return { result: await pending, streamed, observationsAfterRetirement: observed - before };
    } finally { globalThis.fetch = original; }
  });
  expect(result.result).toBe('refused'); expect(result.streamed).toBe(0);
  expect(result.observationsAfterRetirement).toBe(0);
});
