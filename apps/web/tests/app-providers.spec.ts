import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN } from './app-origin';

// Providers, provider details, Find streams and Routes as on Android (#970).
const origin = APP_ORIGIN;
test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
});
const setup = (page: Page) => page.evaluate(async () => { const { AppConfigStore } = await import('/harness/src/app-config.ts'); return new AppConfigStore().read(); });
// Runs statements against the fixture's controls, window.t.
const t = (page: Page, script: string) => page.evaluate(`(() => { const t = window.t; ${script}; })()`);
const section = (page: Page, name: string) => page.locator('.settings-section').filter({ has: page.getByRole('heading', { name, exact: true }) });

// An owned account fixture: a Twitch instance whose discovery is scripted.
// `controls` runs against window.t before the app boots, for a catalog that
// must not change under the first load.
async function boot(page: Page, streams: unknown[] = [], lengths = false, controls = '') {
  await page.route(url => url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { AppCatalogError } from '/harness/src/app-services.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const t = window.t = { calls: [], hold: false, resolve: undefined, fail: undefined, connected: true, refreshed: undefined, failWrites: false, pages: undefined,
      lookup: true, AppCatalogError, lengths: ${lengths}, lengthCalls: [] };
    const change = AppConfigStore.prototype.change;
    AppConfigStore.prototype.change = function (...args) { return t.failWrites ? Promise.reject(Error('Owned write refused')) : change.apply(this, args); };
    const channel = (id, title, availability = 'LIVE') => ({ resource: { kind: 'broadcaster', identity: id, intent: 'CHANNEL' }, title, availability });
    const video = (id, title) => ({ resource: { kind: 'video', identity: id, intent: 'VIDEO' }, title, availability: 'AVAILABLE', durationSeconds: 3723 });
    const listeners = window.listeners = new Set();
    t.changed = () => { for (const listener of listeners) listener(); };
    const accounts = { sync() {}, subscribe(changed) { listeners.add(changed); return () => listeners.delete(changed); },
      observe(provider) { return provider.service === 'twitch' ? { status: t.connected ? 'Connected' : 'Not connected', connected: t.connected, saved: t.connected, busy: false, canForget: t.connected } : undefined; },
      canDiscover(provider) { return provider.service === 'twitch' && t.connected; },
      access() { return 'AUTHORIZATION_REQUIRED'; },
      connectionStatus(provider) { return provider.routes.length ? 'Using System network' : 'Choose a route'; },
      async connect() {}, async validate() {}, cancel() {}, async forget() {},
      async lookup() { return video('9', 'Looked up video'); },
      async refresh(provider, resource) { t.calls.push({ refresh: resource.identity }); if (t.fail) throw t.fail; return t.refreshed ?? channel(resource.identity, 'Refreshed'); },
      catalog(provider) {
        return provider.service === 'twitch' ? { browse: { id: 'live', title: 'Live channels' }, collections: t.collections ?? [{ id: 'following', title: 'Following' },
          { id: 'history', title: 'History', access: 'NOT_VERIFIED' }], initial: 'following', search: true, lookup: t.lookup,
          children: t.children ?? [{ kind: 'broadcaster', intent: 'CHANNEL', label: 'Browse videos', heading: 'Videos from' }] } :
          { browse: { id: 'channels', title: 'Channels' }, collections: [], initial: 'channels', search: true, lookup: true };
      },
      // Replay lengths (#672, #713), when a test scripts them: each request
      // waits for the test; a stopped one fails as Android's cancelled run.
      ...(t.lengths ? { replayLengths(provider, resources, signal) {
        const call = { identities: resources.map(resource => resource.identity), aborted: false };
        t.lengthCalls.push(call);
        return new Promise((resolve, reject) => {
          call.resolve = found => resolve(found.map(([identity, seconds]) => ({ resource: resources.find(resource => resource.identity === identity), seconds })));
          signal.addEventListener('abort', () => { call.aborted = true; reject(Error('Stopped')); });
        });
      } } : {}),
      async browse(provider, query, cursor) {
        t.calls.push({ query, cursor });
        if (t.hold) await new Promise(resolve => { t.resolve = resolve; });
        if (t.fail) throw t.fail;
        if (t.pages) return t.pages(query, cursor);
        if ('parent' in query) return { entries: query.parent.identity === '1' ? [channel('2', 'Nested channel'), video('9', 'Sample video')] : [video('8', 'Nested video')] };
        if ('search' in query) return { entries: [channel('3', 'Found channel', 'OFFLINE')] };
        return { entries: [channel('1', query.collection === 'live' ? 'Live sample' : 'Followed sample')] };
      } };
    await new AppConfigStore().changeConfig(config => { config.providers[1].streams = ${JSON.stringify(streams)}; return config; });
    ${controls};
    void bootApp(undefined, accounts);
  ` }));
  await page.reload();
  // The fixture saves its streams before the app boots; Providers works once it has.
  await expect(page.locator('.source-group-heading')).toHaveCount(2);
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await page.getByRole('button', { name: 'Configure Twitch', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Twitch', exact: true })).toBeVisible();
}
const calls = (page: Page) => page.evaluate(() => (window as any).t.calls as Array<Record<string, unknown>>);

test('Connection shows the route startup status; without a route only the route choice remains', async ({ page }) => {
  // In a browser the ABEMA read fails here without transport evidence, so
  // the walk stops at its only route rather than finding every route failed.
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await page.getByRole('button', { name: 'Configure ABEMA', exact: true }).click();
  const status = section(page, 'Connection').locator('.section-status');
  await expect(status).toHaveText('Connection stopped');
  await expect(status).toHaveCSS('white-space', 'nowrap');
  await page.getByRole('button', { name: 'Remove route: System network', exact: true }).click();
  await expect(status).toHaveText('Choose a route');
  await expect(page.getByText('Choose a route to use this provider.', { exact: true })).toBeVisible();
  await expect(page.getByText('Account actions will be available when the connection is saved.', { exact: true })).toBeVisible();
  for (const name of ['ABEMA account', 'Configured streams', 'Find streams']) await expect(page.getByRole('heading', { name, exact: true })).toHaveCount(0);
  // Provider details have no page help; Connection's Info is Android's.
  await expect(page.locator('#app-help')).toBeHidden();
  await section(page, 'Connection').getByRole('button', { name: 'Info about Connection', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Only confirmed transport availability failures can try another route; authentication, entitlement, DRM, TLS and unknown failures stop.');
});

test('a failed provider read stops the walk at its route, whatever its place; only the engine exhausts the routes', async ({ page }) => {
  const status = await page.evaluate(async () => {
    const { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'), { AbemaAppChannelError } = await import('/harness/src/abema-app-catalog.ts');
    const saved = '11111111-2222-4333-8444-555555555555', id = '00000000-0000-0000-0000-000000000001';
    const provider = (routes: string[]) => ({ id, service: 'abema' as const, defaultName: 'ABEMA', customName: null, routes, streams: [] });
    // Each read answers in turn: a value, or a failure to throw.
    const answers: unknown[] = [];
    const reads = (accounts: InstanceType<typeof BrowserAppAccounts>) => {
      (accounts as any).abema.get(id).catalog.browse = async () => { const answer = answers.shift(); if (answer instanceof Error) throw answer; return answer; };
    };
    const read = (accounts: InstanceType<typeof BrowserAppAccounts>, value: ReturnType<typeof provider>) =>
      accounts.browse(value, { collection: 'channels' }, undefined, new AbortController().signal).catch(() => {});
    const settled = async (accounts: InstanceType<typeof BrowserAppAccounts>, value: ReturnType<typeof provider>) => {
      for (let i = 0; i < 250 && accounts.connectionStatus(value) === 'Waiting for route'; i++) await new Promise(resolve => setTimeout(resolve, 20));
      return accounts.connectionStatus(value);
    };
    const lines: Record<string, string[]> = {};
    // System network second of two: before sync, idle, then an HTTP refusal
    // (as for a region), which stops rather than reading as every route failing.
    let accounts = new BrowserAppAccounts(), value = provider([saved, 'system']);
    lines.refused = [accounts.connectionStatus(value)]; accounts.sync([value]); lines.refused.push(accounts.connectionStatus(value));
    reads(accounts); answers.push(new AbemaAppChannelError('NETWORK_FAILED', 403)); await read(accounts, value);
    lines.refused.push(await settled(accounts, value), accounts.connectionStatus({ ...value, routes: [] })); accounts.suspend();
    // A request that failed without transport evidence stops as well.
    accounts = new BrowserAppAccounts(); value = provider(['system', saved]); accounts.sync([value]);
    reads(accounts); answers.push(new AbemaAppChannelError('NETWORK_FAILED')); await read(accounts, value);
    lines.transport = [await settled(accounts, value)];
    // A later read that works uses the route; once in use, a failure is the
    // catalog's own and the route stays in use.
    answers.push({ entries: [] }); await read(accounts, value); lines.transport.push(accounts.connectionStatus(value));
    answers.push(new AbemaAppChannelError('NETWORK_FAILED', 500)); await read(accounts, value); lines.transport.push(accounts.connectionStatus(value));
    accounts.suspend();
    // Only saved routes, which a browser cannot run: the walk finds none to try.
    accounts = new BrowserAppAccounts(); value = provider([saved]); accounts.sync([value]);
    lines.none = [await settled(accounts, value)]; accounts.suspend();
    return lines;
  });
  expect(status).toEqual({
    refused: ['Waiting for route', 'Waiting for route', 'Connection stopped', 'Choose a route'],
    transport: ['Connection stopped', 'Using System network', 'Using System network'],
    none: ['All configured routes failed'],
  });
});

test('on desktop a read whose network error shows its route unavailable walks on to the next route, as on Android', async ({ page }) => {
  const lines = await page.evaluate(async () => {
    const { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'), { AbemaAppChannelError } = await import('/harness/src/abema-app-catalog.ts');
    const first = '11111111-2222-4333-8444-555555555555', second = '22222222-2222-4333-8444-555555555555', id = '00000000-0000-0000-0000-000000000001';
    const provider = { id, service: 'abema' as const, defaultName: 'ABEMA', customName: null, routes: [first, second], streams: [] };
    const tokyo = (n: number) => ({ kind: 'imported' as const, title: `Tokyo ${n}` });
    // Desktop main's routes: the provider's route, its latest walk, each
    // failed read's network error and the walks on to a next route.
    const t = { current: { route: first, name: tokyo(1) } as any, walk: { instanceId: id, status: { kind: 'using', route: tokyo(1) }, progress: 1 } as any,
      evidence: undefined as any, asked: [] as unknown[], advanced: [] as unknown[], listeners: new Set<() => void>(), answers: [] as unknown[] };
    const routes = { runsSavedRoutes: true, configured: () => true, current: () => t.current, walk: () => t.walk,
      evidence: async (service: string, since: number) => { t.asked.push([service, typeof since]); return t.evidence; },
      advance: async (...args: unknown[]) => { t.advanced.push(args); return true; },
      ready: async () => true, admission: () => ({ admit: async () => true, close() {} }), settings: async () => {},
      subscribe: (listener: () => void) => { t.listeners.add(listener); return () => t.listeners.delete(listener); }, startup: async () => undefined };
    const accounts = new BrowserAppAccounts({ routes: routes as any }); accounts.sync([provider]);
    (accounts as any).abema.get(id).catalog.browse = async () => { const answer = t.answers.shift(); if (answer instanceof Error) throw answer; return answer; };
    const status = () => accounts.connectionStatus(provider);
    const until = async (check: () => boolean) => { for (let i = 0; i < 250 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 20)); };
    const read = () => accounts.browse(provider, { collection: 'channels' }, undefined, new AbortController().signal).catch(() => {});
    const out: Record<string, unknown> = {};
    // A DNS failure on route 1 of 2: main walks on from route 2.
    t.evidence = { failure: 'dns', phase: 'dns', localCancellation: false }; t.answers.push(new AbemaAppChannelError('NETWORK_FAILED')); await read();
    await until(() => t.advanced.length > 0);
    out.dns = { asked: [...t.asked], advanced: [...t.advanced], waiting: status() };
    t.walk = { instanceId: id, status: { kind: 'trying', ordinal: 2, count: 2, route: tokyo(2) }, progress: 2 };
    out.trying = status();
    // The walk uses route 2: the instance reads again over it.
    t.walk = { instanceId: id, status: { kind: 'using', route: tokyo(2) }, progress: 3 }; t.current = { route: second, name: tokyo(2) };
    t.answers.push({ entries: [] }); for (const listener of t.listeners) listener();
    await until(() => status() === 'Using Tokyo 2');
    out.moved = status();
    accounts.suspend();
    // A refused connection on the last route: every configured route failed.
    const last = new BrowserAppAccounts({ routes: routes as any }); last.sync([provider]); t.advanced.length = 0;
    (last as any).abema.get(id).catalog.browse = async () => { throw new AbemaAppChannelError('NETWORK_FAILED'); };
    t.evidence = { failure: 'connect', phase: 'connect', localCancellation: false };
    await last.browse(provider, { collection: 'channels' }, undefined, new AbortController().signal).catch(() => {});
    await until(() => t.advanced.length > 0);
    t.walk = { instanceId: id, status: { kind: 'allFailed' }, progress: 4 };
    out.last = { advanced: [...t.advanced], line: last.connectionStatus(provider) };
    last.suspend();
    // An HTTP refusal, and a TLS failure, stop at the route.
    const stops: string[] = [];
    for (const [error, evidence] of [[new AbemaAppChannelError('NETWORK_FAILED', 503), undefined],
      [new AbemaAppChannelError('NETWORK_FAILED'), { failure: 'tls', phase: 'tls', localCancellation: false }]] as const) {
      const other = new BrowserAppAccounts({ routes: routes as any }); other.sync([provider]); t.advanced.length = 0; t.asked.length = 0; t.evidence = evidence;
      (other as any).abema.get(id).catalog.browse = async () => { throw error; };
      await other.browse(provider, { collection: 'channels' }, undefined, new AbortController().signal).catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 100));
      stops.push(`${other.connectionStatus(provider)} · asked ${t.asked.length} · advanced ${t.advanced.length}`); other.suspend();
    }
    out.stops = stops;
    return out;
  });
  expect(lines).toEqual({
    dns: { asked: [['abema', 'number']], advanced: [['00000000-0000-0000-0000-000000000001', 'abema', 1]], waiting: 'Trying 1 of 2 · Tokyo 1' },
    trying: 'Trying 2 of 2 · Tokyo 2',
    moved: 'Using Tokyo 2',
    last: { advanced: [['00000000-0000-0000-0000-000000000001', 'abema', 2]], line: 'All configured routes failed' },
    stops: ['Connection stopped · asked 0 · advanced 0', 'Connection stopped · asked 1 · advanced 0'],
  });
});

test('a provider name or route that cannot be saved offers Retry saving or Discard unsaved changes', async ({ page }) => {
  await boot(page);
  await t(page, 't.failWrites = true');
  await page.getByRole('button', { name: 'Remove route: System network', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Changes could not be saved', exact: true })).toBeVisible();
  await expect(dialog).toContainText('Changes could not be saved. Retry.');
  await expect(page.locator('#app-error')).toBeHidden();
  // Escape does not dismiss it; Retry saving runs the same change again.
  await page.keyboard.press('Escape'); await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Retry saving', exact: true }).click();
  await expect(dialog).toBeVisible();
  await t(page, 't.failWrites = false');
  await dialog.getByRole('button', { name: 'Retry saving', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await setup(page)).providers[1].routes).toEqual([]);
  // Discard leaves the provider, as Android's does.
  await t(page, 't.failWrites = true');
  await page.getByRole('button', { name: 'Add Twitch route', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add route: System network', exact: true }).click();
  await dialog.getByRole('button', { name: 'Discard unsaved changes', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Providers', exact: true })).toBeVisible();
  expect((await setup(page)).providers[1].routes).toEqual([]);
  // A name that cannot be saved says so in the editor, then asks once it closes.
  await t(page, 't.failWrites = false');
  await page.getByRole('button', { name: 'Configure ABEMA', exact: true }).click();
  await t(page, 't.failWrites = true');
  await page.getByRole('button', { name: 'Edit provider name', exact: true }).click();
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Sumo');
  await expect(dialog).toContainText('Changes could not be saved. Retry. Close to retry.');
  await t(page, 't.failWrites = false');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Changes could not be saved', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Retry saving', exact: true }).click();
  await expect.poll(async () => (await setup(page)).providers[0].customName).toBe('Sumo');
});

test('Find streams always shows its tabs with their access, and explains a list it cannot read', async ({ page }) => {
  // A browser without a Twitch account.
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await page.getByRole('button', { name: 'Configure Twitch', exact: true }).click();
  const find = section(page, 'Find streams'), tabs = find.getByRole('tab');
  await expect(tabs).toHaveText(['Live channels', 'Following', 'History', 'Continue watching']);
  // Android's settings_info icon marks each list it cannot read.
  await expect(tabs.locator('.tab-access')).toHaveCount(4);
  for (const tab of await tabs.all()) await expect(tab.locator('.tab-access')).toHaveCSS('opacity', '1');
  await expect(tabs.nth(1)).toHaveAttribute('aria-description', 'Connect a catalog account to access this list.');
  await expect(tabs.nth(2)).toHaveAttribute('aria-description', 'Access to this list has not been verified.');
  // Continue watching has the account's access until its proof, as on Android (#1501).
  await expect(tabs.nth(3)).toHaveAttribute('aria-description', 'Connect a catalog account to access this list.');
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(find.getByRole('searchbox', { name: 'Search streams', exact: true })).toBeVisible();
  await expect(page.getByText('Connect the provider account to browse or search streams.')).toHaveCount(0);
  const snackbar = find.locator('.snackbar');
  await expect(snackbar).toContainText('Catalog account access is required. Your configured streams are retained.');
  await expect(snackbar.getByRole('button', { name: 'Retry catalog', exact: true })).toBeVisible();
  await expect(snackbar).toHaveCSS('position', 'fixed');
  await snackbar.getByRole('button', { name: 'Dismiss stream notice', exact: true }).click();
  await expect(snackbar).toHaveCount(0);
  await find.getByRole('button', { name: 'Info about Find streams', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Following: Connect a catalog account to access this list.');
  await expect(page.getByRole('dialog')).toContainText('History: Access to this list has not been verified.');
  await expect(page.getByRole('dialog')).not.toContainText('Results use this provider instance');
});

test('tabs keep their results; choosing the shown tab again reloads it; History is never verified', async ({ page }) => {
  await boot(page);
  const find = section(page, 'Find streams');
  await expect(find.locator('.catalog-row strong')).toHaveText(['Followed sample']);
  await expect(find.getByRole('tab', { name: 'Following', exact: true })).toBeVisible();
  await find.getByRole('tab', { name: 'Live channels', exact: true }).click();
  await expect(find.locator('.catalog-row strong')).toHaveText(['Live sample']);
  expect((await calls(page)).length).toBe(2);
  await find.getByRole('tab', { name: 'Following', exact: true }).click();
  await expect(find.locator('.catalog-row strong')).toHaveText(['Followed sample']);
  expect((await calls(page)).length).toBe(2);
  await find.getByRole('tab', { name: 'Following', exact: true }).click();
  await expect.poll(async () => (await calls(page)).length).toBe(3);
  await expect(find.locator('.catalog-row strong')).toHaveText(['Followed sample']);
  // History: no request, Android's explanation and no Retry.
  await find.getByRole('tab', { name: /^History/ }).click();
  await expect(find.locator('.snackbar')).toContainText('Provider catalog access has not been verified.');
  await expect(find.getByRole('button', { name: 'Retry catalog', exact: true })).toHaveCount(0);
  expect((await calls(page)).length).toBe(3);
  await expect(find.locator('.catalog-row')).toHaveCount(0);
});

test('child lists have Android\'s Back header; Back and Escape return through every level first', async ({ page }) => {
  await boot(page);
  const find = section(page, 'Find streams');
  await find.getByRole('button', { name: 'Browse Followed sample', exact: true }).click();
  await expect(find.getByRole('heading', { name: 'Videos from Followed sample', exact: true })).toBeVisible();
  await expect(find.getByRole('button', { name: 'Back to Following', exact: true })).toBeVisible();
  // Rows carry the length a listed video has.
  await expect(find.locator('.catalog-row', { hasText: 'Sample video' }).locator('.row-details small')).toHaveText('On-demand video · Available · 1h 2m');
  await find.getByRole('button', { name: 'Browse Nested channel', exact: true }).click();
  await expect(find.getByRole('heading', { name: 'Videos from Nested channel', exact: true })).toBeVisible();
  await expect(find.getByRole('button', { name: 'Back to Videos from Followed sample', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(find.getByRole('heading', { name: 'Videos from Followed sample', exact: true })).toBeVisible();
  await find.getByRole('button', { name: 'Back to Following', exact: true }).click();
  await expect(find.locator('.catalog-row strong')).toHaveText(['Followed sample']);
  await expect(find.locator('.discovery-header')).toHaveCount(0);
  // Search results are a context of their own.
  await find.getByRole('searchbox', { name: 'Search streams', exact: true }).fill('found');
  await page.keyboard.press('Enter');
  await expect(find.getByRole('heading', { name: 'Search results', exact: true })).toBeVisible();
  await expect(find.locator('.catalog-row .row-details small').first()).toHaveText('Ongoing channel · Offline');
  await find.getByRole('button', { name: 'Browse Found channel', exact: true }).click();
  await expect(find.getByRole('button', { name: 'Back to search results', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(find.getByRole('heading', { name: 'Search results', exact: true })).toBeVisible();
  // With no child list shown, Escape leaves the provider.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { level: 1, name: 'Providers', exact: true })).toBeVisible();
});

test('a parent\'s provider groups show as tabs; choosing one replaces its listing without a Back step (#622)', async ({ page }) => {
  await boot(page);
  const find = section(page, 'Find streams');
  await expect(find.locator('.catalog-row strong')).toHaveText(['Followed sample']);
  await t(page, `t.pages = query => {
    const video = (id, title) => ({ resource: { kind: 'video', identity: id, intent: 'VIDEO' }, title, availability: 'AVAILABLE' });
    const groups = [{ id: 'g1', title: 'Main' }, { id: 'g2', title: 'Extras' }];
    if (!('parent' in query)) return { entries: [{ resource: { kind: 'broadcaster', identity: '1', intent: 'CHANNEL' }, title: 'Followed sample', availability: 'LIVE' }] };
    return query.group === 'g2' ? { entries: [video('22', 'Extra video')], groups, group: 'g2' } : { entries: [video('21', 'Main video')], groups, group: 'g1' };
  }`);
  await find.getByRole('button', { name: 'Browse Followed sample', exact: true }).click();
  await expect(find.getByRole('heading', { name: 'Videos from Followed sample', exact: true })).toBeVisible();
  const groups = find.locator('.child-groups [role="tab"]');
  await expect(groups).toHaveText(['Main', 'Extras']);
  await expect(groups.first()).toHaveAttribute('aria-selected', 'true');
  await expect(find.locator('.catalog-row strong')).toHaveText(['Main video']);
  await groups.last().click();
  await expect(find.locator('.catalog-row strong')).toHaveText(['Extra video']);
  await expect(groups.last()).toHaveAttribute('aria-selected', 'true');
  expect((await calls(page)).at(-1)).toEqual({ query: { parent: { kind: 'broadcaster', identity: '1', intent: 'CHANNEL' }, group: 'g2' } });
  // The group's listing keeps the parent's heading and its one Back step.
  await expect(find.getByRole('heading', { name: 'Videos from Followed sample', exact: true })).toBeVisible();
  await find.getByRole('button', { name: 'Back to Following', exact: true }).click();
  await expect(find.locator('.catalog-row strong')).toHaveText(['Followed sample']);
  await expect(find.locator('.child-groups')).toHaveCount(0);
});

// Catalog paging and navigation follow the shared core (#991), as Android's Find streams.
const rows =(page: Page) => section(page, 'Find streams').locator('.catalog-row strong');
const callsSince = async (page: Page, from: number) => (await calls(page)).slice(from).map(call => [call.query, call.cursor ?? null]);

test('reading shows a top progress bar; failures show in the snackbar with Retry catalog', async ({ page }) => {
  await boot(page);
  const find = section(page, 'Find streams');
  await expect(find.locator('.catalog-row')).toHaveCount(1);
  await t(page, 't.hold = true');
  await find.getByRole('tab', { name: 'Live channels', exact: true }).click();
  const progress = page.getByRole('progressbar', { name: 'Reading streams', exact: true });
  await expect(progress).toBeVisible(); await expect(progress).toHaveCSS('position', 'fixed');
  await expect(find.locator('p', { hasText: 'Reading streams…' })).toHaveCount(0);
  await t(page, 't.hold = false; t.fail = new t.AppCatalogError("TEMPORARY"); t.resolve()');
  await expect(progress).toHaveCount(0);
  const snackbar = find.locator('.snackbar');
  await expect(snackbar.getByRole('status')).toHaveText('The catalog could not be loaded. Retry; your configured streams are retained.');
  await t(page, 't.fail = undefined');
  await snackbar.getByRole('button', { name: 'Retry catalog', exact: true }).click();
  await expect(find.locator('.catalog-row strong')).toHaveText(['Live sample']);
  await expect(snackbar).toHaveCount(0);
  // A requested wait disables Retry until then.
  await t(page, 't.fail = new t.AppCatalogError("RATE_LIMITED", Date.now() + 3600000)');
  await find.getByRole('tab', { name: 'Live channels', exact: true }).click();
  await expect(snackbar).toContainText(/^The provider asked us to wait\. Retry after .+\./);
  await expect(snackbar.getByRole('button', { name: 'Retry catalog', exact: true })).toBeDisabled();
});

test('the next page loads as the end nears; more than 500 results, or exactly 500 with more, end truncated with Android\'s message', async ({ page }) => {
  await boot(page);
  const find = section(page, 'Find streams'), shown = find.locator('.catalog-row'), end = find.locator('.discovery-end');
  await t(page, `t.pages = (query, cursor) => { const page = Number(cursor ?? 0);
    return { entries: Array.from({ length: 100 }, (_, i) => ({ resource: { kind: 'video', identity: String(page * 100 + i + 1), intent: 'VIDEO' }, title: 'Video ' + (page * 100 + i + 1), availability: 'AVAILABLE' })),
      ...(page < (t.last ?? 9) ? { cursor: String(page + 1) } : {}) }; }`);
  for (const last of [4, 9]) {
    await t(page, `t.last = ${last}`);
    await find.getByRole('tab', { name: 'Live channels', exact: true }).click();
    await expect(shown).toHaveCount(100);
    const from = (await calls(page)).length;
    await find.getByRole('tab', { name: 'Live channels', exact: true }).scrollIntoViewIfNeeded();
    await find.getByRole('tab', { name: 'Live channels', exact: true }).click();
    await expect(shown).toHaveCount(100);
    // Each page is read once, as the user scrolls near the end.
    for (let count = 200; count <= 500; count += 100) {
      await shown.last().scrollIntoViewIfNeeded();
      await expect(shown).toHaveCount(count);
    }
    await shown.last().scrollIntoViewIfNeeded();
    // Exactly 500 without another page is complete; truncation ends the listing in place.
    await expect(end).toHaveText(last === 4 ? 'No more items.' :
      'Showing the first 500 results. More results were withheld; narrow your search or choose another collection.');
    await expect(find.locator('.snackbar')).toHaveCount(0);
    expect((await callsSince(page, from)).map(([, cursor]) => cursor)).toEqual([null, '1', '2', '3', '4']);
  }
});


test('pages list each provider, kind, identity and intent once; only a continuation repeating the one sent is refused', async ({ page }) => {
  await boot(page);
  const find = section(page, 'Find streams'), end = find.locator('.discovery-end');
  await expect(rows(page)).toHaveText(['Followed sample']);
  // The third page leads back to an earlier continuation, which Android accepts;
  // a page whose continuation is the one its request sent is refused.
  await t(page, `t.repeats = 0; t.pages = (query, cursor) => {
    const channel = (id, title) => ({ resource: { kind: 'broadcaster', identity: id, intent: 'CHANNEL' }, title, availability: 'LIVE' });
    if (cursor === undefined) return { entries: [channel('1', 'One'), channel('2', 'Two'), channel('1', 'One again')], cursor: 'a' };
    if (cursor === 'a' && t.repeats++ === 0) return { entries: [channel('2', 'Two later'),
      { resource: { kind: 'video', identity: '2', intent: 'VIDEO' }, title: 'Video two', availability: 'AVAILABLE' }], cursor: 'b' };
    if (cursor === 'a') return { entries: [channel('4', 'Four')], cursor: 'a' };
    return { entries: [channel('3', 'Three')], cursor: 'a' }; }`);
  const from = (await calls(page)).length;
  await find.getByRole('tab', { name: 'Following', exact: true }).click();
  await expect(rows(page).first()).toHaveText('One');
  await rows(page).last().scrollIntoViewIfNeeded();
  // Nearing the end reads each next page once (#1179); the refused page fails
  // in place with Retry catalog, and nearing the end again reads nothing.
  await expect(end.getByRole('status')).toHaveText('The catalog could not be loaded. Retry; your configured streams are retained.');
  await expect(rows(page)).toHaveText(['One', 'Two', 'Video two', 'Three']);
  await expect(find.locator('.snackbar')).toHaveCount(0);
  const following = { collection: 'following' };
  expect(await callsSince(page, from)).toEqual([[following, null], [following, 'a'], [following, 'b'], [following, 'a']]);
  // Its continuation may have been discarded since, so Retry catalog reads the
  // listing again from its first page; the repeated continuation fails again.
  await end.getByRole('button', { name: 'Retry catalog', exact: true }).click();
  await expect.poll(async () => (await callsSince(page, from)).length).toBe(6);
  await expect(end.getByRole('status')).toHaveText('The catalog could not be loaded. Retry; your configured streams are retained.');
  await expect(rows(page)).toHaveText(['One', 'Two', 'Video two', 'Three']);
  expect((await callsSince(page, from)).slice(4)).toEqual([[following, null], [following, 'a']]);
});

test('the next page rebuilds a listing whose continuation may be discarded, keeping its rows until it lists more', async ({ page }) => {
  await boot(page);
  const find = section(page, 'Find streams'), end = find.locator('.discovery-end');
  await expect(rows(page)).toHaveText(['Followed sample']);
  // A held next page waits for t.release().
  await t(page, `t.version = 1; t.holdMore = true; t.pages = async (query, cursor) => {
    const channel = (id, title) => ({ resource: { kind: 'broadcaster', identity: id, intent: 'CHANNEL' }, title, availability: 'LIVE' });
    if (cursor !== undefined && t.holdMore) await new Promise(resolve => { t.release = resolve; });
    if (cursor !== undefined && cursor === t.failOn) throw t.failWith;
    if ('parent' in query) return { entries: [{ resource: { kind: 'video', identity: '8', intent: 'VIDEO' }, title: 'Nested video', availability: 'AVAILABLE' }] };
    if (query.collection === 'live') return { entries: [channel('9', 'Live sample')] };
    if (cursor === undefined) return { entries: [channel('1', 'Followed one v' + t.version), channel('2', 'Followed two')], cursor: 'p2' };
    if (cursor === 'p2') return { entries: [channel('3', 'Followed three')], cursor: 'p3' };
    return { entries: [channel('4', 'Followed four')] }; }`);
  const following = { collection: 'following' };
  let from = (await calls(page)).length;
  await find.getByRole('tab', { name: 'Following', exact: true }).click();
  await expect(rows(page)).toHaveText(['Followed one v1', 'Followed two']);
  await rows(page).last().scrollIntoViewIfNeeded();
  // The next page is read near the end; its rows stay usable meanwhile.
  await expect(page.getByRole('progressbar', { name: 'Reading streams', exact: true })).toBeVisible();
  await expect.poll(() => callsSince(page, from)).toEqual([[following, null], [following, 'p2']]);
  await expect(find.getByRole('button', { name: 'Add Followed two', exact: true })).toBeEnabled();
  // A child list is another catalog call, which ends the read; Back shows the
  // listing, whose next page reads it again from its first page while its rows stay.
  await find.getByRole('button', { name: 'Browse Followed one v1', exact: true }).click();
  await expect(find.getByRole('heading', { name: 'Videos from Followed one v1', exact: true })).toBeVisible();
  from = (await calls(page)).length;
  await t(page, 't.version = 2');
  // Its rows are still in view.
  await find.getByRole('button', { name: 'Back to Following', exact: true }).click();
  await expect.poll(() => callsSince(page, from)).toEqual([[following, null], [following, 'p2']]);
  await expect(rows(page)).toHaveText(['Followed one v1', 'Followed two']);
  await t(page, 't.release()');
  // A row read again takes the later read.
  await expect(rows(page)).toHaveText(['Followed one v2', 'Followed two', 'Followed three']);
  await expect.poll(() => callsSince(page, from)).toEqual([[following, null], [following, 'p2'], [following, 'p3']]);
  // A kept tab's listing is shown again without a request; its next page
  // rebuilds. A failed rebuild keeps the rows and offers Retry catalog in place.
  await find.getByRole('tab', { name: 'Live channels', exact: true }).click();
  await expect(rows(page)).toHaveText(['Live sample']);
  await t(page, 't.holdMore = false; t.failOn = "p2"; t.failWith = new t.AppCatalogError("TEMPORARY")');
  from = (await calls(page)).length;
  await find.getByRole('tab', { name: 'Following', exact: true }).click();
  await expect(end.getByRole('status')).toHaveText('The catalog could not be loaded. Retry; your configured streams are retained.');
  await expect(rows(page)).toHaveText(['Followed one v2', 'Followed two', 'Followed three']);
  await expect(find.locator('.snackbar')).toHaveCount(0);
  expect(await callsSince(page, from)).toEqual([[following, null], [following, 'p2']]);
  // Retry catalog rebuilds too, until it lists more than was shown.
  await t(page, 't.failOn = undefined');
  from = (await calls(page)).length;
  await end.getByRole('button', { name: 'Retry catalog', exact: true }).click();
  await expect(rows(page)).toHaveText(['Followed one v2', 'Followed two', 'Followed three', 'Followed four']);
  await expect(end).toHaveText('No more items.');
  expect(await callsSince(page, from)).toEqual([[following, null], [following, 'p2'], [following, 'p3']]);
});

test('keyboard focus stays on its control while the next page is read and its rows are added', async ({ page }) => {
  await boot(page);
  const find = section(page, 'Find streams');
  await expect(rows(page)).toHaveText(['Followed sample']);
  await t(page, `t.pages = async (query, cursor) => {
    const channel = (id, title) => ({ resource: { kind: 'broadcaster', identity: id, intent: 'CHANNEL' }, title, availability: 'LIVE' });
    if (cursor === undefined) return { entries: [channel('1', 'One'), channel('2', 'Two')], cursor: 'p2' };
    await new Promise(resolve => { t.release = resolve; });
    return { entries: [channel('3', 'Three')] }; }`);
  await find.getByRole('tab', { name: 'Following', exact: true }).click();
  await expect(rows(page)).toHaveText(['One', 'Two']);
  const add = find.getByRole('button', { name: 'Add Two', exact: true });
  await add.focus();
  await expect(page.getByRole('progressbar', { name: 'Reading streams', exact: true })).toBeVisible();
  await expect(add).toBeFocused();
  await t(page, 't.release()');
  await expect(rows(page)).toHaveText(['One', 'Two', 'Three']);
  await expect(find.locator('.discovery-end')).toHaveText('No more items.');
  await expect(add).toBeFocused();
});

test('a refused continuation of the shown listing clears every listing and kept tab', async ({ page }) => {
  await boot(page);
  const find = section(page, 'Find streams');
  await expect(rows(page)).toHaveText(['Followed sample']);
  await t(page, `t.pages = (query, cursor) => {
    if (cursor !== undefined && cursor === t.failOn) throw t.failWith;
    const title = query.collection === 'live' ? 'Live sample' : 'Followed sample';
    return { entries: [{ resource: { kind: 'broadcaster', identity: query.collection, intent: 'CHANNEL' }, title, availability: 'LIVE' }],
      ...(query.collection === 'live' ? {} : { cursor: 'next' }) }; }`);
  await find.getByRole('tab', { name: 'Live channels', exact: true }).click();
  await expect(rows(page)).toHaveText(['Live sample']);
  await find.getByRole('tab', { name: 'Following', exact: true }).click();
  // The provider refuses the listing's continuation, read as the end nears.
  await t(page, 't.failOn = "next"; t.failWith = new t.AppCatalogError("INVALID_INPUT")');
  await find.getByRole('tab', { name: 'Following', exact: true }).click();
  await expect(rows(page)).toHaveText(['Followed sample']);
  await rows(page).last().scrollIntoViewIfNeeded();
  await expect(find.locator('.snackbar').getByRole('status')).toHaveText('The input or catalog selection is invalid.');
  await expect(rows(page)).toHaveCount(0);
  await expect(find.locator('.discovery-end')).toHaveCount(0);
  // As on Android, the capabilities are read again first: the tabs wait for
  // Retry catalog, which loads Following again.
  await expect(find.getByRole('tab', { name: 'Live channels', exact: true })).toBeDisabled();
  await t(page, 't.failOn = undefined');
  await find.locator('.snackbar').getByRole('button', { name: 'Retry catalog', exact: true }).click();
  await expect(rows(page)).toHaveText(['Followed sample']);
  // The kept Live channels listing was cleared with it.
  const from = (await calls(page)).length;
  await find.getByRole('tab', { name: 'Live channels', exact: true }).click();
  await expect(rows(page)).toHaveText(['Live sample']);
  // Following's continuation may still be read as its end nears.
  expect((await callsSince(page, from)).filter(([query]) => query.collection === 'live')).toEqual([[{ collection: 'live' }, null]]);
});

test('the Add link dialog stays while its stream is saved; a failed save can be tried again, as Android', async ({ page }) => {
  await boot(page);
  await expect(rows(page)).toHaveText(['Followed sample']);
  const dialog = page.getByRole('dialog'), add = dialog.getByRole('button', { name: 'Add', exact: true });
  await section(page, 'Configured streams').getByRole('button', { name: 'Add link', exact: true }).click();
  await dialog.getByRole('textbox').fill('https://www.twitch.tv/videos/9');
  await add.click();
  await expect(dialog).toContainText('Looked up video');
  // The save waits for the test, then is refused.
  await page.evaluate(async () => {
    const { AppConfigStore } = await import('/harness/src/app-config.ts'), t = (window as any).t, change = AppConfigStore.prototype.change;
    AppConfigStore.prototype.change = function () { AppConfigStore.prototype.change = change; return new Promise((_, reject) => { t.refuse = () => reject(Error('Owned write refused')); }); };
  });
  await add.click();
  await expect.poll(() => page.evaluate(() => !!(window as any).t.refuse)).toBe(true);
  // A browser closes a modal dialog on a second Escape whatever the page asked.
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
  await page.evaluate(() => document.querySelector<HTMLDialogElement>('#app-dialog')!.close());
  await expect(dialog).toContainText('Looked up video');
  await expect(add).toBeDisabled();
  await t(page, 't.refuse()');
  await expect(add).toBeEnabled();
  await add.click();
  await expect(dialog).toHaveCount(0);
  await expect(section(page, 'Configured streams').locator('.configured-row')).toHaveCount(1);
});

test('eight child lists stack; a ninth is invalid input and reads nothing', async ({ page }) => {
  await boot(page);
  const find = section(page, 'Find streams');
  await expect(rows(page)).toHaveText(['Followed sample']);
  await t(page, `t.pages = query => {
    const level = 'parent' in query ? Number(query.parent.identity) + 1 : 1;
    return { entries: [{ resource: { kind: 'broadcaster', identity: String(level), intent: 'CHANNEL' }, title: 'Level ' + level, availability: 'LIVE' }] }; }`);
  await find.getByRole('tab', { name: 'Following', exact: true }).click();
  for (let level = 1; level <= 8; level++) {
    await find.getByRole('button', { name: 'Browse Level ' + level, exact: true }).click();
    await expect(find.getByRole('heading', { name: 'Videos from Level ' + level, exact: true })).toBeVisible();
  }
  const from = (await calls(page)).length;
  await find.getByRole('button', { name: 'Browse Level 9', exact: true }).click();
  await expect(find.locator('.snackbar').getByRole('status')).toHaveText('The input or catalog selection is invalid.');
  await expect(find.getByRole('heading', { name: 'Videos from Level 8', exact: true })).toBeVisible();
  expect(await callsSince(page, from)).toEqual([]);
  await expect(find.getByRole('button', { name: 'Back to Videos from Level 7', exact: true })).toBeVisible();
});

test('a tab keeps its own listing under a child list; the 17 most recently left tabs are kept', async ({ page }) => {
  await boot(page);
  const find = section(page, 'Find streams'), tab = (name: string) => find.getByRole('tab', { name, exact: true });
  await expect(rows(page)).toHaveText(['Followed sample']);
  // Leaving from a child list keeps the tab's own listing, its first Back step.
  await find.getByRole('button', { name: 'Browse Followed sample', exact: true }).click();
  await expect(find.getByRole('heading', { name: 'Videos from Followed sample', exact: true })).toBeVisible();
  await tab('Live channels').click();
  await expect(rows(page)).toHaveText(['Live sample']);
  let from = (await calls(page)).length;
  await tab('Following').click();
  await expect(rows(page)).toHaveText(['Followed sample']);
  await expect(find.locator('.discovery-header')).toHaveCount(0);
  expect(await callsSince(page, from)).toEqual([]);
  // Following and 18 more collections: leaving the 18th evicts the oldest.
  await t(page, `t.collections = [{ id: 'following', title: 'Following' }, ...Array.from({ length: 18 }, (_, i) => ({ id: 'c' + (i + 1), title: 'C' + (i + 1) }))];
    t.changed()`);
  for (let index = 1; index <= 18; index++) {
    await tab('C' + index).click();
    await expect(tab('C' + index)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('progressbar', { name: 'Reading streams', exact: true })).toHaveCount(0);
  }
  // Live channels and Following were evicted; leaving C18 evicts C1.
  from = (await calls(page)).length;
  await tab('Following').click();
  await expect(page.getByRole('progressbar', { name: 'Reading streams', exact: true })).toHaveCount(0);
  await tab('C3').click();
  await expect(tab('C3')).toHaveAttribute('aria-selected', 'true');
  await tab('C1').click();
  await expect(tab('C1')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('progressbar', { name: 'Reading streams', exact: true })).toHaveCount(0);
  expect(await callsSince(page, from)).toEqual([[{ collection: 'following' }, null], [{ collection: 'c1' }, null]]);
});

test('configured browsable rows browse their videos; Refresh saves title, availability and length with typed failures', async ({ page }) => {
  await boot(page, [{ id: '12345678-1234-4234-8234-123456789012', title: 'Saved channel', resource: { kind: 'broadcaster', identity: '1', intent: 'CHANNEL' }, availability: 'UNKNOWN' },
    { id: '12345678-1234-4234-8234-123456789013', title: 'Saved video', resource: { kind: 'video', identity: '9', intent: 'VIDEO' }, availability: 'UNKNOWN' }]);
  const configured = section(page, 'Configured streams'), find = section(page, 'Find streams');
  // A listing's read of a configured stream replaces its saved title and
  // availability on screen, through the provider-data store (#1995).
  const browse = configured.getByRole('button', { name: 'Browse videos for Followed sample', exact: true });
  await expect(browse.locator('small')).toHaveText('Browse videos › · Live');
  await expect(configured.locator('.configured-row', { hasText: 'Saved video' }).locator('small')).toHaveText('On-demand video · Availability unknown');
  await expect(find.locator('.catalog-row')).toHaveCount(1);
  await browse.click();
  // As on Android, a child list is named after the listed entry for the same
  // resource before the configured one.
  await expect(find.getByRole('heading', { name: 'Videos from Followed sample', exact: true })).toBeVisible();
  await expect(find.getByRole('button', { name: 'Back to Following', exact: true })).toBeVisible();
  await expect(configured.locator('.configured-row', { hasText: 'Sample video' }).locator('small')).toHaveText('On-demand video · Available · 1h 2m');
  // Refresh: the same resource's title, availability and length.
  await t(page, `t.refreshed = { resource: { kind: 'video', identity: '9', intent: 'VIDEO' }, title: 'Renamed video', availability: 'AVAILABLE', durationSeconds: 90 }`);
  await configured.getByRole('button', { name: 'Refresh metadata for Sample video', exact: true }).click();
  await expect(configured.locator('.configured-row', { hasText: 'Renamed video' }).locator('small')).toHaveText('On-demand video · Available · 2m');
  const saved = (await setup(page)).providers[1].streams[1];
  expect(saved).toEqual({ id: '12345678-1234-4234-8234-123456789013', title: 'Renamed video', resource: { kind: 'video', identity: '9', intent: 'VIDEO' }, availability: 'AVAILABLE', durationSeconds: 90 });
  await expect(find.getByText('No catalog items found.', { exact: true })).toBeVisible();
  // A typed failure shows in the snackbar, and Retry catalog repeats the refresh.
  await t(page, 't.fail = new t.AppCatalogError("TEMPORARY")');
  await configured.getByRole('button', { name: 'Refresh metadata for Followed sample', exact: true }).click();
  await expect(find.locator('.snackbar')).toContainText('The catalog could not be loaded. Retry; your configured streams are retained.');
  await t(page, 't.fail = undefined; t.refreshed = undefined');
  await find.getByRole('button', { name: 'Retry catalog', exact: true }).click();
  await expect(configured.getByRole('button', { name: 'Browse videos for Refreshed', exact: true }).locator('small')).toHaveText('Browse videos › · Live');
  expect((await calls(page)).filter(call => 'refresh' in call)).toEqual([{ refresh: '9' }, { refresh: '1' }, { refresh: '1' }]);
  // A configured write that fails shows in the same notice.
  await t(page, 't.failWrites = true');
  await configured.getByRole('button', { name: 'Remove Renamed video', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm remove Renamed video', exact: true }).click();
  await expect(find.locator('.snackbar')).toContainText('Configured streams could not be saved. Retry; the list was not replaced.');
  await expect(page.locator('#app-error')).toBeHidden();
});

test('Browse episodes shows real replay lengths; configured broadcasts save theirs and keep them on refresh, as Android (#672, #713)', async ({ page }) => {
  const slot = (id: string) => ({ kind: 'slot', identity: 'sumo/' + id, intent: 'BROADCAST' });
  const saved = { id: '12345678-1234-4234-8234-123456789012', title: 'Saved day 1', resource: slot('S1'), availability: 'AVAILABLE', durationSeconds: 28800 };
  await page.addInitScript(() => {
    (window as any).pages = (query: any, cursor: string | undefined) => {
      const slot = (id: string, title: string) => ({ resource: { kind: 'slot', identity: 'sumo/' + id, intent: 'BROADCAST' }, title, availability: 'AVAILABLE', durationSeconds: 28800 });
      if (!('parent' in query)) return { entries: [{ resource: { kind: 'series', identity: 'SERIES', intent: 'COLLECTION' }, title: 'Sumo series', availability: 'AVAILABLE' }] };
      // The second page waits for the test.
      if (cursor === 'c1') return new Promise(resolve => { (window as any).nextPage = () => resolve({ entries: [slot('S3', 'Day 3')] }); });
      return { entries: [slot('S1', 'Day 1'), slot('S2', 'Day 2')], cursor: 'c1' };
    };
  });
  // The listings and Browse episodes are the catalog's from the start: a
  // catalog that changed after boot would reload the first listing, as
  // Android's load, whenever the page was next drawn (#2069).
  await boot(page, [saved], true, `t.pages = window.pages; t.children = [{ kind: 'series', intent: 'COLLECTION', label: 'Browse episodes', heading: 'Episodes from' }]`);
  const find = section(page, 'Find streams'), configured = section(page, 'Configured streams');
  const lengthCalls = () => page.evaluate(() => (window as any).t.lengthCalls.map((call: any) => ({ identities: call.identities, aborted: call.aborted })));
  // The latest request is answered; requests are numbered from `seen`.
  const answer = (found: [string, number][]) => page.evaluate(found => (window as any).t.lengthCalls.at(-1).resolve(found), found);
  let seen = 0;
  const since = async () => (await lengthCalls()).slice(seen);
  const asked = async (expected: unknown[]) => { await expect.poll(since).toEqual(expected); seen += expected.length; };
  const savedLengths = async () => (await setup(page)).providers[1].streams.map(stream => [stream.title, stream.replayLengthSeconds ?? null]);
  // The configured broadcast is asked once the first listing has loaded; reloading
  // that listing, a catalog call, stops it, and it is asked again after it.
  await expect.poll(lengthCalls).toEqual([{ identities: ['sumo/S1'], aborted: false }]);
  await find.getByRole('tab', { name: 'Following' }).click();
  await expect(rows(page)).toHaveText(['Sumo series']);
  await asked([{ identities: ['sumo/S1'], aborted: true }, { identities: ['sumo/S1'], aborted: false }]);
  await answer([]);
  // Browse episodes: the listed broadcasts are asked; the next page's catalog call stops the request first.
  await find.getByRole('button', { name: 'Browse Sumo series', exact: true }).click();
  await expect(find.getByRole('heading', { name: 'Episodes from Sumo series', exact: true })).toBeVisible();
  await asked([{ identities: ['sumo/S1', 'sumo/S2'], aborted: true }]);
  await page.evaluate(() => (window as any).nextPage());
  await expect(rows(page)).toHaveText(['Day 1', 'Day 2', 'Day 3']);
  // Asked again after it, with the next page's broadcast.
  await asked([{ identities: ['sumo/S1', 'sumo/S2', 'sumo/S3'], aborted: false }]);
  await answer([['sumo/S1', 5400], ['sumo/S3', 60]]);
  const details = find.locator('.catalog-row small');
  await expect(details.nth(0)).toContainText('1h 30m');
  await expect(details.nth(1)).toContainText('8h');
  await expect(details.nth(2)).toContainText('1m');
  // The configured broadcast saves its real length in the background and
  // shows it; the listing's read of it replaced its saved title (#1995).
  await expect.poll(savedLengths).toEqual([['Day 1', 5400]]);
  await expect(configured.locator('.configured-row', { hasText: 'Day 1' }).locator('small')).toContainText('1h 30m');
  // An added broadcast keeps its known real length; one without is asked once added.
  await find.getByRole('button', { name: 'Add Day 3', exact: true }).click();
  await expect.poll(savedLengths).toEqual([['Day 1', 5400], ['Day 3', 60]]);
  await find.getByRole('button', { name: 'Add Day 2', exact: true }).click();
  await expect.poll(savedLengths).toEqual([['Day 1', 5400], ['Day 3', 60], ['Day 2', null]]);
  await asked([{ identities: ['sumo/S2'], aborted: false }]);
  await answer([]);
  // Refresh keeps a saved real length, and asks a missing one again.
  await t(page, `t.refreshed = { resource: { kind: 'slot', identity: 'sumo/S1', intent: 'BROADCAST' }, title: 'Day 1 renamed', availability: 'AVAILABLE', durationSeconds: 28800 }`);
  await configured.getByRole('button', { name: 'Refresh metadata for Day 1', exact: true }).click();
  await expect.poll(savedLengths).toEqual([['Day 1 renamed', 5400], ['Day 3', 60], ['Day 2', null]]);
  await t(page, `t.refreshed = { resource: { kind: 'slot', identity: 'sumo/S2', intent: 'BROADCAST' }, title: 'Day 2 renamed', availability: 'AVAILABLE', durationSeconds: 28800 }`);
  await configured.getByRole('button', { name: 'Refresh metadata for Day 2', exact: true }).click();
  await expect.poll(savedLengths).toEqual([['Day 1 renamed', 5400], ['Day 3', 60], ['Day 2 renamed', null]]);
  await asked([{ identities: ['sumo/S2'], aborted: false }]);
  await answer([['sumo/S2', 3600]]);
  await expect.poll(savedLengths).toEqual([['Day 1 renamed', 5400], ['Day 3', 60], ['Day 2 renamed', 3600]]);
  await expect(configured.locator('.configured-row', { hasText: 'Day 2 renamed' }).locator('small')).toContainText('1h');
  // The saved lengths are read from the stored setup (savedLengths), and the added broadcast shows its own.
  await expect(configured.locator('.configured-row', { hasText: 'Day 3' }).locator('small')).toContainText('1m');
});

test('a listed broadcast\'s start from its times is saved as its scheduled start, on Add and by a listing (#2028)', async ({ page }) => {
  const slot = (id: string) => ({ kind: 'slot', identity: 'sumo/' + id, intent: 'BROADCAST' });
  // Two days' slots, well after now, so no row reads "Scheduled now".
  const start = Date.UTC(2030, 0, 15, 9), day = 86_400_000, span = 9_000_000;
  await boot(page, [{ id: '12345678-1234-4234-8234-123456789012', title: 'Day 1', resource: slot('S1'), availability: 'UNKNOWN', durationSeconds: 9000 }]);
  const find = section(page, 'Find streams'), configured = section(page, 'Configured streams');
  const starts = async () => (await setup(page)).providers[1].streams.map(stream => [stream.title, stream.scheduledStartMs ?? null]);
  expect(await starts()).toEqual([['Day 1', null]]);
  await t(page, `t.pages = () => ({ entries: ['S1', 'S2'].map((id, index) => ({ resource: { kind: 'slot', identity: 'sumo/' + id, intent: 'BROADCAST' },
    title: 'Day ' + (index + 1), availability: 'UNKNOWN', durationSeconds: 9000,
    broadcastTimes: { startEpochMs: ${start} + index * ${day}, endEpochMs: ${start + span} + index * ${day} } })) })`);
  await find.getByRole('tab', { name: 'Following' }).click();
  await expect(rows(page)).toHaveText(['Day 1', 'Day 2']);
  // The listing's read gives the saved broadcast its slot's start.
  await expect.poll(starts).toEqual([['Day 1', start]]);
  await expect(configured.locator('.configured-row', { hasText: 'Day 1' }).locator('small')).toContainText('Specific broadcast · Availability unknown · Scheduled ');
  // Add saves the slot's start; the listed rows still show their times, not a scheduled start.
  await find.getByRole('button', { name: 'Add Day 2', exact: true }).click();
  await expect.poll(starts).toEqual([['Day 1', start], ['Day 2', start + day]]);
  await expect(configured.locator('.configured-row', { hasText: 'Day 2' }).locator('small')).toContainText(' · Scheduled ');
  await expect(find.locator('.catalog-row small')).toHaveCount(2);
  for (const details of await find.locator('.catalog-row small').allTextContents()) expect(details).not.toContain('Scheduled');
});

test('Retry catalog after a Refresh that lost access reloads the listing instead of refreshing again, as Android\'s clearDiscovery', async ({ page }) => {
  await boot(page, [{ id: '12345678-1234-4234-8234-123456789013', title: 'Saved video', resource: { kind: 'video', identity: '9', intent: 'VIDEO' }, availability: 'UNKNOWN' }]);
  const configured = section(page, 'Configured streams'), find = section(page, 'Find streams');
  await expect(rows(page)).toHaveText(['Followed sample']);
  // Lost access clears discovery, and with it the refresh a Retry would repeat.
  await t(page, 't.fail = new t.AppCatalogError("ACCESS_REQUIRED")');
  await configured.getByRole('button', { name: 'Refresh metadata for Saved video', exact: true }).click();
  await expect(find.locator('.snackbar')).toContainText('Catalog account access is required. Your configured streams are retained.');
  await expect(rows(page)).toHaveCount(0);
  await t(page, 't.fail = undefined');
  const from = (await calls(page)).length;
  await find.getByRole('button', { name: 'Retry catalog', exact: true }).click();
  await expect(rows(page)).toHaveText(['Followed sample']);
  expect(await callsSince(page, from)).toEqual([[{ collection: 'following' }, null]]);
  expect((await calls(page)).filter(call => 'refresh' in call)).toEqual([{ refresh: '9' }]);
  await expect(configured.locator('.configured-row', { hasText: 'Saved video' })).toHaveCount(1);
});

test('Android\'s provider labels: Delete…, Remove stream?, help, first route, Add route menu and missing routes', async ({ page }) => {
  await boot(page, [{ id: '12345678-1234-4234-8234-123456789013', title: 'Saved video', resource: { kind: 'video', identity: '9', intent: 'VIDEO' }, availability: 'UNKNOWN' }]);
  const configured = section(page, 'Configured streams');
  await configured.getByRole('button', { name: 'Remove Saved video', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Remove stream?', exact: true })).toBeVisible();
  await expect(dialog).toContainText('Remove “Saved video” from your configured streams?');
  await page.getByRole('button', { name: 'Confirm remove Saved video', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(configured.getByText('No configured streams. Add an item below to show it on your selection page.', { exact: true })).toBeVisible();
  await configured.getByRole('button', { name: 'Info about Configured streams', exact: true }).click();
  await expect(dialog).toContainText('Add items to your selection page. Changes stay in Tachiai and do not change provider favorites.');
  await expect(dialog).toContainText('Up to 32 streams can be configured.');
  await expect(dialog).toContainText('Connect Twitch account in Providers for Following');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  // Add link, with its icon, only where links are looked up; it shows the found item's details.
  const add = configured.getByRole('button', { name: 'Add link', exact: true });
  await expect(add.locator('svg')).toHaveCount(1);
  await add.click();
  await page.getByRole('textbox', { name: 'Provider URL or channel', exact: true }).fill('https://www.twitch.tv/videos/9');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog).toContainText('On-demand video · Available · 1h 2m');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await t(page, 't.lookup = false; t.changed()');
  await expect(add).toHaveCount(0);
  // Add route: System network first, then saved routes, without those added.
  await page.evaluate(async () => {
    const { AppConfigStore } = await import('/harness/src/app-config.ts');
    await new AppConfigStore().changeConfig(config => { config.providers[1].routes = ['system', '11111111-2222-4333-8444-555555555555']; return config; });
  });
  await expect(page.locator('.row-copy', { hasText: '2. Saved route unavailable' }).locator('.route-missing')).toHaveText('Profile unavailable · remove or restore it');
  await page.getByRole('button', { name: 'Add Twitch route', exact: true }).click();
  await expect(page.locator('.app-menu:visible [role="menuitem"]')).toHaveText(['Setup / import routes']);
  await page.getByRole('button', { name: 'Remove route: System network', exact: true }).click();
  await page.getByRole('button', { name: 'Add Twitch route', exact: true }).click();
  await expect(page.locator('.app-menu:visible [role="menuitem"]')).toHaveText(['System network', 'Setup / import routes']);
  await page.locator('#app-title').click();
  // Providers: the first route only, Delete… and Android's help.
  await page.getByRole('button', { name: 'Add Twitch route', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add route: System network', exact: true }).click();
  await expect.poll(async () => (await setup(page)).providers[1].routes.length).toBe(2);
  await page.getByRole('button', { name: 'Back to providers', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Configure Twitch', exact: true }).locator('small')).toHaveText('Saved route unavailable');
  await page.getByRole('button', { name: 'Provider actions: Twitch', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Delete…', exact: true })).toBeVisible();
  await page.locator('#app-help').click();
  await expect(dialog).toContainText('Drag its handle to change the saved order, or use the handle\'s menu to move it earlier or later.');
});

test('Routes: Proton and Windscribe setup with their steps, Android\'s status lines and the limit reported on save', async ({ page }) => {
  await page.getByRole('button', { name: 'Routes', exact: true }).click();
  await page.locator('#app-help').click();
  await expect(page.getByRole('dialog')).toContainText('Import and save WireGuard or HTTP CONNECT proxy or SOCKS5 proxy or OpenVPN or OpenConnect route configurations, then assign one in Providers.');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Set up Proton' })).toHaveCount(0);
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Set up Proton', exact: true }).click();
  expect((await popup).url()).toBe('https://account.protonvpn.com/downloads');
  for (const [name, text] of [['Proton setup', '2. Downloads → WireGuard configuration'], ['Windscribe setup', 'Paid Windscribe account required']]) {
    await page.getByRole('button', { name: 'Info about ' + name, exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText(text);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
  }
  const save = async (name: string, port: number) => {
    await page.locator('input[type=file]').setInputFiles({ name: 'proxy.txt', mimeType: 'text/plain', buffer: Buffer.from(`socks5://proxy.example:${port}`) });
    await expect(page.getByText('Review before saving. No connection was started.', { exact: true })).toBeVisible();
    await page.getByRole('textbox', { name: 'Route name', exact: true }).fill(name);
    await page.getByRole('button', { name: 'Save route', exact: true }).click();
  };
  await page.locator('input[type=file]').setInputFiles({ name: 'proxy.txt', mimeType: 'text/plain', buffer: Buffer.from('socks5://proxy.example:1080') });
  await page.getByRole('button', { name: 'Info about Saving a route', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Saved locally with encryption, excluded from backups.');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Discard import', exact: true }).click();
  for (let index = 0; index < 8; index++) {
    await save('Proxy ' + index, 1000 + index);
    await expect(page.getByText('Connection saved locally. It is not connected or tested.', { exact: true })).toBeVisible();
  }
  // A ninth import is allowed; saving it reports the limit.
  await expect(page.getByRole('button', { name: 'Import file (fallback)', exact: true })).toBeEnabled();
  await save('Proxy 8', 2000);
  await expect(page.getByText('Could not save. Storage may be unavailable or full (8 profiles / 8 KiB total). Nothing was replaced.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Discard import', exact: true }).click();
  await page.getByRole('button', { name: 'Delete Proxy 0', exact: true }).click();
  await expect(page.getByRole('dialog').locator('.dialog-actions button')).toHaveText(['Cancel', 'Delete']);
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('Local connection deleted.', { exact: true })).toBeVisible();
});

test('Twitch catalog rows carry Android\'s availability and length from the approved Helix reads', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { TwitchAppCatalog } = await import('/harness/src/twitch-app-catalog.ts');
    const { admittedTwitchAppApi } = await import('/harness/src/twitch-app-account.ts');
    const sent: string[] = [], reset = Math.floor(Date.now() / 1000) + 600;
    const account = { request: async (raw: string) => {
      const url = new URL(raw); sent.push(url.pathname + url.search);
      // Following is read whole and sorted (#1178): live first, then by name without case.
      // A live followed channel not among the follows read is listed from its stream (#1190).
      if (url.pathname === '/helix/channels/followed') return Response.json(url.searchParams.get('after') === 'p2' ?
        { data: [{ broadcaster_id: '3', broadcaster_login: 'three', broadcaster_name: 'alpha' }], pagination: {} } :
        { data: [{ broadcaster_id: '1', broadcaster_login: 'one', broadcaster_name: 'One' },
          { broadcaster_id: '2', broadcaster_login: 'two', broadcaster_name: 'Two' }], pagination: { cursor: 'p2' } });
      if (url.pathname === '/helix/streams/followed') return Response.json({ data: [{ id: '93', user_id: '3', user_login: 'three', user_name: 'alpha', type: 'live' },
        { id: '98', user_id: '8', user_login: 'eight', user_name: 'Eight', type: 'live' }], pagination: {} });
      if (url.pathname === '/helix/streams' && url.searchParams.has('user_id')) return Response.json({ data: url.searchParams.getAll('user_id').filter(id => id === '1')
        .map(id => ({ id: '9' + id, user_id: id, user_login: 'one', user_name: 'One', type: 'live' })), pagination: {} });
      if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '93', user_id: '3', user_login: 'three', user_name: 'Three', type: 'live' }] });
      if (url.pathname === '/helix/search/channels') return Response.json({ data: [{ id: '4', broadcaster_login: 'four', display_name: 'Four', is_live: false }] });
      if (url.pathname === '/helix/users') return Response.json({ data: url.searchParams.get('id') === '404' ? [] : [{ id: '2', login: 'two', display_name: 'Two' }] });
      if (url.pathname === '/helix/videos' && url.searchParams.get('id') === '404') return Response.json({ data: [] });
      if (url.pathname === '/helix/videos' && url.searchParams.get('id') === '429') return new Response('', { status: 429, headers: { 'Ratelimit-Reset': String(reset) } });
      return Response.json({ data: [{ id: '9', user_id: '2', title: 'Nine', type: 'archive', duration: '1h2m3s' }] });
    } };
    const catalog = new TwitchAppCatalog(account), signal = new AbortController().signal;
    const shape = (entries: Array<{ title: string; availability: string; durationSeconds?: number }>) => entries.map(entry => [entry.title, entry.availability, entry.durationSeconds ?? null]);
    const following = shape((await catalog.browse({ collection: 'following' }, '12345', undefined, signal)).entries);
    const followingSent = sent.splice(0);
    let limited: unknown;
    try { await catalog.refresh({ kind: 'video', identity: '429', intent: 'VIDEO' }, signal); } catch (error) { limited = { name: (error as Error).name, failure: (error as { failure: string }).failure, reset: (error as { retryAtMs: number }).retryAtMs === reset * 1000 }; }
    const admit = (query: string) => admittedTwitchAppApi(new URL('https://api.twitch.tv/helix/streams?' + query), 'GET');
    return { following, followingSent,
      live: shape((await catalog.browse({ collection: 'live' }, '12345', undefined, signal)).entries),
      search: shape((await catalog.browse({ search: 'four' }, '12345', undefined, signal)).entries),
      videos: shape((await catalog.browse({ parent: { kind: 'broadcaster', identity: '2', intent: 'CHANNEL' } }, '12345', undefined, signal)).entries),
      lookup: shape([await catalog.lookup('2', signal), await catalog.lookup('https://www.twitch.tv/videos/9', signal)]),
      gone: [await catalog.refresh({ kind: 'broadcaster', identity: '404', intent: 'CHANNEL' }, signal), await catalog.refresh({ kind: 'video', identity: '404', intent: 'VIDEO' }, signal)]
        .map(entry => [entry.title, entry.availability]),
      limited,
      admitted: await Promise.all([admit('user_id=1&user_id=2&first=20'), admit(Array.from({ length: 100 }, (_, i) => 'user_id=' + (i + 1)).join('&') + '&first=20'),
        admit(Array.from({ length: 101 }, (_, i) => 'user_id=' + (i + 1)).join('&') + '&first=20'), admit('user_id=1&user_id=1&first=20'),
        admit('user_id=1&user_id=2&first=20&first=20'), admit('user_id=1&user_id=2&first=100')]) };
  });
  expect(result).toEqual({
    following: [['alpha', 'LIVE', null], ['Eight', 'LIVE', null], ['One', 'OFFLINE', null], ['Two', 'OFFLINE', null]],
    followingSent: ['/helix/channels/followed?user_id=12345&first=100', '/helix/channels/followed?user_id=12345&first=100&after=p2',
      '/helix/streams/followed?user_id=12345&first=100'],
    live: [['Three', 'LIVE', null]], search: [['Four', 'OFFLINE', null]], videos: [['Nine', 'AVAILABLE', 3723]],
    lookup: [['Two', 'OFFLINE', null], ['Nine', 'AVAILABLE', 3723]], gone: [['Unavailable Twitch channel 404', 'UNAVAILABLE'], ['Unavailable Twitch video 404', 'UNAVAILABLE']],
    limited: { name: 'AppCatalogError', failure: 'RATE_LIMITED', reset: true },
    admitted: [true, true, false, false, false, false] });
});

test('Twitch catalog retries a 503 once and follows each continuation once, as Android does', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { TwitchAppCatalog } = await import('/harness/src/twitch-app-catalog.ts');
    let unavailable = 0;
    const account = { request: async (raw: string) => {
      const url = new URL(raw);
      if (url.pathname === '/helix/videos' && url.searchParams.get('id') === '503')
        return unavailable++ < 1 ? new Response('', { status: 503 }) : Response.json({ data: [{ id: '503', user_id: '2', title: 'Retried', type: 'archive', duration: '45s' }] });
      if (url.pathname === '/helix/videos' && url.searchParams.get('id') === '504') return new Response('', { status: 503 });
      return Response.json({ data: [{ id: '4', broadcaster_login: 'four', display_name: 'Four', is_live: false }], pagination: { cursor: 'same' } });
    } };
    const catalog = new TwitchAppCatalog(account), signal = new AbortController().signal;
    const failure = async (work: () => Promise<unknown>) => { try { await work(); return 'listed'; } catch (error) { return (error as { failure?: string }).failure ?? 'refused'; } };
    const retried = await catalog.refresh({ kind: 'video', identity: '503', intent: 'VIDEO' }, signal);
    const first = await catalog.browse({ search: ' four ' }, undefined, undefined, signal);
    return {
      retried: [retried.title, retried.durationSeconds, unavailable],
      twice: await failure(() => catalog.refresh({ kind: 'video', identity: '504', intent: 'VIDEO' }, signal)),
      // A continuation is a handle in place of Twitch's cursor, as on Android (#1552).
      first: [first.entries.map(entry => entry.title), typeof first.cursor === 'string' && first.cursor !== 'same'],
      repeated: await failure(() => catalog.browse({ search: 'four' }, undefined, first.cursor, signal)),
      used: await failure(() => catalog.browse({ search: 'four' }, undefined, first.cursor, signal)),
      unknown: await failure(() => catalog.browse({ search: 'four' }, undefined, 'never-listed', signal)),
      otherListing: await failure(async () => {
        const { cursor } = await catalog.browse({ search: 'four' }, undefined, undefined, signal);
        return catalog.browse({ collection: 'live' }, undefined, cursor, signal);
      }),
      search: await failure(() => catalog.browse({ search: 'four​' }, undefined, undefined, signal)),
    };
  });
  expect(result).toEqual({ retried: ['Retried', 45, 2], twice: 'TEMPORARY', first: [['Four'], true], repeated: 'TEMPORARY',
    used: 'INVALID_INPUT', unknown: 'INVALID_INPUT', otherListing: 'INVALID_INPUT', search: 'INVALID_INPUT' });
});

test('saved streams keep a known scheduled start and length within Android\'s bounds', async ({ page }) => {
  const checks = await page.evaluate(async () => {
    const { AppConfigStore, defaultAppConfig } = await import('/harness/src/app-config.ts'), store = new AppConfigStore();
    const with_ = async (fields: Record<string, unknown>) => {
      try {
        const id = crypto.randomUUID(), twitch = (await defaultAppConfig()).providers[1].id, saved = await store.change(edit => edit.addStream(twitch,
          { title: 'Owned video', resource: { kind: 'video', identity: id, intent: 'VIDEO' }, availability: 'AVAILABLE', ...fields } as any));
        return saved.providers[1].streams.find(stream => stream.resource.identity === id);
      } catch { return 'refused'; }
    };
    const results = [];
    for (const fields of [{ durationSeconds: 90, scheduledStartMs: 1800000000000 }, { durationSeconds: 0 }, { durationSeconds: 604801 },
      { scheduledStartMs: -1 }, { scheduledStartMs: 1.5 }]) results.push(await with_(fields));
    return results.map(value => value === 'refused' ? value : 'kept');
  });
  expect(checks).toEqual(['kept', 'refused', 'refused', 'refused', 'refused']);
});

test('provider reads are kept in the provider-data store beside the setup; an unreadable store loads as empty (#1995)', async ({ page }) => {
  await boot(page, [{ id: '12345678-1234-4234-8234-123456789012', title: 'Saved found', resource: { kind: 'broadcaster', identity: '3', intent: 'CHANNEL' }, availability: 'UNKNOWN' }]);
  const find = section(page, 'Find streams'), configured = section(page, 'Configured streams');
  await expect(find.locator('.catalog-row strong')).toHaveText(['Followed sample']);
  const document = () => page.evaluate(() => new Promise<unknown>(resolve => {
    const open = indexedDB.open('tachiai-app-public', 1); open.onsuccess = () => {
      const db = open.result, read = db.transaction('setup').objectStore('setup').get('provider-data');
      read.onsuccess = () => { db.close(); resolve(read.result); };
    };
  }));
  // The listing went through the store's merge: a model document.
  await expect.poll(document).toEqual(expect.stringContaining('"tachiai-provider-data"'));
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('tachiai-app-public', 1); open.onsuccess = () => {
      const db = open.result, tx = db.transaction('setup', 'readwrite'); tx.objectStore('setup').put('not a document', 'provider-data');
      tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(Error('Owned write failed'));
    };
  }));
  const before = Date.now();
  await find.getByRole('searchbox', { name: 'Search streams', exact: true }).fill('found');
  await page.keyboard.press('Enter');
  await expect(find.getByRole('heading', { name: 'Search results', exact: true })).toBeVisible();
  // The configured row on screen takes the search's read, which is saved.
  await expect(configured.getByRole('button', { name: 'Browse videos for Found channel', exact: true }).locator('small')).toHaveText('Browse videos › · Offline');
  const instance = (await setup(page)).providers[1].id;
  expect((await setup(page)).providers[1].streams).toEqual([{ id: '12345678-1234-4234-8234-123456789012', title: 'Found channel',
    resource: { kind: 'broadcaster', identity: '3', intent: 'CHANNEL' }, availability: 'OFFLINE' }]);
  // The unreadable store was replaced by one holding only the search's read.
  const records = await page.evaluate(async () => {
    const model = await (await import('/harness/src/app-model-loader.ts')).loadAppModel();
    const read = await new Promise<string>(resolve => {
      const open = indexedDB.open('tachiai-app-public', 1); open.onsuccess = () => {
        const db = open.result, value = db.transaction('setup').objectStore('setup').get('provider-data');
        value.onsuccess = () => { db.close(); resolve(value.result); };
      };
    });
    const store = model.providerDataFromJson(read);
    try { return model.providerDataRecords(store); } finally { store.free(); }
  });
  expect(records).toHaveLength(1);
  const [record] = records;
  expect(record).toMatchObject({ instance, resource: { kind: 'broadcaster', identity: '3', intent: { kind: 'channel' } },
    title: { kind: 'present', value: 'Found channel' }, availability: { kind: 'present', value: 'offline' },
    scheduledStartMs: { kind: 'neverRead' }, durationSeconds: { kind: 'neverRead' }, replayLengthSeconds: { kind: 'neverRead' } });
  expect((record.title as { readAtMs: number }).readAtMs).toBeGreaterThanOrEqual(before);
});
