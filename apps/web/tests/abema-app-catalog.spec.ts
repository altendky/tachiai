import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('./');
  await page.evaluate(async () => {
    const api = await import('/harness/src/abema-app-catalog.ts');
    const response = (body: string, status = 200, headers: Record<string, string> = { 'Content-Type': 'application/json' }) => {
      const result = new Response(body, { status, headers });
      Object.defineProperty(result, 'url', { value: 'https://api.abema.io/v1/channels' }); return result;
    };
    (window as any).channelOwned = { ...api, core: await api.loadAbemaChannelCore(), response, catalogs: [] };
  });
});
test.afterEach(async ({ page }) => {
  if (!page.isClosed()) await page.evaluate(() => { for (const catalog of (window as any).channelOwned?.catalogs ?? []) catalog.close(); });
});

test('public Channels request is fixed and projects metadata without playback or account claims', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const own = (window as any).channelOwned, requests: any[] = [];
    const catalog = new own.AbemaAppCatalog(async (url: string, init: RequestInit) => {
      requests.push({ url, method: init.method, credentials: init.credentials, redirect: init.redirect, cache: init.cache,
        mode: init.mode, referrerPolicy: init.referrerPolicy, headers: Object.fromEntries(new Headers(init.headers)), signal: init.signal instanceof AbortSignal });
      return own.response(JSON.stringify({ channels: [{ id: 'sumo', name: ' 相撲 ', viewingOpened: true,
        playback: { dash: 'https://private.invalid/PRIVATE_SENTINEL' }, status: { drm: true } }] }));
    }); own.catalogs.push(catalog);
    return { requests, page: await catalog.browse({ collection: 'channels' }) };
  });
  expect(result).toEqual({ requests: [{ url: 'https://api.abema.io/v1/channels', method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store',
    mode: 'cors', referrerPolicy: 'no-referrer', headers: { accept: 'application/json' }, signal: true }],
    page: { entries: [{ resource: { kind: 'channel', identity: 'sumo', intent: 'CHANNEL' }, title: '相撲', availability: 'UNKNOWN' }] } });
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE_SENTINEL|connected|entitled|playback/);
});

test('without an injected transport the catalog sends its request with the page\'s own fetch', async ({ page }) => {
  // The app constructs the catalog without a transport (#1180).
  let requests = 0;
  await page.route('https://api.abema.io/v1/channels', route => {
    requests++;
    return route.fulfill({ status: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ channels: [{ id: 'sumo', name: '相撲' }] }) });
  });
  const result = await page.evaluate(async () => {
    const own = (window as any).channelOwned, catalog = new own.AbemaAppCatalog(); own.catalogs.push(catalog);
    try { return await catalog.browse({ collection: 'channels' }); } catch (error: any) { return { failed: error.category ?? String(error) }; }
  });
  expect(result).toEqual({ entries: [{ resource: { kind: 'channel', identity: 'sumo', intent: 'CHANNEL' }, title: '相撲', availability: 'UNKNOWN' }] });
  expect(requests).toBe(1);
});

test('the core\'s channel parser rejects ambiguous JSON, bad identities and unsafe names including ignored Unicode', async ({ page }) => {
  expect(await page.evaluate(() => {
    const own = (window as any).channelOwned, parse = (body: string) => own.parseAbemaAppChannels(own.core, body);
    const body = (id: unknown, name: unknown) => JSON.stringify({ channels: [{ id, name }] });
    const invalid = [body('', 'News'), body('bad id', 'News'), body('a'.repeat(65), 'News'), body(1, 'News'), body('news', ''),
      body('news', ' '.repeat(3)), body('news', 'a'.repeat(161)), body('news', '\nNews'), body('news', 'News\u007f'), body('news', 'News\u200b'), body('news', 'News\u202e'),
      '{"channels":[{"id":"sumo","name":"One"},{"id":"sumo","name":"Two"}]}', '{"channels":[],"channels":[]}',
      '{"channels":[],"\\u0063hannels":[]}', '{"channels":[],"ignored":{"x":1,"x":2}}', '{"channels":[],"ignored":"\\ud800"}',
      '{"channels":[],"ignored":"\\udc00"}', '{"channels":[],"ignored":"\\q"}', '{"channels":[]}{}', '{channels:[]}', "{'channels':[]}",
      '{"channels":[],}', '{"channels":[]}//comment', '{"channels":[],"extra":NaN}', '{"channels":[],"extra":01}', '{"channels":[null]}', '{"channels":{}}'];
    return invalid.every(value => { try { parse(value); return false; } catch (error: any) {
      return error.category === 'INVALID_RESPONSE' && String(error) === 'AbemaAppChannelError: ABEMA channels unavailable.' && error.cause === undefined;
    } });
  })).toBe(true);
});

test('the core\'s byte, row, depth and value budgets include all ignored metadata', async ({ page }) => {
  expect(await page.evaluate(() => {
    const own = (window as any).channelOwned, parse = (body: string) => own.parseAbemaAppChannels(own.core, body);
    const channels = Array.from({ length: 500 }, (_, i) => ({ id: 'channel' + i, name: 'Channel ' + i }));
    if (parse(JSON.stringify({ channels })).length !== 500) return false;
    const prefix = '{"channels":[],"ignored":"', suffix = '"}', exact = prefix + 'a'.repeat(512 * 1024 - prefix.length - suffix.length) + suffix;
    if (parse(exact).length !== 0) return false;
    const budget = (count: number) => '{"channels":[],"ignored":[' + Array(count).fill('0').join(',') + ']}';
    if (parse(budget(15997)).length !== 0) return false;
    const nested = (count: number) => '{"channels":[],"ignored":' + '['.repeat(count) + '0' + ']'.repeat(count) + '}';
    if (parse(nested(31)).length !== 0) return false;
    const invalid = [[JSON.stringify({ channels: [...channels, { id: 'extra', name: 'Extra' }] }), 'RESPONSE_LIMIT'],
      [exact + ' ', 'RESPONSE_LIMIT'], [prefix + '相'.repeat(512 * 1024 / 3) + suffix, 'RESPONSE_LIMIT'],
      [budget(15998), 'INVALID_RESPONSE'], [nested(32), 'INVALID_RESPONSE']];
    return invalid.every(([input, category]) => { try { parse(input); return false; } catch (error: any) { return error.category === category; } });
  })).toBe(true);
});

test('twenty-row continuations are owner-local, single-use and bound to the exact search snapshot', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).channelOwned; let calls = 0;
    const catalog = new own.AbemaAppCatalog(async () => { calls++; return own.response(JSON.stringify({ channels: Array.from({ length: 45 }, (_, i) => ({ id: 'item' + i, name: 'Item ' + i })) })); });
    own.catalogs.push(catalog);
    const first = await catalog.browse({ collection: 'channels' }); first.entries[0].title = 'Changed caller copy';
    let mismatch = false; try { await catalog.browse({ search: 'Item' }, first.cursor); } catch (error: any) { mismatch = error.category === 'INVALID_INPUT'; }
    const second = await catalog.browse({ collection: 'channels' }, first.cursor);
    let replay = false; try { await catalog.browse({ collection: 'channels' }, first.cursor); } catch (error: any) { replay = error.category === 'INVALID_INPUT'; }
    const third = await catalog.browse({ collection: 'channels' }, second.cursor);
    const search = await catalog.browse({ search: 'ITEM4' });
    return mismatch && replay && calls === 2 && first.entries.length === 20 && second.entries.length === 20 && third.entries.length === 5 &&
      third.cursor === undefined && search.entries.length === 6 && search.entries[0].resource.identity === 'item4';
  })).toBe(true);
});

test('lookup and refresh bind exact channel identities while local non-channel links remain independent', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).channelOwned, { localPublicLink } = await import('/harness/src/app-public-links.ts'); let calls = 0;
    const catalog = new own.AbemaAppCatalog(async () => { calls++; return own.response('{"channels":[{"id":"news","name":"News"}]}'); }); own.catalogs.push(catalog);
    const found = await catalog.lookup('news'), url = await catalog.lookup('https://abema.tv/channels/news');
    const checked = await catalog.refresh(found.resource), imported = await catalog.lookup('https://abema.tv/channels/not-listed');
    let missing = 0, invalid = 0;
    for (const action of [() => catalog.lookup('not-listed'), () => catalog.refresh({ kind: 'channel', identity: 'not-listed', intent: 'CHANNEL' })])
      try { await action(); } catch (error: any) { if (error.category === 'NOT_FOUND') missing++; }
    const before = calls;
    for (const input of ['https://abema.tv/video/episode/episode-1', 'https://abema.tv/channels/news?token=PRIVATE_SENTINEL', 'https://outside.invalid/channels/news'])
      try { await catalog.lookup(input); } catch (error: any) { if (error.category === 'INVALID_INPUT') invalid++; }
    try { await catalog.refresh({ kind: 'episode', identity: 'episode-1', intent: 'VIDEO' }); } catch (error: any) { if (error.category === 'INVALID_INPUT') invalid++; }
    return JSON.stringify(found) === JSON.stringify(url) && JSON.stringify(found) === JSON.stringify(checked) && imported.availability === 'UNKNOWN' &&
      imported.resource.identity === 'not-listed' && missing === 2 && invalid === 4 && before === calls &&
      (await localPublicLink('abema', 'https://abema.tv/video/episode/episode-1'))?.resource.kind === 'episode' &&
      (await localPublicLink('abema', 'https://abema.tv/channels/news/slots/slot-1'))?.resource.kind === 'slot' &&
      (await localPublicLink('abema', 'https://abema.tv/video/title/series-1'))?.resource.kind === 'series';
  })).toBe(true);
});

test('invalid queries and already-aborted calls dispatch nothing and do not execute getters', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).channelOwned; let calls = 0, getters = 0;
    const catalog = new own.AbemaAppCatalog(async () => { calls++; throw Error('PRIVATE_SENTINEL'); }); own.catalogs.push(catalog);
    const invalid: any[] = [{ collection: 'my_list' }, { collection: 'history' }, { search: '' }, { search: 'x'.repeat(161) }, { search: 'x\u202e' },
      { get search() { getters++; return 'query'; } }, { collection: 'channels', extra: true }, { collection: 'channels', [Symbol('extra')]: true }];
    for (const query of invalid) { try { await catalog.browse(query); return false; } catch (error: any) { if (error.category !== 'INVALID_INPUT') return false; } }
    const cancelled = new AbortController(); cancelled.abort();
    try { await catalog.browse({ collection: 'channels' }, undefined, cancelled.signal); return false; } catch (error: any) { return error.category === 'CANCELLED' && calls === 0 && getters === 0; }
  })).toBe(true);
});

test('wrong endpoints, redirects, content headers, malformed UTF8 and length mismatches are refused', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).channelOwned;
    const invalid = [
      () => { const result = new Response('{"channels":[]}'); Object.defineProperty(result, 'url', { value: 'https://outside.invalid/PRIVATE_SENTINEL' }); return result; },
      () => { const result = own.response('{"channels":[]}'); Object.defineProperty(result, 'redirected', { value: true }); return result; },
      () => own.response('{"channels":[]}', 200, { 'Content-Type': 'text/html' }),
      () => own.response('{"channels":[]}', 200, { 'Content-Type': 'application/json; charset=latin1' }),
      () => own.response('{"channels":[]}', 200, { 'Content-Type': 'application/json; charset=utf8; other=x' }),
      () => own.response('{"channels":[]}', 200, { 'Content-Type': 'application/json', 'Content-Length': '0' }),
      () => own.response('{"channels":[]}', 200, { 'Content-Type': 'application/json', 'Content-Length': '1' }),
      () => { const result = new Response(new Uint8Array([0xff]), { headers: { 'Content-Type': 'application/json' } }); Object.defineProperty(result, 'url', { value: 'https://api.abema.io/v1/channels' }); return result; },
      () => own.response('\uFEFF{"channels":[]}'),
    ];
    for (const response of invalid) {
      const catalog = new own.AbemaAppCatalog(async () => response()); own.catalogs.push(catalog);
      try { await catalog.browse({ collection: 'channels' }); return false; } catch (error: any) {
        if (!['POLICY_REFUSED', 'INVALID_RESPONSE'].includes(error.category) || String(error).includes('PRIVATE_SENTINEL')) return false;
      }
    }
    return true;
  })).toBe(true);
});

test('decoded stream cap remains mandatory when Fetch exposes a compressed wire length', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).channelOwned;
    const headers = { 'Content-Type': 'Application/JSON; charset="UTF-8"', 'Content-Length': '1', 'Content-Encoding': 'gzip' };
    const good = new own.AbemaAppCatalog(async () => own.response('{"channels":[]}', 200, headers)); own.catalogs.push(good);
    if ((await good.browse({ collection: 'channels' })).entries.length !== 0) return false;
    for (const response of [() => own.response('x'.repeat(512 * 1024 + 1), 200, headers),
      () => own.response('{"channels":[]}', 200, { 'Content-Type': 'application/json', 'Content-Length': String(512 * 1024 + 1) })]) {
      const catalog = new own.AbemaAppCatalog(async () => response()); own.catalogs.push(catalog);
      try { await catalog.browse({ collection: 'channels' }); return false; } catch (error: any) { if (error.category !== 'RESPONSE_LIMIT') return false; }
    }
    return true;
  })).toBe(true);
});

test('HTTP refusal and rate-limit metadata stay closed and never parse a private error body', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).channelOwned;
    for (const status of [302, 403, 404, 500]) {
      const catalog = new own.AbemaAppCatalog(async () => own.response('PRIVATE_SENTINEL', status)); own.catalogs.push(catalog);
      try { await catalog.browse({ collection: 'channels' }); return false; } catch (error: any) {
        if (error.category !== 'NETWORK_FAILED' || error.httpStatus !== status || String(error).includes('PRIVATE_SENTINEL')) return false;
      }
    }
    // Android's rule, from the shared core: seconds are believed for at most a day.
    const now = Date.now(), catalog = new own.AbemaAppCatalog(async () => own.response('PRIVATE_SENTINEL', 429, { 'Retry-After': '999999999999999999' })); own.catalogs.push(catalog);
    try { await catalog.browse({ collection: 'channels' }); return false; } catch (error: any) {
      return error.category === 'RATE_LIMITED' && error.httpStatus === 429 && error.retryAtEpochMs >= now + 86400000 && error.retryAtEpochMs <= Date.now() + 86400000;
    }
  })).toBe(true);
});

test('cancel returns promptly but retains an uncooperative fetch until its late body is actually canceled', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).channelOwned; let respond!: (value: Response) => void, calls = 0, canceled = 0;
    const pending = new Promise<Response>(resolve => { respond = resolve; });
    const catalog = new own.AbemaAppCatalog(async () => { calls++; return calls === 1 ? pending : own.response('{"channels":[]}'); }); own.catalogs.push(catalog);
    const controller = new AbortController(), work = catalog.browse({ collection: 'channels' }, undefined, controller.signal).catch((error: any) => error.category);
    await Promise.resolve(); controller.abort(); if (await work !== 'CANCELLED') return false;
    try { await catalog.browse({ collection: 'channels' }); return false; } catch (error: any) { if (error.category !== 'POLICY_REFUSED') return false; }
    const response = new Response(new ReadableStream({ cancel() { canceled++; } }), { headers: { 'Content-Type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: 'https://api.abema.io/v1/channels' }); respond(response);
    for (let i = 0; i < 30 && (catalog as any).active; i++) await Promise.resolve();
    if ((catalog as any).active || canceled !== 1 || calls !== 1) return false;
    return (await catalog.browse({ collection: 'channels' })).entries.length === 0 && calls === 2;
  })).toBe(true);
});

test('close cancels a pending reader and permanently refuses late publication or further requests', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).channelOwned; let canceled = 0, calls = 0;
    const response = new Response(new ReadableStream({ cancel() { canceled++; } }), { headers: { 'Content-Type': 'application/json' } });
    Object.defineProperty(response, 'url', { value: 'https://api.abema.io/v1/channels' });
    const catalog = new own.AbemaAppCatalog(async () => { calls++; return response; }); own.catalogs.push(catalog);
    const work = catalog.browse({ collection: 'channels' }).catch((error: any) => error.category);
    for (let i = 0; i < 10 && !(catalog as any).active?.reader; i++) await Promise.resolve();
    catalog.close(); if (await work !== 'CANCELLED') return false;
    for (let i = 0; i < 30 && (catalog as any).active; i++) await Promise.resolve();
    try { await catalog.lookup('news'); return false; } catch (error: any) { return error.category === 'CANCELLED' && canceled === 1 && calls === 1; }
  })).toBe(true);
});

test('failed actual body cancellation poisons the owner without reflecting the underlying exception', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).channelOwned; let calls = 0;
    const response = new Response(new ReadableStream({ cancel() { throw Error('PRIVATE_SENTINEL'); } }), { status: 403 });
    Object.defineProperty(response, 'url', { value: 'https://api.abema.io/v1/channels' });
    const catalog = new own.AbemaAppCatalog(async () => { calls++; return response; }); own.catalogs.push(catalog);
    for (let i = 0; i < 2; i++) {
      try { await catalog.browse({ collection: 'channels' }); return false; } catch (error: any) {
        if (error.category !== 'CLEANUP_FAILED' || String(error).includes('PRIVATE_SENTINEL') || error.cause !== undefined) return false;
      }
    }
    return calls === 1;
  })).toBe(true);
});

test('the original thirty-second request budget refuses an ignored fetch without a fresh request', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).channelOwned, original = window.setTimeout; let respond!: (value: Response) => void, calls = 0, budget = false;
    const pending = new Promise<Response>(resolve => { respond = resolve; });
    const catalog = new own.AbemaAppCatalog(async () => { calls++; return pending; }); own.catalogs.push(catalog);
    window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: any[]) => {
      if (delay === 30000) budget = true; return original(handler, delay === 30000 ? 1 : delay, ...args);
    }) as typeof window.setTimeout;
    try {
      try { await catalog.browse({ collection: 'channels' }); return false; } catch (error: any) {
        if (error.category !== 'TIME_LIMIT_REACHED') return false;
      }
      catalog.close(); respond(own.response('{"channels":[]}'));
      for (let i = 0; i < 30 && (catalog as any).active; i++) await Promise.resolve();
      return budget && calls === 1 && !(catalog as any).active;
    } finally { window.setTimeout = original; }
  })).toBe(true);
});

// Find streams' Schedule and ABEMA search (#946), as Android's
// AbemaScheduleCatalog and AbemaSearchCatalog, over an injected guest whose
// reads answer synthetic documents.
const discovery = async (page: import('@playwright/test').Page) => page.evaluate(async () => {
  const own = (window as any).channelOwned;
  own.discovery = await import('/harness/src/abema-app-discovery.ts');
  own.reads = (answer: (url: string) => { status?: number; body?: string }, log: string[]) =>
    async (_signal: AbortSignal, work: (read: (uri: string, maximum: number) => Promise<unknown>) => Promise<unknown>) => {
      log.push('guest');
      return work(async (uri: string, maximum: number) => { log.push(`${new URL(uri).pathname}${new URL(uri).search} ${maximum}`); return answer(uri); });
    };
});

test('Schedule reads one timetable snapshot per first page and pages it 100 slots at a time with single-use continuations', async ({ page }) => {
  await discovery(page);
  const result = await page.evaluate(async () => {
    const own = (window as any).channelOwned, log: string[] = [];
    const slots = Array.from({ length: 150 }, (_, n) => ({ id: `s${n}`, channelId: n % 2 ? 'news' : 'sumo', title: `Slot ${n}`,
      startAt: 1765152000 + n * 3600, endAt: 1765152000 + n * 3600 + 1800 }));
    const body = JSON.stringify({ channels: [{ id: 'sumo' }, { id: 'news' }], availableDates: ['20261208'], slots });
    const catalog = new own.discovery.AbemaAppScheduleCatalog(own.reads(() => ({ status: 200, body }), log)); own.catalogs.push(catalog);
    const signal = new AbortController().signal, first = await catalog.browse(undefined, undefined, signal);
    const second = await catalog.browse(undefined, first.cursor, signal);
    const reused = await catalog.browse(undefined, first.cursor, signal).then(() => 'listed', (error: any) => error.failure);
    const channel = await catalog.browse('sumo', undefined, signal);
    const wrong = await catalog.browse('bad id', undefined, signal).then(() => 'listed', (error: any) => error.failure);
    return { log, first: { count: first.entries.length, entry: first.entries[0], cursor: typeof first.cursor },
      second: { count: second.entries.length, cursor: second.cursor }, reused,
      channel: { count: channel.entries.length, last: channel.entries.at(-1), cursor: channel.cursor }, wrong };
  });
  expect(result).toEqual({
    // A guest per snapshot; a continuation reads nothing.
    log: ['guest', '/v1/timetable/dataSet 16777216', 'guest', '/v1/timetable/dataSet 16777216'],
    // Each row carries its slot's times (#1754).
    first: { count: 100, entry: { resource: { kind: 'slot', identity: 'sumo/s0', intent: 'BROADCAST' }, title: 'Slot 0', availability: 'UNKNOWN',
      durationSeconds: 1800, broadcastTimes: { startEpochMs: 1765152000000, endEpochMs: 1765153800000 } }, cursor: 'string' },
    second: { count: 50 }, reused: 'INVALID_INPUT',
    channel: { count: 75, last: { resource: { kind: 'slot', identity: 'sumo/s148', intent: 'BROADCAST' }, title: 'Slot 148', availability: 'UNKNOWN',
      durationSeconds: 1800, broadcastTimes: { startEpochMs: 1765684800000, endEpochMs: 1765686600000 } } },
    wrong: 'INVALID_INPUT' });
});

// #560: a waiting channel's scheduled program now and next, from one fresh
// channel-filtered timetable, as Android's AbemaScheduleCatalog.airing: the
// shared core picks them. A Schedule listing being paged is left alone.
test('a channel\'s airing reads its timetable and the core picks its program now and next', async ({ page }) => {
  await discovery(page);
  const result = await page.evaluate(async () => {
    const own = (window as any).channelOwned, log: string[] = [], now = Math.floor(Date.now() / 1000);
    const slots = [
      { id: 'early', channelId: 'sumo', title: 'Earlier', startAt: now - 7200, endAt: now - 3600 },
      { id: 'other', channelId: 'news', title: 'News now', startAt: now - 600, endAt: now + 600 },
      { id: 'later', channelId: 'sumo', title: 'Makuuchi', startAt: now + 1800, endAt: now + 5400 },
      { id: 'untimed', channelId: 'sumo', title: 'Untimed' },
      { id: 'after', channelId: 'sumo', title: 'After', startAt: now + 7200, endAt: now + 9000 },
    ];
    const body = JSON.stringify({ channels: [{ id: 'sumo' }, { id: 'news' }], availableDates: ['20261208'], slots: [...slots,
      ...Array.from({ length: 150 }, (_, n) => ({ id: `s${n}`, channelId: 'news', title: `Slot ${n}`, startAt: now + 86400 + n * 3600, endAt: now + 86400 + n * 3600 + 1800 }))] });
    const catalog = new own.discovery.AbemaAppScheduleCatalog(own.reads(() => ({ status: 200, body }), log)); own.catalogs.push(catalog);
    const signal = new AbortController().signal, listing = await catalog.browse(undefined, undefined, signal);
    const sumo = await catalog.airing('sumo', signal), news = await catalog.airing('news', signal), absent = await catalog.airing('anime', signal);
    // The listing still continues.
    const next = await catalog.browse(undefined, listing.cursor, signal);
    const wrong = await catalog.airing('bad id', signal).then(() => 'found', (error: any) => error.failure);
    return { log, sumo, news: news.current?.title, absent, continued: next.entries.length, wrong, now };
  });
  const at = (seconds: number) => seconds * 1000;
  expect(result).toEqual({ log: ['guest', '/v1/timetable/dataSet 16777216', 'guest', '/v1/timetable/dataSet 16777216', 'guest', '/v1/timetable/dataSet 16777216',
    'guest', '/v1/timetable/dataSet 16777216'],
    sumo: { current: null, next: { title: 'Makuuchi', startEpochMs: at(result.now + 1800), endEpochMs: at(result.now + 5400) } },
    news: 'News now', absent: { current: null, next: null }, continued: 55, wrong: 'INVALID_INPUT', now: result.now });
});

test('Schedule and search failures read as Android\'s metadata outcome: a rate limit waits a minute, a refused or unusable answer is temporary', async ({ page }) => {
  await discovery(page);
  const result = await page.evaluate(async () => {
    const own = (window as any).channelOwned, signal = new AbortController().signal, outcome = (promise: Promise<unknown>) =>
      promise.then(() => 'listed', (error: any) => ({ failure: error.failure, ...error.retryAtMs === undefined ? {} : { waits: error.retryAtMs - Date.now() > 55_000 } }));
    const schedule = (answer: { status?: number; body?: string }) => {
      const catalog = new own.discovery.AbemaAppScheduleCatalog(own.reads(() => answer, [])); own.catalogs.push(catalog); return catalog;
    };
    const search = (answer: { status?: number; body?: string }) => {
      const catalog = new own.discovery.AbemaAppSearchCatalog(own.reads(() => answer, [])); own.catalogs.push(catalog); return catalog;
    };
    return [
      await outcome(schedule({ status: 429 }).browse(undefined, undefined, signal)),
      await outcome(schedule({ status: 404 }).browse(undefined, undefined, signal)),
      await outcome(schedule({ status: 503 }).browse(undefined, undefined, signal)),
      await outcome(schedule({}).browse(undefined, undefined, signal)),
      await outcome(schedule({ status: 200, body: '{"slots":[]}' }).browse(undefined, undefined, signal)),
      await outcome(search({ status: 429 }).browse('sumo', undefined, signal)),
      await outcome(search({ status: 200, body: '[]' }).browse('sumo', undefined, signal)),
      await outcome(search({ status: 200, body: '{}' }).browse(' sumo', undefined, signal)),
    ];
  });
  expect(result).toEqual([{ failure: 'RATE_LIMITED', waits: true }, { failure: 'NOT_FOUND' }, { failure: 'TEMPORARY' }, { failure: 'TEMPORARY' },
    { failure: 'TEMPORARY' }, { failure: 'RATE_LIMITED', waits: true }, { failure: 'TEMPORARY' }, { failure: 'INVALID_INPUT' }]);
});

test('search lists the summary\'s groups, then continues 20 rows at a time through the groups with more, as the core decides', async ({ page }) => {
  await discovery(page);
  const result = await page.evaluate(async () => {
    const own = (window as any).channelOwned, log: string[] = [];
    const row = (kind: string, id: string, title: string, data: Record<string, unknown> = {}) => {
      const arm = ({ episode: 'videoEpisode', season: 'videoSeason', series: 'videoSeries', slot: 'slot', live_event: 'liveEvent' } as Record<string, string>)[kind];
      return { contentId: id, contentType: ['episode', 'season', 'series', 'slot', 'live_event'].indexOf(kind) + 1, contentData: { [arm]: { title, ...data } } };
    };
    const module = (id: string, results: unknown[], total: number) => ({ id, moduleType: 1, displayName: id, totalItemCount: total, items: { content: { results } } });
    const answer = (url: string) => {
      if (new URL(url).pathname.endsWith('/episode')) return { status: 200, body: JSON.stringify({ module: module('episode',
        [row('episode', 'e1', 'Day one'), ...Array.from({ length: 19 }, (_, n) => row('episode', `e${n + 10}`, `Episode ${n + 10}`))], 21) }) };
      return { status: 200, body: JSON.stringify({ modules: [
        module('episode', [row('episode', 'e1', 'Day one'), row('season', 's1', 'Season one', { seriesId: 'S' })], 21),
        module('scheduled', [row('slot', 'S12', 'Day twelve', { channelId: 'sumo' }), row('live_event', 'ev-1', 'Event')], 2),
        module('package', [row('series', 'S', 'ABEMA大相撲')], 1)] }) };
    };
    const catalog = new own.discovery.AbemaAppSearchCatalog(own.reads(answer, log)); own.catalogs.push(catalog);
    const signal = new AbortController().signal, first = await catalog.browse('大相撲 九月場所', undefined, signal);
    const other = await catalog.browse('other', first.cursor, signal).then(() => 'listed', (error: any) => error.failure);
    const again = await catalog.browse('大相撲 九月場所', undefined, signal);
    const second = await catalog.browse('大相撲 九月場所', again.cursor, signal);
    return { log, first: first.entries.map((entry: any) => [entry.resource.kind, entry.resource.identity, entry.resource.intent, entry.title]),
      more: typeof first.cursor, other, second: { count: second.entries.length, first: second.entries[0].resource.identity, more: typeof second.cursor } };
  });
  const query = 'query=%E5%A4%A7%E7%9B%B8%E6%92%B2+%E4%B9%9D%E6%9C%88%E5%A0%B4%E6%89%80&device=WEB_MOBILE';
  expect(result).toEqual({
    log: ['guest', `/v1/search/modules?${query}&itemLimit=8 524288`, 'guest', `/v1/search/modules?${query}&itemLimit=8 524288`,
      'guest', `/v1/search/modules/episode?${query}&limit=20&offset=0 524288`],
    first: [['episode', 'e1', 'VIDEO', 'Day one'], ['season', 'S/s1', 'COLLECTION', 'Season one'], ['slot', 'sumo/S12', 'BROADCAST', 'Day twelve'],
      ['live_event', 'ev-1', 'BROADCAST', 'Event'], ['series', 'S', 'COLLECTION', 'ABEMA大相撲']],
    more: 'string', other: 'INVALID_INPUT',
    // A row listed before is not listed again; the group has one more row.
    second: { count: 19, first: 'e10', more: 'string' } });
});
