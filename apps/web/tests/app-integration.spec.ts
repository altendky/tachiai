import { expect, test } from '@playwright/test';
import { APP_ORIGIN } from './app-origin';

test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === APP_ORIGIN ? route.continue() : route.abort());
  await page.goto('app.html');
});

test('Twitch live source binds verified broadcaster, current stream and post-token alias', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { prepareTwitchAppSource } = await import('/harness/src/twitch-app-source.ts');
    const calls: string[] = []; let changed = false;
    const account = { request: async (raw: string, options?: { body?: string }) => {
      const url = new URL(raw); calls.push(url.pathname);
      if (url.hostname === 'gql.twitch.tv') {
        const query = JSON.parse(options!.body!);
        if (query.variables.login !== 'sample') throw Error('Wrong resource');
        return Response.json({ data: { streamPlaybackAccessToken: { signature: 'signed', value: 'opaque', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
      }
      if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'sample', user_name: 'Live channel', type: 'live' }], pagination: {} });
      return Response.json({ data: [{ id: changed && url.searchParams.has('login') ? '456' : '123', login: 'sample', display_name: 'Sample' }] });
    } };
    const resource = { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' as const };
    const uri = await prepareTwitchAppSource(account, resource, new AbortController().signal);
    changed = true; let refused = false;
    try { await prepareTwitchAppSource(account, resource, new AbortController().signal); } catch { refused = true; }
    const url = new URL(uri);
    return { refused, host: url.hostname, path: url.pathname, calls };
  });
  expect(result.refused).toBe(true); expect(result.host).toBe('usher.ttvnw.net'); expect(result.path).toBe('/api/v2/channel/hls/sample.m3u8');
  expect(result.calls).toEqual(Array(2).fill(['/helix/users', '/helix/streams', '/gql', '/helix/users']).flat());
});

test('Twitch live accepts a next-page cursor beside its one stream and refuses a malformed page (#887)', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { prepareTwitchAppSource } = await import('/harness/src/twitch-app-source.ts');
    const prepare = async (pagination: unknown) => {
      const account = { request: async (raw: string) => {
        const url = new URL(raw);
        if (url.hostname === 'gql.twitch.tv')
          return Response.json({ data: { streamPlaybackAccessToken: { signature: 'signed', value: 'opaque', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
        if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'sample', user_name: 'Live channel', type: 'live' }], pagination });
        return Response.json({ data: [{ id: '123', login: 'sample', display_name: 'Sample' }] });
      } };
      try { return new URL(await prepareTwitchAppSource(account, { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' }, new AbortController().signal)).hostname; }
      catch { return 'refused'; }
    };
    return { cursor: await prepare({ cursor: 'eyJiIjpudWxsfQ' }), extra: await prepare({ cursor: 'next', other: 1 }), wrongType: await prepare({ cursor: 7 }), list: await prepare([]) };
  });
  // Pagination's other fields are ignored, as on Android (the shared core's rule).
  expect(result).toEqual({ cursor: 'usher.ttvnw.net', extra: 'usher.ttvnw.net', wrongType: 'refused', list: 'refused' });
});

// The confirmation must find the user the identity request found, as
// Android's: another user is a missing broadcaster (#1372).
test('a Twitch live source whose confirmation finds another user is a missing broadcaster', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { prepareTwitchAppSource } = await import('/harness/src/twitch-app-source.ts');
    let users = 0;
    const account = { request: async (raw: string) => {
      const url = new URL(raw);
      if (url.hostname === 'gql.twitch.tv')
        return Response.json({ data: { streamPlaybackAccessToken: { signature: 'signed', value: 'opaque', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
      if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'sample', user_name: 'Live channel', type: 'live' }], pagination: {} });
      return Response.json({ data: [{ id: users++ === 0 ? '123' : '456', login: 'sample', display_name: 'Sample' }] });
    } };
    try { await prepareTwitchAppSource(account, { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' }, new AbortController().signal); return 'prepared'; }
    catch (error) { const { stage, phase, reason } = (error as { failure: { stage: string; phase: string; reason: string } }).failure; return { stage, phase, reason }; }
  });
  expect(result).toEqual({ stage: 'identity', phase: 'confirm', reason: 'media-not-found' });
});

// Android's TwitchContinueWatchingCatalog (#1501): Twitch must refuse the
// shared core's sentinel, then answer the account's token; that answer is the
// first page. Any other answer leaves the tab not verified. The capabilities
// wait for the proof (no access yet), and a failed proof runs again at the
// next capability read, not at each access.
test('Twitch Continue watching is available only after its proof, whose answer is the first page', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { TwitchAppContinueWatching } = await import('/harness/src/twitch-app-continue.ts');
    const edge = (id: string) => ({ history: { position: 10, updatedAt: Date.now() }, node: { id, title: 'Video ' + id, lengthSeconds: 100, owner: { id: '42', login: 'fixture_channel' } } });
    const body = JSON.stringify({ data: { currentUser: { id: '9000', viewedVideos: { edges: [edge('1'), edge('2')] } } } });
    const run = async (sentinelStatus: number, contentType = 'application/json') => {
      const calls: string[] = []; let changes = 0;
      const account = { userId: () => '9000', request: async (url: string, options: { body: string; continueWatching: string }) => {
        calls.push(new URL(url).hostname + ' ' + options.continueWatching + ' ' + JSON.parse(options.body).operationName);
        return options.continueWatching === 'sentinel' ? new Response('{}', { status: sentinelStatus }) :
          new Response(body, { status: 200, headers: { 'Content-Type': contentType } });
      } };
      const shelf = new TwitchAppContinueWatching(account, () => { changes++; });
      const before = shelf.access();
      await new Promise(resolve => setTimeout(resolve, 200));
      const after = shelf.access();
      const pages = after === 'AVAILABLE' ? [await shelf.browse(new AbortController().signal), await shelf.browse(new AbortController().signal)] : [];
      const requested = calls.length; shelf.access(); shelf.access();
      const repeated = calls.length - requested; shelf.read();
      const reading = shelf.access(); await new Promise(resolve => setTimeout(resolve, 200));
      return { before, after, changes, repeated, reread: [reading, shelf.access(), calls.length - requested], calls: calls.slice(0, requested), pages: pages.map(page => page.entries.map(entry => `${entry.resource.kind}:${entry.resource.identity} ${entry.title} ${entry.availability} ${entry.durationSeconds}`)) };
    };
    // An answer that is not JSON is refused, as on Android (#1552).
    return { proven: await run(401), forbidden: await run(403), answered: await run(200), text: await run(401, 'text/plain;charset=UTF-8') };
  });
  const shelf = ['video:1 Video 1 UNKNOWN 100', 'video:2 Video 2 UNKNOWN 100'];
  // A proof that holds is kept at the next capability read.
  expect(result.proven).toEqual({ before: undefined, after: 'AVAILABLE', changes: 1, pages: [shelf, shelf], repeated: 0, reread: ['AVAILABLE', 'AVAILABLE', 0],
    calls: ['gql.twitch.tv sentinel FollowedStreamsContinueWatching', 'gql.twitch.tv token FollowedStreamsContinueWatching', 'gql.twitch.tv token FollowedStreamsContinueWatching'] });
  expect(result.forbidden.after).toBe('AVAILABLE');
  // A sentinel Twitch answered proves nothing; the account's token is not sent.
  // It runs again at the next capability read, which waits for it.
  expect(result.answered).toEqual({ before: undefined, after: 'NOT_VERIFIED', changes: 2, pages: [], repeated: 0, reread: [undefined, 'NOT_VERIFIED', 1],
    calls: ['gql.twitch.tv sentinel FollowedStreamsContinueWatching'] });
  expect(result.text.after).toBe('NOT_VERIFIED');
  expect(result.text.calls).toEqual(['gql.twitch.tv sentinel FollowedStreamsContinueWatching', 'gql.twitch.tv token FollowedStreamsContinueWatching']);
});

// Android's TwitchBroadcasterRetryGate: a rate-limited identity request holds
// the account's next one until the shared core's deadline, without asking
// Twitch (#1492).
test('a rate-limited Twitch live identity holds the account\'s next preparation without a request', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { prepareTwitchAppSource } = await import('/harness/src/twitch-app-source.ts');
    const calls: string[] = [];
    const account = { request: async (raw: string) => {
      calls.push(new URL(raw).pathname);
      return new Response('{}', { status: 429, headers: { 'Ratelimit-Reset': String(Math.floor(Date.now() / 1000) + 600) } });
    } };
    const prepare = async () => {
      try { await prepareTwitchAppSource(account, { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' }, new AbortController().signal); return 'prepared'; }
      catch (error) { const { stage, reason } = (error as { failure: { stage: string; reason: string } }).failure; return { stage, reason, calls: calls.length }; }
    };
    const first = await prepare(), second = await prepare();
    const other = await prepareTwitchAppSource({ request: async () => { calls.push('other'); throw Error('Offline'); } },
      { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' }, new AbortController().signal).catch(() => 'refused');
    return { first, second, other, calls };
  });
  expect(result.first).toEqual({ stage: 'identity', reason: 'catalog-rate-limited', calls: 1 });
  expect(result.second).toEqual(result.first);
  // Another account is not held.
  expect(result.other).toBe('refused'); expect(result.calls).toEqual(['/helix/users', 'other']);
});

test('a Twitch live check reports live or not live for the picker (#1223)', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { prepareTwitchAppSource } = await import('/harness/src/twitch-app-source.ts');
    const prepare = async (live: boolean | 'missing' | 'failed', resource = { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' as 'CHANNEL' | 'VIDEO' }) => {
      const heard: unknown[] = [];
      const account = { request: async (raw: string) => {
        const url = new URL(raw);
        if (url.hostname === 'gql.twitch.tv')
          return Response.json({ data: { streamPlaybackAccessToken: { signature: 'signed', value: 'opaque', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
        if (url.pathname === '/helix/streams') return Response.json({ data: live === true ? [{ id: '9123', user_id: '123', user_login: 'sample', user_name: 'Live channel', type: 'live' }] : [], pagination: {} });
        if (url.pathname === '/helix/videos') return Response.json({ data: [] });
        if (live === 'failed') return new Response('', { status: 500 });
        return Response.json({ data: live === 'missing' ? [] : [{ id: '123', login: 'sample', display_name: 'Sample' }] });
      } };
      try { await prepareTwitchAppSource(account, resource, new AbortController().signal, undefined, value => heard.push(value)); } catch { /* reported below */ }
      return heard;
    };
    return { live: await prepare(true), offline: await prepare(false), missing: await prepare('missing'), failed: await prepare('failed'),
      replay: await prepare(true, { kind: 'video', identity: '123', intent: 'VIDEO' }) };
  });
  // The lookup's end, which the core reads (picker_live_lookup): a channel
  // that is not live and no such broadcaster are not found; a failed check
  // and a replay say nothing.
  const notFound = { kind: 'failed', failure: 'notFound' };
  expect(result).toEqual({ live: [{ kind: 'found' }], offline: [notFound], missing: [notFound], failed: [], replay: [] });
});

test('Twitch resource parsing and explicit live refusal never dispatch an alternate source', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { TwitchAppCatalog } = await import('/harness/src/twitch-app-catalog.ts');
    const { twitchPublicInput } = await import('/harness/src/app-public-links.ts'), { loadAppModel } = await import('/harness/src/app-model-loader.ts');
    const model = await loadAppModel();
    const { prepareTwitchAppSource } = await import('/harness/src/twitch-app-source.ts');
    const invalid = ['https://www.twitch.tv/videos/123?token=secret', 'https://user:password@twitch.tv/sample', 'https://twitch.tv/a/../sample', 'https://twitch.tv/%73ample', 'https://twitch.tv/directory', '0'];
    const rejected = invalid.map(value => twitchPublicInput(model, value) === undefined);
    const requests: string[] = [];
    const account = { request: async (raw: string) => {
      const url = new URL(raw); requests.push(url.pathname);
      if (url.pathname === '/gql') return Response.json({ data: { streamPlaybackAccessToken: { signature: 'signed', value: 'opaque', authorization: { isForbidden: true, forbiddenReasonCode: 'GEOBLOCKED' } } } });
      if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '456', user_id: '123', user_login: 'sample', user_name: 'Sample', type: 'live' }] });
      return Response.json({ data: [{ id: '123', login: 'sample', display_name: 'Sample' }] });
    } };
    const entry = await new TwitchAppCatalog(account).lookup('https://twitch.tv/sample');
    let failure = '';
    try { await prepareTwitchAppSource(account, entry.resource, new AbortController().signal); } catch (error) { failure = String(error); }
    return { rejected, entry, failure, requests };
  });
  expect(result.rejected).toEqual(Array(6).fill(true)); expect(result.entry.resource).toEqual({ kind: 'broadcaster', identity: '123', intent: 'CHANNEL' });
  expect(result.failure).toBe('Error: Twitch resource unavailable.'); expect(result.requests).toEqual(['/helix/users', '/helix/streams', '/helix/users', '/helix/streams', '/gql']);
  // The looked-up channel is live now, as Android's exact lookup reads it.
  expect(result.entry.availability).toBe('LIVE');
});

// Preferences are part of each configured stream in the setup bundle (#991).
test('normal stream quality defaults bind instance and item and survive reload', async ({ page }) => {
  const saved = await page.evaluate(async () => {
    await (await import('/harness/src/app-model-loader.ts')).loadAppModel();
    const { AppConfigStore } = await import('/harness/src/app-config.ts'), { AppQualityStore } = await import('/harness/src/app-quality-store.ts');
    const config = await new AppConfigStore().change(edit => edit.addStream('00000000-0000-0000-0000-000000000001',
      { title: 'Owned episode', resource: { kind: 'episode', identity: '394-72_s10_p9999', intent: 'VIDEO' }, availability: 'UNKNOWN' }));
    const stream = config.providers[0].streams[0].id;
    const first = '00000000-0000-0000-0000-000000000001:' + stream, second = '00000000-0000-0000-0000-000000000002:' + stream;
    const store = new AppQualityStore([first, second]);
    const result = await store.save(first, 'video', { kind: 'video', codec: 'AVC', width: 1280, height: 720 }); await store.close(); return { result, first, second };
  });
  await page.reload();
  const loaded = await page.evaluate(async ids => {
    await (await import('/harness/src/app-model-loader.ts')).loadAppModel();
    const { AppQualityStore } = await import('/harness/src/app-quality-store.ts'); const store = new AppQualityStore(ids);
    const value = await store.read(); await store.close(); return value;
  }, [saved.first, saved.second]);
  expect(loaded).toEqual(saved.result); expect(loaded[saved.second]).toBeUndefined();
});

async function injectAccounts(page: import('@playwright/test').Page) {
  await page.route(url => url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    const listeners = window.ownedAccountListeners = new Set();
    const entry = { resource: { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' }, title: 'Owned sample channel', availability: 'UNKNOWN' };
    let challenge = false;
    const owned = window.ownedDiscovery = { calls: [], hold: false, resolve: undefined };
    const accounts = { sync() {}, subscribe(changed) { listeners.add(changed); return () => listeners.delete(changed); },
      observe(provider) { return provider.service === 'twitch' ? { status: challenge ? 'Waiting for Twitch approval.' : 'Connected · owned', connected: !challenge,
        saved: true, busy: false, canForget: true, canCancel: challenge,
        controls: { connect: !challenge, validate: !challenge, forget: true, cancel: challenge },
        ...(challenge ? { challenge: { code: 'OWNEDCODE', url: 'https://www.twitch.tv/activate?public=true&device-code=OWNEDCODE',
          qr: { margin: 4, errorCorrection: 'M' } } } : {}) } : undefined; },
      async connect() { challenge = true; for (const cb of listeners) cb(); }, async validate() {}, cancel() {}, async forget() {},
      async lookup() { return entry; }, async refresh() { return entry; },
      async browse(provider, query, cursor, signal) {
        owned.calls.push({ query, cursor });
        if (owned.hold) await new Promise(resolve => { owned.resolve = resolve; });
        return { entries: [entry] };
      }
    };
    void bootApp(undefined, accounts);
  ` }));
  await page.reload();
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await page.getByRole('button', { name: 'Configure Twitch', exact: true }).click();
}

test('normal provider discovery previews account-derived results and saves exact canonical resource', async ({ page }) => {
  await injectAccounts(page);
  await expect(page.getByRole('tab', { name: 'Following', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('button', { name: 'Add Owned sample channel', exact: true })).toBeEnabled();
  await page.getByRole('searchbox', { name: 'Search streams', exact: true }).fill('sample');
  await page.getByRole('button', { name: 'Search streams', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Search results', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add Owned sample channel', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add Owned sample channel', exact: true })).toBeDisabled();
  const config = await page.evaluate(async () => { const { AppConfigStore } = await import('/harness/src/app-config.ts'); return new AppConfigStore().read(); });
  expect(config.providers[1].streams.map(stream => stream.resource)).toEqual([{ kind: 'broadcaster', identity: '123', intent: 'CHANNEL' }]);
  expect(config.providers[0].streams).toHaveLength(0);
  expect(JSON.stringify(config)).not.toContain('OWNEDCODE');
});

test('catalog result rows match Android: divider, browsable row copy, primary Add icon with state', async ({ page }) => {
  await page.route(url => url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    const channel = { resource: { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' }, title: 'Sample channel with a deliberately long title that needs more than two lines at this narrow width to show its ellipsis', availability: 'UNKNOWN' };
    const video = { resource: { kind: 'video', identity: '9', intent: 'VIDEO' }, title: 'Sample video', availability: 'UNKNOWN' };
    const calls = window.rowCalls = [];
    const accounts = { sync() {}, subscribe() { return () => {}; },
      observe(provider) { return provider.service === 'twitch' ? { status: 'Connected', connected: true, saved: true, busy: false, canForget: true, canCancel: false } : undefined; },
      async connect() {}, async validate() {}, cancel() {}, async forget() {},
      async lookup() { return video; }, async refresh(provider, resource) { return resource.kind === 'video' ? video : channel; },
      async browse(provider, query) { calls.push(query); return { entries: 'parent' in query ? [video] : [channel, video] }; } };
    void bootApp(undefined, accounts);
  ` }));
  await page.setViewportSize({ width: 360, height: 800 });
  await page.reload();
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await page.getByRole('button', { name: 'Configure Twitch', exact: true }).click();
  const rows = page.locator('.catalog-row');
  await expect(rows).toHaveCount(2);
  const browse = page.getByRole('button', { name: /^Browse Sample channel/ });
  // The row copy itself is the browse control, with the action beside the details.
  await expect(browse).toHaveClass(/row-copy/);
  await expect(browse).toHaveAccessibleName('Browse ' + await rows.first().locator('strong').textContent());
  await expect(browse.locator('.row-action')).toHaveText('Browse videos ›');
  await expect(browse.locator('.row-details small').first()).toHaveText('Ongoing channel · Availability unknown');
  await expect(rows.first().locator('strong')).toHaveCSS('-webkit-line-clamp', '2');
  // The video row has no browse control and no other bordered button.
  await expect(rows.nth(1).locator('.row-copy')).toHaveText('Sample videoOn-demand video · Availability unknown');
  await expect(rows.nth(1).getByRole('button')).toHaveCount(1);
  // A divider under each row, in the outline colour, and Android's minimum height.
  for (const row of await rows.all()) {
    await expect(row).toHaveCSS('border-bottom-style', 'solid');
    await expect(row).toHaveCSS('border-bottom-width', '1px');
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(72);
  }
  // Browse control and title share one row box, above that row's divider.
  const [row, control, title] = await Promise.all([rows.first().boundingBox(), browse.boundingBox(), rows.first().locator('strong').boundingBox()]);
  for (const box of [control!, title!]) {
    expect(box.y).toBeGreaterThanOrEqual(row!.y); expect(box.y + box.height).toBeLessThanOrEqual(row!.y + row!.height);
  }
  expect(title!.y).toBeGreaterThanOrEqual(control!.y); expect(title!.y + title!.height).toBeLessThanOrEqual(control!.y + control!.height);
  expect(title!.height).toBeLessThan(3 * 24);
  // Add: a primary plus icon, state Not added, then a check once added.
  const add = page.getByRole('button', { name: 'Add Sample video', exact: true });
  await expect(add).toHaveAttribute('aria-description', 'Not added');
  await expect(add.locator('svg path')).toHaveAttribute('d', 'M11,5H13V11H19V13H13V19H11V13H5V11H11Z');
  expect(await add.evaluate(element => { const box = element.getBoundingClientRect(); return [box.width, box.height]; })).toEqual([48, 48]);
  await expect(add).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
  const gold = await page.locator('.tachiai-app').evaluate(element => getComputedStyle(element).getPropertyValue('--gold').trim());
  expect(await add.evaluate(element => getComputedStyle(element).color)).toBe(await page.evaluate(gold => { const probe = document.createElement('span'); probe.style.color = gold; document.body.append(probe); const value = getComputedStyle(probe).color; probe.remove(); return value; }, gold));
  await add.click();
  await expect(add).toBeDisabled();
  await expect(add).toHaveAttribute('aria-description', 'Already added');
  await expect(add.locator('svg path')).toHaveAttribute('d', 'M9,16.2L4.8,12L3.4,13.4L9,19L21,7L19.6,5.6Z');
  // Enter on the focused row copy browses the broadcaster's videos.
  await browse.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: /^Videos from Sample channel/ })).toBeVisible();
  expect(await page.evaluate(() => (window as any).rowCalls.at(-1))).toEqual({ parent: { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' } });
});

test('activation keeps QR, explicit provider link and code, without persisting the challenge in public setup', async ({ page }) => {
  await injectAccounts(page);
  await page.getByRole('button', { name: 'Reconnect Twitch', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Open Twitch activation', exact: true })).toHaveAttribute('href', 'https://www.twitch.tv/activate?public=true&device-code=OWNEDCODE');
  await expect(page.getByText('Your activation code: OWNEDCODE', { exact: true })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Twitch activation QR code', exact: true })).toBeVisible();
  expect(await page.getByRole('img', { name: 'Twitch activation QR code', exact: true }).evaluate(canvas => (canvas as HTMLCanvasElement).width)).toBe(256);
  // Android's line above the QR code (#1491).
  await expect(page.getByText('Scan with another device to open Twitch activation. If Twitch asks for a code, enter the code below.', { exact: true })).toBeVisible();
  const config = await page.evaluate(async () => { const { AppConfigStore } = await import('/harness/src/app-config.ts'); return new AppConfigStore().read(); });
  expect(JSON.stringify(config)).not.toContain('OWNEDCODE');
});

test('Connect reveals the activation, keyboard focus moves to Cancel and later updates keep both', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 480 });
  await injectAccounts(page);
  const reconnect = page.getByRole('button', { name: 'Reconnect Twitch', exact: true });
  const cancel = page.locator('.account-actions').getByRole('button', { name: 'Cancel', exact: true });
  const activation = [page.getByRole('img', { name: 'Twitch activation QR code', exact: true }),
    page.getByText('Your activation code: OWNEDCODE', { exact: true })], link = page.getByRole('link', { name: 'Open Twitch activation', exact: true });
  // At the bottom edge, an activation added below Connect starts off screen.
  await reconnect.evaluate(element => element.scrollIntoView({ block: 'end' }));
  await reconnect.focus(); await page.keyboard.press('Enter');
  for (const target of activation) await expect(target).toBeInViewport({ ratio: 1 });
  await expect(link).toBeInViewport();
  await expect(cancel).toBeFocused();
  await page.evaluate(() => { for (const changed of (window as any).ownedAccountListeners) changed(); });
  await expect(cancel).toBeFocused();
  for (const target of activation) await expect(target).toBeInViewport({ ratio: 1 });
});

test('a pointer Connect reveals the activation once without moving focus', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 480 });
  await injectAccounts(page);
  const reconnect = page.getByRole('button', { name: 'Reconnect Twitch', exact: true });
  const qr = page.getByRole('img', { name: 'Twitch activation QR code', exact: true });
  await reconnect.evaluate(element => element.scrollIntoView({ block: 'end' }));
  await reconnect.click();
  await expect(qr).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Your activation code: OWNEDCODE', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.account-actions').getByRole('button', { name: 'Cancel', exact: true })).not.toBeFocused();
  // Scrolling away is the user's choice: a later account update does not reveal it again.
  await page.getByRole('heading', { name: 'Connection', exact: true }).evaluate(element => element.scrollIntoView({ block: 'start' }));
  await expect(qr).not.toBeInViewport({ ratio: 1 });
  await page.evaluate(() => { for (const changed of (window as any).ownedAccountListeners) changed(); });
  await expect(qr).not.toBeInViewport({ ratio: 1 });
});

test('late discovery cannot repopulate another screen after Back', async ({ page }) => {
  await injectAccounts(page);
  await expect(page.getByRole('button', { name: 'Add Owned sample channel', exact: true })).toBeEnabled();
  await page.evaluate(() => { (window as any).ownedDiscovery.hold = true; });
  await page.getByRole('tab', { name: 'Live channels', exact: true }).click();
  await expect.poll(() => page.evaluate(() => !!(window as any).ownedDiscovery.resolve)).toBe(true);
  await page.getByRole('button', { name: 'Back to providers', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Providers', exact: true })).toBeVisible();
  await page.evaluate(() => (window as any).ownedDiscovery.resolve());
  await expect(page.getByRole('heading', { level: 1, name: 'Providers', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add Owned sample channel', exact: true })).toHaveCount(0);
});

test('a WireGuard route shows its public key in the import preview and saved routes, as Android does', async ({ page }) => {
  // A throwaway pair from `wg genkey | tee private | wg pubkey`.
  const privateKey = 'WLtrhYmFsE8J66M2FT2ByYKBWcvw5eEoxezihBKZaHc=', publicKey = 'NykjbORXFNbxG2TNL74v2p8JAxmPOLlR1VG2H4s9pUY=';
  await page.getByRole('button', { name: 'Routes', exact: true }).click();
  await page.locator('input[type=file]').setInputFiles({ name: 'owned.conf', mimeType: 'text/plain', buffer: Buffer.from(
    `[Interface]\nPrivateKey = ${privateKey}\nAddress = 10.0.0.2/32\nDNS = 10.0.0.1\n\n[Peer]\nPublicKey = 3p7bfXt9wbTTW2HC7OQ1Nz+DQ8hbeGdNrfx+FG+IK08=\nAllowedIPs = 0.0.0.0/0\nEndpoint = 203.0.113.1:51820\n`) });
  await expect(page.getByText('WireGuard · Endpoint: 203.0.113.1:51820', { exact: true })).toBeVisible();
  await expect(page.getByText(`Public key: ${publicKey}`, { exact: true })).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain(privateKey);
  await page.getByRole('textbox', { name: 'Route name', exact: true }).fill('Owned tunnel');
  await page.getByRole('button', { name: 'Save route', exact: true }).click();
  await expect(page.getByText(`203.0.113.1:51820 · Public key: ${publicKey} · Saved only · not connected`, { exact: true })).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain(privateKey);
  // Other kinds show no public key.
  await page.locator('input[type=file]').setInputFiles({ name: 'owned-proxy.txt', mimeType: 'text/plain', buffer: Buffer.from('socks5://proxy.example:1080') });
  await expect(page.getByText('SOCKS5 proxy · Endpoint: proxy.example:1080', { exact: true })).toBeVisible();
  await expect(page.getByText('Public key:')).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Route name', exact: true }).fill('Owned proxy');
  await page.getByRole('button', { name: 'Save route', exact: true }).click();
  await expect(page.getByText('proxy.example:1080 · Saved only · not connected', { exact: true })).toBeVisible();
  await expect(page.getByText('Public key:')).toHaveCount(1);
});

test('route import previews hidden configuration, saves independently and retains a deleted selected identity', async ({ page }) => {
  await page.getByRole('button', { name: 'Routes', exact: true }).click();
  await page.locator('input[type=file]').setInputFiles({ name: 'owned-proxy.txt', mimeType: 'text/plain',
    buffer: Buffer.from('http://fixture-user:fixture-password@proxy.example:8080') });
  await expect(page.getByRole('heading', { name: 'Import preview', exact: true })).toBeVisible();
  await expect(page.getByText('Private keys and credentials: hidden', { exact: true })).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain('fixture-password');
  await page.getByRole('textbox', { name: 'Route name', exact: true }).fill('Owned proxy');
  await page.getByRole('button', { name: 'Save route', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Delete Owned proxy', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await page.getByRole('button', { name: 'Configure ABEMA', exact: true }).click();
  await page.getByRole('button', { name: 'Add ABEMA route', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add route: Owned proxy', exact: true }).click();
  await page.getByRole('button', { name: 'Remove route: System network', exact: true }).click();
  await expect.poll(() => page.evaluate(async () => { const { AppConfigStore } = await import('/harness/src/app-config.ts'); return (await new AppConfigStore().read()).providers[0].routes.length; })).toBe(1);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Remove route: Owned proxy', exact: true })).toBeVisible();
  const before = await page.evaluate(async () => { const { AppConfigStore } = await import('/harness/src/app-config.ts'); return new AppConfigStore().read(); });
  expect(before.providers[0].routes).toHaveLength(1); expect(JSON.stringify(before)).not.toContain('fixture-password');
  await page.getByRole('button', { name: 'Add ABEMA route', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Setup / import routes', exact: true }).click();
  await page.getByRole('button', { name: 'Delete Owned proxy', exact: true }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden(); await expect(page.getByText('No saved routes.', { exact: true })).toBeVisible();
  const after = await page.evaluate(async () => { const { AppConfigStore } = await import('/harness/src/app-config.ts'); return new AppConfigStore().read(); });
  expect(after.providers[0].routes).toEqual(before.providers[0].routes);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'ABEMA', exact: true, level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove route: Saved route unavailable', exact: true })).toBeVisible();
});
