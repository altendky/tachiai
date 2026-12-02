import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === 'http://127.0.0.1:4204' ? route.continue() : route.abort());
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
      if (url.pathname === '/helix/streams') return Response.json({ data: [{ user_id: '123', user_login: 'sample', type: 'live' }], pagination: {} });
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
        if (url.pathname === '/helix/streams') return Response.json({ data: [{ user_id: '123', user_login: 'sample', type: 'live' }], pagination });
        return Response.json({ data: [{ id: '123', login: 'sample', display_name: 'Sample' }] });
      } };
      try { return new URL(await prepareTwitchAppSource(account, { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' }, new AbortController().signal)).hostname; }
      catch { return 'refused'; }
    };
    return { cursor: await prepare({ cursor: 'eyJiIjpudWxsfQ' }), extra: await prepare({ cursor: 'next', other: 1 }), wrongType: await prepare({ cursor: 7 }), list: await prepare([]) };
  });
  expect(result).toEqual({ cursor: 'usher.ttvnw.net', extra: 'refused', wrongType: 'refused', list: 'refused' });
});

test('Twitch resource parsing and explicit live refusal never dispatch an alternate source', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { twitchPublicInput, TwitchAppCatalog } = await import('/harness/src/twitch-app-catalog.ts');
    const { prepareTwitchAppSource } = await import('/harness/src/twitch-app-source.ts');
    const invalid = ['https://www.twitch.tv/videos/123?token=secret', 'https://user:password@twitch.tv/sample', 'https://twitch.tv/a/../sample', 'https://twitch.tv/%73ample', 'https://twitch.tv/directory', '0'];
    const rejected = invalid.map(value => { try { twitchPublicInput(value); return false; } catch { return true; } });
    const requests: string[] = [];
    const account = { request: async (raw: string) => {
      const url = new URL(raw); requests.push(url.pathname);
      if (url.pathname === '/gql') return Response.json({ data: { streamPlaybackAccessToken: { signature: 'signed', value: 'opaque', authorization: { isForbidden: true, forbiddenReasonCode: 'GEOBLOCKED' } } } });
      if (url.pathname === '/helix/streams') return Response.json({ data: [{ user_id: '123', user_login: 'sample', type: 'live' }] });
      return Response.json({ data: [{ id: '123', login: 'sample', display_name: 'Sample' }] });
    } };
    const entry = await new TwitchAppCatalog(account).lookup('https://twitch.tv/sample');
    let failure = '';
    try { await prepareTwitchAppSource(account, entry.resource, new AbortController().signal); } catch (error) { failure = String(error); }
    return { rejected, entry, failure, requests };
  });
  expect(result.rejected).toEqual(Array(6).fill(true)); expect(result.entry.resource).toEqual({ kind: 'broadcaster', identity: '123', intent: 'CHANNEL' });
  expect(result.failure).toBe('Error: Twitch resource unavailable.'); expect(result.requests).toEqual(['/helix/users', '/helix/users', '/helix/streams', '/gql']);
});

test('normal stream quality defaults bind instance and item and survive reload', async ({ page }) => {
  const saved = await page.evaluate(async () => {
    const { AppQualityStore } = await import('/harness/src/app-quality-store.ts');
    const first = '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000002';
    const second = '00000000-0000-0000-0000-000000000003:00000000-0000-0000-0000-000000000002';
    const store = new AppQualityStore([first, second]);
    const result = await store.save(first, 'video', { kind: 'video', codec: 'AVC', width: 1280, height: 720 }); await store.close(); return { result, first, second };
  });
  await page.reload();
  const loaded = await page.evaluate(async ids => {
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
        ...(challenge ? { challenge: { code: 'OWNEDCODE', url: 'https://www.twitch.tv/activate?public=true&device-code=OWNEDCODE' } } : {}) } : undefined; },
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
  expect(config.providers[1].streams[4].resource).toEqual({ kind: 'broadcaster', identity: '123', intent: 'CHANNEL' });
  expect(config.providers[0].streams).toHaveLength(2);
  expect(JSON.stringify(config)).not.toContain('OWNEDCODE');
});

test('activation keeps QR, explicit provider link and code, without persisting the challenge in public setup', async ({ page }) => {
  await injectAccounts(page);
  await page.getByRole('button', { name: 'Reconnect Twitch', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Open Twitch activation', exact: true })).toHaveAttribute('href', 'https://www.twitch.tv/activate?public=true&device-code=OWNEDCODE');
  await expect(page.getByText('Your activation code: OWNEDCODE', { exact: true })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Twitch activation QR code', exact: true })).toBeVisible();
  expect(await page.getByRole('img', { name: 'Twitch activation QR code', exact: true }).evaluate(canvas => (canvas as HTMLCanvasElement).width)).toBe(256);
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
    `[Interface]\nPrivateKey = ${privateKey}\nAddress = 10.0.0.2/32\n\n[Peer]\nPublicKey = 3p7bfXt9wbTTW2HC7OQ1Nz+DQ8hbeGdNrfx+FG+IK08=\nAllowedIPs = 0.0.0.0/0\nEndpoint = 203.0.113.1:51820\n`) });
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
  await page.getByRole('menuitem', { name: 'Owned proxy', exact: true }).click();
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
