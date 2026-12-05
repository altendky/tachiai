import { expect, test, type Page } from '@playwright/test';
import { FORMER_QUALITY, FORMER_SETUP } from './app-former-setup';
import { APP_ORIGIN } from './app-origin';

// The former web setup and quality records migrate once into the shared
// model's setup bundle (#991, core-data-model.md "Migration"), with no way
// back (Q5): the bundle is verified and written, and only then are the former
// records deleted. A former record the model refuses is left as it was.
const origin = APP_ORIGIN;
test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  // A page that does not open the app, to leave the former records as written.
  await page.route('**/harness/blank.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Blank</title>' }));
  await page.goto('blank.html');
});

const seed = (page: Page, config: unknown, quality: unknown) => page.evaluate(({ config, quality }) => {
  const put = (name: string, store: string, key: string, value: unknown) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(store);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction(store, 'readwrite'); tx.objectStore(store).put(value, key);
      tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(Error('Owned write failed'));
    };
  });
  return Promise.all([put('tachiai-app-public', 'setup', 'config', config), ...(quality === undefined ? [] : [put('tachiai-app-quality', 'defaults', 'record', quality)])]);
}, { config, quality });

// Every key and value in the setup database, and the former quality record
// (null when its database does not exist).
const stored = (page: Page) => page.evaluate(async () => {
  const setup = await new Promise<Record<string, unknown>>(resolve => {
    const open = indexedDB.open('tachiai-app-public', 1); open.onsuccess = () => {
      const db = open.result, store = db.transaction('setup').objectStore('setup'), keys = store.getAllKeys(), values = store.getAll();
      values.onsuccess = () => { db.close(); resolve(Object.fromEntries((keys.result as string[]).map((key, index) => [key, values.result[index]]))); };
    };
  });
  const exists = (await indexedDB.databases()).some(database => database.name === 'tachiai-app-quality');
  const quality = exists ? await new Promise(resolve => {
    const open = indexedDB.open('tachiai-app-quality', 1); open.onsuccess = () => {
      const db = open.result, read = db.transaction('defaults').objectStore('defaults').get('record');
      read.onsuccess = () => { db.close(); resolve(read.result ?? 'deleted'); };
    };
  }) : null;
  return { setup, quality };
});
const view = (page: Page) => page.evaluate(async () => {
  const { AppConfigStore } = await import('/harness/src/app-config.ts'), store = new AppConfigStore();
  return { config: await store.read(), quality: await store.quality() };
});

test('a former web setup and its quality preferences migrate once into the setup bundle', async ({ page }) => {
  await seed(page, FORMER_SETUP, FORMER_QUALITY);
  await page.goto('app.html');
  await expect(page.locator('#app-source-list input')).toHaveCount(12);
  await expect(page.locator('#app-error')).toBeHidden();
  // The page's view of the bundle is the former setup, with its saved routes,
  // order, availability, scheduled starts, lengths and A/B choices.
  const expected = { config: FORMER_SETUP, quality: Object.fromEntries(Object.entries(FORMER_QUALITY.defaults)
    // A preference for a stream no longer configured has nowhere to go.
    .filter(([id]) => !id.endsWith(':dddddddd-0000-4000-8000-000000000009'))) };
  expect(await view(page)).toEqual(expected);
  // Only the bundle remains; the former records are deleted.
  const after = await stored(page);
  expect(Object.keys(after.setup)).toEqual(['bundle']);
  expect(typeof after.setup.bundle).toBe('string');
  expect(after.quality).toBe('deleted');
  // It reads the same again, and the bundle is not rewritten by reading.
  await page.reload(); await expect(page.locator('#app-source-list input')).toHaveCount(12);
  expect(await view(page)).toEqual(expected);
  expect((await stored(page)).setup).toEqual(after.setup);
  // Saved routes carry no name snapshot until the routes are migrated.
  expect(await page.evaluate(async bundle => {
    const model = await (await import('/harness/src/app-model-loader.ts')).loadAppModel();
    return model.setupBundleFromJson(new TextEncoder().encode(bundle)).registry.instances.map(instance => instance.routes);
  }, after.setup.bundle as string)).toEqual([
    [{ kind: 'system' }, { kind: 'saved', route: '66666666-7777-4888-8999-aaaaaaaaaaaa', nameSnapshot: null }],
    [{ kind: 'system' }],
    [{ kind: 'saved', route: '11111111-2222-4333-8444-555555555555', nameSnapshot: null }, { kind: 'system' }],
  ]);
});

test('a former web setup without quality preferences migrates, and no quality database is created', async ({ page }) => {
  await seed(page, FORMER_SETUP, undefined);
  await page.goto('app.html');
  await expect(page.locator('#app-source-list input')).toHaveCount(12);
  expect(await view(page)).toEqual({ config: FORMER_SETUP, quality: {} });
  const after = await stored(page);
  expect(Object.keys(after.setup)).toEqual(['bundle']);
  expect(after.quality).toBeNull();
});

test('a former web setup the model refuses is kept as it was, with nothing written, and setup is unreadable', async ({ page }) => {
  const config = structuredClone(FORMER_SETUP) as any; config.providers[0].unexpected = 'controlled';
  await seed(page, config, FORMER_QUALITY);
  await page.goto('app.html');
  // Android's read failure: its message, Providers unavailable.
  await expect(page.locator('#app-picker-status')).toHaveText('Provider, stream setup or quality preferences could not be read. Nothing was replaced or routed through a fallback. Close and reopen to retry.');
  await expect(page.getByRole('button', { name: 'Providers', exact: true })).toBeDisabled();
  expect(await stored(page)).toEqual({ setup: { config }, quality: FORMER_QUALITY });
});

test('a former quality record the model refuses keeps both former records', async ({ page }) => {
  const quality = structuredClone(FORMER_QUALITY) as any; quality.extra = 1;
  await seed(page, FORMER_SETUP, quality);
  await page.goto('app.html');
  await expect(page.locator('#app-picker-status')).toHaveText('Provider, stream setup or quality preferences could not be read. Nothing was replaced or routed through a fallback. Close and reopen to retry.');
  expect(await stored(page)).toEqual({ setup: { config: FORMER_SETUP }, quality });
});
