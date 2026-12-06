import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN } from './app-origin';

// The desktop app's Check for updates (UX-015) against a stand-in for the
// desktop updates bridge, one result per test.
const origin = APP_ORIGIN;
async function open(page: Page, install: 'in-app' | 'download-page' | 'system') {
  await page.addInitScript(install => {
    const calls: string[] = [];
    (globalThis as { updateCalls?: string[] }).updateCalls = calls;
    (globalThis as { tachiaiDesktop?: unknown }).tachiaiDesktop = { updates: {
      supported: async () => true,
      check: async () => (calls.push('check'), { ok: true, status: 'available', version: '0.1.0-pre.11', current: '0.1.0-pre.10', install }),
      download: async () => (calls.push('download'), { ok: true }),
      restart: async () => (calls.push('restart'), { ok: true }),
    } };
  }, install);
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
  await page.getByRole('button', { name: 'More options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Check for updates', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Update available', exact: true })).toBeVisible();
}
const calls = (page: Page) => page.evaluate(() => (globalThis as { updateCalls?: string[] }).updateCalls);

test('a deb or rpm install points to the system software updates and offers no install', async ({ page }) => {
  await open(page, 'system');
  await expect(page.getByText('Version 0.1.0-pre.11 is available through your system\'s software updates. You have 0.1.0-pre.10.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Update', exact: true })).toHaveCount(0);
  expect(await calls(page)).toEqual(['check']);
});

test('other installs offer Update and Later', async ({ page }) => {
  await open(page, 'in-app');
  await expect(page.getByText('Version 0.1.0-pre.11 is available. You have 0.1.0-pre.10.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Later', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Update ready', exact: true })).toBeVisible();
  expect(await calls(page)).toEqual(['check', 'download']);
});
