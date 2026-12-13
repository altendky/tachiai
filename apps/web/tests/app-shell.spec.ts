import { expect, test, type Page } from '@playwright/test';
import { saveStreams } from './app-saved-streams';
import { APP_ORIGIN } from './app-origin';

const origin = APP_ORIGIN;
async function setup(page: Page) {
  return page.evaluate(async () => { const { AppConfigStore } = await import('/harness/src/app-config.ts'); return new AppConfigStore().read(); });
}
async function openProvider(page: Page, name = 'ABEMA') {
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await page.getByRole('button', { name: 'Configure ' + name, exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
}
test.beforeEach(async ({ page }, info) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
  if (info.title.startsWith('a new setup')) return;
  await saveStreams(page); await page.reload(); await expect(page.locator('#app-source-list input')).toHaveCount(12);
});

test('a new setup has Android\'s default instances, with no configured streams and no A/B choice', async ({ page }) => {
  await expect(page.getByRole('heading', { level: 1, name: 'Tachiai' })).toBeVisible();
  await expect(page.locator('.source-group-heading h3')).toHaveText(['ABEMA', 'Twitch']);
  await expect(page.locator('#app-source-list p')).toHaveText(Array(2).fill('No configured streams. Add items in Providers.'));
  await expect(page.locator('#app-source-list input')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Routes', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Watch', exact: true })).toBeDisabled();
  await expect(page.locator('#app-selection-status')).toHaveText('Choose at least one configured stream before opening the viewer.');
  const state = await setup(page);
  expect(state.providers.map(value => [value.service, value.defaultName, value.routes, value.streams.length])).toEqual([
    ['abema', 'ABEMA', ['system'], 0], ['twitch', 'Twitch', ['system'], 0],
  ]);
  expect(state.assignments).toEqual({ A: null, B: null });
  expect(await page.locator('video,iframe').count()).toBe(0);
  const committed = await page.evaluate(() => new Promise(resolve => {
    const open = indexedDB.open('tachiai-app-public', 1); open.onsuccess = () => {
      const db = open.result, read = db.transaction('setup').objectStore('setup').getAllKeys(); read.onsuccess = () => { db.close(); resolve(read.result.length === 0); };
    };
  }));
  expect(committed).toBe(true);
});

test('a saved setup keeps its streams and A/B choices; only new instances start empty', async ({ page }) => {
  const saved = await setup(page);
  await page.reload(); await expect(page.locator('#app-source-list input')).toHaveCount(12);
  expect(await setup(page)).toEqual(saved);
  await expect(page.getByRole('checkbox', { name: 'Assign News · Live to feed A', exact: true })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Assign Izgonnabemei · Live to feed B', exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await page.getByRole('button', { name: 'Add Twitch instance', exact: true }).click();
  await expect.poll(async () => (await setup(page)).providers.length).toBe(3);
  const after = await setup(page);
  expect(after.providers.slice(0, 2)).toEqual(saved.providers); expect(after.providers[2].streams).toEqual([]);
  expect(after.assignments).toEqual(saved.assignments);
});

test('duplicate A/B assignments persist exact instance and resource identity across reload', async ({ page }) => {
  const checkbox = page.getByRole('checkbox', { name: 'Assign News · Live to feed B', exact: true });
  await checkbox.check(); await expect(checkbox).toBeChecked();
  await expect.poll(async () => { const state = await setup(page); return JSON.stringify(state.assignments.A) === JSON.stringify(state.assignments.B); }).toBe(true);
  await page.reload(); await expect(page.locator('#app-source-list input')).toHaveCount(12);
  await expect(checkbox).toBeChecked(); await expect(page.getByRole('button', { name: 'Watch', exact: true })).toBeEnabled();
});

test('a trusted entry can supply playback without treating public setup as authority', async ({ page }) => {
  let entryRequested = false;
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => {
    entryRequested = true;
    return route.fulfill({ contentType: 'application/javascript', body:
    `import { bootApp } from '/harness/src/app-main.ts';
     window.ownedAppCalls = [];
     void bootApp({ watch: async (selection, sources) => { window.ownedAppCalls.push({ selection, sources }); } });` });
  });
  await page.reload();
  expect(entryRequested).toBe(true);
  await expect(page.getByRole('button', { name: 'Watch', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Watch', exact: true }).click();
  const calls = await page.evaluate(() => (window as any).ownedAppCalls);
  expect(calls).toHaveLength(1);
  const saved = await setup(page);
  expect(calls[0].selection).toEqual(saved.assignments);
  expect(calls[0].sources).toHaveLength(6);
  expect(calls[0].sources.every((source: any) => source.availability === 'UNKNOWN')).toBe(true);
});

test('Watch opens one feed, A only or B only, as Android\'s picker allows', async ({ page }) => {
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body:
    `import { bootApp } from '/harness/src/app-main.ts';
     window.ownedAppCalls = [];
     void bootApp({ watch: async (selection) => { window.ownedAppCalls.push(selection); } });` }));
  await page.reload(); await expect(page.locator('#app-source-list input')).toHaveCount(12);
  const watch = page.getByRole('button', { name: 'Watch', exact: true }), saved = await setup(page);
  await page.getByRole('checkbox', { name: 'Assign Izgonnabemei · Live to feed B', exact: true }).uncheck();
  await expect(watch).toBeEnabled(); await expect(page.locator('#app-selection-status')).toHaveText('');
  await watch.click();
  await expect.poll(() => page.evaluate(() => (window as any).ownedAppCalls)).toEqual([{ A: saved.assignments.A, B: null }]);
  await page.getByRole('checkbox', { name: 'Assign News · Live to feed A', exact: true }).uncheck();
  await expect(watch).toBeDisabled();
  await expect(page.locator('#app-selection-status')).toHaveText('Choose at least one configured stream before opening the viewer.');
  await page.getByRole('checkbox', { name: 'Assign News · Live to feed B', exact: true }).check();
  await expect(watch).toBeEnabled(); await watch.click();
  await expect.poll(() => page.evaluate(() => (window as any).ownedAppCalls.at(-1))).toEqual({ A: null, B: saved.assignments.A });
});

test('a pending settings navigation cannot override a later browser Back', async ({ page }) => {
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Providers', level: 1, exact: true })).toBeVisible();
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('tachiai-app-public', 1);
    open.onerror = () => reject(Error('Owned storage unavailable'));
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction('setup', 'readwrite'), store = tx.objectStore('setup');
      let hold = true;
      const timer = setTimeout(() => { hold = false; }, 5000);
      (window as any).releaseOwnedRead = () => { hold = false; };
      (window as any).ownedHeldRead = new Promise<void>(done => {
        tx.oncomplete = () => { clearTimeout(timer); db.close(); done(); };
      });
      const keepAlive = () => { const read = store.get('config'); read.onsuccess = () => { if (hold) keepAlive(); }; };
      keepAlive(); resolve();
    };
  }));
  await page.getByRole('button', { name: 'Configure ABEMA', exact: true }).click();
  await page.goBack();
  await expect(page).toHaveURL(/\/app\.html$/);
  await page.evaluate(async () => {
    (window as any).releaseOwnedRead(); await (window as any).ownedHeldRead;
  });
  await expect(page.getByRole('heading', { name: 'Tachiai', exact: true, level: 1 })).toBeVisible();
  await expect(page).toHaveURL(/\/app\.html$/);
});

test('provider names autosave, reorder is durable and Back returns to Sources', async ({ page }) => {
  await openProvider(page);
  await page.getByRole('button', { name: 'Edit provider name', exact: true }).click();
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Sumo');
  await expect(page.getByRole('dialog')).toContainText('Changes save automatically.');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sumo', exact: true, level: 1 })).toBeVisible();
  await expect(page.locator('#app-subtitle')).toHaveText('ABEMA');
  await page.getByRole('button', { name: 'Back to providers', exact: true }).click();
  // Each handle states its row's place, as Android's state description does.
  await expect(page.getByRole('button', { name: 'Reorder provider: Twitch', exact: true })).toHaveAttribute('aria-description', '2 of 2');
  await page.getByRole('button', { name: 'Reorder provider: Twitch', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Move earlier', exact: true }).click();
  await expect.poll(async () => (await setup(page)).providers[0].service).toBe('twitch');
  await expect(page.getByRole('button', { name: 'Reorder provider: Twitch', exact: true })).toHaveAttribute('aria-description', '1 of 2');
  await page.getByRole('button', { name: 'Back to streams', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tachiai', exact: true, level: 1 })).toBeVisible();
  await page.reload(); await expect(page.locator('.source-group-heading h3')).toHaveText(['Twitch', 'Sumo · ABEMA']);
});

test('an invalid provider name stays on its page to fix, as on Android', async ({ page }) => {
  await openProvider(page);
  const fix = page.getByText('Edit name to fix an invalid name.', { exact: true });
  await page.getByRole('button', { name: 'Edit provider name', exact: true }).click();
  const name = page.getByRole('textbox', { name: 'Name', exact: true });
  await name.fill('Su\tmo');
  await expect(page.getByRole('dialog')).toContainText('Use a unique name, up to 64 printable characters.');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden(); await expect(fix).toBeVisible();
  // Edit opens with the draft; a valid name saves and the line goes.
  await page.getByRole('button', { name: 'Edit provider name', exact: true }).click();
  await expect(name).toHaveValue('Su\tmo');
  await name.fill('Sumo');
  await expect(fix).toHaveCount(0);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sumo', exact: true, level: 1 })).toBeVisible();
  // Leaving the page drops an invalid draft, as Android's page does.
  await page.getByRole('button', { name: 'Edit provider name', exact: true }).click();
  await name.fill('Su\tmo'); await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(fix).toBeVisible();
  await page.getByRole('button', { name: 'Back to providers', exact: true }).click();
  await page.getByRole('button', { name: 'Configure Sumo · ABEMA', exact: true }).click();
  await expect(fix).toHaveCount(0);
});

test('explicit empty route pools persist without System fallback and can be explicitly repaired', async ({ page }) => {
  await openProvider(page);
  await page.getByRole('button', { name: 'Remove route: System network', exact: true }).click();
  await expect(page.getByText('Choose a route.', { exact: true })).toBeVisible();
  await page.reload(); await expect(page.getByText('Choose a route.', { exact: true })).toBeVisible();
  expect((await setup(page)).providers[0].routes).toEqual([]);
  await page.getByRole('button', { name: 'Add ABEMA route', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add route: System network', exact: true }).click();
  await expect.poll(async () => (await setup(page)).providers[0].routes).toEqual(['system']);
  // Android's route startup status: this browser's ABEMA read fails here,
  // which stops the walk at its route.
  await expect(page.locator('.section-status')).toHaveText('Connection stopped');
  await expect(page.getByRole('button', { name: 'Connect by email', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Add link', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Add ABEMA route', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Setup / import routes', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Routes', level: 1, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Import file (fallback)', exact: true })).toBeEnabled();
});

test('public links preview before Add, persist only normalized resources and reject unsafe URLs', async ({ page }) => {
  await openProvider(page);
  await page.getByRole('button', { name: 'Add link', exact: true }).click();
  const field = page.getByRole('textbox', { name: 'Provider URL or channel', exact: true });
  await field.fill('https://abema.tv/video/episode/394-72_s10_p9999?token=private');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('The input or catalog selection is invalid.');
  await field.fill('https://abema.tv/video/episode/394-72_s10_p9999');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(field).toBeDisabled();
  await expect(page.getByRole('dialog')).toContainText('Availability unknown');
  expect((await setup(page)).providers[0].streams).toHaveLength(2);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.reload();
  const config = await setup(page), imported = config.providers[0].streams[2];
  expect(imported.resource).toEqual({ kind: 'episode', identity: '394-72_s10_p9999', intent: 'VIDEO' });
  expect(imported.availability).toBe('UNKNOWN'); expect(JSON.stringify(config)).not.toContain('private');
  await page.getByRole('button', { name: 'Add link', exact: true }).click();
  await field.fill('https://abema.tv/video/episode/394-72_s10_p9999');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('This stream is already configured.');
  await expect(page.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
});

// Android's Add by link: at the stream limit its notice shows before a link
// is resolved, and resolving is still offered; a resolved link cannot be added.
test('Add by link names the stream limit before resolving, as on Android', async ({ page }) => {
  await page.evaluate(async () => {
    const { AppConfigStore, defaultAppConfig } = await import('/harness/src/app-config.ts');
    const store = new AppConfigStore(), id = (await defaultAppConfig()).providers[0].id;
    for (let index = (await store.read()).providers[0].streams.length; index < 32; index++) await store.change(edit => edit.addStream(id, { title: 'Owned public resource ' + index,
      availability: 'UNKNOWN', resource: { kind: 'episode', identity: 'owned-' + index, intent: 'VIDEO' } }));
  });
  await page.reload(); await openProvider(page);
  await page.getByRole('button', { name: 'Add link', exact: true }).click();
  const notice = 'Remove a configured stream before adding another.';
  await expect(page.getByRole('dialog').getByRole('status')).toHaveText(notice);
  await page.getByRole('textbox', { name: 'Provider URL or channel', exact: true }).fill('https://abema.tv/video/episode/394-72_s10_p9999');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Availability unknown');
  await expect(page.getByRole('dialog').getByRole('status')).toHaveText(notice);
  await expect(page.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Edit link', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toHaveText(notice);
  await expect(page.getByRole('button', { name: 'Add', exact: true })).toBeEnabled();
});

// The shared model's link parsers (decision Q2): surrounding white space,
// including a pasted trailing tab or newline, and any scheme case are
// accepted; an empty userinfo is refused (Android).
test('public links accept surrounding white space and any scheme case but refuse empty userinfo', async ({ page }) => {
  await openProvider(page);
  await page.getByRole('button', { name: 'Add link', exact: true }).click();
  const field = page.getByRole('textbox', { name: 'Provider URL or channel', exact: true });
  await field.fill('https://@abema.tv/video/episode/394-72_s10_p9999');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('The input or catalog selection is invalid.');
  // As on Android, the field refuses a control character anywhere, even a
  // trailing tab, and trims surrounding spaces.
  await field.fill('HTTPS://abema.tv/video/episode/394-72_s10_p9999\t');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('The input or catalog selection is invalid.');
  await field.fill('  HTTPS://abema.tv/video/episode/394-72_s10_p9999 ');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('ABEMA episode · 394-72_s10_p9999');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  expect((await setup(page)).providers[0].streams[2].resource).toEqual({ kind: 'episode', identity: '394-72_s10_p9999', intent: 'VIDEO' });
  // A text field drops line breaks itself, so a pasted newline is checked at the parser.
  expect(await page.evaluate(async () => {
    const { localPublicLink } = await import('/harness/src/app-public-links.ts');
    return [await localPublicLink('abema', 'https://abema.tv/channels/news\n'), await localPublicLink('twitch', 'Https://www.twitch.tv/videos/123\r\n'),
      await localPublicLink('abema', 'https://abema.tv/channels/news\u0000'), await localPublicLink('abema', 'https://abema.tv/channels/\ud800')]
      .map(entry => entry?.resource ?? null);
  })).toEqual([{ kind: 'channel', identity: 'news', intent: 'CHANNEL' }, { kind: 'video', identity: '123', intent: 'VIDEO' }, null, null]);
  // A Twitch video imported without an account takes the core's unchecked title, as on Android.
  expect(await page.evaluate(async () => (await (await import('/harness/src/app-public-links.ts')).localPublicLink('twitch', 'https://www.twitch.tv/videos/123'))?.title))
    .toBe('Public Twitch video 123 (metadata not checked)');
});

// Android's TwitchCatalogPublicInput takes video IDs of up to 32 digits, for
// local import and for lookup alike; the model's parser keeps that limit.
test('Twitch video links are accepted up to 32 digits, as on Android', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const { localPublicLink, twitchPublicInput } = await import('/harness/src/app-public-links.ts');
    const { loadAppModel } = await import('/harness/src/app-model-loader.ts');
    const model = await loadAppModel(), link = (digits: number) => `https://www.twitch.tv/videos/${'9'.repeat(digits)}`;
    return [(await localPublicLink('twitch', link(32)))?.resource ?? null, (await localPublicLink('twitch', link(33)))?.resource ?? null,
      twitchPublicInput(model, link(32)) ?? null, twitchPublicInput(model, link(33)) ?? null];
  })).toEqual([{ kind: 'video', identity: '9'.repeat(32), intent: 'VIDEO' }, null, { kind: 'video', identity: '9'.repeat(32) }, null]);
});

// Android's import field label, the core's route_import_label_text of all five kinds.
const ANDROID_ROUTE_LABEL = 'WireGuard configuration or http:// proxy URL or socks5:// proxy URL or certificate-only OpenVPN configuration or ' +
  'certificate-only OpenConnect configuration';
test('a WireGuard import whose DNS server is not routed through the peer is refused with Android\'s text', async ({ page }) => {
  await page.getByRole('button', { name: 'Routes', exact: true }).click();
  await page.getByRole('button', { name: 'Paste / enter manually', exact: true }).click();
  const key = (byte: number) => Buffer.from(Array(32).fill(byte)).toString('base64');
  const config = (dns: string) => `[Interface]\nPrivateKey = ${key(1)}\nAddress = 10.0.0.2/32\nDNS = ${dns}\n\n[Peer]\nPublicKey = ${key(2)}\n` +
    'AllowedIPs = 10.0.0.0/8\nEndpoint = 192.0.2.1:51820\n';
  const paste = (text: string) => page.getByLabel(ANDROID_ROUTE_LABEL, { exact: true }).evaluate((element, text) => {
    const data = new DataTransfer(); data.setData('text', text);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
  await paste(config('1.1.1.1'));
  await page.getByRole('button', { name: 'Preview import', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('WireGuard needs DNS servers routed through the peer for its interface addresses. Nothing was saved.');
  await expect(page.getByRole('heading', { name: 'Add route', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Paste / enter manually', exact: true }).click();
  await paste(config('10.0.0.1'));
  await page.getByRole('button', { name: 'Preview import', exact: true }).click();
  await expect(page.getByText('WireGuard · Endpoint: 192.0.2.1:51820', { exact: true })).toBeVisible();
});

test('a file that cannot be read shows Android\'s unreadable configuration line', async ({ page }) => {
  await page.getByRole('button', { name: 'Routes', exact: true }).click();
  await expect(page.getByText('No saved routes.', { exact: true })).toBeVisible();
  await page.evaluate(() => { Blob.prototype.arrayBuffer = () => Promise.reject(new Error('unreadable')); });
  await page.locator('input[type=file]').setInputFiles({ name: 'route.conf', mimeType: 'text/plain', buffer: Buffer.from('socks5://proxy.example.test:1080') });
  await expect(page.getByRole('alert')).toHaveText('Could not read the configuration. Try sharing the downloaded file again, or use Import file.');
});

test('provider pointer drag commits the preview once on release', async ({ page }) => {
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  const from = await page.getByRole('button', { name: 'Reorder provider: Twitch', exact: true }).boundingBox();
  const to = await page.getByRole('button', { name: 'Reorder provider: ABEMA', exact: true }).boundingBox();
  expect(from).not.toBeNull(); expect(to).not.toBeNull();
  await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2); await page.mouse.down();
  await page.mouse.move(to!.x + to!.width / 2, to!.y + to!.height / 2, { steps: 12 });
  expect((await setup(page)).providers[0].service).toBe('abema');
  await page.mouse.up();
  await expect.poll(async () => (await setup(page)).providers[0].service).toBe('twitch');
  await page.reload(); await expect(page.getByRole('button', { name: /^Configure / })).toHaveText(['TwitchSystem network', 'ABEMASystem network']);
});

test('confirmed provider deletion can leave an explicitly empty registry and adding uses a fresh identity', async ({ page }) => {
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  for (const name of ['ABEMA', 'Twitch']) {
    await page.getByRole('button', { name: 'Provider actions: ' + name, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delete…', exact: true }).click();
    if (name === 'ABEMA') {
      await page.getByRole('button', { name: 'Cancel', exact: true }).click(); expect((await setup(page)).providers).toHaveLength(2);
      await page.getByRole('button', { name: 'Provider actions: ' + name, exact: true }).click();
      await page.getByRole('menuitem', { name: 'Delete…', exact: true }).click();
    }
    await page.getByRole('button', { name: 'Delete', exact: true }).click(); await expect(page.getByRole('dialog')).toBeHidden();
  }
  await expect(page.getByText('No providers configured.', { exact: true })).toBeVisible();
  await page.reload(); await expect(page.getByText('No providers configured.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add Twitch instance', exact: true }).click();
  await expect.poll(async () => (await setup(page)).providers.length).toBe(1);
  const added = (await setup(page)).providers[0]; expect(added.service).toBe('twitch');
  expect(added.id).not.toBe('00000000-0000-0000-0000-000000000002'); expect(added.streams).toHaveLength(0);
  // The deleted providers' choices were emptied and saved, never kept as removed items.
  expect((await setup(page)).assignments).toEqual({ A: null, B: null });
  await page.getByRole('button', { name: 'Back to streams', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Watch', exact: true })).toBeDisabled();
  await expect(page.locator('#app-selection-status')).toHaveText('Choose at least one configured stream before opening the viewer.');
});

test('stream removal requires confirmation and an explicit empty catalogue stays empty', async ({ page }) => {
  await openProvider(page);
  for (const name of ['ABEMA · News · Live', 'ABEMA · Sumo · Replay']) {
    await page.getByRole('button', { name: 'Remove ' + name, exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Remove stream?', exact: true })).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: /^Confirm remove /, exact: false }).click(); await expect(page.getByRole('dialog')).toBeHidden();
  }
  // Removal closes its dialog at once and saves afterwards, as Android's does;
  // reload only once the second removal is saved.
  await expect.poll(async () => (await setup(page)).providers[0].streams).toEqual([]);
  await page.reload(); await expect(page.getByText('No configured streams. Add an item below to show it on your selection page.', { exact: true })).toBeVisible();
  expect((await setup(page)).providers[0].streams).toEqual([]);
});

// The shared model's limits and the former web record's checks (#991).
test('setup keeps the model\'s bounds and ordered route references, and the former record\'s malformed forms are refused', async ({ page }) => {
  const checks = await page.evaluate(async () => {
    const { AppConfigStore, defaultAppConfig } = await import('/harness/src/app-config.ts'), model = await (await import('/harness/src/app-model-loader.ts')).loadAppModel();
    const store = new AppConfigStore(), refused = (edit: (value: any) => void) => store.change(edit).then(() => false, () => true);
    for (let i = 2; i < 16; i++) await store.change(edit => edit.createProvider('twitch'));
    const tooManyProviders = await refused(edit => edit.createProvider('twitch'));
    const id = (await defaultAppConfig()).providers[0].id, routes = ['system', ...Array.from({ length: 7 }, () => crypto.randomUUID())];
    const retained = (await store.change(edit => edit.setRoutes(id, routes))).providers[0].routes;
    const tooManyRoutes = await refused(edit => edit.setRoutes(id, [...routes, crypto.randomUUID()]));
    // The setup holds its saved streams already; the list fills to 32.
    for (let index = (await store.read()).providers[0].streams.length; index < 32; index++) await store.change(edit => edit.addStream(id, { title: 'Owned public resource ' + index, availability: 'UNKNOWN',
      resource: { kind: 'episode', identity: 'owned-' + index, intent: 'VIDEO' } }));
    const tooManyStreams = await refused(edit => edit.addStream(id, { title: 'Another', availability: 'UNKNOWN', resource: { kind: 'episode', identity: 'owned-32', intent: 'VIDEO' } }));
    const former = (value: unknown) => { try { model.migrateFromWebAppConfig(JSON.stringify(value), null); return false; } catch { return true; } };
    const malformed = (await defaultAppConfig()) as any; malformed.providers[0].unexpected = 'controlled';
    const sparse = (await defaultAppConfig()) as any; delete sparse.providers[0]; sparse.providers.extra = 'controlled';
    return { count: (await store.read()).providers.length, tooManyProviders, ordered: JSON.stringify(retained) === JSON.stringify(routes),
      tooManyRoutes, streams: (await store.read()).providers[0].streams.length, tooManyStreams, malformed: former(malformed), sparse: former(sparse) };
  });
  expect(checks).toEqual({ count: 16, tooManyProviders: true, ordered: true, tooManyRoutes: true, streams: 32, tooManyStreams: true, malformed: true, sparse: true });
});

test('corrupt existing storage refuses adoption without replacing the record with defaults', async ({ page }) => {
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('tachiai-app-public', 1); open.onsuccess = () => {
      const db = open.result, tx = db.transaction('setup', 'readwrite'); tx.objectStore('setup').put(new Map([['controlled', true]]), 'bundle');
      tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(Error('Owned write failed'));
    };
  }));
  // Android's read failure: its message, no Retry, Providers unavailable.
  await page.reload();
  await expect(page.locator('#app-picker-status')).toHaveText('Provider, stream setup or quality preferences could not be read. Nothing was replaced or routed through a fallback. Close and reopen to retry.');
  await expect(page.locator('#app-selection-status')).toContainText('Provider setup must be read successfully before playback.');
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Providers', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Routes', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Watch', exact: true })).toBeDisabled();
  await expect(page.locator('.source-group-heading h3')).toHaveText(['ABEMA', 'Twitch']);
  expect(await page.evaluate(() => new Promise(resolve => {
    const open = indexedDB.open('tachiai-app-public', 1); open.onsuccess = () => {
      const db = open.result, read = db.transaction('setup').objectStore('setup').get('bundle'); read.onsuccess = () => { db.close(); resolve(read.result instanceof Map); };
    };
  }))).toBe(true);
});

test('a numbered desktop build links the commit it was built from as its corresponding source', async ({ page }) => {
  const commit = '0123456789abcdef0123456789abcdef01234567';
  let index: object = { files: [], release: 1316, commit };
  await page.route('**/licenses/desktop/index.json', route => route.fulfill({ json: index }));
  const shown = () => expect(page.getByText('Source code: https://github.com/altendky/tachiai', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'More options', exact: true }).click();
  await page.locator('#app-menu [role="menuitem"]').last().click();
  await shown();
  await expect(page.getByText(`Corresponding source for this build, including its native components: https://github.com/altendky/tachiai/tree/${commit}`, { exact: true })).toBeVisible();
  // Without its commit, or without a release number, a build names none.
  for (const other of [{ files: [], release: 1316 }, { files: [], commit }]) {
    index = other;
    // The reload stays on the licenses screen and reads the index again.
    await page.reload();
    await shown();
    await expect(page.getByText(/^Corresponding source for this build/)).toHaveCount(0);
  }
});

test('Open-source licenses lists the shipped notices and opens their full text', async ({ page }) => {
  await page.getByRole('button', { name: 'More options', exact: true }).click();
  const items = page.locator('#app-menu [role="menuitem"]');
  await expect(items.last()).toHaveText('Open-source licenses');
  await items.last().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Open-source licenses', exact: true })).toBeVisible();
  await expect(page.getByText('Tachiai is licensed under MIT OR Apache-2.0, at your option.', { exact: true })).toBeVisible();
  await expect(page.getByText('Source code: https://github.com/altendky/tachiai', { exact: true })).toBeVisible();
  // A browser build has no release number, so it names no release.
  await expect(page.getByText(/^Corresponding source for this build/)).toHaveCount(0);
  const index = await (await page.request.get('licenses/index.json')).json() as { files: string[] };
  for (const group of new Set(index.files.map(file => file.split('/')[0]))) await expect(page.getByRole('heading', { level: 3, name: group, exact: true })).toBeVisible();
  await expect(page.locator('#app-settings .license-entry')).toHaveCount(2 + index.files.length);
  await page.locator('#app-settings .license-entry').filter({ hasText: /^LICENSE-APACHE$/ }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'LICENSE-APACHE', exact: true })).toBeVisible();
  await expect(page.locator('.license-text')).toContainText('Apache License');
  await page.getByRole('button', { name: 'Back to open-source licenses', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Open-source licenses', exact: true })).toBeVisible();
  // As on Android, the notices list Tachiai's own files below their tree (#1593).
  const notices = page.locator('#app-settings .settings-section').filter({ has: page.getByRole('heading', { level: 2, name: 'Third-party notices', exact: true }) });
  await expect(notices.getByRole('button', { name: 'tachiai/LICENSE-APACHE', exact: true })).toBeVisible();
  await notices.getByRole('button', { name: 'tachiai/LICENSE-MIT', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'tachiai/LICENSE-MIT', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back to open-source licenses', exact: true }).click();
  await page.getByRole('button', { name: 'Back to streams', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Tachiai', exact: true })).toBeVisible();
  // A path the build doesn't ship is never fetched as a notice.
  await page.goto('app.html#licenses/' + encodeURIComponent('qrcode/../../app.html'));
  await expect(page.getByRole('heading', { level: 1, name: 'Tachiai', exact: true })).toBeVisible();
  await page.goto('app.html#licenses/' + encodeURIComponent('qrcode/NOT-SHIPPED'));
  await expect(page.getByText('This notice is not part of this build.', { exact: true })).toBeVisible();
});
