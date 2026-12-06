import { expect, test, type Page } from '@playwright/test';
import { saveStreams, SAVED_STREAMS, withSavedStreams } from './app-saved-streams';
import { APP_ORIGIN } from './app-origin';

// The picker's selection, Watch gating, startup and recovery states match
// Android's PrototypeSourcePicker and PrototypeActivity (#967). Its rules are
// the shared core's (#991).
const origin = APP_ORIGIN;
const setup = (page: Page) => page.evaluate(async () => { const { AppConfigStore } = await import('/harness/src/app-config.ts'); return new AppConfigStore().read(); });
const status = (page: Page) => page.locator('#app-picker-status');
const selection = (page: Page) => page.locator('#app-selection-status');
const watch = (page: Page) => page.getByRole('button', { name: 'Watch', exact: true });

test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
});

// A playback whose Watch the test drives: its startup steps, entry, exit and
// end, and its recovery category.
async function bootFake(page: Page, options: { change?: string; desktopRestart?: boolean; desktopWindow?: boolean; inputs?: number; routes?: boolean } = {}) {
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const fake = window.pickerFake = { watches: 0, recovery: undefined, restarts: 0 };
    ${options.desktopRestart ? 'window.tachiaiDesktop = { recovery: { restart: async () => { fake.restarts++; return { ok: false }; } } };' : ''}
    // Desktop main's report of the app window's shown state (window-lifecycle.ts).
    ${options.desktopWindow ? 'window.tachiaiDesktop = { window: { shown: async () => true, subscribe: listener => { fake.shown = listener; return () => {}; } } };' : ''}
    const store = new AppConfigStore();
    if (!(await store.read()).providers[1].streams.length) await store.changeConfig(config => { ${withSavedStreams('config')} ${options.change ?? ''} return config; });
    void bootApp({ recovery: () => fake.recovery, background: () => { fake.backgrounds = (fake.backgrounds ?? 0) + 1; },
      watch: (selection, sources, startup) => new Promise((resolve, reject) => {
        fake.watches++; fake.selection = selection; fake.startup = startup; fake.resolve = resolve; fake.reject = reject;
        startup.signal.addEventListener('abort', () => { fake.aborted = true; reject(Error('Stopped')); });
      }), subscribe: changed => { fake.changed = changed; return () => {}; } }, undefined,
      ${options.routes ? '{ settings: async () => {}, stopping: () => fake.routesStopping === true, cleanupUnconfirmed: () => fake.routeCleanup === true }' : 'undefined'});
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#app-source-list input')).toHaveCount(options.inputs ?? 12);
}
const drive = (page: Page, run: string) => page.evaluate(run);

test('a saved Twitch login channel cannot play, as on Android; an offline one is unavailable first', async ({ page }) => {
  // A login channel that is not a built-in entry stays listed, as on Android.
  await bootFake(page, { inputs: 14, change: `config.providers[1].streams.push({ id: '9c9c9c9c-9c9c-4c9c-8c9c-9c9c9c9c9c9c', title: 'Twitch · Izgonnabemei · Live',
    resource: { kind: 'channel', identity: 'izgonnabemei', intent: 'CHANNEL' }, availability: 'UNKNOWN' });` });
  const login = page.getByRole('checkbox', { name: 'Assign Izgonnabemei · Live to feed B', exact: true }).last();
  await expect(selection(page)).toHaveText(''); await expect(watch(page)).toBeEnabled();
  await login.check();
  await expect(selection(page)).toHaveText('Playback for a selected item is not supported yet. It stays configured.'); await expect(watch(page)).toBeDisabled();
  await page.evaluate(async () => {
    const { AppConfigStore } = await import('/harness/src/app-config.ts');
    await new AppConfigStore().changeConfig(config => { config.providers[1].streams.at(-1)!.availability = 'OFFLINE'; return config; });
  });
  await page.reload(); await expect(page.locator('#app-source-list input')).toHaveCount(14);
  await expect(selection(page)).toHaveText('A selected item is not available now. It stays configured for later.'); await expect(watch(page)).toBeDisabled();
});

test('migrating a former setup drops built-in Twitch live entries, emptying a choice of one, as Android does', async ({ page }) => {
  const other = '12345678-1234-4234-8234-123456789abc';
  await page.goto('app.html'); await saveStreams(page);
  // A former web setup record saved before this rule: the built-in
  // Izgonnabemei (feed B) and Chillhop entries, and a second instance's own
  // built-in entry.
  // Android's configuredLegacyId for each (conformance/picker/configured-legacy-id.json).
  const legacy = { izgonnabemei: '2c20ce41-4509-3e0e-9fb0-70b587271f95', chillhop: '34dea2b1-eefd-3337-a9d1-b9171cd0cdae',
    other: 'e260206e-6ed7-3c86-9ef6-3ad206a2593b' };
  const current = await setup(page);
  await page.evaluate(({ legacy, other, value }) => new Promise<void>(resolve => {
    const open = indexedDB.open('tachiai-app-public', 1); open.onsuccess = () => {
      const db = open.result, tx = db.transaction('setup', 'readwrite'), store = tx.objectStore('setup');
      {
        const twitch = value.providers[1];
        const login = (id: string, title: string, identity: string) => ({ id, title, resource: { kind: 'channel', identity, intent: 'CHANNEL' }, availability: 'UNKNOWN' });
        twitch.streams = [login(legacy.izgonnabemei, 'Twitch · Izgonnabemei · Live', 'izgonnabemei'), login(legacy.chillhop, 'Twitch · Chillhop Radio · Live', 'chillhopradio'),
          ...twitch.streams.slice(3)];
        value.providers.push({ id: other, service: 'twitch', defaultName: 'Twitch 2', customName: null, routes: ['system'],
          streams: [login(legacy.other, 'Twitch · Virtual Japan · Live', 'virtualjapan')] });
        value.assignments.B = { itemId: legacy.izgonnabemei, instanceId: twitch.id };
        store.put(value, 'config'); store.delete('bundle');
      }
      tx.oncomplete = () => { db.close(); resolve(); };
    };
  }), { legacy, other, value: current as any });
  await page.reload();
  // Only the ABEMA streams and the remaining Twitch replay are listed; nothing is reported.
  await expect(page.locator('#app-source-list input')).toHaveCount(6);
  await expect(page.locator('#app-source-list')).not.toContainText('Izgonnabemei');
  await expect(page.getByText('No configured streams. Add items in Providers.', { exact: true })).toHaveCount(1);
  await expect(selection(page)).toHaveText(''); await expect(status(page)).toBeHidden(); await expect(page.locator('#app-error')).toBeHidden();
  await expect(watch(page)).toBeEnabled();
  // The migrated setup is without them, with feed B emptied and feed A kept.
  const saved = await setup(page);
  expect(saved.providers.map((provider: any) => provider.streams.map((stream: any) => stream.id)))
    .toEqual([SAVED_STREAMS.abema.map(stream => stream.id), [SAVED_STREAMS.twitch[3].id], []]);
  expect(saved.assignments).toEqual({ A: { itemId: SAVED_STREAMS.abema[0].id, instanceId: '00000000-0000-0000-0000-000000000001' }, B: null });
});

test('a removed A/B choice empties its slot and is saved, so Watch is never blocked by it', async ({ page }) => {
  await page.goto('app.html'); await saveStreams(page); await page.reload();
  await expect(page.locator('#app-source-list input')).toHaveCount(12);
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await page.getByRole('button', { name: 'Configure ABEMA', exact: true }).click();
  await page.getByRole('button', { name: 'Remove ABEMA · News · Live', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Confirm remove / }).click(); await expect(page.getByRole('dialog')).toBeHidden();
  expect((await setup(page)).assignments.A).toBeNull();
  await page.getByRole('button', { name: 'Back to providers', exact: true }).click();
  await page.getByRole('button', { name: 'Back to streams', exact: true }).click();
  await expect(selection(page)).toHaveText(''); await expect(watch(page)).toBeEnabled();
  // A record saved with a stale choice is repaired when read.
  await page.evaluate(async () => {
    const model = await (await import('/harness/src/app-model-loader.ts')).loadAppModel();
    await new Promise<void>(resolve => {
      const open = indexedDB.open('tachiai-app-public', 1); open.onsuccess = () => {
        const db = open.result, tx = db.transaction('setup', 'readwrite'), store = tx.objectStore('setup'), read = store.get('bundle');
        read.onsuccess = () => {
          const value = model.setupBundleFromJson(new TextEncoder().encode(read.result));
          value.selection.a = { stream: '9b9b9b9b-9b9b-4b9b-8b9b-9b9b9b9b9b9b', instance: value.registry.instances[0].id, episode: null };
          store.put(new TextDecoder().decode(model.setupBundleToJson(value)), 'bundle');
        };
        tx.oncomplete = () => { db.close(); resolve(); };
      };
    });
  });
  await page.reload(); await expect(page.locator('#app-source-list input')).toHaveCount(10);
  await expect.poll(async () => (await setup(page)).assignments.A).toBeNull();
  await expect(selection(page)).toHaveText(''); await expect(watch(page)).toBeEnabled();
});

test('known availability shows on rows, and an unavailable item blocks Watch with Android\'s message', async ({ page }) => {
  await bootFake(page, { change: `config.providers[0].streams[0].availability = 'UPCOMING'; config.providers[1].streams[0].availability = 'OFFLINE';
    config.providers[0].streams[1].availability = 'OFFLINE'; config.providers[1].streams[3].availability = 'AVAILABLE'; config.assignments.B = null;` });
  const small = (title: string) => page.locator('.source-row').filter({ hasText: title }).locator('small');
  await expect(small('News · Live')).toHaveText('upcoming'); await expect(small('Sumo · Replay')).toHaveText('offline');
  await expect(small('Rocket League · Replay')).toHaveText('available');
  // A Twitch channel shows its live status checked now, never the saved one
  // (#1223); without an account to check it, that is unknown.
  await expect(small('Izgonnabemei · Live')).toHaveText('status unknown'); await expect(small('Chillhop Radio · Live')).toHaveText('status unknown');
  await expect(selection(page)).toHaveText('A selected item is not available now. It stays configured for later.'); await expect(watch(page)).toBeDisabled();
  // An offline replay is unavailable; an offline Twitch channel may come online.
  await page.getByRole('checkbox', { name: 'Assign Sumo · Replay to feed A', exact: true }).check();
  await expect(selection(page)).toHaveText('A selected item is not available now. It stays configured for later.');
  await page.getByRole('checkbox', { name: 'Assign Sumo · Replay to feed A', exact: true }).uncheck();
  await page.getByRole('checkbox', { name: 'Assign Izgonnabemei · Live to feed B', exact: true }).check();
  await expect(selection(page)).toHaveText(''); await expect(watch(page)).toBeEnabled();
});

// A picker whose Twitch account the test drives: its live reads wait for
// the test to answer them (#1223).
async function bootLive(page: Page, change = '', desktopWindow = false) {
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const fake = window.liveFake = { reads: [], logins: [], pending: [], hidden: false };
    // The tab's visibility, which the test switches.
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => fake.hidden ? 'hidden' : 'visible' });
    // Desktop main's report of the app window's shown state (window-lifecycle.ts).
    ${desktopWindow ? 'window.tachiaiDesktop = { window: { shown: async () => true, subscribe: listener => { fake.shown = listener; return () => {}; } } };' : ''}
    const store = new AppConfigStore();
    if (!(await store.read()).providers[1].streams.length) await store.changeConfig(config => { ${withSavedStreams('config')} ${change} return config; });
    const accounts = { sync() {}, observe() { return undefined; }, connect: async () => {}, validate: async () => {}, cancel() {},
      forget: async () => {}, subscribe: () => () => {},
      liveIds: (provider, ids) => new Promise((resolve, reject) => { fake.reads.push(ids); fake.pending.push({ resolve, reject }); }),
      liveLogin: async (provider, login) => { fake.logins.push(login); return login === 'alias' ? '104' : undefined; } };
    void bootApp({ recovery: () => undefined, subscribe: () => () => {}, background: () => { fake.backgrounds = (fake.backgrounds ?? 0) + 1; },
      watch: (selection, sources, startup) => new Promise(resolve => { fake.startup = startup; fake.resolve = resolve; }) }, accounts);
  ` }));
  await page.goto('app.html');
}

test('Twitch channels show a placeholder until their live status is checked, then the fresh status (#1223)', async ({ page }) => {
  // Saved availability that is no longer true, and a login alias that is
  // resolved to its broadcaster first.
  await bootLive(page, `config.providers[1].streams[0].availability = 'LIVE'; config.providers[1].streams[1].availability = 'OFFLINE';
    config.providers[1].streams.push({ id: '9c9c9c9c-9c9c-4c9c-8c9c-9c9c9c9c9c9c', title: 'Alias · Live',
      resource: { kind: 'channel', identity: 'alias', intent: 'CHANNEL' }, availability: 'UNKNOWN' });`);
  const small = (title: string) => page.locator('.source-row').filter({ hasText: title }).locator('small');
  const twitch = ['Izgonnabemei · Live', 'Chillhop Radio · Live', 'Virtual Japan · Live', 'Alias · Live'];
  for (const title of twitch) await expect(small(title)).toHaveText('checking…');
  await expect(small('Rocket League · Replay')).toHaveCount(0);
  // One read for every broadcaster, after the alias was resolved.
  await expect.poll(() => drive(page, 'window.liveFake.reads')).toEqual([['100000001', '100000002', '123', '104']]);
  expect(await drive(page, 'window.liveFake.logins')).toEqual(['alias']);
  await drive(page, "window.liveFake.pending[0].resolve(['100000002', '104'])");
  for (const [title, text] of [[twitch[0], 'offline'], [twitch[1], 'live'], [twitch[2], 'offline'], [twitch[3], 'live']])
    await expect(small(title)).toHaveText(text);
  // The viewer's live check updates the picker.
  await watch(page).click();
  const instance = (await setup(page)).providers[1].id;
  await drive(page, `window.liveFake.startup.liveChecked(${JSON.stringify(instance)}, { kind: 'broadcaster', identity: '100000001', intent: 'CHANNEL' }, true)`);
  await expect(small(twitch[0])).toHaveText('live');
  // Back at the picker within a minute, the fresh results stay current.
  await drive(page, 'window.liveFake.resolve()');
  await expect(watch(page)).toBeEnabled();
  await expect(small(twitch[0])).toHaveText('live');
  expect(await drive(page, 'window.liveFake.reads.length')).toBe(1);
  // Nothing fresh was written to the saved setup.
  expect((await setup(page)).providers[1].streams.map((stream: any) => stream.availability)).toEqual(['LIVE', 'OFFLINE', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
});

test('a failed live check shows the unknown state, never the saved status (#1223)', async ({ page }) => {
  await bootLive(page, `config.providers[1].streams[0].availability = 'LIVE';`);
  const small = (title: string) => page.locator('.source-row').filter({ hasText: title }).locator('small');
  await expect(small('Izgonnabemei · Live')).toHaveText('checking…');
  await expect.poll(() => drive(page, 'window.liveFake.pending.length')).toBe(1);
  await drive(page, "window.liveFake.pending[0].reject(Error('Rate limited'))");
  for (const title of ['Izgonnabemei · Live', 'Chillhop Radio · Live', 'Virtual Japan · Live']) await expect(small(title)).toHaveText('status unknown');
});

test('the picker checks again whenever it becomes visible, never while Watch is active (#1223)', async ({ page }) => {
  // The shared core's rule: the tab returning to the front, or Watch ending,
  // checks what is not current; results stay current for a minute.
  await page.clock.install();
  await bootLive(page);
  const small = (title: string) => page.locator('.source-row').filter({ hasText: title }).locator('small');
  const reads = () => drive(page, 'window.liveFake.reads.length');
  const tab = (hidden: boolean) => drive(page, `window.liveFake.hidden = ${hidden}; document.dispatchEvent(new Event('visibilitychange'))`);
  await expect.poll(reads).toBe(1);
  await drive(page, "window.liveFake.pending[0].resolve(['100000002'])");
  await expect(small('Chillhop Radio · Live')).toHaveText('live');
  // Back to the front within a minute: still current.
  await tab(true); await tab(false);
  expect(await reads()).toBe(1);
  // A minute later the tab's return checks again, with the placeholder.
  await page.clock.fastForward(61_000);
  await tab(true); await tab(false);
  await expect.poll(reads).toBe(2);
  await expect(small('Chillhop Radio · Live')).toHaveText('checking…');
  // Watch starting abandons that check: its late answer is ignored, and
  // nothing is checked while Watch is active, even when the tab returns.
  await watch(page).click();
  await drive(page, "window.liveFake.pending[1].resolve(['100000002'])");
  await page.clock.fastForward(61_000);
  await tab(true); await tab(false);
  expect(await reads()).toBe(2);
  await expect(small('Chillhop Radio · Live')).toHaveText('checking…');
  // Returning from the viewer checks again.
  await drive(page, 'window.liveFake.resolve()');
  await expect.poll(reads).toBe(3);
  await drive(page, "window.liveFake.pending[2].resolve([])");
  await expect(small('Chillhop Radio · Live')).toHaveText('offline');
});

// Android's pause and resume (#1249): desktop's hidden or minimized window
// is the background, so the viewer stops; showing the window again is the
// resume that checks the picker's live status again.
test('a hidden desktop window stops the viewer and showing it checks live status again, as Android\'s resume does (#1223, #1249)', async ({ page }) => {
  await page.clock.install();
  await bootLive(page, '', true);
  const small = (title: string) => page.locator('.source-row').filter({ hasText: title }).locator('small');
  const reads = () => drive(page, 'window.liveFake.reads.length');
  await expect.poll(reads).toBe(1);
  await drive(page, "window.liveFake.pending[0].resolve(['100000002'])");
  await expect(small('Chillhop Radio · Live')).toHaveText('live');
  // A minute later, a covered window, whose page Chromium may report
  // hidden, is still in the foreground: nothing to check on its return.
  await page.clock.fastForward(61_000);
  await drive(page, `window.liveFake.hidden = true; document.dispatchEvent(new Event('visibilitychange'))`);
  await drive(page, `window.liveFake.hidden = false; document.dispatchEvent(new Event('visibilitychange'))`);
  expect(await reads()).toBe(1);
  // Hiding and showing the window checks again.
  await drive(page, 'window.liveFake.shown(false)'); await drive(page, 'window.liveFake.shown(true)');
  await expect.poll(reads).toBe(2);
  await drive(page, "window.liveFake.pending[1].resolve(['100000002'])");
  await expect(small('Chillhop Radio · Live')).toHaveText('live');
  await watch(page).click(); await drive(page, 'window.liveFake.startup.entered()');
  await page.clock.fastForward(61_000);
  // Hidden with the viewer open: it stops, and nothing is checked while hidden.
  await drive(page, 'window.liveFake.shown(false)');
  expect(await drive(page, 'window.liveFake.backgrounds')).toBe(1);
  await drive(page, 'window.liveFake.startup.exited(); window.liveFake.resolve()');
  await expect(status(page)).toHaveText('Playback stopped while the app was in the background.');
  expect(await reads()).toBe(2);
  // Shown again: the picker is visible and checks.
  await drive(page, 'window.liveFake.shown(true)');
  await expect.poll(reads).toBe(3);
  await expect(small('Chillhop Radio · Live')).toHaveText('checking…');
});

test('Watch needs only a resolved selection; an unsupported item says Android\'s text', async ({ page }) => {
  await bootFake(page, { change: `config.providers[1].streams.push({ id: crypto.randomUUID(), title: 'Owned clip', resource: { kind: 'clip', identity: 'owned', intent: 'VIDEO' }, availability: 'UNKNOWN' });`, inputs: 14 });
  // ABEMA and Twitch without any connected account: those are checked after Watch.
  await expect(selection(page)).toHaveText(''); await expect(watch(page)).toBeEnabled();
  await page.getByRole('checkbox', { name: 'Assign Owned clip to feed B', exact: true }).check();
  await expect(selection(page)).toHaveText('Playback for a selected item is not supported yet. It stays configured.'); await expect(watch(page)).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Assign Owned clip to feed B', exact: true }).uncheck();
  await page.getByRole('checkbox', { name: 'Assign News · Live to feed A', exact: true }).uncheck();
  await expect(selection(page)).toHaveText('Choose at least one configured stream before opening the viewer.'); await expect(watch(page)).toBeDisabled();
});

test('a Twitch feed without a connected account opens the viewer and fails there', async ({ page }) => {
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    await new AppConfigStore().changeConfig(config => { ${withSavedStreams('config')} config.assignments.A = null; return config; });
    void bootApp(new BrowserAppPlayback({ get: () => undefined, subscribe: () => () => {} }));
  ` }));
  await page.goto('app.html');
  await expect(watch(page)).toBeEnabled(); await watch(page).click();
  // Android's sign-in failure: its message and no recovery action.
  await expect(page.locator('#message-B')).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#message-B span')).toHaveText('No saved Twitch login is available. Connect in Providers → Twitch.');
  await expect(page.locator('#retry-B')).toBeHidden();
  const state: any = await page.evaluate(async () => (await import('/harness/src/shared-viewer.ts')).mountedViewerObservation());
  expect(state.failures.B).toEqual({ stage: 'account', phase: 'setup', reason: 'login-missing' });
});

// Desktop: once the viewer's cleanup has ended, a route the run released may
// still be stopping in main. Watch waits for it with Android's line.
test('a route still stopping after the viewer closed keeps Watch back, as on Android', async ({ page }) => {
  await bootFake(page, { routes: true });
  await watch(page).click(); await drive(page, 'pickerFake.startup.entered()');
  await drive(page, 'pickerFake.startup.exited(); pickerFake.routesStopping = true; pickerFake.resolve()');
  await expect(page.locator('#picker')).toBeVisible();
  await expect(page.locator('#app-recovery')).toHaveText('The previous route is still stopping. Please wait.'); await expect(watch(page)).toBeDisabled();
  await watch(page).click({ force: true }); expect(await drive(page, 'pickerFake.watches')).toBe(1);
  await drive(page, 'pickerFake.routesStopping = false; pickerFake.changed()');
  await expect(page.locator('#app-recovery')).toBeHidden(); await expect(watch(page)).toBeEnabled();
  await watch(page).click(); expect(await drive(page, 'pickerFake.watches')).toBe(2);
});

// Desktop: a released route whose stop outlasts the core's cleanup timeout
// raises Android's ROUTE_CLEANUP_UNCONFIRMED, which blocks playback until the
// app restarts, even once the stop finishes.
test('a route stop main could not confirm blocks playback with Android\'s Recovery options', async ({ page }) => {
  await bootFake(page, { routes: true, desktopRestart: true });
  await watch(page).click(); await drive(page, 'pickerFake.startup.entered()');
  await drive(page, 'pickerFake.startup.exited(); pickerFake.routesStopping = true; pickerFake.resolve()');
  await expect(page.locator('#app-recovery')).toHaveText('The previous route is still stopping. Please wait.');
  await drive(page, 'pickerFake.routeCleanup = true; pickerFake.changed()');
  const dialog = page.getByRole('dialog');
  await expect(page.getByRole('heading', { name: 'Playback recovery required', exact: true })).toBeVisible();
  await expect(dialog.locator('p')).toHaveText(['Route cleanup could not be confirmed. Restart Tachiai before opening the viewer again. Saved app data will be kept.',
    'Ignore dismisses this dialog; playback stays blocked. Restart returns to the main menu and preserves your saved setup and picker choices.',
    'Recovery category: ROUTE_CLEANUP_UNCONFIRMED.']);
  await page.getByRole('button', { name: 'Ignore', exact: true }).click(); await expect(dialog).toBeHidden();
  // A late finish is not a receipt: playback stays blocked.
  await drive(page, 'pickerFake.routesStopping = false; pickerFake.routeCleanup = false; pickerFake.changed()');
  await expect(page.locator('#app-recovery span')).toHaveText('Playback blocked. Recovery category: ROUTE_CLEANUP_UNCONFIRMED.');
  await expect(watch(page)).toBeDisabled(); await expect(dialog).toBeHidden();
  await watch(page).click({ force: true }); expect(await drive(page, 'pickerFake.watches')).toBe(1);
  await page.getByRole('button', { name: 'Recovery options', exact: true }).click();
  await page.getByRole('button', { name: 'Restart', exact: true }).click();
  await expect(dialog.locator('p').last()).toHaveText('Restart could not be completed. Playback remains blocked; your saved setup was not cleared.');
  expect(await drive(page, 'pickerFake.restarts')).toBe(1);
});

test('while Watch starts the picker shows its status, and Back asks before stopping it', async ({ page }) => {
  await bootFake(page);
  await watch(page).click();
  await expect(status(page)).toHaveText('Checking provider connections…');
  await expect(page.locator('#picker')).toBeVisible(); await expect(page.locator('#app-source-list input')).toHaveCount(12);
  // The route engine's status lines (route_startup_status), as Android's.
  await drive(page, `pickerFake.startup.progress({ status: { kind: 'trying', ordinal: 1, count: 2, route: { kind: 'systemNetwork' } }, final: false })`);
  await expect(status(page)).toHaveText('Trying 1 of 2 · System network');
  await drive(page, `pickerFake.startup.progress({ status: { kind: 'trying', ordinal: 2, count: 2, route: { kind: 'imported', title: 'Tokyo 2' } }, final: false })`);
  await expect(status(page)).toHaveText('Trying 2 of 2 · Tokyo 2');
  await drive(page, `pickerFake.startup.progress({ status: { kind: 'using', route: { kind: 'systemNetwork' } }, final: true })`);
  await expect(status(page)).toHaveText('Using System network');
  // A second Watch does nothing while one starts.
  await watch(page).click(); expect(await drive(page, 'pickerFake.watches')).toBe(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Stop playback?', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText('Playback stops and you return to streams.');
  await expect(page.getByRole('button', { name: 'Keep watching', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Keep watching', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden(); await expect(status(page)).toHaveText('Using System network');
  expect(await drive(page, 'pickerFake.aborted')).toBeUndefined();
  // Stop shows Android's stopToPicker line, which the ended start keeps.
  await page.keyboard.press('Escape'); await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(status(page)).toHaveText('Playback stopped.'); expect(await drive(page, 'pickerFake.aborted')).toBe(true);
  await expect(watch(page)).toBeEnabled();

  // The viewer covers the picker; after it closes, cleanup blocks Watch until it ends.
  await watch(page).click(); await drive(page, 'pickerFake.startup.entered()');
  await expect(page.locator('#picker')).toBeHidden();
  await drive(page, 'pickerFake.startup.exited()');
  await expect(page.locator('#picker')).toBeVisible();
  await expect(page.locator('#app-recovery')).toHaveText('The previous route is still stopping. Please wait.'); await expect(watch(page)).toBeDisabled();
  await drive(page, 'pickerFake.resolve()');
  await expect(page.locator('#app-recovery')).toBeHidden(); await expect(watch(page)).toBeEnabled(); await expect(status(page)).toBeHidden();

  // A startup that cannot open the viewer keeps its last status line.
  await watch(page).click();
  await drive(page, `pickerFake.startup.progress({ status: { kind: 'allFailed' }, final: true }); pickerFake.reject(Error('Failed'))`);
  await expect(status(page)).toHaveText('All configured routes failed');
  await watch(page).click();
  await drive(page, `pickerFake.startup.progress({ status: { kind: 'stopped' }, final: true }); pickerFake.reject(Error('Failed'))`);
  await expect(status(page)).toHaveText('Connection stopped');

  // Leaving for Providers while Watch starts stops it.
  await watch(page).click(); await expect(status(page)).toHaveText('Checking provider connections…');
  await drive(page, 'pickerFake.aborted = undefined');
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Providers', exact: true })).toBeVisible();
  expect(await drive(page, 'pickerFake.aborted')).toBe(true);
});

// Android opens Providers as another activity, which pauses the picker's:
// the start is abandoned by the same rule as the background (#1249).
test('leaving the picker for Providers while Watch starts abandons it with its line kept, as Android\'s pause does', async ({ page }) => {
  await bootFake(page);
  await watch(page).click();
  await drive(page, `pickerFake.startup.progress({ status: { kind: 'trying', ordinal: 1, count: 2, route: { kind: 'systemNetwork' } }, final: false })`);
  await expect(status(page)).toHaveText('Trying 1 of 2 · System network');
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Providers', exact: true })).toBeVisible();
  expect(await drive(page, 'pickerFake.aborted')).toBe(true);
  // Back at the picker the line is as it was; nothing starts again.
  await page.goBack();
  await expect(page.locator('#picker')).toBeVisible();
  await expect(status(page)).toHaveText('Trying 1 of 2 · System network'); await expect(watch(page)).toBeEnabled();
  expect(await drive(page, 'pickerFake.watches')).toBe(1); expect(await drive(page, 'pickerFake.backgrounds')).toBeUndefined();
});

// Android's onPause (#1249): the app leaving the foreground (desktop's hidden
// or minimized window, or a hidden tab) ends Watch by the core's rule.
test('a start the background ends is abandoned with its line and Stop playback? kept, and nothing starts again on return, as on Android', async ({ page }) => {
  await bootFake(page, { desktopWindow: true });
  await watch(page).click();
  await drive(page, `pickerFake.startup.progress({ status: { kind: 'trying', ordinal: 1, count: 2, route: { kind: 'systemNetwork' } }, final: false })`);
  await expect(status(page)).toHaveText('Trying 1 of 2 · System network');
  await page.keyboard.press('Escape');
  const stop = page.getByRole('heading', { name: 'Stop playback?', exact: true });
  await expect(stop).toBeVisible();
  // Main reports the window hidden or minimized: the start ends, and the
  // picker stays as it was, with its dialog open.
  await drive(page, 'pickerFake.shown(false)');
  expect(await drive(page, 'pickerFake.aborted')).toBe(true);
  await expect(status(page)).toHaveText('Trying 1 of 2 · System network'); await expect(stop).toBeVisible();
  // Watch does nothing in the background, as Android's paused activity starts none.
  await drive(page, `document.getElementById('watch').click()`); expect(await drive(page, 'pickerFake.watches')).toBe(1);
  await drive(page, 'pickerFake.shown(true)');
  await expect(stop).toBeVisible(); await expect(status(page)).toHaveText('Trying 1 of 2 · System network');
  expect(await drive(page, 'pickerFake.watches')).toBe(1); expect(await drive(page, 'pickerFake.backgrounds')).toBeUndefined();
  // Keep watching only closes it; nothing is starting any more.
  await page.getByRole('button', { name: 'Keep watching', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(status(page)).toHaveText('Trying 1 of 2 · System network'); await expect(watch(page)).toBeEnabled();
  await watch(page).click(); expect(await drive(page, 'pickerFake.watches')).toBe(2);
  await expect(status(page)).toHaveText('Checking provider connections…');
  // Stop on return stops to the picker, as Android's stopToPicker.
  await page.keyboard.press('Escape'); await expect(stop).toBeVisible();
  await drive(page, 'pickerFake.shown(false)'); await drive(page, 'pickerFake.shown(true)');
  await expect(stop).toBeVisible(); await expect(status(page)).toHaveText('Checking provider connections…');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden(); await expect(status(page)).toHaveText('Playback stopped.');
  await expect(watch(page)).toBeEnabled(); expect(await drive(page, 'pickerFake.watches')).toBe(2);
});

test('a covered desktop window stays in the foreground: only main\'s hidden or minimized window ends Watch (#1249)', async ({ page }) => {
  await bootFake(page, { desktopWindow: true });
  const visibility = (state: 'hidden' | 'visible') => page.evaluate(state => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await watch(page).click(); await drive(page, 'pickerFake.startup.entered()');
  await expect(page.locator('#picker')).toBeHidden();
  // A page Chromium reports hidden, as a covered window's may be, keeps playing.
  await visibility('hidden');
  expect(await drive(page, 'pickerFake.backgrounds')).toBeUndefined(); expect(await drive(page, 'pickerFake.aborted')).toBeUndefined();
  await expect(page.locator('#picker')).toBeHidden();
  await drive(page, 'pickerFake.shown(false)');
  expect(await drive(page, 'pickerFake.backgrounds')).toBe(1);
});

test('an open viewer the background ends stops, and the picker says why on return, as on Android', async ({ page }) => {
  await bootFake(page);
  const visibility = (state: 'hidden' | 'visible') => page.evaluate(state => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  // The idle picker keeps everything.
  await visibility('hidden'); await visibility('visible');
  expect(await drive(page, 'pickerFake.backgrounds')).toBeUndefined();
  await watch(page).click(); await drive(page, 'pickerFake.startup.entered()');
  await expect(page.locator('#picker')).toBeHidden();
  // A hidden tab stops the viewer as Stop does, without asking.
  await visibility('hidden');
  expect(await drive(page, 'pickerFake.backgrounds')).toBe(1); expect(await drive(page, 'pickerFake.aborted')).toBeUndefined();
  await drive(page, 'pickerFake.startup.exited(); pickerFake.resolve()');
  await visibility('visible');
  await expect(page.locator('#picker')).toBeVisible();
  await expect(status(page)).toHaveText('Playback stopped while the app was in the background.');
  await expect(watch(page)).toBeEnabled(); expect(await drive(page, 'pickerFake.watches')).toBe(1);
  // The line stays until the next Watch, whose own stop does not repeat it.
  await watch(page).click(); await expect(status(page)).toHaveText('Checking provider connections…');
  await drive(page, 'pickerFake.startup.entered()');
  await drive(page, 'pickerFake.startup.exited(); pickerFake.resolve()');
  await expect(page.locator('#picker')).toBeVisible(); await expect(status(page)).toBeHidden();
});

test('a cleanup failure blocks playback with Android\'s Recovery options', async ({ page }) => {
  await bootFake(page, { desktopRestart: true });
  await watch(page).click(); await drive(page, 'pickerFake.startup.entered()');
  await drive(page, `pickerFake.recovery = 'PLAYBACK_CLEANUP_UNCONFIRMED'; pickerFake.resolve()`);
  const dialog = page.getByRole('dialog');
  await expect(page.getByRole('heading', { name: 'Playback recovery required', exact: true })).toBeVisible();
  await expect(dialog.locator('p')).toHaveText(['Playback could not be safely stopped. Restart Tachiai before opening the viewer again. Saved app data will be kept.',
    'Ignore dismisses this dialog; playback stays blocked. Restart returns to the main menu and preserves your saved setup and picker choices.',
    'Recovery category: PLAYBACK_CLEANUP_UNCONFIRMED.']);
  await page.getByRole('button', { name: 'Ignore', exact: true }).click(); await expect(dialog).toBeHidden();
  await expect(page.locator('#app-recovery span')).toHaveText('Playback blocked. Recovery category: PLAYBACK_CLEANUP_UNCONFIRMED.');
  await expect(watch(page)).toBeDisabled();
  // Ignored, it is not shown again until asked for.
  await page.getByRole('checkbox', { name: 'Assign News · Live to feed B', exact: true }).check(); await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'Recovery options', exact: true }).click();
  await page.getByRole('button', { name: 'Restart', exact: true }).click();
  await expect(dialog.locator('p').last()).toHaveText('Restart could not be completed. Playback remains blocked; your saved setup was not cleared.');
  expect(await drive(page, 'pickerFake.restarts')).toBe(1);
});

test('Restart in a browser reloads the app with its saved setup', async ({ page }) => {
  await bootFake(page);
  await watch(page).click(); await drive(page, 'pickerFake.startup.entered()');
  await drive(page, `pickerFake.recovery = 'PLAYBACK_CLEANUP_UNCONFIRMED'; pickerFake.resolve(); window.beforeRestart = true`);
  await page.getByRole('button', { name: 'Restart', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).beforeRestart)).toBeUndefined();
  await expect(page.locator('#app-source-list input')).toHaveCount(12); await expect(page.locator('#app-recovery')).toBeHidden();
  await expect(watch(page)).toBeEnabled();
});

test('provider headings, empty and loading states, A/B saving, help and menu follow Android', async ({ page }) => {
  // Nothing is listed while setup is first read.
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: '' }), { times: 1 });
  await page.goto('app.html'); await expect(page.locator('#app-source-list')).toHaveText('');
  await bootFake(page, { change: `config.providers[0].routes = []; config.providers[1].routes = ['system', crypto.randomUUID()];` });
  await expect(page.locator('.source-group-heading .group-description')).toHaveText(['Route choice required', 'System network']);
  await expect(selection(page)).toHaveText('Choose the selected provider\'s route in Providers before playback.');
  // A/B choices apply at once; a failed save keeps them with Android's message.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put; (window as any).restorePut = () => { IDBObjectStore.prototype.put = put; };
    IDBObjectStore.prototype.put = function () { throw new DOMException('Owned refusal', 'DataError'); };
  });
  const chillhop = page.getByRole('checkbox', { name: 'Assign Chillhop Radio · Live to feed A', exact: true });
  await chillhop.check(); await expect(chillhop).toBeChecked();
  await expect(status(page)).toHaveText('A/B choices could not be saved. Your current choices remain selected.');
  await expect(selection(page)).toHaveText(''); await expect(watch(page)).toBeEnabled();
  expect((await setup(page)).assignments.A?.itemId).toBe(SAVED_STREAMS.abema[0].id);
  await page.evaluate(() => (window as any).restorePut());
  await page.getByRole('checkbox', { name: 'Assign Izgonnabemei · Live to feed B', exact: true }).uncheck();
  await expect(status(page)).toBeHidden();
  await expect.poll(async () => (await setup(page)).assignments).toEqual({ A: { itemId: SAVED_STREAMS.twitch[1].id, instanceId: '00000000-0000-0000-0000-000000000002' }, B: null });
  // No ⓘ help on the picker; the settings screens keep theirs.
  await expect(page.locator('#app-help')).toBeHidden();
  // Development builds: one Developer tools entry, then Open-source licenses.
  await page.getByRole('button', { name: 'More options', exact: true }).click();
  await expect(page.locator('#app-menu [role="menuitem"]')).toHaveText(['Developer tools', 'Open-source licenses']);
  await expect(page.locator('#app-menu a')).toHaveCount(0);
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await expect(page.locator('#app-help')).toBeVisible();
  // With no providers the picker lists nothing.
  await page.evaluate(async () => { const { AppConfigStore } = await import('/harness/src/app-config.ts'); await new AppConfigStore().changeConfig(config => { config.providers = []; return config; }); });
  await page.getByRole('button', { name: 'Back to streams', exact: true }).click();
  await expect(page.locator('#app-source-list')).toHaveText('');
  await page.getByRole('button', { name: 'More options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Developer tools', exact: true }).click();
  await expect(page).toHaveURL(/\/harness\/$/);
});
