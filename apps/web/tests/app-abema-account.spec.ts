import { expect, test, type Page } from '@playwright/test';

// The desktop app's ABEMA account section (#882) against a stand-in for the
// desktop account bridge. Labels, states and help are Android's
// (AbemaAccountConnectionScreen.kt). No provider is reached.
const origin = 'http://127.0.0.1:4204';
const ABEMA = '00000000-0000-0000-0000-000000000001';
type State = Record<string, unknown>;
const idle = { status: 'MISSING', progress: 'IDLE', busy: false, connected: false, saved: false, expired: false, canForget: true, canCancel: false };

async function open(page: Page, desktop = true) {
  await page.addInitScript(({ desktop, idle }) => {
    const calls: string[] = [];
    let state: Record<string, unknown> = idle, listener: (() => void) | undefined;
    const call = (name: string) => async (id: unknown) => (calls.push(`${name} ${id}`), { ok: true });
    (globalThis as { abema?: unknown }).abema = { calls, set: (next: Record<string, unknown>) => { state = next; listener?.(); } };
    if (desktop) (globalThis as { tachiaiDesktop?: unknown }).tachiaiDesktop = { abemaAccount: {
      status: async () => state, load: call('load'), connect: call('connect'), signInAgain: call('signInAgain'), cancel: call('cancel'),
      check: call('check'), forget: call('forget'), remove: call('remove'), subscribe: (next: () => void) => { listener = next; return () => {}; },
    } };
  }, { desktop, idle });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(`app.html#provider/${ABEMA}`);
}
const calls = (page: Page) => page.evaluate(() => (globalThis as unknown as { abema: { calls: string[] } }).abema.calls);
const set = (page: Page, state: State) => page.evaluate(state => (globalThis as unknown as { abema: { set(value: unknown): void } }).abema.set(state), state);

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
  await section.getByRole('button', { name: 'ABEMA account info', exact: true }).click();
  await expect(page.getByText('Connect your existing account using ABEMA’s email sign-in. Enter your email address and emailed code only on ABEMA’s pages.', { exact: true })).toBeVisible();
  await expect(page.getByText('ABEMA account validated for this instance.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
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

test('a browser without the desktop app keeps the unavailable placeholder', async ({ page }) => {
  await open(page, false);
  await expect(page.getByRole('button', { name: 'Connect by email', exact: true })).toBeDisabled();
  await expect(page.getByText('Account connection is not available yet.', { exact: true })).toBeVisible();
});

test('deleting an ABEMA provider on desktop removes its account in the desktop app', async ({ page }) => {
  await open(page);
  await expect.poll(() => calls(page)).toEqual([`load ${ABEMA}`]);
  await page.goto('app.html#providers');
  await page.getByRole('button', { name: /^Options for ABEMA/ }).click();
  await page.getByRole('menuitem', { name: 'Delete provider', exact: true }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect.poll(async () => (await calls(page)).at(-1)).toBe(`remove ${ABEMA}`);
});
