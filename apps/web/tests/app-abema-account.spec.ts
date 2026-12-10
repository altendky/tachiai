import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN } from './app-origin';

// The desktop app's ABEMA account section (#882) against a stand-in for the
// desktop account bridge. Labels, states and help are Android's
// (AbemaAccountConnectionScreen.kt). No provider is reached.
const origin = APP_ORIGIN;
const ABEMA = '00000000-0000-0000-0000-000000000001';
type State = Record<string, unknown>;
const idle = { status: 'MISSING', progress: 'IDLE', busy: false, connected: false, saved: false, expired: false, canForget: true, canCancel: false,
  myList: 'AUTHORIZATION_REQUIRED', history: 'AUTHORIZATION_REQUIRED', canContinue: false, returns: 0 };

// `provider`: synthetic answers in place of the provider's, routed before the page opens.
async function open(page: Page, desktop = true, initial: State = idle, hold = false, provider?: (page: Page) => Promise<void>) {
  await page.addInitScript(({ desktop, initial, hold }) => {
    const calls: string[] = [];
    let state: Record<string, unknown> = initial, listener: (() => void) | undefined;
    // My List and History pages main would send, by cursor (null for the first page).
    const lists: Record<string, unknown> = {}, histories: Record<string, unknown> = {};
    // While held, main has not answered the actions asked of it yet.
    let held: (() => void)[] | undefined = hold ? [] : undefined;
    // History pages main has not answered yet, by cursor, until let through.
    const pending: Record<string, Promise<void>> = {}, answer: Record<string, () => void> = {};
    const call = (name: string) => async (id: unknown) => {
      calls.push(`${name} ${id}`);
      if (held) await new Promise<void>(resolve => held!.push(resolve));
      return { ok: true };
    };
    (globalThis as { abema?: unknown }).abema = { calls, lists, histories, set: (next: Record<string, unknown>) => { state = next; listener?.(); },
      hold: () => { held ??= []; }, release: () => { const waiting = held ?? []; held = undefined; for (const resolve of waiting) resolve(); },
      holdHistory: (cursor: string) => { pending[cursor] = new Promise(resolve => { answer[cursor] = resolve; }); },
      releaseHistory: (cursor: string) => { delete pending[cursor]; answer[cursor]?.(); } };
    if (desktop) (globalThis as { tachiaiDesktop?: unknown }).tachiaiDesktop = { abemaAccount: {
      status: async () => state, load: call('load'), connect: call('connect'), signInAgain: call('signInAgain'), cancel: call('cancel'), finish: call('finish'),
      check: call('check'), forget: call('forget'), remove: call('remove'), foreground: call('foreground'),
      subscribe: (next: () => void) => { listener = next; return () => {}; },
      myList: async (id: unknown, cursor: unknown) => { calls.push(`myList ${id} ${cursor}`); return lists[String(cursor)] ?? { ok: false, failure: 'TEMPORARY', retryAtMs: null }; },
      history: async (id: unknown, cursor: unknown) => {
        calls.push(`history ${id} ${cursor}`); await pending[String(cursor)];
        return histories[String(cursor)] ?? { ok: false, failure: 'TEMPORARY', retryAtMs: null };
      },
    } };
  }, { desktop, initial, hold });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await provider?.(page);
  await page.goto(`app.html#provider/${ABEMA}`);
}
const calls = (page: Page) => page.evaluate(() => (globalThis as unknown as { abema: { calls: string[] } }).abema.calls);
const set = (page: Page, state: State) => page.evaluate(state => (globalThis as unknown as { abema: { set(value: unknown): void } }).abema.set(state), state);
const hold = (page: Page) => page.evaluate(() => (globalThis as unknown as { abema: { hold(): void } }).abema.hold());
const release = (page: Page) => page.evaluate(() => (globalThis as unknown as { abema: { release(): void } }).abema.release());
const holdHistory = (page: Page, cursor: string) =>
  page.evaluate(cursor => (globalThis as unknown as { abema: { holdHistory(cursor: string): void } }).abema.holdHistory(cursor), cursor);
const releaseHistory = (page: Page, cursor: string) =>
  page.evaluate(cursor => (globalThis as unknown as { abema: { releaseHistory(cursor: string): void } }).abema.releaseHistory(cursor), cursor);

test('desktop shows Android\'s ABEMA account section, checks the saved account on opening and offers its actions', async ({ page }) => {
  await open(page);
  const section = page.locator('.settings-section').filter({ has: page.getByRole('heading', { name: 'ABEMA account', exact: true }) });
  const status = section.locator('span[role=status]');
  await expect(status).toHaveText('Not connected');
  await expect.poll(() => calls(page)).toEqual([`load ${ABEMA}`]);
  await section.getByRole('button', { name: 'Connect by email', exact: true }).click();
  await expect.poll(() => calls(page)).toEqual([`load ${ABEMA}`, `connect ${ABEMA}`]);
  await set(page, { ...idle, progress: 'WAITING_APPROVAL', canCancel: true });
  await expect(status).toHaveText('Sign-in in progress');
  await section.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect((await calls(page)).at(-1)).toBe(`cancel ${ABEMA}`);
  await set(page, { ...idle, progress: 'CHECKING', busy: true, canCancel: true });
  await expect(status).toHaveText('Checking…');
  await set(page, { ...idle, status: 'CONNECTED', connected: true, saved: true });
  await expect(status).toHaveText('Connected');
  await expect(section.getByRole('button', { name: 'Open account', exact: true })).toBeEnabled();
  await section.getByRole('button', { name: 'Info about ABEMA account', exact: true }).click();
  await expect(page.getByText('Connect your existing account using ABEMA’s email sign-in. Enter your email address and emailed code only on ABEMA’s pages.', { exact: true })).toBeVisible();
  await expect(page.getByText('ABEMA account validated for this instance.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  // Android's heading: the actions menu, then Info.
  expect(await section.locator('.section-heading > button, .section-heading > .menu-anchor > button.icon-button')
    .evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')))).toEqual(['ABEMA account actions', 'Info about ABEMA account']);
  await section.getByRole('button', { name: 'ABEMA account actions', exact: true }).click();
  await expect(page.getByRole('menuitem')).toHaveText(['Sign in again', 'Check connection', 'Forget account…']);
  await page.getByRole('menuitem', { name: 'Check connection', exact: true }).click();
  await section.getByRole('button', { name: 'ABEMA account actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Sign in again', exact: true }).click();
  await section.getByRole('button', { name: 'ABEMA account actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Forget account…', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Forget ABEMA account?', exact: true })).toBeVisible();
  await expect(page.getByText('Disconnect this provider’s saved account access? Configured streams, routes and the browser login are kept.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Forget account', exact: true }).click();
  expect((await calls(page)).slice(-3)).toEqual([`check ${ABEMA}`, `signInAgain ${ABEMA}`, `forget ${ABEMA}`]);
  for (const [state, text] of [[{ ...idle, status: 'RECONNECT_REQUIRED', saved: true, expired: true }, 'Reconnect needed'],
    [{ ...idle, status: 'NOT_VERIFIED' }, 'Not verified'], [{ ...idle, status: 'STORAGE_FAILED' }, 'Storage unavailable'],
    [{ ...idle, progress: 'FORGETTING', busy: true }, 'Forgetting…']] as const) {
    await set(page, state);
    await expect(status).toHaveText(text);
  }
});

test('desktop shows an account action at once and offers no action while main is busy, as Android does', async ({ page }) => {
  await open(page, true, idle, true);
  const section = page.locator('.settings-section').filter({ has: page.getByRole('heading', { name: 'ABEMA account', exact: true }) });
  const status = section.locator('span[role=status]'), connect = section.getByRole('button', { name: 'Connect by email', exact: true });
  // The check made on opening is Reading… from the moment it is asked for,
  // before main answers; Connect by email waits for it.
  await expect.poll(() => calls(page)).toEqual([`load ${ABEMA}`]);
  await expect(status).toHaveText('Reading…');
  await expect(connect).toBeDisabled();
  await expect(section.getByRole('button', { name: 'ABEMA account actions', exact: true })).toBeEnabled();
  await release(page);
  await expect(status).toHaveText('Not connected');
  await expect(connect).toBeEnabled();
  // A check main reports keeps it unavailable too.
  for (const [state, text] of [[{ ...idle, progress: 'READING', busy: true }, 'Reading…'], [{ ...idle, progress: 'CHECKING', busy: true }, 'Checking…']] as const) {
    await set(page, state);
    await expect(status).toHaveText(text);
    await expect(connect).toBeDisabled();
  }
  await set(page, idle);
  await expect(connect).toBeEnabled();
  // Connect by email answers at once with Opening sign-in…, and cannot be
  // asked for again while main has not answered, whatever main last reported.
  await hold(page);
  await connect.click();
  await expect(status).toHaveText('Opening sign-in…');
  await expect(connect).toBeDisabled();
  await set(page, idle);
  await expect(status).toHaveText('Opening sign-in…');
  await expect(connect).toBeDisabled();
  expect((await calls(page)).filter(call => call.startsWith('connect'))).toEqual([`connect ${ABEMA}`]);
  // Main's state then shows: here the sign-in window is open.
  await set(page, { ...idle, progress: 'WAITING_APPROVAL', canCancel: true });
  await release(page);
  await expect(status).toHaveText('Sign-in in progress');
  await expect(section.getByRole('button', { name: 'Cancel', exact: true })).toBeEnabled();
  // An action main refused shows main's state again.
  await set(page, idle);
  await hold(page);
  await section.getByRole('button', { name: 'ABEMA account actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Check connection', exact: true }).click();
  await expect(status).toHaveText('Checking…');
  await expect(connect).toBeDisabled();
  await release(page);
  await expect(status).toHaveText('Not connected');
  await expect(connect).toBeEnabled();
});

test('while the check made on opening renews the saved grant, provider details show Android\'s lines from before the account section opens', async ({ page }) => {
  await open(page);
  const section = page.locator('.settings-section').filter({ has: page.getByRole('heading', { name: 'ABEMA account', exact: true }) });
  await expect(section.locator('span[role=status]')).toHaveText('Not connected');
  await set(page, { ...idle, status: 'UNVERIFIED', saved: true, expired: true, progress: 'RENEWING', busy: true });
  await expect(page.getByText('Account actions will be available after the connection check.', { exact: true })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Renewing the remembered ABEMA account…' })).toBeVisible();
  await expect(section).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Configured streams', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Find streams', exact: true })).toHaveCount(0);
  // The check goes on in the section once the renewal has ended.
  await set(page, { ...idle, status: 'UNVERIFIED', saved: true, progress: 'READING', busy: true });
  await expect(section.locator('span[role=status]')).toHaveText('Reading…');
  await expect(page.getByRole('heading', { name: 'Configured streams', exact: true })).toBeVisible();
});

test('desktop pauses the account while the page is hidden or a sign-in window covers it, and checks it again on each return, as Android does', async ({ page }) => {
  await open(page);
  const section = page.locator('.settings-section').filter({ has: page.getByRole('heading', { name: 'ABEMA account', exact: true }) });
  const status = section.locator('span[role=status]');
  await expect.poll(() => calls(page)).toEqual([`load ${ABEMA}`]);
  // The app's foreground signal (app-lifecycle.ts) reaches main.
  const visibility = (state: 'hidden' | 'visible') => page.evaluate(state => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await visibility('hidden');
  await expect.poll(() => calls(page)).toEqual([`load ${ABEMA}`, 'foreground false']);
  await set(page, { ...idle, status: 'PAUSED' });
  await expect(status).toHaveText('Paused');
  await visibility('visible');
  await expect.poll(() => calls(page)).toEqual([`load ${ABEMA}`, 'foreground false', 'foreground true']);
  // Main counts the return; the shown section checks again.
  await set(page, { ...idle, returns: 1 });
  await expect.poll(() => calls(page)).toEqual([`load ${ABEMA}`, 'foreground false', 'foreground true', `load ${ABEMA}`]);
  // A sign-in window covers the app: Paused, with Cancel offered (#1249).
  await set(page, { ...idle, status: 'PAUSED', canCancel: true, returns: 1 });
  await expect(status).toHaveText('Paused');
  await expect(section.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  // It returned with a grant, which main verifies: no other check.
  await set(page, { ...idle, progress: 'CHECKING', busy: true, canCancel: true, returns: 2 });
  await expect(status).toHaveText('Checking…');
  await set(page, { ...idle, status: 'CONNECTED', connected: true, saved: true, returns: 2 });
  await expect(status).toHaveText('Connected');
  // It returned without a grant: the sign-in ended and the account is checked again.
  await set(page, { ...idle, status: 'PAUSED', saved: true, canCancel: true, returns: 2 });
  await set(page, { ...idle, status: 'UNVERIFIED', saved: true, returns: 3 });
  await expect.poll(() => calls(page)).toEqual([`load ${ABEMA}`, 'foreground false', 'foreground true', `load ${ABEMA}`, `load ${ABEMA}`]);
});

test('when main offers it, desktop shows Android\'s Finish connection dialog with its text, buttons and outcomes (#1249)', async ({ page }) => {
  await open(page);
  await expect.poll(() => calls(page)).toEqual([`load ${ABEMA}`]);
  const dialog = page.getByRole('dialog');
  // A sign-in whose verification the background interrupted.
  const offered = { ...idle, status: 'UNVERIFIED', saved: true, canCancel: true, canContinue: true, returns: 1 };
  await set(page, offered);
  await expect(dialog.getByRole('heading', { name: 'ABEMA sign-in', exact: true })).toBeVisible();
  await expect(dialog.locator('p')).toHaveCount(2);
  await expect(dialog.locator('p').last()).toHaveText('Enter your email address and code only on ABEMA’s page. Tachiai checks the account when you return.');
  await expect(dialog.locator('.dialog-actions button')).toHaveText(['Cancel', 'Finish connection']);
  // An offer does not start the section's own check.
  expect(await calls(page)).toEqual([`load ${ABEMA}`]);
  // Finish connection verifies the grant in main.
  await dialog.getByRole('button', { name: 'Finish connection', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await calls(page)).at(-1)).toBe(`finish ${ABEMA}`);
  await set(page, { ...offered, canContinue: false, progress: 'CHECKING', busy: true });
  await set(page, { ...idle, status: 'CONNECTED', connected: true, saved: true, returns: 1 });
  await expect(dialog).toBeHidden();
  // Cancel, or Back, ends the sign-in.
  await set(page, { ...offered, returns: 2 });
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.poll(async () => (await calls(page)).at(-1)).toBe(`cancel ${ABEMA}`);
  await set(page, { ...idle, status: 'UNVERIFIED', saved: true, returns: 2 });
  await set(page, { ...offered, returns: 2 });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await calls(page)).filter(call => call.startsWith('cancel')).length).toBe(2);
  // An offer that ends (its deadline) closes the dialog.
  await set(page, { ...idle, status: 'UNVERIFIED', saved: true, returns: 2 });
  await set(page, { ...offered, returns: 2 });
  await expect(dialog).toBeVisible();
  await set(page, { ...offered, canContinue: false, canCancel: false, returns: 2 });
  await expect(dialog).toBeHidden();
});

test('a browser without the desktop app keeps the unavailable placeholder', async ({ page }) => {
  await open(page, false);
  await expect(page.getByRole('button', { name: 'Connect by email', exact: true })).toBeDisabled();
  await expect(page.getByText('Account connection is not available yet.', { exact: true })).toBeVisible();
});

test('deleting an ABEMA provider on desktop removes its account in the desktop app', async ({ page }) => {
  await open(page);
  await expect.poll(() => calls(page)).toEqual([`load ${ABEMA}`]);
  await page.goto('app.html#providers');
  await page.getByRole('button', { name: /^Provider actions: ABEMA/ }).click();
  await page.getByRole('menuitem', { name: 'Delete…', exact: true }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect.poll(async () => (await calls(page)).at(-1)).toBe(`remove ${ABEMA}`);
});

// My List (#882) in Find streams, as Android's Manage streams presents it
// (StreamManagementScreen.kt, AbemaAccountCollectionsCatalog.kt).
const connected = { ...idle, status: 'CONNECTED', connected: true, saved: true, myList: 'AVAILABLE', history: 'AVAILABLE' };
const entry = (kind: string, identity: string, intent: string, title: string) => ({ resource: { kind, identity, intent }, title, availability: 'UNKNOWN' });
const NEXT = '11111111-2222-4333-8444-555555555555';
const lists = (page: Page, value: Record<string, unknown>) => page.evaluate(value => {
  Object.assign((globalThis as unknown as { abema: { lists: Record<string, unknown> } }).abema.lists, value);
}, value);
const findStreams = (page: Page) => page.locator('.settings-section').filter({ has: page.getByRole('heading', { name: 'Find streams', exact: true }) });

test('desktop adds the account\'s My List beside Channels; its entries page on as the end nears and are added as listed', async ({ page }) => {
  await open(page, true, connected);
  await lists(page, {
    null: { ok: true, entries: [entry('episode', 'ep-1', 'VIDEO', 'Saved episode'), entry('series', 'series-1', 'COLLECTION', 'Saved series')], cursor: NEXT },
    [NEXT]: { ok: true, entries: [entry('slot', 'sumo/slot-1', 'BROADCAST', 'Saved broadcast')], cursor: null },
  });
  const find = findStreams(page);
  await expect(find.getByRole('tab')).toHaveText(['Channels', 'Schedule', 'My List', 'History']);
  await expect(find.getByRole('tab', { name: 'My List', exact: true })).toHaveAttribute('aria-description', 'Available');
  // An available list keeps its icon's slot, hidden.
  await expect(find.getByRole('tab', { name: 'My List', exact: true }).locator('.tab-access')).toHaveCSS('opacity', '0');
  await find.getByRole('tab', { name: 'My List', exact: true }).click();
  await expect(find.getByRole('tab', { name: 'My List', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(find.locator('.settings-row strong')).toHaveText(['Saved episode', 'Saved series']);
  // The next page loads as the end of the listing nears (#1179).
  await find.locator('.settings-row strong').last().scrollIntoViewIfNeeded();
  await expect(find.locator('.settings-row strong')).toHaveText(['Saved episode', 'Saved series', 'Saved broadcast']);
  await expect(find.locator('.discovery-end')).toHaveText('No more items.');
  expect((await calls(page)).filter(call => call.startsWith('myList'))).toEqual([`myList ${ABEMA} null`, `myList ${ABEMA} ${NEXT}`]);
  // Added without a metadata request, as Android adds a browsed entry.
  await find.getByRole('button', { name: 'Add Saved episode', exact: true }).click();
  const configured = page.locator('.settings-section').filter({ has: page.getByRole('heading', { name: 'Configured streams', exact: true }) });
  await expect(configured.getByText('Saved episode', { exact: true })).toBeVisible();
  await expect(find.getByRole('button', { name: 'Add Saved episode', exact: true })).toHaveAttribute('aria-description', 'Already added');
  // Help without a missing list says nothing about it.
  await find.getByRole('button', { name: 'Info about Find streams', exact: true }).click();
  await expect(page.getByText(/^My List:/)).toHaveCount(0);
});

test('My List shows Android\'s access and failure explanations, and loses its entries with the account', async ({ page }) => {
  await open(page, true, connected);
  await lists(page, { null: { ok: true, entries: [entry('episode', 'ep-1', 'VIDEO', 'Saved episode')], cursor: null } });
  const find = findStreams(page), tab = find.getByRole('tab', { name: /^My List/ });
  await tab.click();
  await expect(find.locator('.settings-row strong')).toHaveText(['Saved episode']);
  // Forget (or a refused list): the entries go and the reason shows.
  await set(page, { ...idle, myList: 'AUTHORIZATION_REQUIRED' });
  await expect(find.locator('.settings-row strong')).toHaveCount(0);
  await expect(find.getByText('Catalog account access is required. Your configured streams are retained.', { exact: true })).toBeVisible();
  await expect(find.getByRole('button', { name: 'Retry catalog', exact: true })).toBeVisible();
  await expect(tab).toHaveText('My List');
  await expect(tab.locator('.tab-access')).toHaveCSS('opacity', '1');
  await expect(tab).toHaveAttribute('aria-description', 'Connect a catalog account to access this list.');
  await find.getByRole('button', { name: 'Info about Find streams', exact: true }).click();
  await expect(page.getByText('My List: Connect a catalog account to access this list.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await set(page, { ...connected, status: 'RECONNECT_REQUIRED', connected: false, expired: true, myList: 'RECONNECT_REQUIRED' });
  await expect(tab).toHaveAttribute('aria-description', 'Reconnect the catalog account to access this list.');
  await find.getByRole('button', { name: 'Info about Find streams', exact: true }).click();
  await expect(page.getByText('My List: Reconnect the catalog account to access this list.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  // While it is being checked the capabilities load, as on Android: every
  // tab and search wait, each showing its icon as not verified; once
  // available the list is read again.
  await set(page, { ...connected, myList: 'CHECKING' });
  await expect(tab).toBeDisabled();
  await expect(find.getByRole('tab', { name: 'Channels', exact: true })).toBeDisabled();
  await expect(find.getByRole('tab', { name: 'Channels', exact: true })).toHaveAttribute('aria-description', 'Access to this list has not been verified.');
  await expect(find.getByRole('tab', { name: 'Channels', exact: true }).locator('.tab-access')).toHaveCSS('opacity', '1');
  await expect(find.getByRole('searchbox', { name: 'Search streams', exact: true })).toBeDisabled();
  const before = (await calls(page)).filter(call => call.startsWith('myList')).length;
  await set(page, connected);
  await expect(find.locator('.settings-row strong')).toHaveText(['Saved episode']);
  expect((await calls(page)).filter(call => call.startsWith('myList')).length).toBe(before + 1);
  // Not verified: no request, and no retry, as on Android.
  await set(page, { ...connected, myList: 'NOT_VERIFIED' });
  await expect(find.getByText('Provider catalog access has not been verified.', { exact: true })).toBeVisible();
  await expect(find.getByRole('button', { name: 'Retry catalog', exact: true })).toHaveCount(0);
  // Failures main reports.
  await set(page, connected);
  await lists(page, { null: { ok: false, failure: 'RATE_LIMITED', retryAtMs: Date.now() + 3_600_000 } });
  await tab.click();
  await expect(find.getByText(/^The provider asked us to wait\. Retry after .+\.$/)).toBeVisible();
  await expect(find.getByRole('button', { name: 'Retry catalog', exact: true })).toBeDisabled();
  await lists(page, { null: { ok: false, failure: 'TEMPORARY', retryAtMs: null } });
  await tab.click();
  await expect(find.getByText('The catalog could not be loaded. Retry; your configured streams are retained.', { exact: true })).toBeVisible();
  await expect(find.getByRole('button', { name: 'Retry catalog', exact: true })).toBeEnabled();
  // A malformed answer from main is a temporary failure, never an entry.
  await lists(page, { null: { ok: true, entries: [{ ...entry('channel', 'abema-news', 'CHANNEL', 'Not a list kind') }], cursor: null } });
  await find.getByRole('button', { name: 'Retry catalog', exact: true }).click();
  await expect(find.getByText('The catalog could not be loaded. Retry; your configured streams are retained.', { exact: true })).toBeVisible();
  await expect(find.locator('.settings-row strong')).toHaveCount(0);
});

// History (#946): the account's own list, with its own access, as on Android.
test('desktop adds the account\'s History after My List; it pages, has its own access and accepts only what Android lists', async ({ page }) => {
  await open(page, true, { ...connected, history: 'NOT_VERIFIED' });
  await page.evaluate(value => {
    Object.assign((globalThis as unknown as { abema: { histories: Record<string, unknown> } }).abema.histories, value);
  }, { null: { ok: true, entries: [entry('episode', 'ep-1', 'VIDEO', 'Watched episode'), entry('live_event', 'ev-1', 'BROADCAST', 'Watched event')],
    cursor: NEXT }, [NEXT]: { ok: true, entries: [entry('slot', 'sumo/slot-1', 'BROADCAST', 'Watched broadcast')], cursor: null } });
  const find = findStreams(page), tab = find.getByRole('tab', { name: 'History', exact: true });
  await expect(tab).toHaveAttribute('aria-description', 'Access to this list has not been verified.');
  await expect(tab.locator('.tab-access')).toHaveCSS('opacity', '1');
  await expect(find.getByRole('tab', { name: 'My List', exact: true }).locator('.tab-access')).toHaveCSS('opacity', '0');
  await tab.click();
  await expect(find.getByText('Provider catalog access has not been verified.', { exact: true })).toBeVisible();
  expect((await calls(page)).filter(call => call.startsWith('history'))).toEqual([]);
  // Both entries may already be near the end on screen, so the next page is
  // held until the first page is checked.
  await holdHistory(page, NEXT);
  await set(page, connected);
  await expect(find.locator('.settings-row strong')).toHaveText(['Watched episode', 'Watched event']);
  await releaseHistory(page, NEXT);
  // The list re-renders as access arrives; near its end the next page loads.
  await expect(async () => {
    await find.locator('.settings-row strong').last().scrollIntoViewIfNeeded({ timeout: 1000 });
    await expect(find.locator('.settings-row strong')).toHaveText(['Watched episode', 'Watched event', 'Watched broadcast'], { timeout: 1000 });
  }).toPass();
  await expect(find.locator('.settings-row strong')).toHaveText(['Watched episode', 'Watched event', 'Watched broadcast']);
  expect((await calls(page)).filter(call => call.startsWith('history'))).toEqual([`history ${ABEMA} null`, `history ${ABEMA} ${NEXT}`]);
  // A series is only ever in My List: a History page listing one fails as temporary.
  await page.evaluate(value => {
    Object.assign((globalThis as unknown as { abema: { histories: Record<string, unknown> } }).abema.histories, value);
  }, { null: { ok: true, entries: [entry('series', 'series-1', 'COLLECTION', 'Not a History kind')], cursor: null } });
  await tab.click();
  await expect(find.getByText('The catalog could not be loaded. Retry; your configured streams are retained.', { exact: true })).toBeVisible();
  await expect(find.locator('.settings-row strong')).toHaveCount(0);
});

test('a browser without the desktop app has no My List', async ({ page }) => {
  await open(page, false);
  await expect(findStreams(page).getByRole('tab')).toHaveText(['Channels', 'Schedule']);
});

// Android's ABEMA child capabilities (#946): a channel browses its programs
// on the Schedule, a series or season its episodes.
test('ABEMA channels offer Browse programs, which lists their Schedule with Android\'s heading and Back step', async ({ page }) => {
  await open(page, false, idle, false, page => page.route('https://api.abema.io/v1/channels', route => route.fulfill({ status: 200,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ channels: [{ id: 'sumo', name: 'Sumo' }] }) })));
  const find = findStreams(page), browse = find.getByRole('button', { name: 'Browse Sumo', exact: true });
  await expect(browse).toHaveAttribute('aria-description', 'Browse programs');
  await expect(browse.locator('.row-action')).toHaveText('Browse programs ›');
  await browse.click();
  await expect(find.getByRole('heading', { name: 'Programs from Sumo', exact: true })).toBeVisible();
  await expect(find.getByRole('button', { name: 'Back to Channels', exact: true })).toBeVisible();
  // No guest can be prepared here: the read fails as temporary, with Retry.
  await expect(find.getByText('The catalog could not be loaded. Retry; your configured streams are retained.', { exact: true })).toBeVisible();
  await find.getByRole('button', { name: 'Back to Channels', exact: true }).click();
  await expect(find.locator('.settings-row strong')).toHaveText(['Sumo']);
  // The Schedule tab reads the timetable the same way.
  await find.getByRole('tab', { name: 'Schedule', exact: true }).click();
  await expect(find.getByRole('tab', { name: 'Schedule', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(find.getByText('The catalog could not be loaded. Retry; your configured streams are retained.', { exact: true })).toBeVisible();
});

// Android's typed failures for ABEMA's channels (#946), in place of a generic message.
test('a rate-limited channel list waits for ABEMA\'s Retry-After before Retry catalog, as on Android', async ({ page }) => {
  await open(page, false, idle, false, page => page.route('https://api.abema.io/v1/channels', route => route.fulfill({ status: 429,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'retry-after', 'Retry-After': '3600' },
    body: '{}' })));
  const find = findStreams(page);
  await expect(find.getByText(/^The provider asked us to wait\. Retry after .+\.$/)).toBeVisible();
  await expect(find.getByRole('button', { name: 'Retry catalog', exact: true })).toBeDisabled();
});
