import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { withSavedStreams } from './app-saved-streams';

test('normal app prepares duplicate configured Twitch feeds, plays owned bytes and keeps the account on Sources', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  // The page's diagnostic lines (#1206), Android's logcat lines on the console.
  const lines: string[] = [];
  page.on('console', message => { if (message.type() === 'info' && message.text().startsWith('Tachiai')) lines.push(message.text()); });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', async route => {
    const url = new URL(route.request().url()), name = url.pathname.endsWith('/virtualjapan.m3u8') ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (!/^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) return route.abort();
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const calls = window.ownedNormalPlayback = { requests: [], retained: 0, released: 0, invalidations: new Set(), owners: new Map() };
    const createAccount = () => { const owner = { valid: true, invalidations: new Set(), checks: [] }; return { owner,
      current: () => owner.valid, onInvalidated(cb) { calls.invalidations.add(cb); owner.invalidations.add(cb); return () => { calls.invalidations.delete(cb); owner.invalidations.delete(cb); }; },
      async checkStored() { owner.checks.push(performance.now()); return owner.valid; },
      async request(raw) {
        const url = new URL(raw); calls.requests.push(url.pathname);
        if (url.pathname === '/gql') return Response.json({ data: { streamPlaybackAccessToken: {
          signature: 'ownedsignature', value: 'ownedopaquevalue', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
        if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'virtualjapan', user_name: 'Live channel', type: 'live' }], pagination: {} });
        return Response.json({ data: [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] });
      }
    }; };
    const accounts = { get(id) { if (!calls.owners.has(id)) calls.owners.set(id, createAccount()); return calls.owners.get(id); },
      subscribe: () => () => {}, retain() { calls.retained++; return () => calls.released++; } };
    calls.invalidate = id => { const owner = calls.owners.get(id).owner; owner.valid = false; for (const cb of owner.invalidations) cb(); };
    const store = new AppConfigStore();
    await store.changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1], stream = provider.streams[2];
      config.assignments.A = config.assignments.B = { instanceId: provider.id, itemId: stream.id }; return config; });
    void bootApp(new BrowserAppPlayback(accounts));
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
  await expect.poll(() => page.evaluate(() => { const videos = [...document.querySelectorAll('video')]; return videos.length === 2 && videos.every(video => video.currentTime > .2 && !video.paused); }), { timeout: 15000 }).toBe(true);
  await expect(page.locator('#mute-A')).toHaveAttribute('aria-label', 'Mute A · Twitch · Virtual Japan · Live');
  await expect(page.locator('.app-header')).toBeHidden();
  if (!await page.locator('#audio').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#audio').click();
  await page.locator('#mute-B').click();
  expect(await page.locator('video').evaluateAll(videos => videos.map(video => (video as HTMLVideoElement).muted))).toEqual([false, true]);
  // Android's authorization re-check (#1543): the playing feeds' account
  // reads its saved grant again at the core's interval.
  const { authorizationPollMs } = await page.evaluate(async () => {
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); return core.playbackLimits();
  });
  await expect.poll(() => page.evaluate(() => [...(window as any).ownedNormalPlayback.owners.values()][0].owner.checks.length), { timeout: 15000 }).toBeGreaterThan(1);
  const checks: number[] = await page.evaluate(() => [...(window as any).ownedNormalPlayback.owners.values()][0].owner.checks);
  for (let index = 1; index < checks.length; index++) expect(checks[index] - checks[index - 1]).toBeGreaterThanOrEqual(authorizationPollMs - 50);
  await page.locator('#stop').click(); await page.locator('#confirm-stop').click();
  await expect(page.locator('#picker')).toBeVisible(); await expect(page.locator('video')).toHaveCount(0); await expect(page.locator('#watch')).toBeEnabled();
  expect(await page.evaluate(() => { const value = (window as any).ownedNormalPlayback; return { retained: value.retained, released: value.released, invalidations: value.invalidations.size, requests: value.requests.sort() }; }))
    .toEqual({ retained: 1, released: 1, invalidations: 0, requests: Array(2).fill(['/helix/users', '/helix/streams', '/gql', '/helix/users']).flat().sort() });
  const accountA = await page.evaluate(async () => {
    const { AppConfigStore } = await import('/harness/src/app-config.ts');
    const config = await new AppConfigStore().change(edit => {
      const { id: _, ...stream } = edit.current.providers[1].streams[2];
      edit.createProvider('twitch'); const provider = edit.current.providers.at(-1)!;
      edit.addStream(provider.id, stream); const added = edit.current.providers.at(-1)!.streams[0];
      edit.setAssignments({ ...edit.current.assignments, B: { instanceId: provider.id, itemId: added.id } });
    }); return config.assignments.A!.instanceId;
  });
  await expect(page.locator('#app-source-list input')).toHaveCount(14);
  await expect(page.getByRole('checkbox', { name: 'Assign Virtual Japan · Live using Twitch 2 to feed B', exact: true })).toBeChecked();
  await page.locator('#watch').click();
  await expect.poll(() => page.evaluate(() => { const videos = [...document.querySelectorAll('video')]; return videos.length === 2 && videos.every(video => video.currentTime > .2 && !video.paused); }), { timeout: 15000 }).toBe(true);
  await expect(page.locator('#mute-B')).toHaveAttribute('aria-label', 'Mute B · Twitch 2 · Virtual Japan · Live');
  await page.evaluate(id => (window as any).ownedNormalPlayback.invalidate(id), accountA);
  // An account retired without a recorded reason is Android's expired login, which offers no action.
  await expect(page.locator('#message-A span')).toHaveText('The saved Twitch login expired. Reconnect in Providers → Twitch.');
  await expect(page.locator('#retry-A')).toBeHidden(); await expect(page.locator('#viewer')).toBeVisible();
  await expect(page.locator('#pane-B video')).toHaveCount(1);
  const position = await page.locator('#pane-B video').evaluate(video => (video as HTMLVideoElement).currentTime);
  await expect.poll(() => page.locator('#pane-B video').evaluate(video => (video as HTMLVideoElement).currentTime)).toBeGreaterThan(position + .1);
  // A login that stops being current without an invalidation retires its
  // feed at the player's next observation, as Android's authorization check
  // does (#1498).
  await page.evaluate(id => { for (const [owner, account] of (window as any).ownedNormalPlayback.owners) if (owner !== id) account.owner.valid = false; }, accountA);
  await expect(page.locator('#message-B span')).toContainText('The saved Twitch login expired.', { timeout: 10000 });
  await expect(page.locator('#pane-B video')).toHaveCount(0);
  if (!await page.locator('#stop').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#stop').click(); await page.locator('#confirm-stop').click(); await expect(page.locator('video')).toHaveCount(0);
  // Preparation steps, each feed's state and the retired account's failure,
  // by closed values only: no channel, identity, signature or address.
  expect(lines).toContain('TachiaiPrototypeTwitch kind=LIVE phase=ACCESS http=200');
  expect(lines).toContain('TachiaiPrototypeTwitch kind=LIVE phase=STREAM http=200');
  expect(lines).toContain('TachiaiPrototype slot=A provider=TWITCH event=READY attempt=1');
  expect(lines).toContain('TachiaiPrototype slot=B provider=TWITCH event=READY attempt=1');
  expect(lines.join('\n')).toMatch(/^TachiaiPrototypeTwitch kind=LIVE helper=FAILED stage=ACCOUNT phase=\w+ http=0 failure=LOGIN_EXPIRED reason=INVALIDATED$/m);
  expect(lines.join('\n')).toMatch(/^TachiaiPrototype slot=A provider=TWITCH failure=LOGIN_EXPIRED http=0 attempt=\d+$/m);
  for (const line of lines) expect(line).toMatch(/^Tachiai\w+( [a-zA-Z]+=[A-Z0-9_a-z]+)*$/);
  expect(lines.join('\n')).not.toMatch(/ownedsignature|ownedopaquevalue|virtualjapan|Virtual Japan|usher|https?:|9123|REDACTED/i);
});

test('normal app prepares only the one selected Twitch feed and plays it alone', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', async route => {
    const url = new URL(route.request().url()), name = url.pathname.endsWith('/virtualjapan.m3u8') ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (!/^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) return route.abort();
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const calls = window.ownedSinglePlayback = { requests: [], retained: 0, released: 0 };
    const account = { current: () => true, onInvalidated: () => () => {},
      async request(raw) {
        const url = new URL(raw); calls.requests.push(url.pathname);
        if (url.pathname === '/gql') return Response.json({ data: { streamPlaybackAccessToken: {
          signature: 'ownedsignature', value: 'ownedopaquevalue', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
        if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'virtualjapan', user_name: 'Live channel', type: 'live' }], pagination: {} });
        return Response.json({ data: [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {}, retain() { calls.retained++; return () => calls.released++; } };
    await new AppConfigStore().changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1];
      config.assignments.A = null; config.assignments.B = { instanceId: provider.id, itemId: provider.streams[2].id }; return config; });
    void bootApp(new BrowserAppPlayback(accounts));
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
  await expect.poll(() => page.evaluate(() => { const videos = [...document.querySelectorAll('video')]; return videos.length === 1 && videos[0].currentTime > .2 && !videos[0].paused; }), { timeout: 15000 }).toBe(true);
  await expect(page.locator('#pane-B video')).toHaveCount(1); await expect(page.locator('#pane-A')).toBeHidden();
  await expect(page.locator('#mute-B')).toHaveAttribute('aria-label', 'Mute B · Twitch · Virtual Japan · Live');
  if (!await page.locator('#stop').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#stop').click(); await page.locator('#confirm-stop').click();
  await expect(page.locator('#picker')).toBeVisible(); await expect(page.locator('video')).toHaveCount(0); await expect(page.locator('#watch')).toBeEnabled();
  expect(await page.evaluate(() => { const value = (window as any).ownedSinglePlayback; return { retained: value.retained, released: value.released, requests: value.requests.sort() }; }))
    .toEqual({ retained: 1, released: 1, requests: ['/helix/users', '/helix/streams', '/gql', '/helix/users'].sort() });
});

// #1315: an automatic attempt whose new player still checks provider access
// (Twitch's playback access) ends when Pause ends the bursts, as Android
// invalidates a requested automatic retry before its account check ends: its
// player is retired, no media request follows, and the feed stays as it
// failed.
test('Pause ends an automatic attempt still checking provider access; no media starts and the failure stands (#1315)', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  let failMedia = true, mediaRequests = 0;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', async route => {
    mediaRequests++;
    const url = new URL(route.request().url()), name = url.pathname.endsWith('/virtualjapan.m3u8') ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (failMedia || !/^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) return route.abort();
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    import { PairFixture } from '/harness/src/pair.ts';
    // hold: the playback access request waits until release().
    const calls = window.heldAccess = { hold: false, held: 0, release: () => {} };
    const pairWatch = PairFixture.prototype.watch;
    PairFixture.prototype.watch = function (...args) { calls.pair = this; return pairWatch.apply(this, args); };
    const account = { current: () => true, onInvalidated: () => () => {},
      async request(raw) {
        const url = new URL(raw);
        if (url.pathname === '/gql') {
          if (calls.hold) { calls.held++; await new Promise(resolve => { calls.release = resolve; }); }
          return Response.json({ data: { streamPlaybackAccessToken: {
            signature: 'ownedsignature', value: 'ownedopaquevalue', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
        }
        if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'virtualjapan', user_name: 'Live channel', type: 'live' }], pagination: {} });
        return Response.json({ data: [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {} };
    await new AppConfigStore().changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1];
      config.assignments.A = null; config.assignments.B = { instanceId: provider.id, itemId: provider.streams[2].id }; return config; });
    const playback = calls.playback = new BrowserAppPlayback(accounts);
    void bootApp(playback);
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
  await expect(page.locator('#retry-B')).toBeVisible({ timeout: 45000 }); await expect(page.locator('#retry-B')).toHaveText('Retry');
  const observe = () => page.evaluate(async () => (await import('/harness/src/shared-viewer.ts')).mountedViewerObservation()!);
  const message = await page.locator('#message-B span').textContent(), before = await observe();
  expect(before.feedFailures.B).toBeDefined();
  // The automatic attempt reaches its playback access request, held there.
  failMedia = false;
  await page.evaluate(() => { (window as any).heldAccess.hold = true; (window as any).heldAccess.playback.viewer.retry('B', 'automatic'); });
  await expect.poll(() => page.evaluate(() => (window as any).heldAccess.held)).toBe(1);
  expect((await observe()).retrying.B).toBe(true);
  const requested = mediaRequests;
  expect(await page.evaluate(() => (window as any).heldAccess.pair.pause())).toBe(true);
  await expect.poll(async () => (await observe()).retrying.B).toBe(false);
  await page.evaluate(() => { (window as any).heldAccess.hold = false; (window as any).heldAccess.release(); });
  await page.waitForTimeout(1500);
  expect(mediaRequests).toBe(requested);
  await expect(page.locator('#pane-B video')).toHaveCount(0);
  const after = await observe();
  expect(after.feeds.B).toBeUndefined();
  expect(after.feedFailures.B).toEqual(before.feedFailures.B);
  expect(after.failures.B).toEqual(before.failures.B);
  expect(after.retryAvailable.B).toBe(true);
  await expect(page.locator('#message-B span')).toHaveText(message!);
  await expect(page.locator('#retry-B')).toBeVisible(); await expect(page.locator('#retry-B')).toHaveText('Retry');
  await expect(page.locator('#retry-B')).toBeEnabled();
  // The user's Retry then prepares the feed again, held by the Pause.
  await page.locator('#retry-B').dispatchEvent('click');
  await expect.poll(async () => (await observe()).feeds.B?.state, { timeout: 15000 }).toBe('ready');
  expect(mediaRequests).toBeGreaterThan(requested);
  await expect(page.locator('#pane-B video')).toHaveCount(1);
});

// Android's onPause (#1249): desktop's window hidden or minimized, which main
// reports, ends playing feeds as Stop does and the picker says why; showing
// the window again starts nothing.
test('a hidden desktop window stops the playing viewer and releases its keep-awake and media session, as Android\'s background does', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  await page.addInitScript(() => {
    const owned = (window as any).desktopFake = { keepAwake: [] as boolean[], shown: undefined as undefined | ((shown: boolean) => void) };
    (window as any).tachiaiDesktop = {
      window: { shown: async () => true, subscribe: (listener: (shown: boolean) => void) => { owned.shown = listener; return () => {}; } },
      keepAwake: { set: async (wanted: boolean) => { owned.keepAwake.push(wanted); return { ok: true }; } },
    };
  });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', async route => {
    const url = new URL(route.request().url()), name = url.pathname.endsWith('/virtualjapan.m3u8') ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (!/^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) return route.abort();
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const calls = window.backgroundPlayback = { retained: 0, released: 0 };
    const account = { current: () => true, onInvalidated: () => () => {},
      async request(raw) {
        const url = new URL(raw);
        if (url.pathname === '/gql') return Response.json({ data: { streamPlaybackAccessToken: {
          signature: 'ownedsignature', value: 'ownedopaquevalue', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
        if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'virtualjapan', user_name: 'Live channel', type: 'live' }], pagination: {} });
        return Response.json({ data: [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {}, retain() { calls.retained++; return () => calls.released++; } };
    await new AppConfigStore().changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1];
      config.assignments.A = config.assignments.B = { instanceId: provider.id, itemId: provider.streams[2].id }; return config; });
    void bootApp(new BrowserAppPlayback(accounts));
  ` }));
  await page.goto('app.html');
  const playing = () => expect.poll(() => page.evaluate(() => { const videos = [...document.querySelectorAll('video')]; return videos.length === 2 && videos.every(video => video.currentTime > .2 && !video.paused); }), { timeout: 15000 }).toBe(true);
  const fake = () => page.evaluate(() => ({ keepAwake: (window as any).desktopFake.keepAwake, session: navigator.mediaSession.playbackState,
    retained: (window as any).backgroundPlayback.retained, released: (window as any).backgroundPlayback.released }));
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click(); await playing();
  expect(await fake()).toEqual({ keepAwake: [true], session: 'playing', retained: 1, released: 0 });
  await page.evaluate(() => (window as any).desktopFake.shown(false));
  await expect(page.locator('video')).toHaveCount(0);
  await expect(page.locator('#app-picker-status')).toHaveText('Playback stopped while the app was in the background.');
  await expect.poll(fake).toEqual({ keepAwake: [true, false], session: 'none', retained: 1, released: 1 });
  // Shown again, the picker stays with its line; nothing plays until Watch.
  await page.evaluate(() => (window as any).desktopFake.shown(true));
  await expect(page.locator('#picker')).toBeVisible(); await expect(page.locator('#watch')).toBeEnabled();
  await page.waitForTimeout(500);
  await expect(page.locator('video')).toHaveCount(0);
  await expect(page.locator('#app-picker-status')).toHaveText('Playback stopped while the app was in the background.');
  await page.locator('#watch').click(); await playing();
  expect(await fake()).toEqual({ keepAwake: [true, false, true], session: 'playing', retained: 2, released: 1 });
  if (!await page.locator('#stop').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#stop').click(); await page.locator('#confirm-stop').click(); await expect(page.locator('video')).toHaveCount(0);
});

test('removing a provider preserves its captured viewer until release, then forgets its account; route changes invalidate it', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
  const result = await page.evaluate(async () => {
    const { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts');
    const { defaultAppConfig } = await import('/harness/src/app-config.ts');
    let disposed = 0, forgotten = 0, valid = true;
    const fake = { subscribe: () => () => {}, setForeground: () => {}, current: () => valid, restore: async () => 'connected', readLocal: async () => 'disconnected', check: async () => 'connected',
      observe: () => ({ state: 'connected', connected: valid, hasSavedGrant: true }),
      dispose: async () => { disposed++; valid = false; }, forget: async () => { forgotten++; }, cancel: async () => {} };
    const accounts = new BrowserAppAccounts({ createAccount: () => fake as any }), provider = (await defaultAppConfig()).providers[1];
    accounts.sync([provider]); const release = accounts.retain(provider.id); accounts.sync([]);
    const before = { disposed, forgotten, current: fake.current(), newAdmission: accounts.get(provider.id) !== undefined };
    release(); await new Promise(resolve => setTimeout(resolve)); const after = { disposed, forgotten, current: fake.current() };
    valid = true; accounts.sync([provider]); accounts.retain(provider.id);
    accounts.sync([{ ...provider, routes: [] }]);
    const routeChange = { disposed, forgotten, current: fake.current() };
    // Without a running viewer, deletion forgets the account at once (#924).
    const unwatched = new BrowserAppAccounts({ createAccount: () => fake as any });
    valid = true; unwatched.sync([provider]); unwatched.sync([]); await new Promise(resolve => setTimeout(resolve));
    return { before, after, routeChange, deleted: { disposed, forgotten, current: fake.current() } };
  });
  expect(result).toEqual({ before: { disposed: 0, forgotten: 0, current: true, newAdmission: false },
    after: { disposed: 1, forgotten: 1, current: false }, routeChange: { disposed: 2, forgotten: 1, current: false },
    deleted: { disposed: 3, forgotten: 2, current: false } });
});

test('unknown public setup suspends background account validation and new admission without forgetting records', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
  const result = await page.evaluate(async () => {
    const { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts');
    const { defaultAppConfig } = await import('/harness/src/app-config.ts');
    let checks = 0, forgot = 0, disposed = 0;
    const fake = { subscribe: () => () => {}, setForeground: () => {}, current: () => true, restore: async () => 'connected', check: async () => { checks++; return 'connected'; },
      observe: () => ({ state: 'connected', connected: true, hasSavedGrant: true }), dispose: async () => { disposed++; }, forget: async () => { forgot++; } };
    const accounts = new BrowserAppAccounts({ createAccount: () => fake as any }), provider = (await defaultAppConfig()).providers[1];
    accounts.sync([provider]); await Promise.resolve(); accounts.suspend(); window.dispatchEvent(new Event('focus')); await Promise.resolve();
    let refused = false; try { await accounts.validate(provider); } catch { refused = true; }
    return { checks, forgot, disposed, refused, admitted: accounts.get(provider.id) !== undefined };
  });
  expect(result).toEqual({ checks: 0, forgot: 0, disposed: 1, refused: true, admitted: false });
});

// A feed's media requests have the core's routed limits exactly while its
// provider's current route is not the System network (#1263), as Android's
// routed connection: each retried feed reads the route again once main
// carries it, and its players' request timers follow.
test('the desktop app gives media requests the routed limits only while the provider uses a route, not the System network', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', async route => {
    const url = new URL(route.request().url()), name = url.pathname.endsWith('/virtualjapan.m3u8') ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (!/^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) return route.abort();
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { DesktopAppRoutes } from '/harness/src/app-route-desktop.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    import { MediaRequestTimer } from '/harness/src/media-request-timer.ts';
    const route = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b', japan = { kind: 'imported', title: 'Japan' };
    const calls = window.ownedRouteLimits = { route, listeners: new Set(), seen: new Set(), limits: [],
      current: { abema: null, twitch: { route, name: japan } } };
    calls.emit = (kind, value) => { for (const listener of calls.listeners) listener(kind, value); };
    // Each player's media request limits, in the order its requests first
    // used them (one per feed load): their routed call limit or none.
    const progressed = MediaRequestTimer.prototype.progressed;
    MediaRequestTimer.prototype.progressed = function() {
      if (!calls.seen.has(this.limits)) { calls.seen.add(this.limits); calls.limits.push(this.limits.callMs ?? null); }
      return progressed.call(this);
    };
    const bridge = { list: async () => ({ ok: true, value: [{ id: route, name: 'Japan', kind: 'wireguard', endpoint: '192.0.2.1:51820', publicKey: null }] }),
      add: async () => ({ ok: false, category: 'STORAGE' }), remove: async () => ({ ok: false, category: 'STORAGE' }), kinds: async () => ['wireguard'],
      settings: async () => ({ ok: true }), ready: async () => ({ ok: true }), current: async () => calls.current,
      bind: async () => ({ ok: true, binding: 1 }), check: async () => ({ ok: true }), unbind: async () => ({ ok: true }),
      startup: async (token, instances) => {
        calls.emit('progress', { startup: token, instanceId: instances[0].instanceId, status: { kind: 'using', route: japan }, final: true });
        return { ok: true, progress: [] };
      },
      cancel: async () => ({ ok: true }),
      play: async (token, feeds) => {
        calls.emit('run', { run: 5, feeds: feeds.map(({ feed }) => ({ feed, status: { kind: 'route', route: japan }, pane: null, moving: false, recovery: { attempt: null, pending: false, exhausted: false } })) });
        return { ok: true, run: 5 };
      },
      event: async () => ({ ok: true }), stop: async () => ({ ok: true }),
      listen: listener => { calls.listeners.add(listener); return () => calls.listeners.delete(listener); },
      subscribe: () => () => {} };
    const account = { current: () => true, onInvalidated: () => () => {},
      async request(raw) {
        const url = new URL(raw);
        if (url.pathname === '/gql') return Response.json({ data: { streamPlaybackAccessToken: {
          signature: 'ownedsignature', value: 'ownedopaquevalue', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
        if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'virtualjapan', user_name: 'Live channel', type: 'live' }], pagination: {} });
        return Response.json({ data: [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {} };
    const store = new AppConfigStore();
    await store.changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1], stream = provider.streams[2];
      provider.routes = [route]; config.assignments.A = config.assignments.B = { instanceId: provider.id, itemId: stream.id }; return config; });
    const routes = new DesktopAppRoutes(bridge);
    void bootApp(new BrowserAppPlayback(accounts, routes), undefined, routes);
  ` }));
  await page.goto('app.html');
  const playing = () => page.evaluate(() => { const videos = [...document.querySelectorAll('video')]; return videos.length === 2 && videos.every(video => video.currentTime > .2 && !video.paused); });
  const limits = (): Promise<(number | null)[]> => page.evaluate(() => (window as any).ownedRouteLimits.limits);
  // A route switch to Twitch's new current route: the run retires both
  // feeds, main carries the new route, and the run retries them.
  const use = async (current: unknown) => {
    await page.evaluate(() => (window as any).ownedRouteLimits.emit('run', { run: 5, effects: [{ kind: 'retireFeeds', switch: 7, feeds: [0, 1] }] }));
    await expect.poll(playing).toBe(false);
    await page.evaluate(current => {
      const calls = (window as any).ownedRouteLimits; calls.current = { abema: null, twitch: current };
      calls.emit('run', { run: 5, effects: [{ kind: 'retryFeeds', feeds: [0, 1], retry: 'routeSwitched' }] });
    }, current);
  };
  await expect(page.locator('#watch')).toBeEnabled();
  await page.locator('#watch').click();
  await expect.poll(playing, { timeout: 15000 }).toBe(true);
  // Through the route: both feeds' requests have the core's routed call limit.
  await expect.poll(limits).toEqual([30000, 30000]);
  const route = await page.evaluate(() => (window as any).ownedRouteLimits.route), japan = { kind: 'imported', title: 'Japan' };
  // On the System network the retried feeds' requests have none.
  await use({ route: 'system', name: { kind: 'systemNetwork' } });
  await expect.poll(limits, { timeout: 15000 }).toEqual([30000, 30000, null, null]);
  await expect.poll(playing, { timeout: 15000 }).toBe(true);
  // Back on the route, they have it again.
  await use({ route, name: japan });
  await expect.poll(limits, { timeout: 15000 }).toEqual([30000, 30000, null, null, 30000, 30000]);
  await expect.poll(playing, { timeout: 15000 }).toBe(true);
  expect(await limits()).toEqual([30000, 30000, null, null, 30000, 30000]);
});

// The desktop app's route engine runs in main (route-manager.ts); this page
// reports its instances' routes, shows the startup walk's status lines, opens
// the viewer, and carries out the run's effects: route lines in Status, the
// pane during a route switch, the switch's retire and retry, the notice once
// a moved feed plays, and a removed provider's failure.
test('the desktop app walks its routes in main, then carries out the run\'s route effects in the viewer', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', async route => {
    const url = new URL(route.request().url()), name = url.pathname.endsWith('/virtualjapan.m3u8') ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (!/^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) return route.abort();
    await page.evaluate(() => (window as any).ownedDesktopRoutes.events.push('media'));
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { DesktopAppRoutes } from '/harness/src/app-route-desktop.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const route = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b', japan = { kind: 'imported', title: 'Japan' };
    const calls = window.ownedDesktopRoutes = { events: [], route, listeners: new Set() };
    const emit = calls.emit = (kind, value) => { for (const listener of calls.listeners) listener(kind, value); };
    const bridge = { list: async () => ({ ok: true, value: [{ id: route, name: 'Japan', kind: 'wireguard', endpoint: '192.0.2.1:51820', publicKey: null }] }),
      add: async () => ({ ok: false, category: 'STORAGE' }), remove: async () => ({ ok: false, category: 'STORAGE' }), kinds: async () => ['http-connect', 'socks5', 'wireguard'],
      settings: async value => { calls.events.push('settings ' + JSON.stringify(value.filter(item => item.service === 'twitch').map(item => item.routes))); return { ok: true }; },
      ready: async provider => { calls.events.push('ready ' + provider); return { ok: true }; },
      current: async () => ({ abema: null, twitch: { route, name: japan } }),
      bind: async () => ({ ok: true, binding: 1 }), check: async () => ({ ok: true }), unbind: async () => ({ ok: true }),
      startup: async (token, instances) => {
        calls.events.push('startup ' + instances.map(item => item.service).join());
        for (const status of [{ kind: 'trying', ordinal: 1, count: 1, route: japan }, { kind: 'using', route: japan }])
          emit('progress', { startup: token, instanceId: instances[0].instanceId, status, final: status.kind === 'using' });
        return { ok: true, progress: [] };
      },
      cancel: async () => { calls.events.push('cancel'); return { ok: true }; },
      play: async (token, feeds) => {
        calls.events.push('play ' + feeds.map(feed => feed.feed).join());
        // The run's first route lines may arrive before its number.
        emit('run', { run: 5, feeds: feeds.map(({ feed }) => ({ feed, status: { kind: 'route', route: japan }, pane: null, moving: false, recovery: { attempt: null, pending: false, exhausted: false } })) });
        return { ok: true, run: 5 };
      },
      event: async (run, event) => { calls.events.push('event ' + run + ' ' + event.kind + (event.feed === undefined ? '' : ' ' + event.feed) + (event.switch === undefined ? '' : ' ' + event.switch)); return { ok: true }; },
      stop: async run => { calls.events.push('stop ' + run); return { ok: true }; },
      listen: listener => { calls.listeners.add(listener); return () => calls.listeners.delete(listener); },
      subscribe: () => () => {} };
    const account = { current: () => true, onInvalidated: () => () => {},
      async request(raw) {
        const url = new URL(raw);
        if (url.pathname === '/gql') return Response.json({ data: { streamPlaybackAccessToken: {
          signature: 'ownedsignature', value: 'ownedopaquevalue', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
        if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'virtualjapan', user_name: 'Live channel', type: 'live' }], pagination: {} });
        return Response.json({ data: [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {} };
    const store = new AppConfigStore();
    await store.changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1], stream = provider.streams[2];
      provider.routes = [route]; config.assignments.A = config.assignments.B = { instanceId: provider.id, itemId: stream.id }; return config; });
    const routes = new DesktopAppRoutes(bridge);
    void bootApp(new BrowserAppPlayback(accounts, routes), undefined, routes);
  ` }));
  await page.goto('app.html');
  const events = (): Promise<string[]> => page.evaluate(() => (window as any).ownedDesktopRoutes.events);
  const emit = (kind: string, value: unknown) => page.evaluate(({ kind, value }) => (window as any).ownedDesktopRoutes.emit(kind, value), { kind, value });
  const japan = { kind: 'imported', title: 'Japan' }, tokyo = { kind: 'imported', title: 'Tokyo 2' };
  await expect(page.locator('#watch')).toBeEnabled();
  // The page reports its instances' full ordered routes, not first routes.
  expect(await events()).toContain(`settings [["${await page.evaluate(() => (window as any).ownedDesktopRoutes.route)}"]]`);
  await page.locator('#watch').click();
  await expect.poll(() => page.evaluate(() => { const videos = [...document.querySelectorAll('video')]; return videos.length === 2 && videos.every(video => video.currentTime > .2 && !video.paused); }), { timeout: 15000 }).toBe(true);
  const started = await events();
  expect(started.filter(event => /^(startup|play|ready|event)/.test(event)).slice(0, 4)).toEqual(['startup twitch', 'play 0,1', 'ready twitch', 'ready twitch']);
  // Each attempt waits for main to carry its provider's route before media.
  expect(started.indexOf('ready twitch')).toBeLessThan(started.indexOf('media'));
  await expect.poll(async () => (await events()).filter(event => /^event 5 feedReady/.test(event)).sort()).toEqual(['event 5 feedReady 0', 'event 5 feedReady 1']);
  // Pause and Play each end the run's automatic retry bursts in main (#1315).
  expect((await events()).filter(event => event.startsWith('event 5 burstsCancelled'))).toEqual([]);
  if (!await page.locator('#transport').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#transport').click();
  await expect.poll(async () => (await events()).filter(event => event.startsWith('event 5 burstsCancelled'))).toEqual(['event 5 burstsCancelled']);
  await page.locator('#transport').click();
  await expect.poll(async () => (await events()).filter(event => event.startsWith('event 5 burstsCancelled')).length).toBe(2);
  // Status names each feed's route (#732), as the route engine reports it.
  const routeLines = async () => (await page.locator('#observations').textContent() ?? '').split('\n').filter(line => / route: /.test(line));
  const openStatus = async () => {
    if (!await page.locator('#more').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
    await page.locator('#more').click(); await page.locator('#status').click();
  };
  await openStatus();
  await expect.poll(routeLines).toEqual(['A route: Japan', 'B route: Japan']);

  // A route switch retires both feeds; their panes follow the switch with
  // a disabled Retrying… (Android's), and Status the route being tried.
  await emit('run', { run: 5, effects: [{ kind: 'retireFeeds', switch: 7, feeds: [0, 1] }],
    feeds: [0, 1].map(feed => ({ feed, status: { kind: 'trying', route: tokyo }, pane: { kind: 'trying', from: japan, trying: tokyo },
      moving: true, recovery: { attempt: null, pending: false, exhausted: false } })) });
  for (const side of ['A', 'B']) {
    await expect(page.locator(`#message-${side} span`)).toHaveText('Japan isn\'t responding. Trying Tokyo 2…');
    await expect(page.locator(`#retry-${side}`)).toBeDisabled();
    await expect(page.locator(`#retry-${side}`)).toHaveText('Retrying…');
  }
  await expect.poll(routeLines).toEqual(['A route: trying Tokyo 2…', 'B route: trying Tokyo 2…']);
  await expect.poll(async () => (await events()).includes('event 5 feedsRetired 7')).toBe(true);
  // The switch's retry plays both feeds again, then the notice names the route.
  const ready = (await events()).filter(event => /^event 5 feedReady/.test(event)).length;
  await emit('run', { run: 5, effects: [{ kind: 'retryFeeds', feeds: [0, 1], retry: 'routeSwitched' }] });
  await expect.poll(async () => (await events()).filter(event => /^event 5 feedReady/.test(event)).length, { timeout: 15000 }).toBe(ready + 2);
  // The notice is the viewer's brief notice, which Status (open, and already
  // naming the route) does not show.
  await page.locator('#panel-back').click(); await expect(page.locator('#status-panel')).toBeHidden();
  await emit('run', { run: 5, effects: [{ kind: 'notice', notice: { kind: 'nowUsing', route: tokyo } }],
    feeds: [0, 1].map(feed => ({ feed, status: { kind: 'route', route: tokyo }, pane: null, moving: false, recovery: { attempt: null, pending: false, exhausted: false } })) });
  await expect(page.locator('#viewer-notice')).toContainText('Now using Tokyo 2');
  await openStatus();
  await expect.poll(routeLines).toEqual(['A route: Tokyo 2', 'B route: Tokyo 2']);

  // A removed provider stops its feed with no action; the other plays on.
  await emit('run', { run: 5, effects: [{ kind: 'failFeeds', feeds: [1], failure: { reason: 'providerRemoved', httpStatus: null, player: null,
    transientPreparation: false, scheduledStartEpochMs: null, routes: [], startup: null } }] });
  await expect(page.locator('#message-B span')).toHaveText('This provider was removed.');
  await expect(page.locator('#retry-B')).toBeHidden();
  // The engine's own failure is not reported back as the feed's.
  expect((await events()).filter(event => event.startsWith('event 5 feedFailed'))).toEqual([]);
  // No route works: the failure replaces the feed's own, with Retry, which
  // asks the engine to walk again once, and only when pressed.
  const exhausted = { reason: 'routesExhausted', httpStatus: null, player: null, transientPreparation: false, scheduledStartEpochMs: null,
    routes: [tokyo], startup: null };
  await emit('run', { run: 5, effects: [{ kind: 'retireFeeds', switch: 8, feeds: [0] }, { kind: 'failFeeds', feeds: [0], failure: exhausted }] });
  await expect(page.locator('#message-A span')).toHaveText('No configured route is working (Tokyo 2). Tachiai doesn\'t fall back to the System network.');
  await expect(page.locator('#retry-A')).toHaveText('Retry');
  expect((await events()).filter(event => event.startsWith('event 5 userRetry'))).toEqual([]);
  // (Status covers part of the stage.)
  await page.locator('#retry-A').dispatchEvent('click');
  await expect.poll(async () => (await events()).filter(event => event.startsWith('event 5 userRetry'))).toEqual(['event 5 userRetry 0']);
  // Its walk finds none again: the feed shows it without walking once more.
  await emit('run', { run: 5, effects: [{ kind: 'failFeeds', feeds: [0], failure: exhausted }] });
  await expect(page.locator('#message-A span')).toHaveText('No configured route is working (Tokyo 2). Tachiai doesn\'t fall back to the System network.');
  await page.waitForTimeout(500);
  expect((await events()).filter(event => event.startsWith('event 5 userRetry'))).toEqual(['event 5 userRetry 0']);
  // Closing the viewer ends the run.
  if (!await page.locator('#stop').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#stop').click(); await page.locator('#confirm-stop').click(); await expect(page.locator('video')).toHaveCount(0);
  await expect.poll(async () => (await events()).at(-1)).toBe('stop 5');
  await expect(page.locator('#app-picker-status')).toBeHidden();

  // The engine stopping the viewer returns to the picker with its reason, in
  // Android's words (viewerStopMessage).
  await page.locator('#watch').click(); await expect(page.locator('video')).toHaveCount(2, { timeout: 15000 });
  await emit('run', { run: 5, effects: [{ kind: 'stopViewer', reason: 'providerConnectionStopped' }] });
  await expect(page.locator('video')).toHaveCount(0);
  await expect(page.locator('#app-picker-status')).toHaveText('The provider connection stopped. Check its routes and retry.');
});

// The plain web build runs the route engine on its page: a saved route is a
// kind this build cannot run, so it is skipped (D4), and with no System
// network configured the viewer opens with the route's failure (#955), never
// falling back to the System network.
test('a browser skips saved routes and opens the viewer with the route that could not be prepared', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const calls = window.ownedBrowserRoutes = { requests: 0 };
    const account = { current: () => true, onInvalidated: () => () => {}, async request() { calls.requests++; throw Error('No requests expected'); } };
    const store = new AppConfigStore();
    await store.changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1], stream = provider.streams[2];
      provider.routes = ['6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b']; config.assignments.A = { instanceId: provider.id, itemId: stream.id }; config.assignments.B = null; return config; });
    void bootApp(new BrowserAppPlayback({ get: () => account, subscribe: () => () => {} }));
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
  await expect(page.locator('#message-A span')).toHaveText('The route Saved route unavailable could not be prepared. Tachiai doesn\'t fall back to the System network.');
  // A startup that selected no route offers no action.
  await expect(page.locator('#retry-A')).toBeHidden();
  expect(await page.evaluate(() => (window as any).ownedBrowserRoutes.requests)).toBe(0);
});

// Provider text and source values a failure must never carry into the Status panel.
const SECRETS = ['ownedsignature', 'ownedopaquevalue', 'tok3n-provider-secret', 'virtualjapan', 'usher', '://', 'token='];
// Each refusal's pane shows Android's text for its reason, with its action or none (#971).
async function failedStatus(page: Page, baseURL: string, mode: string, pane: { text: string; action?: string }, usher = 200) {
  const origin = new URL(baseURL).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', async route => {
    if (usher !== 200) return route.fulfill({ status: usher, headers: { 'access-control-allow-origin': origin }, body: 'tok3n-provider-secret' });
    const url = new URL(route.request().url()), name = url.pathname.endsWith('/virtualjapan.m3u8') ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (!/^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) return route.abort();
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const mode = ${JSON.stringify(mode)}, secret = 'tok3n-provider-secret';
    const access = authorization => ({ data: { streamPlaybackAccessToken: { signature: 'ownedsignature', value: 'ownedopaquevalue', authorization } } });
    const account = { current: () => true, onInvalidated: () => () => {},
      async request(raw) {
        const url = new URL(raw);
        if (mode === 'account') throw Error(secret + ' ' + raw);
        if (url.pathname === '/gql') {
          if (mode === 'gql-status') return Response.json({ error: 'Unauthorized', status: 401, message: secret }, { status: 401 });
          if (mode === 'gql-errors') return Response.json({ errors: [{ message: secret, path: [raw] }], data: { streamPlaybackAccessToken: null } });
          if (mode === 'forbidden') return Response.json(access({ isForbidden: true, forbiddenReasonCode: 'GEOBLOCKED' }));
          if (mode === 'forbidden-other') return Response.json(access({ isForbidden: true, forbiddenReasonCode: secret }));
          return Response.json(access({ isForbidden: false, forbiddenReasonCode: 'NONE' }));
        }
        if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'virtualjapan', user_name: 'Live channel', type: 'live' }], pagination: {} });
        if (mode === 'identity-status') return Response.json({ message: secret }, { status: 404 });
        return Response.json({ data: [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {} };
    await new AppConfigStore().changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1], stream = provider.streams[2];
      config.assignments.A = config.assignments.B = { instanceId: provider.id, itemId: stream.id }; return config; });
    void bootApp(new BrowserAppPlayback(accounts));
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
  await expect(page.locator('#message-A span')).toHaveText(pane.text, { timeout: 15000 });
  await expect(page.locator('#message-B span')).toHaveText(pane.text);
  if (pane.action) await expect(page.getByRole('button', { name: `A · Twitch · Virtual Japan · Live · ${pane.action}`, exact: true })).toBeVisible();
  else { await expect(page.locator('#retry-A')).toBeHidden(); await expect(page.locator('#retry-B')).toBeHidden(); }
  if (!await page.locator('#more').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#more').click(); await page.locator('#status').click();
  await expect(page.locator('#status-panel')).toBeVisible();
  // Status is Android's plain text; the closed failure record is read from
  // the viewer's test hook, which no control shows.
  // With neither feed ready, Android's controller has no playable feed and
  // no pair (UX-027). Every feed failed with no action, so once the route
  // engine has their failures it releases the run's routes and Status names
  // no route (#1308); it is polled for that settled content, not read before
  // the engine has both failures.
  await expect.poll(async () => {
    const lines = ((await page.locator('#observations').textContent()) ?? '').split('\n');
    return { first: lines.slice(0, 2), routes: lines.filter(line => / route: /.test(line)) };
  }).toEqual({ first: ['No playable feeds.', 'Relative timing requires two playable feeds.'], routes: [] });
  const text = (await page.locator('#observations').textContent())!;
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  const state = (await page.evaluate(async () => (await import('/harness/src/shared-viewer.ts')).mountedViewerObservation()))!;
  for (const secret of SECRETS) expect(JSON.stringify(state.failures)).not.toContain(secret);
  expect(state.failures.B).toEqual(state.failures.A);
  expect(state.feeds.A.state).toBe('failed');
  return state.failures.A;
}

test('the Status panel names a GQL HTTP refusal without provider text', async ({ page, baseURL }) => {
  expect(await failedStatus(page, baseURL!, 'gql-status', { text: 'The provider rejected a playback request. HTTP 401.' }))
    .toEqual({ stage: 'gql', phase: 'gql', reason: 'http-rejected', httpStatus: 401 });
});

test('the Status panel reports GQL errors as a boolean only', async ({ page, baseURL }) => {
  expect(await failedStatus(page, baseURL!, 'gql-errors', { text: 'The provider could not prepare this feed.' }))
    .toEqual({ stage: 'gql', phase: 'gql', reason: 'preparation-failed', httpStatus: 200, gqlErrors: true });
});

test('the Status panel reports a live permission refusal with its closed reason', async ({ page, baseURL }) => {
  expect(await failedStatus(page, baseURL!, 'forbidden', { text: 'The provider could not prepare this feed.' }))
    .toEqual({ stage: 'permission', phase: 'gql', reason: 'preparation-failed', httpStatus: 200, gqlErrors: false,
    livePermission: { status: 'forbidden', reason: 'GEOBLOCKED' } });
});

test('an unknown live permission code becomes the closed reason other', async ({ page, baseURL }) => {
  expect(await failedStatus(page, baseURL!, 'forbidden-other', { text: 'The provider could not prepare this feed.' }))
    .toEqual({ stage: 'permission', phase: 'gql', reason: 'preparation-failed', httpStatus: 200, gqlErrors: false,
    livePermission: { status: 'forbidden', reason: 'other' } });
});

test('the Status panel names identity and account refusals', async ({ page, baseURL }) => {
  expect(await failedStatus(page, baseURL!, 'identity-status', { text: 'Twitch channel discovery is unavailable. Check its connection in Providers.' }))
    .toEqual({ stage: 'identity', phase: 'identity', reason: 'catalog-unavailable', httpStatus: 404 });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  expect(await failedStatus(page, baseURL!, 'account', { text: 'The provider could not prepare this feed.' }))
    .toEqual({ stage: 'account', phase: 'identity', reason: 'preparation-failed' });
});

test('the Status panel exposes the closed media snapshot of a refused media request', async ({ page, baseURL }) => {
  const failure = await failedStatus(page, baseURL!, 'media', { text: 'The provider rejected a playback request. HTTP 403.' }, 403);
  expect(failure).toMatchObject({ stage: 'media', phase: 'media', reason: 'http-rejected', httpStatus: 403,
    media: { refusal: 'http-status', requestKind: 'manifest', method: 'GET' } });
  expect(Object.keys(failure.media).every(key => ['checkpoint', 'refusal', 'requestKind', 'method', 'sdkCategory', 'sdkCode'].includes(key))).toBe(true);
});

test('the shared deadline is reported as a timeout naming the source or media phase', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', () => { /* Never answers: the load deadline expires. */ });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
  await page.goto('app.html');
  const result = await page.evaluate(async () => {
    const { TwitchProviderPlayer } = await import('/harness/src/twitch-provider-player.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const id = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b:0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
    const run = async (freshSource: any, remainingMs: number) => {
      const player = new TwitchProviderPlayer({ id, kind: 'provider' }, core, () => {}, { resource: { kind: 'live', identity: 'virtualjapan' },
        signal: new AbortController().signal, current: () => true, remainingMs: () => remainingMs, freshSource });
      document.body.append(player.surface);
      const outcome = await player.load(), failure = player.failure(); await player.dispose(); return { outcome, failure };
    };
    return {
      source: await run((_signal: AbortSignal, progress: (phase: string) => void) => { progress('gql'); return new Promise(() => {}); }, 300),
      media: await run(async () => 'https://usher.ttvnw.net/api/v2/channel/hls/virtualjapan.m3u8?sig=ownedsignature&token=ownedopaquevalue', 3000),
    };
  });
  expect(result.source).toEqual({ outcome: 'failed', failure: { stage: 'timeout', phase: 'gql', reason: 'preparation-timeout' } });
  expect(result.media).toMatchObject({ outcome: 'failed', failure: { stage: 'timeout', phase: 'media', reason: 'preparation-timeout', media: { checkpoint: 'load-timeout', refusal: 'load-timeout' } } });
  expect(JSON.stringify(result)).not.toContain('ownedsignature');
});

// #1346 (user decision 2026-12-08): a Twitch playlist or segment the core's
// retry rule gives up on without an answer fails the feed with the core's
// reason for that request, as on Android, and not the player failure it
// causes. One answered 503 every time is the provider's refusal with that
// status (#1348).
for (const [name, refused, answer, reason, text] of [
  ['playlist without an answer', 'media_0.m3u8', 'none', 'network-failed', 'Playback connection interrupted.'],
  ['segment without an answer', 'chunk-stream0-00002.m4s', 'none', 'network-failed', 'Playback connection interrupted.'],
  ['playlist answered 503', 'media_0.m3u8', 503, 'http-rejected', 'The provider rejected a playback request. HTTP 503.'],
  ['segment answered 503', 'chunk-stream0-00002.m4s', 503, 'http-rejected', 'The provider rejected a playback request. HTTP 503.'],
  // A playlist that is no playlist is refused by the core's playlist
  // admission (#1497), as Android's parser refuses it: unsupported media.
  ['playlist that is no playlist', 'media_0.m3u8', 'broken', 'unsupported-media', 'This prototype cannot play the media format or provider configuration.'],
] as const) test(`a Twitch ${name} fails the feed with the core's reason`, async ({ page, baseURL }) => {
  test.setTimeout(90000);
  const origin = new URL(baseURL!).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  let refusals = 0;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', async route => {
    const url = new URL(route.request().url()), name = url.pathname.endsWith('/virtualjapan.m3u8') ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (!/^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) return route.abort();
    const headers = { 'access-control-allow-origin': origin }, contentType = name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4';
    if (name === refused) {
      refusals++;
      if (answer === 'none') return route.abort('connectionreset');
      if (answer === 503) return route.fulfill({ status: 503, headers });
      return route.fulfill({ status: 200, headers, contentType, body: 'PUBLIC_SYNTHETIC_NOT_MEDIA' });
    }
    await route.fulfill({ status: 200, headers, contentType, body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
  await page.goto('app.html');
  const result = await page.evaluate(async () => {
    const { TwitchProviderPlayer } = await import('/harness/src/twitch-provider-player.ts');
    const { reportedObservation } = await import('/harness/src/feed-failure.ts');
    const { feedFailureOf } = await import('/harness/src/playback-failure.ts');
    const { localTextFormats, renderText } = await import('/harness/src/core-text.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const id = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b:0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
    const player = new TwitchProviderPlayer({ id, kind: 'provider' }, core, () => {}, { resource: { kind: 'live', identity: 'virtualjapan' },
      signal: new AbortController().signal, current: () => true, remainingMs: () => 60000,
      freshSource: async () => 'https://usher.ttvnw.net/api/v2/channel/hls/virtualjapan.m3u8?sig=ownedsignature&token=ownedopaquevalue' });
    document.body.append(player.surface);
    await player.load();
    // A segment may fail after preparation, while the feed plays.
    const until = performance.now() + 45000;
    while (player.observe().state !== 'failed' && performance.now() < until) await new Promise(done => setTimeout(done, 100));
    const reported = reportedObservation(core, player.failureObservations(), failure => feedFailureOf(core, failure));
    const value = { state: player.observe().state, reason: reported?.reason,
      text: renderText(core.feedFailureText(core.feedFailureMessage(feedFailureOf(core, reported), true, null)), localTextFormats({ timeZone: 'UTC', locale: 'en-US' })) };
    await player.dispose(); return value;
  });
  expect(result).toEqual({ state: 'failed', reason, text });
  // No answer or a 503: the first attempt and six retries. A usable answer is
  // not retried.
  expect(refusals).toBe(answer === 'broken' ? 1 : 7);
  expect(JSON.stringify(result)).not.toContain('ownedsignature');
});

test('the failure serializer copies only closed fields and values', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
  await page.goto('app.html');
  const result = await page.evaluate(async () => {
    const { playbackFailureView, PlaybackFailureError } = await import('/harness/src/playback-failure.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const secret = 'https://usher.ttvnw.net/x?token=ownedopaquevalue';
    let read = false;
    const hostile: any = { stage: 'gql', phase: secret, httpStatus: '401', gqlErrors: 'true', accountReason: secret, url: secret, message: secret,
      livePermission: { status: 'forbidden', reason: secret }, media: { checkpoint: 'response', refusal: 'http-status', requestKind: secret,
        method: 'GET', sdkCategory: 11, sdkCode: 1001, url: secret, http: 403 } };
    Object.defineProperty(hostile, 'gqlErrors', { get() { read = true; return true; }, enumerable: true });
    // A failure's routes within the core's limits (#1357): at most 8, each
    // imported title at most 48 UTF-16 code units; none without the core.
    const imported = (title: string) => ({ kind: 'imported', title });
    return {
      hostile: playbackFailureView(core, hostile),
      stage: playbackFailureView(core, { stage: secret, httpStatus: 99, accountReason: 'network', livePermission: { status: 'forbidden', reason: 'GEOBLOCKED', extra: secret } }),
      media: playbackFailureView(core, { stage: 'media', media: { checkpoint: secret, refusal: 'sdk' } }),
      error: new PlaybackFailureError(secret, { stage: 'account', accountReason: secret } as any).failure,
      none: [playbackFailureView(core, undefined), playbackFailureView(core, secret)],
      routes: [[{ kind: 'systemNetwork' }, imported('あ'.repeat(48))], [imported('x'.repeat(49))], Array.from({ length: 9 }, (_, index) => imported('r' + index))]
        .map(routes => playbackFailureView(core, { stage: 'unknown', routes })?.routes ?? null),
      withoutCore: playbackFailureView(undefined, { stage: 'unknown', routes: [{ kind: 'systemNetwork' }] }),
      read,
    };
  });
  expect(result).toEqual({
    hostile: { stage: 'gql', media: { checkpoint: 'response', refusal: 'http-status', method: 'GET', sdkCode: 1001 } },
    stage: { stage: 'unknown', accountReason: 'network', livePermission: { status: 'forbidden', reason: 'GEOBLOCKED' } },
    media: { stage: 'media' },
    error: { stage: 'account' },
    none: [undefined, undefined],
    routes: [[{ kind: 'systemNetwork' }, { kind: 'imported', title: 'あ'.repeat(48) }], null, null],
    withoutCore: { stage: 'unknown' },
    read: false,
  });
});

test('ABEMA admits configured episodes, live channels and broadcast slots by the shared core\'s rules', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
  const result = await page.evaluate(async () => {
    const { loadPickerCore, pickerPlayable } = await import('/harness/src/app-picker.ts'), core = await loadPickerCore();
    const resource = (kind: string, identity: string, intent: string) => ({ kind, identity, intent }) as any;
    const resources = [resource('episode', '394-72_s10_p8529', 'VIDEO'), resource('channel', 'abema-news', 'CHANNEL'), resource('slot', 'abema-news/SLOT_1', 'BROADCAST'),
      resource('slot', 'abema-news', 'BROADCAST'), resource('slot', 'abema-news/SLOT_1/x', 'BROADCAST'), resource('slot', 'abema-news/../x', 'BROADCAST'),
      resource('channel', 'abema-news', 'BROADCAST'), resource('channel', '-x', 'CHANNEL'), resource('series', 'x', 'COLLECTION')];
    // A path names its provider: the same identity under Twitch plays nothing.
    return { abema: resources.map(value => pickerPlayable(core, 'abema', value)), twitch: pickerPlayable(core, 'twitch', resources[1]) };
  });
  expect(result).toEqual({ abema: [true, true, true, false, false, false, false, false, false], twitch: false });
});

// Each feed's playback kind is the core's picker feed kind, as Android's
// (#1497): an exact ABEMA broadcast (slot) is a replay, so its position is
// remembered and its recovery is a replay's; only channels play live.
test('a feed plays live or as a replay by the shared core\'s picker kind', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
  const result = await page.evaluate(async () => {
    const { loadPickerCore, pickerPlaybackKind } = await import('/harness/src/app-picker.ts'), core = await loadPickerCore();
    const resource = (kind: string, identity: string, intent: string) => ({ kind, identity, intent }) as any;
    return [pickerPlaybackKind(core, 'abema', resource('episode', '394-72_s10_p8529', 'VIDEO')),
      pickerPlaybackKind(core, 'abema', resource('channel', 'abema-news', 'CHANNEL')),
      pickerPlaybackKind(core, 'abema', resource('slot', 'abema-news/SLOT_1', 'BROADCAST')),
      pickerPlaybackKind(core, 'twitch', resource('video', '123', 'VIDEO')),
      pickerPlaybackKind(core, 'twitch', resource('broadcaster', '123', 'CHANNEL')),
      pickerPlaybackKind(core, 'abema', resource('series', 'x', 'COLLECTION')) ?? null];
  });
  expect(result).toEqual(['replay', 'live', 'replay', 'replay', 'live', null]);
});

// The core's buffer policy (#1497), as Android's load control applies it:
// Shaka keeps the policy's media buffered ahead, starts at the start goal,
// and once playback has started resumes from a rebuffer at the rebuffer goal.
test('a Shaka player buffers by the shared core policy', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
  const expected = JSON.parse(await readFile(new URL('../../../conformance/playback/player-buffer-policy.json', import.meta.url), 'utf8')).cases[0].expected;
  const result = await page.evaluate(async () => {
    const { applyBufferPolicy } = await import('/harness/src/player-buffer.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const policy = core.playerBufferPolicy();
    const configured: unknown[] = [], listeners = new Set<(event: Event) => void>();
    const player = { configure: (config: unknown) => { configured.push(config); return true; },
      addEventListener: (_type: string, listener: (event: Event) => void) => { listeners.add(listener); },
      removeEventListener: (_type: string, listener: (event: Event) => void) => { listeners.delete(listener); } };
    const buffering = (value: boolean) => { for (const listener of [...listeners]) listener(Object.assign(new Event('buffering'), { buffering: value })); };
    const applied = applyBufferPolicy(player, policy);
    const before = configured.length;
    buffering(true);
    const whileBuffering = configured.length;
    buffering(false); buffering(true); buffering(false);
    const refused = applyBufferPolicy({ ...player, configure: () => false }, policy);
    return { policy, applied, before, whileBuffering, configured, listeners: listeners.size, refused };
  });
  expect(result).toEqual({ policy: expected, applied: true, before: 1, whileBuffering: 1,
    configured: [{ streaming: { bufferingGoal: 30, rebufferingGoal: 1 } }, { streaming: { bufferingGoal: 30, rebufferingGoal: 2 } }],
    listeners: 0, refused: false });
});

// The provider frame has no core: it checks the policy the app sends exactly.
test('the provider frame checks the buffer policy the app sends', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
  const result = await page.evaluate(async () => {
    const { playerBufferPolicy } = await import('/harness/src/player-buffer.ts');
    const check = (value: unknown) => { try { return playerBufferPolicy(value); } catch { return 'refused'; } };
    return [check({ aheadMs: 30000, startMs: 1000, rebufferMs: 2000 }), check({ aheadMs: 30000, startMs: 1000 }),
      check({ aheadMs: 30000, startMs: 1000, rebufferMs: 2000, extra: 1 }), check({ aheadMs: 1000, startMs: 1000, rebufferMs: 2000 }),
      check({ aheadMs: 30000, startMs: -1, rebufferMs: 2000 }), check({ aheadMs: 30000.5, startMs: 1000, rebufferMs: 2000 }),
      check({ aheadMs: 120001, startMs: 1000, rebufferMs: 2000 }), check(null), check([30000, 1000, 2000])];
  });
  expect(result).toEqual([{ aheadMs: 30000, startMs: 1000, rebufferMs: 2000 }, ...Array(8).fill('refused')]);
});
